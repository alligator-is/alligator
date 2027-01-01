package alligator

// Fast data (SPEC 5.7): items and NOTIFYs of a method with "delivery": "fast", of which only the newest
// value counts, or with "queue" the newest few. Over QUIC they go in datagrams, otherwise over the connection
// like all others; the sender never waits, a new item takes the place of one that still waits. Same behaviour
// as js/src/fast.ts and rust/src/fast.rs. The items that wait: fast_queue.go.

import (
	"context"
	"errors"
	"slices"
	"sync/atomic"
	"time"

	"github.com/quic-go/quic-go"
)

const (
	// DeliveryFast is the only value of "delivery" in the description of a method (SPEC 7.2).
	DeliveryFast = "fast"
	// MaxFastFrame is the largest frame of a fast item or NOTIFY.
	MaxFastFrame = 1024
	// maxFastItems is how many items of a call wait for the application; then the oldest goes.
	maxFastItems = 16
	// maxFastNotes is how many NOTIFYs wait for the way out; then the oldest goes.
	maxFastNotes = 32
	// maxFastMethods is how many entries $fast has.
	maxFastMethods = 1024
)

// ErrFastSize: a fast item or NOTIFY is larger than MaxFastFrame; it is never split.
var ErrFastSize = errors.New("alligator: fast data of more than 1024 bytes")

// fastState belongs to a connection; all under RPCConn.mu.
type fastState struct {
	datagrams bool                  // both sides take datagrams
	told      bool                  // own $fast sent
	peer      map[uint64]bool       // from $fast of the other side; nil = none came
	queues    map[uint64]int        // from there, too: "queue" of its methods
	unordered map[uint64]bool       // and those with "ordered": false
	bytes     int                   // own items that wait, of all calls
	calls     map[uint64]*callEntry // open calls by the number of their stream (QUIC)
	sending   bool                  // sendDatagrams runs
	waiting   []*datagram           // what waits for the way out
	notes     int                   // how many of them are NOTIFYs
	wake      chan struct{}
	sent      atomic.Uint64 // bytes that went out in datagrams
	line      []lineCount   // what was counted in the last moments (quic_line.go)
}

// datagram is a NOTIFY that waits for the way out, or the turn of a call that has items.
type datagram struct {
	call  *callEntry // nil: a NOTIFY
	frame []byte
}

// HasDatagrams says whether fast data goes in datagrams on this connection: over QUIC, if the other side
// takes them. Without them a program works just the same, only later values may have to wait for
// earlier ones.
func HasDatagrams(c *RPCConn) bool { return c.fast.datagrams }

func isFast(m ServiceMethod) bool { return m.Describe["delivery"] == DeliveryFast }

func startFast(c *RPCConn) {
	if !ownLanes(c) {
		return
	}
	q := c.SC.Streams
	c.fast.calls = map[uint64]*callEntry{}
	c.fast.wake = make(chan struct{}, 1)
	c.fast.datagrams = q.conn.ConnectionState().SupportsDatagrams.Remote
	if _, recv, err := quicKeys(q); err == nil {
		go readDatagrams(c, NewDatagramOpener(recv))
	}
}

// tellFast says once which methods take fast data, as soon as the other side may use one of them.
func tellFast(c *RPCConn) {
	c.mu.Lock()
	told := c.fast.told
	c.fast.told = true
	c.mu.Unlock()
	if !told {
		send(c, c.lane, Frame{Type: FrameNotify, Method: MethodFast, Args: c.svc.fast})
	}
}

// onFast is $fast of the other side; a second one is ignored.
func onFast(c *RPCConn, args []any) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.fast.peer != nil {
		return
	}
	c.fast.peer, c.fast.queues, c.fast.unordered = map[uint64]bool{}, map[uint64]int{}, map[uint64]bool{}
	for _, a := range args[:min(len(args), maxFastMethods)] {
		if id, ok := a.(uint64); ok {
			c.fast.peer[id] = true
		} else if id, queue, ordered, ok := fastEntry(a); ok {
			c.fast.queues[id], c.fast.unordered[id] = queue, !ordered
		}
	}
	for _, e := range c.out { // those that did not wait for it
		if e.asked {
			widen(c, e)
		}
	}
}

func peerTakesFast(c *RPCConn, method uint64) bool {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.fast.peer[method]
}

