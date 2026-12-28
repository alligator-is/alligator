package alligator

// Incoming frames and calls (SPEC 6): read loop, CALL, handlers, NOTIFY. Part of rpc.go.

import (
	"context"
	"errors"
	"fmt"
	"io"
	"iter"
	"sync"
	"time"
	"unicode/utf8"
)

func readLoop(c *RPCConn) {
	defer endReceiving(c.SC)
	for {
		msg, err := Recv(c.SC)
		if err == io.EOF && ownLanes(c) {
			endSoon(c) // answers may still be on their way on the other streams
			return
		}
		if err != nil {
			// Only protocol errors go into the audit log: length 0 or decryption.
			if errors.Is(err, ErrConnection) {
				breakOff(c, "transport")
			}
			shutdown(c)
			return
		}
		if !receive(c, c.lane, msg) {
			return
		}
		// Byte budget (SPEC 6.5): do not read further until the application has picked up. Over QUIC
		// every call does this for itself (readCall).
		c.mu.Lock()
		waitForPeer(c, func() bool { return !ownLanes(c) && c.buffered > c.cfg.MaxBufferedBytes })
		c.mu.Unlock()
		if isClosed(c) {
			return
		}
	}
}

// waitForPeer reads no further (SPEC 6.5) while the application has to pick up (held) or the peer to take
// what waits for it; c.mu is locked.
func waitForPeer(c *RPCConn, held func() bool) {
	for !isClosed(c) {
		full := WaitingBytes(c) > MaxWaiting
		if !full && !held() {
			break
		}
		// over QUIC the budget holds up only the stream of a call, and the answer to a $ping has its own
		if full || !ownLanes(c) {
			c.paused = true
		}
		c.bufFree.Wait()
	}
	if c.paused && WaitingBytes(c) <= MaxWaiting {
		c.paused, c.lastPause, c.lastRecv = false, time.Now(), time.Now()
	}
}

func markReceived(c *RPCConn) {
	c.mu.Lock()
	c.last = time.Now()
	c.lastRecv = c.last
	c.mu.Unlock()
}

// receive handles a message that came on a lane; false: the connection has ended with an error.
func receive(c *RPCConn, l *lane, msg []byte) bool {
	c.lonce.Do(func() { close(c.live) }) // lift the send block (B7)
	c.SC.live.Store(true)
	frames, err := DecodeFrames(msg)
	markReceived(c)
	ok := err == nil
	for i := 0; ok && i < len(frames); i++ {
		ok = onLane(c, l, frames[i]) && handleFrame(c, l, frames[i])
	}
	if !ok {
		breakOff(c, "protocol")
	}
	return ok
}

// breakOff ends the connection after an error of the other side, at once and without a further
// message (SPEC 5.1).
func breakOff(c *RPCConn, why string) {
	auditConn(c, "conn", why)
	if ownLanes(c) {
		CloseQUIC(c.SC.Streams)
	}
	shutdown(c)
}

// handleFrame processes a frame; false = connection error.
func handleFrame(c *RPCConn, l *lane, f Frame) bool {
	switch f.Type {
	case FrameCall:
		c.mu.Lock()
		if f.Method != MethodPing {
			c.arrived++
		}
		return handleCall(c, l, f, nil)
	case FrameItem, FrameDone, FrameError, FrameCredit:
	case FrameNotify:
		handleNotify(c, f)
		return true
	default:
		return true // PAD: ignore
	}
	c.mu.Lock()
	var e *callEntry
	if ownID(c, f.ID) {
		e = c.out[f.ID] // answer to an own call
		c.answered = c.answered || f.Type == FrameDone || f.Type == FrameError
	} else if w := findWaiting(c, f.ID); w != nil && w.lane == l {
		answer := holdFrame(c, w, f)
		c.mu.Unlock()
		sendAll(c, l, answer)
		return true
	} else {
		e = c.in[f.ID] // frame of the caller for an incoming call
	}
	var answer []Frame
	if e != nil && e.lane == l { // unknown or finished ID: ignore (SPEC 6.2)
		answer = applyFrame(c, e, f)
	}
	c.mu.Unlock()
	sendAll(c, l, answer)
	return true
}

