package alligator

import (
	"runtime"
	"sync"
	"time"
)

// What waits to go out on a connection (SPEC 5, 6.5): frames go batched, and a peer that does not
// take them can neither fill the memory nor stay for ever.
//
//   - Sending never waits. Items of streams and NOTIFYs of the application wait for room while more
//     than SendHigh bytes wait already. Over QUIC, where every call has a stream (lanes.go), then only
//     the items of a call whose own stream has something waiting: a slow one holds up no other.
//   - Above MaxWaiting nothing more is read: that much only a peer can cause that sends calls and
//     does not take the answers.
//   - A peer that takes nothing for WriteTimeout is lost, and the connection closes.

const (
	// SendHigh: above this the application waits before it sends more items and NOTIFYs.
	SendHigh = 1 << 20
	// MaxWaiting: above this nothing more is read from the connection. Who keeps the limit of 64
	// open calls never gets there: 64 answers and 64 own calls of the largest size and what
	// streams may send are less. Otherwise two nodes could both stop reading and wait for each other.
	MaxWaiting = 16 << 20
	// DefaultWriteTimeout: something waits and the transport takes nothing for this long: lost.
	DefaultWriteTimeout = 30 * time.Second
	// spareFrames: a list of at most this many waiting frames is used again.
	spareFrames = 128
	// frameCost is what a waiting frame costs besides its bytes, so that many small ones do not
	// pass for free.
	frameCost = 256
)

// outbox counts what waits on all lanes of a connection. Its lock is taken last, also under RPCConn.mu;
// the frames themselves are at their lane, under the same lock.
type outbox struct {
	mu      sync.Mutex
	waiting int  // bytes of the waiting frames and of what is being written, with frameCost each
	ofCalls int  // how many of these frames are on the stream of a call (QUIC)
	closed  bool // nothing goes out anymore, and nobody waits
	since   time.Time
	stalled *time.Timer // runs while something waits; since: the transport last took something
}

// send queues a frame for the writer of a lane; it never waits. Frames that accumulate until then go
// out batched in one Noise message.
func send(c *RPCConn, l *lane, f Frame) {
	b, err := EncodeFrames(f)
	if err != nil || len(b) > MaxPlaintext {
		shutdown(c)
		return
	}
	sendEncoded(c, l, f, b, false)
}

// sendEncoded is send for a frame that is encoded already. step: it comes from the step of a call and
// counts in c.unsent until now.
func sendEncoded(c *RPCConn, l *lane, f Frame, b []byte, step bool) {
	c.mu.Lock()
	queued := queueEncoded(c, l, f, b, step)
	c.mu.Unlock()
	if queued && lastFrame(c, l, f) {
		endLane(l)
	}
}

// lastFrame: nothing follows the answer of a call that has its own stream.
func lastFrame(c *RPCConn, l *lane, f Frame) bool {
	return l.stream != nil && !ownID(c, f.ID) && (f.Type == FrameDone || f.Type == FrameError)
}

// queueEncoded is sendEncoded while c.mu is locked, for an ITEM: right after its step, so that the end of its
// direction cannot come before it. false: nothing goes out there anymore.
func queueEncoded(c *RPCConn, l *lane, f Frame, b []byte, step bool) bool {
	if step {
		c.unsent--
	}
	if l.stream != nil && l.answered {
		// a handler may still send an ITEM while the other side cancels
		return false
	}
	l.answered = lastFrame(c, l, f) // before it goes out: the caller may end its side at once
	if f.Type != FramePad {
		c.settled = f.Type == FrameNotify && f.Method == MethodGoaway && quietOutbox(&c.outbox)
	}
	c.greeted = c.greeted || l == c.lane
	if !queue(c, l, b) {
		return false
	}
	c.last = time.Now()
	select {
	case l.wake <- struct{}{}:
	default:
	}
	return true
}

// queue adds an encoded frame to a lane; false: nothing goes out there anymore.
func queue(c *RPCConn, l *lane, b []byte) bool {
	o := &c.outbox
	o.mu.Lock()
	defer o.mu.Unlock()
	if o.closed || l.over {
		return false
	}
	if o.waiting == 0 {
		o.since = time.Now()
		o.stalled.Reset(c.cfg.WriteTimeout)
	}
	l.frames = append(l.frames, b)
	cost := len(b) + frameCost
	l.count++
	l.waiting += cost
	o.waiting += cost
	if l.stream != nil {
		o.ofCalls++
	}
	return true
}

// quietOutbox: nothing waits, and what went out last has had the time to arrive that every connection gets at its
// end (quicLinger).
func quietOutbox(o *outbox) bool {
	o.mu.Lock()
	defer o.mu.Unlock()
	return o.waiting == 0 && time.Since(o.since) >= quicLinger
}

// checkStalled: something has waited for WriteTimeout. Unless the transport has taken anything since, on
// any lane, the peer is lost.
func checkStalled(c *RPCConn) {
	o := &c.outbox
	o.mu.Lock()
	if o.closed || o.waiting == 0 {
		o.mu.Unlock()
		return
	}
	if left := c.cfg.WriteTimeout - time.Since(o.since); left > 0 {
		o.stalled.Reset(left)
		o.mu.Unlock()
		return
	}
	o.mu.Unlock()
	shutdown(c)
}

