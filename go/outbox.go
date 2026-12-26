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
//     than SendHigh bytes wait already.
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
	// frameCost is what a waiting frame costs besides its bytes, so that many small ones do not
	// pass for free.
	frameCost = 256
)

// outbox holds the encoded frames that wait. Its lock is taken last, also under RPCConn.mu.
type outbox struct {
	mu      sync.Mutex
	frames  [][]byte
	waiting int           // bytes of these frames and of what is being written, with frameCost each
	closed  bool          // nothing goes out anymore, and nobody waits
	wake    chan struct{} // something to write
	room    chan struct{} // closed as soon as there is room again; nil = nobody waits
}

// send queues a frame for the writer; it never waits. Frames that accumulate until then go out
// batched in one Noise message.
func send(c *RPCConn, f Frame) {
	b, err := EncodeFrames(f)
	if err != nil || len(b) > MaxPlaintext {
		shutdown(c)
		return
	}
	o := &c.outbox
	o.mu.Lock()
	if o.closed {
		o.mu.Unlock()
		return
	}
	o.frames = append(o.frames, b)
	o.waiting += len(b) + frameCost
	o.mu.Unlock()
	select {
	case o.wake <- struct{}{}:
	default:
	}
	c.mu.Lock()
	c.last = time.Now()
	c.mu.Unlock()
}

// WaitingBytes counts what waits to go out (SPEC 6.5).
func WaitingBytes(c *RPCConn) int {
	c.outbox.mu.Lock()
	defer c.outbox.mu.Unlock()
	return c.outbox.waiting
}

// noRoom gives a channel that closes as soon as the peer has taken enough for more items and
// NOTIFYs; nil if there is room.
func noRoom(c *RPCConn) <-chan struct{} {
	o := &c.outbox
	o.mu.Lock()
	defer o.mu.Unlock()
	if o.closed || o.waiting <= SendHigh {
		return nil
	}
	if o.room == nil {
		o.room = make(chan struct{})
	}
	return o.room
}

// takeMessage takes as many frames as fit together into one message of 65519 bytes. cost is what
// written gives back; n = 0: nothing waits.
func takeMessage(o *outbox) (msg []byte, n, cost int) {
	o.mu.Lock()
	defer o.mu.Unlock()
	for n < len(o.frames) && (n == 0 || len(msg)+len(o.frames[n]) <= MaxPlaintext) {
		msg = append(msg, o.frames[n]...)
		o.frames[n] = nil
		n++
	}
	if o.frames = o.frames[n:]; len(o.frames) == 0 {
		o.frames = nil
	}
	return msg, n, len(msg) + n*frameCost
}

// written: the transport has taken a message.
func written(c *RPCConn, cost int) {
	o := &c.outbox
	o.mu.Lock()
	before := o.waiting
	o.waiting -= cost
	if o.waiting <= SendHigh && o.room != nil {
		close(o.room)
		o.room = nil
	}
	reads := before > MaxWaiting && o.waiting <= MaxWaiting
	o.mu.Unlock()
	if reads {
		c.mu.Lock()
		c.bufFree.Broadcast()
		c.mu.Unlock()
	}
}

// dropOutbox: the connection is closed.
func dropOutbox(c *RPCConn) {
	o := &c.outbox
	o.mu.Lock()
	defer o.mu.Unlock()
	o.closed, o.frames, o.waiting = true, nil, 0
	if o.room != nil {
		close(o.room)
		o.room = nil
	}
}

// writeLoop waits for a frame, lets other goroutines run briefly and then empties the queue. What
// fits together into 65519 bytes becomes one message (padded per 5.3 at level 1).
func writeLoop(c *RPCConn) {
	stalled := time.AfterFunc(c.cfg.WriteTimeout, func() { shutdown(c) })
	defer stalled.Stop()
	stalled.Stop()
	for closing := false; !closing; {
		select {
		case <-c.outbox.wake:
		case <-c.done:
			return
		case <-c.closing:
			// graceful close: what is still queued, then the end of the write side
			closing = true
		}
		runtime.Gosched()
		for {
			msg, n, cost := takeMessage(&c.outbox)
			if n == 0 {
				break
			}
			// count before sending: otherwise the answer may arrive before it is counted
			c.sentMessages.Add(1)
			c.sentFrames.Add(uint64(n))
			stalled.Reset(c.cfg.WriteTimeout)
			err := Send(c.SC, PadMessage(msg, c.SC.Level))
			stalled.Stop()
			if err != nil {
				shutdown(c)
				return
			}
			written(c, cost)
		}
	}
	closeWrite(c)
}
