package alligator

import (
	"slices"
	"time"
)

// "queue" and "ordered" of fast streams (SPEC 5.7). So many own items of a call wait for the way out, without
// "queue" one; then the oldest goes. The other side keeps as many, and with "ordered": false also those that
// were overtaken. Same behaviour as js/src/fast-queue.ts and rust/src/fast_queue.rs.

const (
	// MaxFastQueue is the largest "queue" in the description of a method.
	MaxFastQueue = 256
	// maxFastBytes is how much of all calls of a connection waits; the newest item of each always may.
	maxFastBytes = 1 << 20
)

// fastItem waits for the way out; the value only where it does not go in a datagram.
type fastItem struct {
	value any
	frame []byte
	since time.Time
	held  time.Time // since when its place is taken: by it, or by those dropped before it
}

// queueOf is "queue" in a description; without it only the newest item counts.
func queueOf(m ServiceMethod) int {
	if n, ok := intValue(m.Describe["queue"]); ok {
		return int(n)
	}
	return 1
}

// orderedOf is "ordered" in a description; without it items that were overtaken are dropped.
func orderedOf(m ServiceMethod) bool { return m.Describe["ordered"] != false }

// fastEntry reads an entry [method, queue, ? ordered] of $fast; what a later draft adds behind that is ignored.
func fastEntry(v any) (id uint64, queue int, ordered, ok bool) {
	a, _ := v.([]any)
	if len(a) < 2 {
		return 0, 0, false, false
	}
	id, isID := a[0].(uint64)
	q, isInt := a[1].(uint64)
	ordered, isBool := true, true
	if len(a) > 2 {
		ordered, isBool = a[2].(bool)
	}
	return id, int(min(q, MaxFastQueue)), ordered, isID && isInt && isBool && q >= 1 && q <= MaxFastQueue
}

// fastArgs is what $fast says of these methods: the IDs of those that take fast data, then queue and order
// of those of which the caller has to know more.
func fastArgs(methods []ServiceMethod) []any {
	var ids, more []any
	for _, m := range methods {
		if !isFast(m) {
			continue
		}
		if m.Kind != KindOutput {
			ids = append(ids, m.ID)
		}
		entry := []any{m.ID, uint64(queueOf(m))}
		late := !orderedOf(m) && m.Kind != KindInput // the caller gets items
		if late {
			entry = append(entry, false)
		}
		if late || queueOf(m) > 1 && tellsFast(m) {
			more = append(more, entry)
		}
	}
	args := append(ids, more...)
	return args[:min(len(args), maxFastMethods)]
}

// tellsFast: does a caller of this fast method need $fast? For what it sends, to keep more items than it does
// anyway, and to take those that were overtaken.
func tellsFast(m ServiceMethod) bool {
	return m.Kind != KindOutput || queueOf(m) > maxFastItems || !orderedOf(m)
}

// fastQueue is the queue of the method of a call, at both of its ends; c.mu is locked.
func fastQueue(c *RPCConn, e *callEntry) int {
	if e.callee {
		return e.queue
	}
	return max(c.fast.queues[e.method], 1)
}

// widen lets the other side of a fast stream send as many items ahead as may wait, if that is more than the
// initial window (SPEC 5.7). Otherwise a burst comes in pieces of 16, one for each time there and back. Once
// per call, also where there are datagrams: the other side may still send over the stream (StreamPace). At the
// caller only after the CALL. A CREDIT for 8 items would look like one for items that have come, so with a queue
// of 24 it is two for 4. c.mu is locked.
func widen(c *RPCConn, e *callEntry) {
	more := fastQueue(c, e) - StreamWindow
	if more <= 0 || e.widened {
		return
	}
	e.widened = true
	parts := []int{more}
	if more == paceStep {
		parts = []int{more / 2, more / 2}
	}
	for _, n := range parts {
		for _, f := range stepEntry(c, e, CallEvent{Type: EvWiden, N: uint64(n)}).Send {
			if b, err := EncodeFrames(f); err == nil {
				queueEncoded(c, e.lane, f, b, true)
			}
		}
	}
}

// fastOrdered: does the other side of a call drop what was overtaken? At both of its ends; c.mu is locked.
func fastOrdered(c *RPCConn, e *callEntry) bool {
	if e.callee {
		return !e.unordered
	}
	return !c.fast.unordered[e.method]
}

// makeRoom drops the oldest items of a call that nobody has picked up until one of this size and with this
// rank has room (0: from the stream, otherwise the counter of its datagram + 1). false: it is itself the
// oldest, and there is none. The newest always has. c.mu is locked.
func makeRoom(c *RPCConn, e *callEntry, rank uint64, size int) bool {
	for len(e.items) > 0 && (len(e.items) >= max(maxFastItems, fastQueue(c, e)) || c.buffered+size > c.cfg.MaxBufferedBytes) {
		oldest := 0
		for i, x := range e.about {
			if x.rank < e.about[oldest].rank {
				oldest = i
			}
		}
		if e.about[oldest].rank > rank {
			return false
		}
		releaseBytes(c, e, e.about[oldest].size)
		e.items = slices.Delete(e.items, oldest, oldest+1)
		e.about = slices.Delete(e.about, oldest, oldest+1)
	}
	return true
}

// lateItem: an item on the stream after one from a datagram is older. Does it still come in? c.mu is locked.
func lateItem(c *RPCConn, e *callEntry, v any) bool {
	return !fastOrdered(c, e) && (!MayReceiveItem(e.st) || makeRoom(c, e, 0, ValueSize(v)))
}

// keepOwn puts an own item behind those of its call that wait; c.mu is locked.
func keepOwn(c *RPCConn, e *callEntry, item fastItem) {
	now := time.Now()
	item.since, item.held = now, now
	var held time.Time
	for len(e.own) > 0 && (len(e.own) >= fastQueue(c, e) || c.fast.bytes+len(item.frame) > maxFastBytes) {
		if gone := takeOwn(c, e); held.IsZero() {
			held = gone.held
		}
		e.dropped++
		if e.pace != nil {
			e.pace.droppedAt = now
		}
	}
	e.own = append(e.own, item)
	if !held.IsZero() {
		e.own[0].held = held
		if now.Sub(held) >= datagramHeld {
			e.stuck = noteStuck(e.stuck, now)
		}
	}
	c.fast.bytes += len(item.frame)
}

// takeOwn takes the oldest item that waits; there is one. c.mu is locked.
func takeOwn(c *RPCConn, e *callEntry) fastItem {
	item := e.own[0]
	e.own[0] = fastItem{}
	e.own = e.own[1:]
	c.fast.bytes -= len(item.frame)
	return item
}

// dropOwn: nobody takes them any more; c.mu is locked.
func dropOwn(c *RPCConn, e *callEntry) {
	for len(e.own) > 0 {
		takeOwn(c, e)
	}
}
