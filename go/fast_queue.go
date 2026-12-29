package alligator

// The own items of fast streams that wait for the way out (SPEC 5.7): one per call, or as many as "queue" in
// the description of the method says. Then the oldest goes. Same behaviour as js/src/fast-queue.ts and
// rust/src/fast_queue.rs.

const (
	// MaxFastQueue is the largest "queue" in the description of a method.
	MaxFastQueue = 256
	// maxFastBytes is how much of all calls of a connection waits; the newest item of each always may.
	maxFastBytes = 1 << 20
)

// fastItem waits for the way out; the value only where there are no datagrams.
type fastItem struct {
	value any
	frame []byte
}

// queueOf is "queue" in a description; without it only the newest item counts.
func queueOf(m ServiceMethod) int {
	if n, ok := intValue(m.Describe["queue"]); ok {
		return int(n)
	}
	return 1
}

// queuePair reads an entry [method, queue] of $fast.
func queuePair(v any) (id uint64, n int, ok bool) {
	pair, _ := v.([]any)
	if len(pair) != 2 {
		return 0, 0, false
	}
	id, isID := pair[0].(uint64)
	q, isInt := pair[1].(uint64)
	return id, int(min(q, MaxFastQueue)), isID && isInt && q >= 1 && q <= MaxFastQueue
}

// fastArgs is what $fast says of these methods: the IDs of those that take fast data, then the queues.
func fastArgs(methods []ServiceMethod) []any {
	var ids, queues []any
	for _, m := range methods {
		if !isFast(m) {
			continue
		}
		if m.Kind != KindOutput {
			ids = append(ids, m.ID)
		}
		if n := queueOf(m); n > 1 && tellsFast(m) {
			queues = append(queues, []any{m.ID, uint64(n)})
		}
	}
	args := append(ids, queues...)
	return args[:min(len(args), maxFastMethods)]
}

// tellsFast: does a caller of this fast method need $fast? For what it sends, and to keep more items than
// it does anyway.
func tellsFast(m ServiceMethod) bool {
	return m.Kind != KindOutput || queueOf(m) > maxFastItems
}

// fastQueue is the queue of the method of a call, at both of its ends; c.mu is locked.
func fastQueue(c *RPCConn, e *callEntry) int {
	if e.callee {
		return e.queue
	}
	return max(c.fast.queues[e.method], 1)
}

// keepOwn puts an own item behind those of its call that wait; c.mu is locked.
func keepOwn(c *RPCConn, e *callEntry, item fastItem) {
	for len(e.own) > 0 && (len(e.own) >= fastQueue(c, e) || c.fast.bytes+len(item.frame) > maxFastBytes) {
		takeOwn(c, e)
	}
	e.own = append(e.own, item)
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
