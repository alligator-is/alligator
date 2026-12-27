package alligator

// Clean close with $goaway (PLANUNG VM11–VM13, step 4f.1): the sender starts no new calls
// and answers every CALL that arrives after its $goaway with ERROR 421 (not run, may go
// elsewhere). The receiver starts no new calls either; both close gracefully (6.6) as soon
// as nothing is open. A peer that does not know $goaway discards the NOTIFY (6.2).

import (
	"time"
)

// Reasons of $goaway; unknown ones count like GoawayEnd.
const (
	GoawayEnd       = 0 // the node or the connection ends
	GoawayIdle      = 1 // idle timeout (9.2)
	GoawayDuplicate = 2 // the other connection is preferred (5.2)
	GoawayLimit     = 3 // a limit forces the close
	GoawayDirect    = 4 // switch from a relay to a direct connection
)

// SendGoaway sends $goaway once (NOTIFY to ID 2^20). From now on CALLs of the other side get
// 421, also those that wait for the admission, and no new own calls start. The responder sends it only once the initiator is live (B7).
func SendGoaway(c *RPCConn, reason uint64) {
	c.mu.Lock()
	if c.goawaySent || Closed(c) {
		c.mu.Unlock()
		return
	}
	c.goawaySent, c.sentReason = true, reason
	hook := goneAway(c)
	waiting := takeWaiting(c)
	c.mu.Unlock()
	hook()
	refuseWaiting(c, waiting, CodeGoingAway) // did not run: may go elsewhere (VM11)
	say := func() {
		c.opening.Lock() // CALLs that began before are queued now
		defer c.opening.Unlock()
		args := []any{reason}
		if ownLanes(c) { // it may overtake a CALL on another stream (5.6)
			c.mu.Lock()
			args = append(args, c.called)
			c.mu.Unlock()
		}
		send(c, c.lane, Frame{Type: FrameNotify, Method: MethodGoaway, Args: args})
	}
	if MayInitiate(c.SC) {
		say()
		return
	}
	go func() {
		select {
		case <-c.live:
			say()
		case <-c.done:
		}
	}()
}

// GoawayRPC ends a connection cleanly (VM11, VM12): $goaway, running calls finish; once
// nothing is open and the other side has sent its $goaway too, or nothing came or went for
// grace (a peer without $goaway), the graceful close. maxWait > 0 closes after that time at
// the latest. Returns at once; RPCDone tells the end. grace <= 0: DefaultDrainGrace.
func GoawayRPC(c *RPCConn, reason uint64, grace, maxWait time.Duration) {
	SendGoaway(c, reason)
	startClosing(c, grace, maxWait)
}

// GoingAway says whether one side has sent $goaway or nothing new comes over QUIC (endSoon): then
// no new own calls.
func GoingAway(c *RPCConn) bool {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.goawaySent || c.goawayRecv || c.endingSoon
}

// goawayReason is the reason of the other side's $goaway, else of the own one, if any.
func goawayReason(c *RPCConn) (uint64, bool) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.goawayRecv {
		return c.recvReason, true
	}
	return c.sentReason, c.goawaySent
}

// GoawayReceived returns the reason of the other side's $goaway, if it came.
func GoawayReceived(c *RPCConn) (uint64, bool) {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.recvReason, c.goawayRecv
}

// goawayArg reads a number from the arguments of $goaway; 0 without one.
func goawayArg(args []any, i int) uint64 {
	if i < len(args) {
		switch n := args[i].(type) {
		case uint64:
			return n
		case int64:
			return uint64(max(n, 0))
		}
	}
	return 0
}

// onGoaway: the other side goes away; close once nothing is open.
func onGoaway(c *RPCConn, args []any) {
	reason := goawayArg(args, 0)
	c.mu.Lock()
	if c.goawayRecv {
		c.mu.Unlock()
		return
	}
	c.goawayRecv, c.recvReason = true, reason
	if ownLanes(c) {
		c.announced = goawayArg(args, 1)
	}
	hook := goneAway(c)
	c.mu.Unlock()
	hook()
	refuseHopeless(c)
	startClosing(c, 0, 0)
}

// refuseHopeless: the other side has said $goaway and nothing runs anymore that could admit it
// (8.10), so its waiting calls get 421 now. Otherwise they would keep the connection open until the
// admission deadline.
func refuseHopeless(c *RPCConn) {
	c.mu.Lock()
	var waiting []*waitingCall
	if c.goawayRecv && !c.admitted && c.admitting == 0 {
		waiting = takeWaiting(c)
	}
	c.mu.Unlock()
	refuseWaiting(c, waiting, CodeGoingAway)
}

// goneAway: $goaway of either side, or the end of a connection over QUIC (endSoon); c.mu is locked.
// Several of them can come, in any order; the first one counts. The connection is draining at once, so
// whoever wakes on RPCAway no longer gets it as the preferred one (5.2). Returns what to call without
// c.mu: onGoingAway for the first one, otherwise nothing to do.
func goneAway(c *RPCConn) func() {
	select {
	case <-c.away:
		return func() {}
	default:
	}
	c.drain = true
	close(c.away)
	if f := c.onGoingAway; f != nil {
		return f
	}
	return func() {}
}

// nothingOpen: no call is open and everything has gone out; c.mu is locked.
func nothingOpen(c *RPCConn) bool {
	return openCalls(c)+c.unsent+unwritten(c) == 0
}

// allArrived: the other side has said $goaway, and all its calls are here; c.mu is locked. Only over
// QUIC can one still be on its way.
func allArrived(c *RPCConn) bool { return c.goawayRecv && c.arrived >= c.announced }

