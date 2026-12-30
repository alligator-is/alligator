package alligator

// Own calls (SPEC 6, 7.2): NOTIFY, opening and cancelling calls, Invoke, $manifest and
// $describe. Part of rpc.go.

import (
	"context"
	"errors"
)

// notSent says why a CALL or NOTIFY cannot go out on a closed connection: 421 if it ended with
// $goaway, since it surely did not run and may go elsewhere (VM11). Not with c.mu held.
func notSent(c *RPCConn) error {
	if GoingAway(c) {
		return NewCallError(CodeGoingAway, "connection going away")
	}
	return NewCallError(CodeConnectionLost, "")
}

// waitLive waits until the responder may send (B7), encodes the frame and checks its size.
func waitLive(ctx context.Context, c *RPCConn, f Frame) ([]byte, error) {
	select {
	case <-c.live:
	case <-c.done:
		return nil, notSent(c)
	case <-ctx.Done():
		return nil, ctx.Err()
	}
	b, err := EncodeFrames(f)
	if err != nil || len(b) > MaxPlaintext {
		return nil, ErrValue
	}
	return b, nil
}

// notifyID sends a NOTIFY to a method with kind 4: no response, no ID (SPEC 6).
// The sender does not learn whether it arrives. For applications: Notify in api.go.
func notifyID(ctx context.Context, c *RPCConn, method uint64, args []any) error {
	if args == nil {
		args = []any{}
	}
	f := Frame{Type: FrameNotify, Method: method, Args: args}
	b, err := waitLive(ctx, c, f)
	if err != nil {
		return err
	}
	if peerTakesFast(c, method) {
		if GoingAway(c) {
			return NewCallError(CodeGoingAway, "connection going away")
		}
		return notifyFast(c, f, b)
	}
	// not more than the peer takes (6.5)
	for wait := noRoom(c, c.lane); wait != nil; wait = noRoom(c, c.lane) {
		select {
		case <-wait:
		case <-ctx.Done():
			return ctx.Err()
		}
	}
	if GoingAway(c) {
		return NewCallError(CodeGoingAway, "connection going away")
	}
	sendEncoded(c, c.lane, f, b, false)
	return nil
}

// openCall assigns an ID and sends CALL. The responder first waits until the
// send block is lifted (B7); at most MaxOutbound own calls are open (6.5).
func openCall(ctx context.Context, c *RPCConn, method uint64, kind uint8, args []any) (*callEntry, error) {
	return openCallWith(ctx, c, method, kind, args, true, false)
}

// openCallWith: slot = false only for $ping; quiet for a hold (no $ping for it, VM10).
func openCallWith(ctx context.Context, c *RPCConn, method uint64, kind uint8, args []any, slot, quiet bool) (*callEntry, error) {
	if args == nil {
		args = []any{}
	}
	// with the largest ID, as the own one is only known once there is a slot
	call := Frame{Type: FrameCall, ID: MaxFrameUint, Method: method, Args: args}
	b, err := waitLive(ctx, c, call)
	if err != nil {
		return nil, err
	}
	if slot {
		select {
		case c.slots <- struct{}{}:
		case <-c.done:
			return nil, notSent(c)
		case <-ctx.Done():
			return nil, ctx.Err()
		}
	}
	l, err := laneForCall(ctx, c)
	if err != nil {
		if slot {
			<-c.slots
		}
		return nil, err
	}
	c.opening.RLock()
	defer c.opening.RUnlock()
	c.mu.Lock()
	select {
	case <-c.done:
		if slot {
			<-c.slots
		}
		c.mu.Unlock()
		dropLane(l)
		return nil, notSent(c)
	default:
	}
	if slot && (c.goawaySent || c.goawayRecv || c.endingSoon) { // not sent (VM11); the $ping still goes
		<-c.slots
		c.mu.Unlock()
		dropLane(l)
		return nil, NewCallError(CodeGoingAway, "connection going away")
	}
	id := uint64(0)
	if c.SC.Initiator {
		id = 1
	}
	for c.out[id] != nil {
		id += 2 // prefer the smallest free ID (SPEC 6.1)
	}
	e := &callEntry{id: id, lane: l, st: NewCallState(false, kind, id), changed: make(chan struct{}), noSlot: !slot, quiet: quiet, method: method}
	c.out[id] = e
	if l.stream != nil {
		c.fast.calls[l.stream.ID] = e
	}
	if ownLanes(c) {
		l.id, l.started, l.call = id, true, e
		if slot {
			c.called++
		}
		go readCall(c, l)
	}
	first := c.SC.Initiator && ownLanes(c) && !c.greeted
	c.greeted = true
	c.mu.Unlock()
	if first { // the other side takes streams only after a message on the first one (5.6)
		send(c, c.lane, Frame{Type: FramePad})
	}
	call.ID = id
	sendEncoded(c, l, call, callWithID(b, id), false)
	if kind&KindOutput != 0 {
		c.mu.Lock()
		e.asked = true
		widen(c, e)
		c.mu.Unlock()
	}
	return e, nil
}