// sendsFast: do the own items of this call go fast? c.mu is locked.
func sendsFast(c *RPCConn, e *callEntry) bool {
	if e.callee {
		return e.fast
	}
	return c.fast.peer[e.method]
}

// sendFast sends an item of a fast stream; it never waits.
func sendFast(s *Stream, v any, b []byte) error {
	c, e := s.c, s.e
	if len(b) > MaxFastFrame {
		return ErrFastSize
	}
	c.mu.Lock()
	if !MaySendItem(e.st) {
		defer c.mu.Unlock()
		return endErr(s)
	}
	if inDatagrams(c, e) && !e.flushing {
		defer c.mu.Unlock()
		return itemInDatagram(c, e, v)
	}
	keepOwn(c, e, fastItem{value: v, frame: b})
	busy := e.flushing
	e.flushing = true
	c.mu.Unlock()
	if busy {
		return nil
	}
	if wait := flushFast(s); wait != nil {
		go waitFast(s, wait)
	}
	return nil
}

// itemInDatagram queues an item for the way out; c.mu is locked.
func itemInDatagram(c *RPCConn, e *callEntry, v any) error {
	b, err := EncodeFrames(Frame{Type: FrameItem, ID: e.lane.stream.ID, Value: v})
	if err != nil {
		return ErrValue
	}
	e.sentDatagram = true
	keepOwn(c, e, fastItem{frame: b})
	if e.turns < len(e.own) { // otherwise an older one never went out, and this one gets its turn
		e.turns++
		queueDatagram(c, &datagram{call: e})
	}
	return nil
}

// flushFast sends the items that wait over the connection. Not nil: they wait until this channel closes.
// Only one goroutine at a time per call (flushing), so that the order stays.
func flushFast(s *Stream) <-chan struct{} {
	c, e := s.c, s.e
	for {
		c.mu.Lock()
		if len(e.own) == 0 || !MaySendItem(e.st) {
			dropOwn(c, e)
			e.flushing = false
			c.mu.Unlock()
			return nil
		}
		if inDatagrams(c, e) { // an older node: from now on like without StreamPace
			items := slices.Clone(e.own) // takeOwn clears them
			for range items {
				takeOwn(c, e)
			}
			for _, x := range items {
				itemInDatagram(c, e, x.value) // encoded before
			}
			e.flushing = false
			c.mu.Unlock()
			return nil
		}
		now := time.Now()
		wait := noRoom(c, e.lane)
		if e.st.Out == 0 || e.pace != nil && !mayPace(e.pace, now) {
			wait = e.changed // for a credit, or the end
		}
		if wait != nil {
			c.mu.Unlock()
			return wait
		}
		item := takeOwn(c, e)
		if e.pace != nil {
			pacedOut(e.pace, now, len(item.frame), int(underWay(e)), len(e.own) > 0)
		}
		r := stepEntry(c, e, CallEvent{Type: EvSendItem, Value: item.value})
		for _, f := range r.Send {
			queueEncoded(c, e.lane, f, item.frame, true)
		}
		c.mu.Unlock()
	}
}

func waitFast(s *Stream, wait <-chan struct{}) {
	for wait != nil {
		select {
		case <-wait:
			wait = flushFast(s)
		case <-s.c.done:
			return
		}
	}
}