// applyFrame applies ITEM, DONE, ERROR or CREDIT to a call (c.mu is locked) and returns what
// to send after unlocking.
func applyFrame(c *RPCConn, e *callEntry, f Frame) []Frame {
	if f.Type == FrameItem && e.viaDatagram {
		return nil // older than what came in a datagram (5.7)
	}
	var ev CallEvent
	switch f.Type {
	case FrameItem:
		ev = CallEvent{Type: EvRecvItem, Value: f.Value}
	case FrameDone:
		ev = CallEvent{Type: EvRecvDone, Value: f.Value}
	case FrameError:
		ev = CallEvent{Type: EvRecvError, N: f.Code}
	default:
		ev = CallEvent{Type: EvRecvCredit, N: f.N}
	}
	if f.Type == FrameItem {
		if answer, bad := refuseInput(c, e, f); bad {
			return answer
		}
	}
	r := stepEntry(c, e, ev)
	if f.Type == FrameError && r.App.Type == AppError && f.HasMessage {
		e.final.err = NewCallError(r.App.Code, f.Message)
	}
	return r.Send
}

// refuseInput checks an item of the input stream against input from $describe (7.2): the first violation
// ends the call with 400, the handler is cancelled. c.mu is locked.
func refuseInput(c *RPCConn, e *callEntry, f Frame) ([]Frame, bool) {
	if e.input == nil || !CallActive(e.st) {
		return nil, false
	}
	bad := CheckSchema(e.input, f.Value)
	if bad == nil {
		return nil, false
	}
	r := stepEntry(c, e, CallEvent{Type: EvFail, N: CodeBadRequest})
	e.cancel()
	for i := range r.Send {
		if r.Send[i].Type == FrameError {
			r.Send[i].Message, r.Send[i].HasMessage = SchemaPathText("input", bad.Path)+": "+bad.Reason, true
		}
	}
	return r.Send, true
}

// describeAnswer: $describe (7.2), one text at each place, in the language the caller names.
func describeAnswer(c *RPCConn, args []any) (any, error) {
	lang, ok := DescribeLang(args)
	if !ok {
		return nil, NewCallError(CodeBadRequest, "")
	}
	return DescriptionsIn(c.svc.describe, lang), nil
}