// quietToClose: nothing open and (nothing more comes from the other side or nothing came or
// went for grace); c.mu is locked.
func quietToClose(c *RPCConn, grace time.Duration) bool {
	return nothingOpen(c) && (allArrived(c) || time.Since(c.last) >= grace)
}

// startClosing watches a connection that goes away and closes it gracefully as soon as
// nothing is open (see GoawayRPC). A watch with maxWait is added to one without.
func startClosing(c *RPCConn, grace, maxWait time.Duration) {
	if grace <= 0 {
		grace = DefaultDrainGrace
	}
	c.mu.Lock()
	if Closed(c) {
		c.mu.Unlock()
		return
	}
	if c.watching && maxWait <= 0 {
		// already watched: after $goaway on both sides with nothing open, at once
		now := c.goawaySent && allArrived(c) && nothingOpen(c)
		c.mu.Unlock()
		if now {
			go CloseRPCGracefully(c, DefaultDrainGrace)
		}
		return
	}
	c.drain, c.watching = true, true
	start := time.Now()
	c.last = start
	now := quietToClose(c, grace)
	c.mu.Unlock()
	if now { // both sides said $goaway and nothing is open: at once
		go CloseRPCGracefully(c, DefaultDrainGrace)
		return
	}
	step := grace / 4
	if maxWait > 0 {
		step = min(step, maxWait/4)
	}
	go func() {
		tick := time.NewTicker(max(step, 5*time.Millisecond))
		defer tick.Stop()
		for {
			select {
			case <-c.done:
				return
			case <-tick.C:
				c.mu.Lock()
				quiet := quietToClose(c, grace)
				c.mu.Unlock()
				if quiet || (maxWait > 0 && time.Since(start) >= maxWait) {
					CloseRPCGracefully(c, DefaultDrainGrace)
					return
				}
			}
		}
	}()
}

// ValueSize is roughly what a value takes in memory, for the byte budget (SPEC 6.5). Not as
// encoded: an empty map is one byte on the wire and 64 here.
func ValueSize(v any) int {
	switch x := v.(type) {
	case []byte:
		return len(x) + 48
	case string:
		return len(x) + 32
	case []any:
		n := 40
		for _, y := range x {
			n += ValueSize(y)
		}
		return n
	case map[any]any:
		n := mapSize(len(x))
		for k, y := range x {
			n += ValueSize(k) + ValueSize(y)
		}
		return n
	case map[string]any:
		n := mapSize(len(x))
		for k, y := range x {
			n += len(k) + 32 + ValueSize(y)
		}
		return n
	default:
		return 24
	}
}

// mapSize is what a map takes besides its entries: the first one brings a whole group of slots.
func mapSize(entries int) int {
	if entries == 0 {
		return 64
	}
	return 320
}

// releaseBytes frees bytes of a call in the budget (c.mu is locked) and wakes
// whoever reads from the socket.
func releaseBytes(c *RPCConn, e *callEntry, n int) {
	d := min(n, e.held)
	if d <= 0 {
		return
	}
	e.held -= d
	c.buffered -= d
	c.bufFree.Broadcast()
}

// BufferedBytes counts the bytes of ITEMs not picked up on the connection (SPEC 6.5).
func BufferedBytes(c *RPCConn) int {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.buffered
}

// DefaultDrainGrace is the waiting time before a draining connection without open
// calls closes (SPEC 5.2).
const DefaultDrainGrace = 2 * time.Second

// LoadCalls counts the open incoming calls of the application, for open in node.load.* (12.5,
// PLANUNG BA7): without protocol methods, admin.… and node.…, without own calls and notify
// handlers.
func LoadCalls(c *RPCConn) int {
	c.mu.Lock()
	defer c.mu.Unlock()
	n := 0
	for _, e := range c.in {
		if e.load {
			n++
		}
	}
	return n
}

// appCalls counts what the ending node waits for (6.6): the open incoming calls of the
// application and the running NOTIFY handlers.
func appCalls(c *RPCConn) int {
	c.mu.Lock()
	notes := c.notes
	c.mu.Unlock()
	return LoadCalls(c) + notes
}

// OpenCalls counts open calls in both directions, NOTIFY handlers and calls that wait for the
// admission (8.10) included.
func OpenCalls(c *RPCConn) int {
	c.mu.Lock()
	defer c.mu.Unlock()
	return openCalls(c)
}

// openCalls is OpenCalls while c.mu is locked.
func openCalls(c *RPCConn) int {
	return len(c.in) + len(c.out) + c.notes + len(c.pending)
}

// Draining says whether the connection is being drained.
func Draining(c *RPCConn) bool {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.drain
}

// OpenOutgoing: own calls on the connection that are still open (for the choice of a provider, 12.5).
func OpenOutgoing(c *RPCConn) int {
	c.mu.Lock()
	defer c.mu.Unlock()
	return len(c.out)
}

// DrainRPC drains a connection (SPEC 5.2): it stays open until no calls are
// open anymore and nothing came or went for grace; then it closes. The waiting time catches
// calls the counterpart still sends before it has switched over itself.
// grace <= 0: DefaultDrainGrace.
func DrainRPC(c *RPCConn, grace time.Duration) {
	if grace <= 0 {
		grace = DefaultDrainGrace
	}
	c.mu.Lock()
	if c.drain || Closed(c) {
		c.mu.Unlock()
		return
	}
	c.mu.Unlock()
	GoawayRPC(c, GoawayDuplicate, grace, 0)
}
