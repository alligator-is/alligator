package alligator

// The ways of the frames (SPEC 5.6). Over TCP, WebSocket and the local transport there is one lane for
// everything. Over QUIC every call has a stream of its own, so that a lost packet or a slow reader
// only holds up its own call; the first stream carries the NOTIFYs, with $goaway among them.

import (
	"context"
	"errors"
	"runtime"
	"sync"
	"time"
)

// lane is one way for frames: that of the connection or, over QUIC, that of one call.
type lane struct {
	queue  chan queued // frames for the writer (batching, SPEC 5)
	stream *QUICStream // nil: the lane of the connection

	// Only for a lane of a single call.
	ending  chan struct{} // nothing follows what is in the queue
	endOnce sync.Once

	// Under RPCConn.mu, also only for a single call.
	id        uint64
	started   bool       // the CALL went or came over it
	answered  bool       // so did the last frame of the callee: DONE or ERROR
	over      bool       // the writer has ended, further frames go nowhere
	unwritten int        // frames in the queue
	call      *callEntry // nil: not running (yet), e.g. refused or waiting for the admission
}

// queued is an encoded frame. After the last one of the callee nothing more is written: a handler may
// still send an ITEM while the other side cancels, and it would come after the answer.
type queued struct {
	b    []byte
	last bool
}

// callQueue: a call seldom has more frames on their way than its credits (6.3).
const callQueue = 2 * StreamWindow

// QUICCalls is the largest number of own open calls over QUIC (SPEC 6.5). The rest of the streams the
// other side allows is for the first one and for $ping: s2n-quic only gives streams back once a
// tenth of them has ended.
const QUICCalls = QUICStreams - 32

// ownLanes: does every call have a stream of its own?
func ownLanes(c *RPCConn) bool { return c.SC.Streams != nil }

func newCallLane(c *RPCConn, s *QUICStream) *lane {
	l := &lane{queue: make(chan queued, callQueue), stream: s, ending: make(chan struct{})}
	go writeLoop(c, l)
	return l
}

// laneForCall gives the lane for a new own call. Over QUIC it waits while the other side allows no
// further stream. A lane that is not used after all needs dropLane.
func laneForCall(ctx context.Context, c *RPCConn) (*lane, error) {
	if !ownLanes(c) {
		return c.lane, nil
	}
	s, err := OpenQUICStream(ctx, c.SC.Streams)
	if err == nil {
		return newCallLane(c, s), nil
	}
	if ctx.Err() != nil {
		return nil, ctx.Err()
	}
	return nil, notSent(c)
}

// dropLane gives back the lane of a call that did not start.
func dropLane(l *lane) {
	if l.stream != nil {
		l.stream.stream.CancelRead(0) // nobody reads it, otherwise it would stay until the end
	}
	endLane(l)
}

// endLane says that nothing follows what is in the queue; not for the lane of the connection.
func endLane(l *lane) {
	if l.stream != nil {
		l.endOnce.Do(func() { close(l.ending) })
	}
}

// breakLane: the connection ends, whoever waits on the other side learns it at once.
func breakLane(l *lane) {
	if l.stream != nil {
		BreakQUIC(l.stream)
	}
}

// send queues a frame for the writer of a lane. Frames that accumulate until then go out batched in
// one Noise message.
func send(c *RPCConn, l *lane, f Frame) {
	b, err := EncodeFrames(f)
	if err != nil || len(b) > MaxPlaintext {
		shutdown(c)
		return
	}
	last := l.stream != nil && !ownID(c, f.ID) && (f.Type == FrameDone || f.Type == FrameError)
	if l.stream != nil {
		c.mu.Lock()
		if l.over || l.answered {
			c.mu.Unlock()
			return
		}
		l.unwritten++
		c.unwritten++
		l.answered = last // before it is queued: the caller may end its side at once
		c.mu.Unlock()
	}
	select {
	case l.queue <- queued{b, last}:
	case <-l.ending: // nil for the lane of the connection
		wrote(c, l, 1) // the call has ended meanwhile, nobody waits for this
		return
	case <-c.done:
		return
	}
	if last {
		endLane(l)
	}
	c.mu.Lock()
	c.last = time.Now()
	c.mu.Unlock()
}

// wrote counts frames that no longer wait for the writer of a call.
func wrote(c *RPCConn, l *lane, n int) {
	if l.stream == nil {
		return
	}
	c.mu.Lock()
	n = min(n, l.unwritten)
	l.unwritten -= n
	c.unwritten -= n
	c.mu.Unlock()
}

func sendError(c *RPCConn, l *lane, id, code uint64) {
	send(c, l, Frame{Type: FrameError, ID: id, Code: code})
}

// sendMessage encrypts and sends one message on a lane.
func sendMessage(c *RPCConn, l *lane, msg []byte) error {
	if l.stream != nil {
		return SendQUIC(l.stream, msg)
	}
	return Send(c.SC, msg)
}

// writeLoop takes a frame, lets other goroutines run briefly and then empties the queue without
// blocking. What fits together into 65519 bytes becomes one message (padded per 5.3 at level 1).
func writeLoop(c *RPCConn, l *lane) {
	ending := l.ending
	if l.stream == nil {
		ending = c.closing // graceful close: what is still queued, then the end of the write side
	}
	var carry queued
	for {
		f := carry
		carry = queued{}
		if f.b == nil {
			select {
			case f = <-l.queue:
			case <-c.done:
				return
			case <-ending:
				select {
				case f = <-l.queue:
				default:
					endWriting(c, l)
					return
				}
			}
			runtime.Gosched()
		}
		msg, last, n := f.b, f.last, 1
	drain:
		for !last {
			select {
			case f = <-l.queue:
				if len(msg)+len(f.b) > MaxPlaintext {
					carry = f
					break drain
				}
				msg, last = append(msg, f.b...), f.last
				n++
			default:
				break drain
			}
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
			endWriting(c, l)
			return
		}
		wrote(c, l, n)
		if last {
			endWriting(c, l)
			return
		}
	}
}

