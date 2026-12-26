package alligator

import "slices"

// Calls that wait until their peer is admitted and its tokens are loaded (SPEC 8.7, 8.10).
// What arrives for them meanwhile is kept and handled right after the call: a caller may send
// the first items of its stream at once (6.3) and does not know that the call is waiting.

// waitingCall is a waiting call with what arrived for it; held counts in the byte budget of
// the connection (6.5).
type waitingCall struct {
	lane   *lane
	call   Frame
	frames []Frame
	held   int
}

// frameBytes is what a kept frame counts besides its values, so that many small ones do not
// pass for free.
const frameBytes = 128

// holdCall lets a call wait (c.mu is locked). false: its arguments no longer fit into the byte budget
// (6.5), and it is to be refused. Reading no further, as for items, would also keep away the tokens the
// call is waiting for.
func holdCall(c *RPCConn, l *lane, f Frame) bool {
	held := frameBytes + ValueSize(f.Args)
	if c.buffered+held > c.cfg.MaxBufferedBytes {
		return false
	}
	c.pending = append(c.pending, &waitingCall{lane: l, call: f, held: held})
	c.buffered += held
	return true
}

// findWaiting gives the waiting call with this ID (c.mu is locked), nil if there is none.
func findWaiting(c *RPCConn, id uint64) *waitingCall {
	for _, w := range c.pending {
		if w.call.ID == id {
			return w
		}
	}
	return nil
}

// holdFrame keeps a frame of the caller for a waiting call (c.mu is locked) and returns what to
// send after unlocking.
func holdFrame(c *RPCConn, w *waitingCall, f Frame) []Frame {
	n := frameBytes
	if f.Type == FrameItem || f.Type == FrameDone {
		n += ValueSize(f.Value)
	}
	if f.Type == FrameError || c.buffered+n > c.cfg.MaxBufferedBytes {
		// cancelled by the caller, or too much for the byte budget: it never runs, the answer
		// frees the ID (6.2)
		code := uint64(CodeTooMany)
		if f.Type == FrameError {
			code = CodeCanceled
		}
		dropWaiting(c, w)
		c.unsent++
		return []Frame{{Type: FrameError, ID: f.ID, Code: code}}
	}
	w.frames = append(w.frames, f)
	w.held += n
	c.buffered += n
	return nil
}

// waitingOn gives the waiting call of a lane that belongs to a single one (c.mu is locked).
func waitingOn(c *RPCConn, l *lane) *waitingCall {
	for _, w := range c.pending {
		if w.lane == l {
			return w
		}
	}
	return nil
}

// takeWaiting takes all calls off the waiting ones and frees their bytes (c.mu is locked). They need
// refuseWaiting after unlocking.
func takeWaiting(c *RPCConn) []*waitingCall {
	taken := c.pending
	for _, w := range taken {
		dropWaiting(c, w)
	}
	c.unsent += len(taken)
	return taken
}

// refuseWaiting answers calls that never ran with an ERROR each.
func refuseWaiting(c *RPCConn, taken []*waitingCall, code uint64) {
	for _, w := range taken {
		sendAll(c, w.lane, []Frame{{Type: FrameError, ID: w.call.ID, Code: code}})
	}
}

// dropWaiting takes a call off the waiting ones and frees its bytes in the budget (c.mu is
// locked).
func dropWaiting(c *RPCConn, w *waitingCall) {
	c.pending = slices.DeleteFunc(slices.Clone(c.pending), func(x *waitingCall) bool { return x == w })
	c.buffered -= w.held
	w.held = 0
	c.bufFree.Broadcast()
}