// handleCall starts an incoming call or refuses it; c.mu is locked, it unlocks it. held is
// what arrived for a call that had to wait: it follows before anything new for this call.
func handleCall(c *RPCConn, l *lane, f Frame, held []Frame) bool {
	if isClosed(c) {
		c.mu.Unlock()
		return true // nobody would cancel the handler any more
	}
	if ownID(c, f.ID) {
		c.mu.Unlock()
		return false // wrong parity (SPEC 5.1)
	}
	if _, active := c.in[f.ID]; active || findWaiting(c, f.ID) != nil {
		c.mu.Unlock()
		return false // ID still active (SPEC 5.1)
	}
	if c.goawaySent {
		c.mu.Unlock()
		sendError(c, l, f.ID, CodeGoingAway) // not run: may go elsewhere (VM11)
		return true
	}
	if len(c.in)+c.notes+len(c.pending) >= c.cfg.MaxInbound {
		c.mu.Unlock()
		sendError(c, l, f.ID, CodeTooMany)
		return true
	}
	// Closed mode (8.10): until admission only $present, and $token for a peer that may see the token;
	// in both modes CALLs wait until the tokens from the HELLO are loaded (8.7).
	// $invite too, it brings the token (EL9)
	tokenMethod := f.Method == MethodToken || f.Method == MethodPresent || f.Method == MethodInvite
	withArgs := tokenMethod || f.Method == MethodRevocations || f.Method == MethodLookup || f.Method == MethodDescribe
	// $ping is always answered, also before admission, without rights (SPEC 4, LB2)
	// a relay with guests answers them without admission, once their tokens are loaded (RF2)
	guest := guestFrom(c, f.Method)
	lapseAdmission(c)
	open := c.admitted || runsUnadmitted(c, f.Method)
	early := f.Method == MethodPing || c.lapsed && f.Method == MethodRevocations || tokenMethod && (f.Method != MethodToken || mayFetch(c, f.Args))
	if c.refused && !open && !early {
		c.mu.Unlock()
		sendError(c, l, f.ID, CodeForbidden)
		return true
	}
	if (!open || c.helloLoad) && !early {
		fits := holdCall(c, l, f)
		c.mu.Unlock()
		if !fits {
			sendError(c, l, f.ID, CodeTooMany)
			return true
		}
		refuseHopeless(c)
		return true
	}
	var m ServiceMethod
	switch {
	case f.Method == MethodManifest:
		m = ServiceMethod{Name: "$manifest", Handler: func(context.Context, Request) (any, error) { return c.svc.ManifestBytes, nil }}
	case f.Method == MethodDescribe:
		m = ServiceMethod{Name: "$describe", Handler: func(_ context.Context, r Request) (any, error) { return describeAnswer(c, r.Args) }}
	case f.Method == MethodToken:
		m = ServiceMethod{Name: "$token", Handler: func(_ context.Context, r Request) (any, error) { return tokenAnswer(c, r.Args) }}
	case f.Method == MethodRevocations && c.cfg.Revocations != nil:
		m = ServiceMethod{Name: "$revocations", Kind: KindOutput, Stream: func(ctx context.Context, r Request, _ iter.Seq2[any, error], out func(any) error) (any, error) {
			return revocationsAnswer(ctx, c, r.Args, out)
		}}
	case f.Method == MethodLookup && c.cfg.Lookup != nil:
		m = ServiceMethod{Name: "$lookup", Handler: func(ctx context.Context, r Request) (any, error) { return lookupHandler(ctx, c, r.Args) }}
	case f.Method == MethodPresent:
		m = ServiceMethod{Name: "$present", Handler: func(ctx context.Context, r Request) (any, error) { return presentAnswer(ctx, c, r.Args) }}
	case f.Method == MethodInvite && c.cfg.Invite != nil && c.Peer != "" && inviteFrom(c) != "":
		m = ServiceMethod{Name: "$invite", Handler: func(ctx context.Context, r Request) (any, error) { return inviteAnswer(ctx, c, r.Args) }}
	case f.Method == MethodPing:
		m = ServiceMethod{Name: "$ping", Handler: func(context.Context, Request) (any, error) { return nil, nil }}
	default:
		m = c.svc.handlers[f.Method]
	}
	if m.Handler == nil && m.Stream == nil {
		c.mu.Unlock()
		sendError(c, l, f.ID, CodeNotFound)
		return true
	}
	if (f.Method < FirstAppMethodID && !withArgs && len(f.Args) != 0) || m.Kind == KindNotify {
		c.mu.Unlock()
		sendError(c, l, f.ID, CodeBadRequest) // CALL to kind 4: 400 (SPEC 6.2)
		return true
	}
	allowed, version := rightAllow, rightsVersion(c)
	if f.Method >= FirstAppMethodID {
		allowed = permitted(c, m, f.Args)
	}
	if allowed == rightAllow {
		guest = "" // with the right it is none
	} else if allowed == rightBusy {
		c.mu.Unlock()
		auditRefused(c, allowed, m.Name)
		send(c, l, Frame{Type: FrameError, ID: f.ID, Code: CodeTooMany, Message: busyText, HasMessage: true}) // SPEC 8.5: the check took too long
		return true
	} else if guest == "" {
		c.mu.Unlock()
		auditConn(c, "forbidden", m.Name)
		sendError(c, l, f.ID, CodeForbidden) // SPEC 8.5
		return true
	}
	// arguments against the schema from $describe (7.2, 9.3), only after authorization
	if schema, ok := m.Describe["args"]; ok {
		if e := CheckSchema(schema, f.Args); e != nil {
			c.mu.Unlock()
			send(c, l, Frame{Type: FrameError, ID: f.ID, Code: CodeBadRequest, Message: SchemaMessage(e), HasMessage: true})
			return true
		}
	}
	ctx, cancel := context.WithCancel(context.Background())
	e := &callEntry{id: f.ID, lane: l, callee: true, st: NewCallState(true, m.Kind, f.ID), changed: make(chan struct{}), cancel: cancel, input: m.Describe["input"], quiet: m.Quiet, load: CountsAsLoad(m.Name), fast: isFast(m)}
	if !c.cfg.SkipOutputCheck {
		e.item, e.result = m.Describe["item"], m.Describe["result"]
	}
	// Maximum duration (LB3): timeoutS of the method, otherwise the default of the node for
	// calls; streams may run long (watch, terminal). Blocked sending (LB4): only with
	// timeoutS of the method, since a reader may pause (video, download).
	limit, own := timeoutOf(m)
	if own && limit > 0 {
		e.sendTimeout = limit
	}
	if !own {
		limit = c.cfg.HandlerTimeout
	}
	if limit > 0 && (own || m.Stream == nil) {
		// c.mu is still locked, so it cannot end the call before it is there
		t := time.AfterFunc(limit, func() { failEntry(c, e, CodeTimeout) })
		e.cancel = func() { t.Stop(); cancel() }
	}
	if allowed == rightAllow {
		watchRight(c, e, m, f.Args, version)
	}
	c.in[f.ID], l.call = e, e
	if l.stream != nil {
		c.fast.calls[l.stream.ID] = e
	}
	var answer []Frame
	for _, x := range held {
		answer = append(answer, applyFrame(c, e, x)...)
	}
	c.mu.Unlock()
	auditCall(c, m.Name)
	if e.fast && m.Kind&KindInput != 0 {
		tellFast(c)
	}
	sendAll(c, l, answer)
	go runHandler(c, e, ctx, m, Request{Peer: c.Peer, Method: m.Name, Args: f.Args, Conn: c, guest: guest})
	return true
}