// WaitingBytes counts what waits to go out (SPEC 6.5).
func WaitingBytes(c *RPCConn) int {
	c.outbox.mu.Lock()
	defer c.outbox.mu.Unlock()
	return c.outbox.waiting
}

// unwritten counts the frames that wait on the streams of calls (QUIC).
func unwritten(c *RPCConn) int {
	c.outbox.mu.Lock()
	defer c.outbox.mu.Unlock()
	return c.outbox.ofCalls
}

// noRoom gives a channel that closes as soon as the peer has taken enough for more items and
// NOTIFYs on this lane; nil if there is room.
func noRoom(c *RPCConn, l *lane) <-chan struct{} {
	o := &c.outbox
	o.mu.Lock()
	defer o.mu.Unlock()
	if o.closed || l.over || hasRoom(o, l) {
		return nil
	}
	if l.room == nil {
		l.room = make(chan struct{})
	}
	return l.room
}

// hasRoom: may the application send more on this lane? o.mu is locked.
func hasRoom(o *outbox, l *lane) bool {
	return o.waiting <= SendHigh || l.stream != nil && l.waiting == 0
}

// openRoom wakes whoever waits for room on a lane; o.mu is locked.
func openRoom(l *lane) {
	if l.room != nil {
		close(l.room)
		l.room = nil
	}
}

// takeMessage takes as many frames as fit together into one message of 65519 bytes. cost is what
// written gives back; n = 0: nothing waits.
func takeMessage(o *outbox, l *lane) (msg []byte, n, cost int) {
	size := 0
	o.mu.Lock()
	for n < len(l.frames) && (n == 0 || size+len(l.frames[n]) <= MaxPlaintext) {
		size += len(l.frames[n])
		n++
	}
	taken := l.frames[:n]
	all := n == len(l.frames)
	if l.frames = l.frames[n:]; all {
		l.frames, l.spare = l.spare, nil
	}
	o.mu.Unlock()
	if n == 0 {
		return nil, 0, 0
	}
	msg = make([]byte, 0, PadTarget(size)) // with room for the padding
	for i, b := range taken {
		msg = append(msg, b...)
		taken[i] = nil
	}
	if all && cap(taken) <= spareFrames { // otherwise the frames that still wait are in the same list
		l.spare = taken[:0]
	}
	return msg, n, size + n*frameCost
}

// written: the transport has taken a message of n frames.
func written(c *RPCConn, l *lane, n, cost int) {
	o := &c.outbox
	o.mu.Lock()
	if o.closed {
		o.mu.Unlock()
		return
	}
	o.since = time.Now()
	reads := takeOff(o, l, n, cost)
	o.mu.Unlock()
	if reads {
		wakeReaders(c)
	}
}

// takeOff subtracts what no longer waits; o.mu is locked. true: the connection reads on, see wakeReaders.
func takeOff(o *outbox, l *lane, n, cost int) bool {
	before := o.waiting
	o.waiting -= cost
	l.count -= n
	l.waiting -= cost
	if l.stream != nil {
		o.ofCalls -= n
	}
	if hasRoom(o, l) {
		openRoom(l)
	}
	return before > MaxWaiting && o.waiting <= MaxWaiting
}

func wakeReaders(c *RPCConn) {
	c.mu.Lock()
	c.bufFree.Broadcast()
	c.mu.Unlock()
}

// endQueue: the writer of a lane has ended, nothing more goes out there and nobody waits for room.
func endQueue(c *RPCConn, l *lane) {
	o := &c.outbox
	o.mu.Lock()
	reads := !o.closed && takeOff(o, l, l.count, l.waiting)
	l.over, l.frames = true, nil
	openRoom(l)
	o.mu.Unlock()
	if reads {
		wakeReaders(c)
	}
}

// dropOutbox: the connection is closed. The writers of the lanes end by themselves (endQueue).
func dropOutbox(c *RPCConn) {
	o := &c.outbox
	o.mu.Lock()
	defer o.mu.Unlock()
	o.closed, o.waiting, o.ofCalls = true, 0, 0
	o.stalled.Stop()
}

// writeLoop waits for a frame, lets other goroutines run briefly and then empties the queue of its
// lane. What fits together into 65519 bytes becomes one message (padded per 5.3 at level 1).
func writeLoop(c *RPCConn, l *lane) {
	defer endQueue(c, l)
	defer func() {
		if l.stream != nil {
			endStreamCipher(l.stream.send)
		} else {
			endSending(c.SC)
		}
	}()
	ending := l.ending
	if l.stream == nil {
		ending = c.closing // graceful close: what is still queued, then the end of the write side
	}
	for ended := false; !ended; {
		select {
		case <-l.wake:
		case <-c.done:
			return
		case <-ending:
			ended = true
		}
		runtime.Gosched()
		for {
			msg, n, cost := takeMessage(&c.outbox, l)
			if n == 0 {
				break
			}
			// count before sending: otherwise the answer may arrive before it is counted
			c.sentMessages.Add(1)
			c.sentFrames.Add(uint64(n))
			if err := sendMessage(c, l, PadMessage(msg, c.SC.Level)); err != nil {
				if l.stream == nil || QUICClosed(c.SC.Streams) {
					shutdown(c)
					return
				}
				lost(c, l) // somebody ended this one stream
				ended = true
				break
			}
			written(c, l, n, cost)
		}
	}
	endWriting(c, l)
}