// endWriting is the end of the writer: the write side of its stream, or of the connection.
func endWriting(c *RPCConn, l *lane) {
	if l.stream == nil {
		endCalls(c)
		closeWrite(c)
		return
	}
	c.mu.Lock()
	l.over = true
	c.unwritten -= l.unwritten
	l.unwritten = 0
	c.mu.Unlock()
	FinishQUIC(l.stream)
}

// endCalls: before the first stream ends, what is queued for the calls goes out, and calls that are
// still open end. So the other side learns at once that nothing follows.
func endCalls(c *RPCConn) {
	if !ownLanes(c) {
		return
	}
	for waiting := true; waiting && !isClosed(c); {
		c.mu.Lock()
		waiting = c.unwritten > 0
		c.mu.Unlock()
		if waiting {
			time.Sleep(time.Millisecond)
		}
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	for _, l := range openLanes(c) {
		endLane(l)
	}
}

// openLanes are the streams of the calls that are open; c.mu is locked.
func openLanes(c *RPCConn) []*lane {
	var ls []*lane
	for _, m := range []map[uint64]*callEntry{c.in, c.out} {
		for _, e := range m {
			ls = append(ls, e.lane)
		}
	}
	for _, w := range c.pending {
		ls = append(ls, w.lane)
	}
	return ls
}

// acceptLanes takes the streams of the other side, one for each of its calls.
func acceptLanes(c *RPCConn) {
	for {
		s, err := AcceptQUICStream(context.Background(), c.SC.Streams)
		if err != nil {
			shutdown(c)
			return
		}
		go readCall(c, newCallLane(c, s))
	}
}

// readCall reads the stream of one call until both sides have ended it.
func readCall(c *RPCConn, l *lane) {
	defer endLane(l)
	for {
		msg, err := RecvQUIC(l.stream)
		if err != nil {
			switch {
			case errors.Is(err, ErrConnection):
				breakOff(c, "transport")
			case QUICClosed(c.SC.Streams):
				shutdown(c)
			default:
				lost(c, l)
			}
			return
		}
		if !receive(c, l, msg) {
			return
		}
		c.mu.Lock()
		// The budget (SPEC 6.5) holds up only calls that wait for the application themselves.
		for c.buffered > c.cfg.MaxBufferedBytes && heldBy(c, l) > 0 && !isClosed(c) {
			c.bufFree.Wait()
		}
		done := l.answered && ownID(c, l.id)
		c.mu.Unlock()
		if done {
			endLane(l)
		}
	}
}

// heldBy counts the bytes of a call that the application has not picked up; c.mu is locked.
func heldBy(c *RPCConn, l *lane) int {
	if l.call != nil {
		return l.call.held
	}
	if w := waitingOn(c, l); w != nil {
		return w.held
	}
	return 0
}

// onLane checks a frame against the rules for lanes; false = connection error (SPEC 5.6).
func onLane(c *RPCConn, l *lane, f Frame) bool {
	if !ownLanes(c) || f.Type == FramePad {
		return true
	}
	if l.stream == nil || f.Type == FrameNotify {
		return l.stream == nil && f.Type == FrameNotify
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	if f.Type == FrameCall {
		first := !l.started
		l.started, l.id = true, f.ID
		return first
	}
	if !l.started || f.ID != l.id {
		return false
	}
	if ownID(c, f.ID) {
		if l.answered {
			return false // nothing follows the answer
		}
		l.answered = f.Type == FrameDone || f.Type == FrameError
	}
	return true
}

// lost: the stream of a call has ended. Usually the call has too. If not, somebody in the middle cut it
// off, or the other side closes with calls open: the call is lost, never finished (SPEC 5.6).
func lost(c *RPCConn, l *lane) {
	c.mu.Lock()
	if l.answered || !l.started {
		c.mu.Unlock()
		return // a stream without any frame was opened for a call that did not start
	}
	if e := l.call; e != nil {
		stepEntry(c, e, CallEvent{Type: EvConnLost})
	} else if w := waitingOn(c, l); w != nil {
		dropWaiting(c, w)
	}
	c.mu.Unlock()
	endSoon(c)
}

// endSoon: nothing new comes from the other side. Answers that are still on their way on other
// streams have a moment, then the connection ends; new own calls go elsewhere.
func endSoon(c *RPCConn) {
	c.mu.Lock()
	if c.endingSoon || isClosed(c) {
		c.mu.Unlock()
		return
	}
	c.endingSoon = true
	first := !c.goawaySent && !c.goawayRecv
	if first {
		goneAway(c)
	}
	hook := goingAwayHook(c, first)
	c.mu.Unlock()
	hook()
	go func() {
		defer shutdown(c)
		end := time.Now().Add(DefaultDrainGrace)
		for time.Now().Before(end) && !isClosed(c) {
			c.mu.Lock()
			open := len(c.out)
			c.mu.Unlock()
			if open == 0 {
				return
			}
			time.Sleep(time.Millisecond)
		}
	}()
}