// notifyFast sends a fast NOTIFY; it never waits. b is the frame.
func notifyFast(c *RPCConn, f Frame, b []byte) error {
	if len(b) > MaxFastFrame {
		return ErrFastSize
	}
	if !c.fast.datagrams {
		if noRoom(c, c.lane) == nil {
			sendEncoded(c, c.lane, f, b, false)
		}
		return nil
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.fast.notes++; c.fast.notes > maxFastNotes {
		for i, d := range c.fast.waiting {
			if d.call == nil {
				c.fast.waiting = append(c.fast.waiting[:i], c.fast.waiting[i+1:]...)
				c.fast.notes--
				break
			}
		}
	}
	queueDatagram(c, &datagram{frame: b})
	return nil
}

// queueDatagram: c.mu is locked.
func queueDatagram(c *RPCConn, d *datagram) {
	c.fast.waiting = append(c.fast.waiting, d)
	c.last = time.Now() // the connection is in use (9.2)
	if !c.fast.sending {
		key, _, err := quicKeys(c.SC.Streams)
		if err != nil {
			return // the connection has ended
		}
		c.fast.sending = true
		go sendDatagrams(c, NewDatagramSealer(key))
	}
	select {
	case c.fast.wake <- struct{}{}:
	default:
	}
}

// nextDatagram gives the frame that has waited longest; nil: nothing waits.
func nextDatagram(c *RPCConn) []byte {
	c.mu.Lock()
	defer c.mu.Unlock()
	for len(c.fast.waiting) > 0 {
		d := c.fast.waiting[0]
		c.fast.waiting[0] = nil
		c.fast.waiting = c.fast.waiting[1:]
		if d.call == nil {
			c.fast.notes--
			return d.frame
		}
		d.call.turns--
		if !MaySendItem(d.call.st) { // the other side would only throw them away
			dropOwn(c, d.call)
		}
		if len(d.call.own) > 0 {
			frame := takeOwn(c, d.call).frame
			now := time.Now()
			d.call.lately = wentThrough(d.call.lately, now, len(frame))
			x, _ := countLine(c, now)
			c.fast.line = noteLine(c.fast.line, x)
			return frame
		}
	}
	return nil
}

// sendDatagrams is the way out. quic-go takes a few and then waits for the network; meanwhile newer items
// take the place of older ones.
func sendDatagrams(c *RPCConn, s *DatagramSealer) {
	defer endSealer(s)
	for {
		frame := nextDatagram(c)
		if frame == nil {
			select {
			case <-c.fast.wake:
				continue
			case <-c.done:
				return
			}
		}
		b, err := SealDatagram(s, PadMessage(frame, c.SC.Level))
		if err != nil {
			breakOff(c, "transport")
			return
		}
		var large *quic.DatagramTooLargeError
		if err := c.SC.Streams.conn.SendDatagram(b); err == nil {
			bytesSent.Add(uint64(len(b)))
			c.fast.sent.Add(uint64(len(b)))
		} else if !errors.As(err, &large) { // lost where the way takes only tiny packets
			return // the connection has ended
		}
	}
}

// readDatagrams takes those of the other side, after its first message on the first stream (SPEC 5.6).
func readDatagrams(c *RPCConn, o *DatagramOpener) {
	defer endOpener(o)
	select {
	case <-c.live:
	case <-c.done:
		return
	}
	for {
		b, err := c.SC.Streams.conn.ReceiveDatagram(context.Background())
		if err != nil {
			return // the connection has ended
		}
		if pt, n, ok := OpenDatagram(o, b); ok && !receiveDatagram(c, n, pt) {
			breakOff(c, "protocol")
			return
		}
	}
}

// datagramFrame reads the plaintext of a datagram: one ITEM or NOTIFY and then only PADs.
func datagramFrame(pt []byte) (Frame, bool) {
	frames, err := DecodeFrames(pt)
	if err != nil || len(frames) == 0 || (frames[0].Type != FrameItem && frames[0].Type != FrameNotify) {
		return Frame{}, false
	}
	for _, f := range frames[1:] {
		if f.Type != FramePad {
			return Frame{}, false
		}
	}
	return frames[0], true
}

// receiveDatagram handles the content of a datagram with the counter n; false = connection error.
func receiveDatagram(c *RPCConn, n uint64, pt []byte) bool {
	f, ok := datagramFrame(pt)
	if !ok {
		return false
	}
	markReceived(c)
	if f.Type == FrameNotify {
		if isFast(c.svc.handlers[f.Method]) {
			handleNotify(c, f)
		}
		return true
	}
	c.mu.Lock()
	var answer []Frame
	e := c.fast.calls[f.ID]
	if e != nil {
		answer = takeFast(c, e, n, f)
	}
	c.mu.Unlock()
	if e != nil {
		sendAll(c, e.lane, answer)
	}
	return true
}

// takeFast hands an item from a datagram to its call; c.mu is locked. Returns what to send after
// unlocking.
func takeFast(c *RPCConn, e *callEntry, n uint64, f Frame) []Frame {
	late := e.viaDatagram && n <= e.lastDatagram
	if !MayReceiveItem(e.st) || (e.callee && !e.fast) || (late && fastOrdered(c, e)) {
		return nil
	}
	e.viaDatagram, e.lastDatagram = true, max(e.lastDatagram, n) // items that still come over the stream are older
	if answer, bad := refuseInput(c, e, f); bad {
		return answer
	}
	if !makeRoom(c, e, n+1, ValueSize(f.Value)) {
		return nil
	}
	addItem(c, e, f.Value, n+1)
	close(e.changed)
	e.changed = make(chan struct{})
	return nil
}
