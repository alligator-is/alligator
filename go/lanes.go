package alligator

// The ways of the frames (SPEC 5.6). Over TCP, WebSocket and the local transport there is one lane for
// everything. Over QUIC every call has a stream of its own, so that a lost packet or a slow reader
// only holds up its own call; the first stream carries the NOTIFYs, with $goaway among them.

import (
	"context"
	"errors"
	"sync"
	"time"
)

// lane is one way for frames: that of the connection or, over QUIC, that of one call.
type lane struct {
	stream *QUICStream   // nil: the lane of the connection
	wake   chan struct{} // something to write

	// Under outbox.mu.
	frames  [][]byte      // encoded, they wait for the writer (batching, SPEC 5)
	spare   [][]byte      // of the writer: the emptied list, for the next frames
	count   int           // of them and of those that are being written
	waiting int           // their bytes, with frameCost each
	over    bool          // the writer has ended, further frames go nowhere
	room    chan struct{} // closed as soon as there is room again; nil = nobody waits

	// Only for a lane of a single call.
	ending  chan struct{} // nothing follows what is in the queue
	endOnce sync.Once

	// Under RPCConn.mu, also only for a single call.
	id       uint64
	started  bool       // the CALL went or came over it
	answered bool       // so did the last frame of the callee: DONE or ERROR
	call     *callEntry // nil: not running (yet), e.g. refused or waiting for the admission
}

// QUICCalls is the largest number of own open calls over QUIC (SPEC 6.5). The rest of the streams the
// other side allows is for the first one and for $ping: s2n-quic only gives streams back once a
// tenth of them has ended.
const QUICCalls = QUICStreams - 32

// ownLanes: does every call have a stream of its own?
func ownLanes(c *RPCConn) bool { return c.SC.Streams != nil }

func newLane(s *QUICStream) *lane {
	return &lane{stream: s, wake: make(chan struct{}, 1), ending: make(chan struct{})}
}

func newCallLane(c *RPCConn, s *QUICStream) *lane {
	l := newLane(s)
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

// endWriting is the end of the writer: the write side of its stream, or of the connection.
func endWriting(c *RPCConn, l *lane) {
	if l.stream == nil {
		endCalls(c)
		closeWrite(c)
		return
	}
	FinishQUIC(l.stream)
}

// endCalls: before the first stream ends, what is queued for the calls goes out, and calls that are
// still open end. So the other side learns at once that nothing follows.
func endCalls(c *RPCConn) {
	if !ownLanes(c) {
		return
	}
	for unwritten(c) > 0 && !isClosed(c) {
		time.Sleep(time.Millisecond)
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
		go readCall(c, newLane(s))
	}
}

// readCall reads the stream of one call until both sides have ended it. Its writer starts with the CALL
// (onLane): the other side opens many streams with one packet (PLANUNG QU6a).
func readCall(c *RPCConn, l *lane) {
	defer func() {
		c.mu.Lock()
		started := l.started
		c.mu.Unlock()
		if !started {
			endStreamCipher(l.stream.send)
			FinishQUIC(l.stream)
		}
		endLane(l)
	}()
	defer endStreamCipher(l.stream.recv)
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
		waitForPeer(c, func() bool { return c.buffered > c.cfg.MaxBufferedBytes && heldBy(c, l) > 0 })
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
		if l.started {
			return false
		}
		l.started, l.id = true, f.ID
		go writeLoop(c, l)
		return true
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
	hook := goneAway(c)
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