// cancelEntry cancels an own call (ERROR 499); the ID stays taken until the
// other side sends DONE or ERROR (SPEC 6.1).
func cancelEntry(c *RPCConn, e *callEntry) {
	c.mu.Lock()
	r := stepEntry(c, e, CallEvent{Type: EvCancel})
	c.mu.Unlock()
	sendAll(c, e.lane, r.Send)
}

// Invoke calls a method with kind 0 by its ID. On cancellation via ctx,
// ERROR 499 is sent.
func Invoke(ctx context.Context, c *RPCConn, method uint64, args []any) (any, error) {
	e, err := openCall(ctx, c, method, KindCall, args)
	if err != nil {
		return nil, err
	}
	return resultOf(ctx, c, e)
}

// resultOf waits for the result of an own call; ctx ends cancels it (ERROR 499).
func resultOf(ctx context.Context, c *RPCConn, e *callEntry) (any, error) {
	for {
		c.mu.Lock()
		if e.final != nil {
			r := *e.final
			c.mu.Unlock()
			return r.value, r.err
		}
		if !CallActive(e.st) { // cancelled, e.g. after ITEM without output bit
			c.mu.Unlock()
			return nil, NewCallError(CodeBadRequest, "")
		}
		wait := e.changed
		c.mu.Unlock()
		select {
		case <-wait:
		case <-ctx.Done():
			cancelEntry(c, e)
			c.mu.Lock()
			r := e.final // answer arrived at the same time
			c.mu.Unlock()
			if r != nil {
				return r.value, r.err
			}
			return nil, ctx.Err()
		}
	}
}

// RemoteManifest returns the manifest of the other side, once per connection: from the cache of the
// node or via $manifest, checked against the manifest-hash from the HELLO (SPEC 7).
func RemoteManifest(ctx context.Context, c *RPCConn) ([]Method, error) {
	c.mu.Lock()
	ms, ok := c.manifest, c.hasManifest
	c.mu.Unlock()
	if ok {
		return ms, nil
	}
	hash := c.SC.RemoteHello.ManifestHash
	keep := func(known bool) {
		c.mu.Lock()
		c.manifest, c.hasManifest, c.known = ms, true, known
		c.mu.Unlock()
	}
	if c.cfg.Cache != nil {
		if ms, ok = CacheGet(c.cfg.Cache, c.Peer, hash); ok {
			keep(true)
			return ms, nil
		}
	}
	res, err := Invoke(ctx, c, MethodManifest, nil)
	if err != nil {
		return nil, err
	}
	if ms, err = VerifyManifest(res, hash); err != nil {
		CloseRPC(c) // wrong manifest: the other side misbehaves
		return nil, err
	}
	if c.cfg.Cache != nil {
		CachePut(c.cfg.Cache, c.Peer, hash, ms)
	}
	keep(false)
	return ms, nil
}

// InvokeName calls a method by its name (loading the manifest if needed).
func InvokeName(ctx context.Context, c *RPCConn, name string, args []any) (any, error) {
	ms, err := RemoteManifest(ctx, c)
	if err != nil {
		return nil, err
	}
	m, ok := FindMethod(ms, name)
	if !ok {
		return nil, NewCallError(CodeNotFound, name)
	}
	if m.Kind != KindCall {
		return nil, NewCallError(CodeBadRequest, "method is not a simple call")
	}
	return Invoke(ctx, c, m.ID, args)
}

// Describe calls $describe of the other side: every description in its standard text.
func Describe(ctx context.Context, c *RPCConn) (any, error) {
	return Invoke(ctx, c, MethodDescribe, nil)
}

// DescribeIn is like Describe, with the texts in lang (e.g. de or de-CH) where the other side has
// them. Only for people who look at the methods: the language says something about them (SPEC
// 13.2). "en" and "" ask without a language, which gives the same texts. An older node
// refuses a language with 400: then the standard texts.
func DescribeIn(ctx context.Context, c *RPCConn, lang string) (any, error) {
	if lang == "" || lowerLang(lang) == standardLang {
		return Describe(ctx, c)
	}
	v, err := Invoke(ctx, c, MethodDescribe, []any{lang})
	var ce *CallError
	if errors.As(err, &ce) && ce.Code == CodeBadRequest {
		return Describe(ctx, c)
	}
	return v, err
}

// remoteDescription is the description of one method of the other side, from $describe
// once per connection (the other service does not change while it is connected; after an
// error it asks again next time). nil without one.
func remoteDescription(ctx context.Context, c *RPCConn, name string) (any, error) {
	c.mu.Lock()
	all := c.described
	c.mu.Unlock()
	if all == nil {
		var err error
		if all, err = Describe(ctx, c); err != nil {
			return nil, err
		}
		c.mu.Lock()
		c.described = all
		c.mu.Unlock()
	}
	d, _ := schemaGet(all, name)
	return d, nil
}