// timeoutOf: timeoutS from the description of a method (SPEC 4, 7.2); 0 = none (< 0 then).
func timeoutOf(m ServiceMethod) (time.Duration, bool) {
	n, ok := intValue(m.Describe["timeoutS"])
	if !ok {
		return 0, false
	}
	if n == 0 {
		return -1, true
	}
	return time.Duration(n) * time.Second, true
}

// failEntry ends an incoming call with an error (e.g. 504) and cancels the handler; what
// the handler still returns is discarded.
func failEntry(c *RPCConn, e *callEntry, code uint64) {
	c.mu.Lock()
	r := stepEntry(c, e, CallEvent{Type: EvFail, N: code})
	c.mu.Unlock()
	sendAll(c, e.lane, r.Send)
	e.cancel()
}

func runHandler(c *RPCConn, e *callEntry, ctx context.Context, m ServiceMethod, call Request) {
	var res any
	var err error
	func() {
		defer func() {
			if r := recover(); r != nil {
				err = fmt.Errorf("handler crashed: %v", r)
			}
		}()
		if m.Stream != nil {
			s := &Stream{c: c, e: e}
			in := func(func(any, error) bool) {} // kind 2: no input
			if m.Kind&KindInput != 0 {
				in = Items(ctx, s)
			}
			res, err = m.Stream(ctx, call, in, func(v any) error { return StreamSend(ctx, s, v) })
		} else {
			res, err = m.Handler(ctx, call)
		}
	}()
	defer e.cancel()
	c.mu.Lock()
	fault := e.outFault
	c.mu.Unlock()
	if fault != nil {
		err = fault // an item was wrong: the call ends with 500 (9.3)
	} else if err == nil && e.result != nil {
		if bad := CheckSchema(e.result, res); bad != nil {
			bad.Root = "result"
			err = bad
		}
	}
	if err == nil {
		b, encErr := EncodeFrames(Frame{Type: FrameDone, ID: e.id, Value: res, HasValue: true})
		if encErr == nil && len(b) <= MaxPlaintext {
			c.mu.Lock()
			r := stepEntry(c, e, CallEvent{Type: EvFinish, Value: res})
			c.mu.Unlock()
			for _, f := range r.Send { // the DONE encoded above; none after cancellation: discard result
				sendEncoded(c, e.lane, f, b, true)
			}
			return
		}
		err = errors.New("result not encodable")
	}
	code, msg := uint64(CodeInternal), "" // no details to the outside (9.3)
	var ce *CallError
	if errors.As(err, &ce) && SendableCode(ce.Code) {
		code, msg = ce.Code, ce.Message
	} else if ctx.Err() == nil {
		reportHandlerError(c, m.Name, err) // goes out only as 500
	}
	c.mu.Lock()
	r := stepEntry(c, e, CallEvent{Type: EvFail, N: code})
	c.mu.Unlock()
	for i, f := range r.Send {
		if f.Type == FrameError && msg != "" {
			r.Send[i].Message, r.Send[i].HasMessage = msg, true
		}
	}
	sendAll(c, e.lane, r.Send)
}

// handleNotify starts the handler of a method with kind 4. Everything else is silently
// discarded: unknown method, kind ≠ 4, above the limit of open calls (SPEC 6.2, 6.5).
func handleNotify(c *RPCConn, f Frame) {
	if f.Method == MethodGoaway {
		onGoaway(c, f.Args) // protocol: always, also before admission
		return
	}
	if f.Method == MethodFast {
		onFast(c, f.Args)
		return
	}
	m, ok := c.svc.handlers[f.Method]
	if !ok || m.Kind != KindNotify {
		return
	}
	c.mu.Lock()
	lapseAdmission(c)
	if len(c.in)+c.notes >= c.cfg.MaxInbound || !c.admitted || c.goawaySent { // before admission or after the own $goaway: discard silently (8.10, VM11)
		c.mu.Unlock()
		return
	}
	// node.nat.* without a right also as NOTIFY (12.2, 12.4; finding in 4b.6)
	if !IsFreeMethod(m.Name) {
		if r := rightTo(c, m, f.Args); r != rightAllow { // discard silently, but log (8.5, 9.3)
			c.mu.Unlock()
			auditRefused(c, r, m.Name)
			return
		}
	}
	if schema, ok := m.Describe["args"]; ok && CheckSchema(schema, f.Args) != nil {
		c.mu.Unlock()
		return // wrong arguments: discard silently (6.2, 9.3)
	}
	c.notes++
	c.mu.Unlock()
	auditCall(c, m.Name)
	if isFast(m) {
		tellFast(c)
	}
	ctx, cancel := context.WithCancel(context.Background())
	limit, own := timeoutOf(m)
	if !own {
		limit = c.cfg.HandlerTimeout
	}
	// The slot is freed at the end of the handler or at the deadline, whichever comes first.
	var free sync.Once
	release := func() {
		free.Do(func() {
			c.mu.Lock()
			c.notes--
			c.mu.Unlock()
		})
	}
	if limit > 0 {
		t := time.AfterFunc(limit, func() {
			reportHandlerError(c, m.Name, NewCallError(CodeTimeout, "")) // too long (SPEC 4)
			cancel()
			release()
		})
		go func() { <-ctx.Done(); t.Stop() }()
	}
	go func() {
		go func() {
			select {
			case <-c.done:
				cancel() // end of connection cancels the handler
			case <-ctx.Done():
			}
		}()
		defer func() {
			if r := recover(); r != nil {
				reportHandlerError(c, m.Name, fmt.Errorf("handler crashed: %v", r))
			}
			cancel()
			release()
		}()
		if _, err := m.Handler(ctx, Request{Peer: c.Peer, Method: m.Name, Args: f.Args, Conn: c}); err != nil {
			reportHandlerError(c, m.Name, err) // never send (SPEC 6.2)
		}
	}()
}

// reportHandlerError calls OnHandlerError; a crash in the hook itself is swallowed.
func reportHandlerError(c *RPCConn, method string, err error) {
	if c.cfg.OnHandlerError == nil {
		return
	}
	defer func() { recover() }()
	c.cfg.OnHandlerError(method, err)
}

// truncateUTF8 shortens s to at most max bytes, at a character boundary (SPEC 6.4).
func truncateUTF8(s string, max int) string {
	if len(s) <= max {
		return s
	}
	end := max
	for end > 0 && !utf8.RuneStart(s[end]) {
		end--
	}
	return s[:end]
}
