package alligator

// The handover of a new appKey between nodes (SPEC 2.6, PLANUNG GS13): node.key.sync, whose renewals
// a node accepts, and who gets the keys from it. Same behaviour as js/src/key-share.ts and
// rust/src/key_share.rs.
//
//   - One call compares both sides: the caller names its renewals by their ID, the callee asks for
//     those it does not know and then sends those the caller did not name. Keys travel only next to
//     the renewal that names them, and so does on whose word it counts here.
//   - Each side decides for itself whether the other may have the keys, at this very moment.

import (
	"context"
	"errors"
	"io"
	"iter"
	"maps"
	"slices"
	"sync"
	"time"
)

const (
	// KeySync is the name of the method that compares the renewals of two nodes.
	KeySync = "node.key.sync"
	// KeySyncID is its fixed ID: a node with FeatureKeySync answers under it.
	KeySyncID = 94
	// KeySyncTimeout is the longest time for one comparison.
	KeySyncTimeout = 30 * time.Second
	// KeySyncPerMinute: calls per connection and minute; beyond that 429.
	KeySyncPerMinute = 10
	// KeyAgain: a comparison that failed is made again after this long, after 403 later: the peer may
	// show another token by then.
	KeyAgain = 10 * time.Minute
	// KeyRefused is the same after 403.
	KeyRefused = time.Hour
)

var keySyncDescribe = sm{
	"desc": "compares the renewals of the network key and hands over what is missing on either side (2.6)",
	"args": tupleS(sm{"t": "array", "items": sm{"t": "bytes", "min": uint64(16), "max": uint64(16)}, "max": uint64(MaxRenewals),
		"desc": "IDs of the caller's renewals"}),
	"result":   nullS,
	"timeoutS": uint64(KeySyncTimeout / time.Second),
}

// KeyShareOptions is what the handover needs from the node.
type KeyShareOptions struct {
	Trust *KeyTrust
	// Conns are the open connections.
	Conns func() []*RPCConn
	// Changed: the ring has something new: it is to be written, and whoever is excluded now has to go.
	Changed func()
}

type keySyncAsked struct {
	start time.Time
	n     int
}

// keySyncRun is a comparison that runs; again: another one follows it.
type keySyncRun struct{ again bool }

// KeyShare is the handover of a running node: its own comparisons per connection, and which to make
// again when. StopKeyShare ends it.
type KeyShare struct {
	Options KeyShareOptions

	ctx    context.Context
	cancel context.CancelFunc
	runs   sync.WaitGroup // the comparisons in the background

	mu      sync.Mutex // for everything below; never held while a peer is called
	stopped bool
	running map[*RPCConn]*keySyncRun
	later   map[*RPCConn]time.Time
	asked   map[*RPCConn]keySyncAsked
}

// NewKeyShare creates the handover; it ends with ctx.
func NewKeyShare(ctx context.Context, o KeyShareOptions) *KeyShare {
	ctx, cancel := context.WithCancel(ctx)
	return &KeyShare{Options: o, ctx: ctx, cancel: cancel, running: map[*RPCConn]*keySyncRun{}, later: map[*RPCConn]time.Time{}, asked: map[*RPCConn]keySyncAsked{}}
}

// StopKeyShare ends the comparisons and waits for them. Calling it more than once does nothing.
func StopKeyShare(s *KeyShare) {
	s.mu.Lock()
	s.stopped = true
	s.mu.Unlock()
	s.cancel()
	s.runs.Wait()
}

// RenewalFeatures are the bits of the own HELLO (4): this node knows the method, and whether it has
// renewals.
func RenewalFeatures(n *NodeSetup) uint64 {
	if len(NodeRing(n.Keys).Renewals) > 0 {
		return FeatureKeySync | FeatureRenewed
	}
	return FeatureKeySync
}

func saysFeature(c *RPCConn, feature uint64) bool { return c.SC.RemoteHello.Features&feature != 0 }

// ---- Handover ----

func shareRing(s *KeyShare) *KeyRing { return NodeRing(s.Options.Trust.Setup.Keys) }

// renewalItem is [renewal-entry, [* appKey], renewal-path]: a renewal, the keys it names, as far as this
// ring has them, and on whose word it counts here.
func renewalItem(r *KeyRing, x KnownRenewal) []any {
	keys := []any{}
	for _, k := range x.Renewal.Keys {
		if key, ok := RingKey(r, k.ID); ok {
			keys = append(keys, key)
		}
	}
	return []any{RenewalEntryValue(x.Entry), keys, renewalPathValue(x.By)}
}

func renewalIDs(known []KnownRenewal) []any {
	ids := make([]any, len(known))
	for i, x := range known {
		ids[i] = RenewalID(x.Entry.Note)
	}
	return ids
}

// idsFrom are IDs from the other side, each once; false if it is no such list.
func idsFrom(v any) ([][]byte, bool) {
	list, ok := v.([]any)
	if !ok || len(list) > MaxRenewals {
		return nil, false
	}
	ids := [][]byte{}
	for _, x := range list {
		id, ok := id16(x)
		if !ok {
			return nil, false
		}
		if !hasID(ids, id) {
			ids = append(ids, id)
		}
	}
	return ids, true
}

// takeInto takes over one item into ring; "invalid" also if it has not the right form.
func takeInto(ring *KeyRing, v any, nowMs uint64, trusted func(x Renewal, e RenewalEntry, path [][]byte) (RenewalTrust, bool)) string {
	a, _ := v.([]any)
	if len(a) != 3 {
		return "invalid"
	}
	e, ok := RenewalEntryFromValue(a[0])
	list, isList := a[1].([]any)
	path, isPath := RenewalPathFromValue(a[2])
	if !ok || !isList || !isPath || len(list) > MaxRenewalKeys {
		return "invalid"
	}
	keys := make([]string, len(list))
	for i, k := range list {
		if keys[i], ok = k.(string); !ok || keys[i] == "" || len(keys[i]) > maxAppKey {
			return "invalid"
		}
	}
	return TakeRenewal(ring, e, keys, nowMs, func(x Renewal, y RenewalEntry) (RenewalTrust, bool) { return trusted(x, y, path) })
}

// askLater: the next comparison over this connection by itself; the earlier one counts. Under s.mu.
func askLater(s *KeyShare, c *RPCConn, wait time.Duration) {
	at := time.Now().Add(wait)
	if old, ok := s.later[c]; !ok || at.Before(old) {
		s.later[c] = at
	}
}

// takeItem takes over one item; ok is false if it has not the right form or not a valid signature. What
// is refused only for now is asked for again: one of the clocks is wrong, or this node does not know the
// signer yet.
func takeItem(s *KeyShare, c *RPCConn, v any) (news, ok bool) {
	from, t := c.Peer, s.Options.Trust
	n := t.Setup
	r := ""
	n.mu.Lock()
	// one step: whoever is trusted by this ring is taken into it
	ChangeRing(n.Keys, func(ring *KeyRing) {
		r = takeInto(ring, v, keysNowMs(n.Keys), func(x Renewal, y RenewalEntry, path [][]byte) (RenewalTrust, bool) {
			return trustsRenewal(t, ring, from, x, y, path)
		})
	})
	n.mu.Unlock()
	if n.RPC.Audit != nil && r != "ok" && r != "known" {
		Audit(n.RPC.Audit, "token", []byte(from), "", "renewal "+r, time.Now())
	}
	if wait := map[string]time.Duration{"time": KeyAgain, "signer": KeyRefused}[r]; wait > 0 {
		s.mu.Lock()
		askLater(s, c, wait)
		s.mu.Unlock()
	}
	return r == "ok", r != "invalid"
}

// takeItems takes over at most limit items. After a wrong one nothing more: an honest node never sends
// it. What came before it is still good.
func takeItems(s *KeyShare, c *RPCConn, limit int, items iter.Seq2[any, error]) error {
	news, i := false, 0
	defer func() {
		if news {
			s.Options.Changed()
			ShareKeys(s, c)
		}
	}()
	for v, err := range items {
		if err != nil {
			return err
		}
		fresh, ok := false, false
		if i < limit {
			fresh, ok = takeItem(s, c, v)
		}
		if !ok {
			return NewCallError(CodeBadRequest, "not a renewal")
		}
		news = news || fresh
		i++
	}
	return nil
}

// keySyncLimited counts a call of this connection; true: too many in this minute.
func keySyncLimited(s *KeyShare, c *RPCConn, now time.Time) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	a, ok := s.asked[c]
	if !ok {
		maps.DeleteFunc(s.asked, func(x *RPCConn, _ keySyncAsked) bool { return Closed(x) })
	}
	if !ok || now.Sub(a.start) >= time.Minute {
		a = keySyncAsked{start: now}
	}
	a.n++
	s.asked[c] = a
	return a.n > KeySyncPerMinute
}

// KeySyncMethod is node.key.sync [[* renewal-id]] (ID 94, kind 3): without anything to hand over null
// at once. Otherwise the first item names the renewals the callee wants; the caller sends them as
// input, if the callee may have the keys, and ends it. Then the callee sends what the caller did not
// name, or 403 if it may not have it.
func KeySyncMethod(s *KeyShare, id uint64) ServiceMethod {
	return ServiceMethod{Name: KeySync, ID: id, Kind: KindDuplex, Dialed: true, Describe: keySyncDescribe,
		Stream: func(_ context.Context, q Request, in iter.Seq2[any, error], out func(any) error) (any, error) {
			if q.Peer == "" {
				return nil, NewCallError(CodeForbidden, "")
			}
			if keySyncLimited(s, q.Conn, time.Now()) {
				return nil, NewCallError(CodeTooMany, "")
			}
			var theirs [][]byte
			if len(q.Args) > 0 {
				theirs, _ = idsFrom(q.Args[0])
			}
			ring := shareRing(s)
			mine := map[string]bool{}
			for _, x := range ring.Renewals {
				mine[string(RenewalID(x.Entry.Note))] = true
			}
			want := []any{}
			for _, x := range theirs {
				if !mine[string(x)] {
					want = append(want, x)
				}
			}
			if len(want) == 0 && len(missingIn(OfferedRenewals(s.Options.Trust, ring), theirs)) == 0 {
				return nil, nil
			}
			// for a peer without a claim nothing is written, not even which renewals are missing here
			if len(want) == 0 && !MayHaveKeys(s.Options.Trust, q.Peer) {
				return nil, NewCallError(CodeForbidden, "")
			}
			if err := out(want); err != nil {
				return nil, err
			}
			if err := takeItems(s, q.Conn, len(want), in); err != nil {
				return nil, err
			}
			// What has just come may exclude the caller. The ring first, then the question: what is sent
			// comes from this ring, whatever arrives meanwhile.
			ring = shareRing(s)
			rest := missingIn(OfferedRenewals(s.Options.Trust, ring), theirs)
			if len(rest) > 0 && !MayHaveKeys(s.Options.Trust, q.Peer) {
				return nil, NewCallError(CodeForbidden, "")
			}
			for _, x := range rest {
				if err := out(renewalItem(ring, x)); err != nil {
					return nil, err
				}
			}
			return nil, nil
		}}
}

// missingIn are the renewals offered that the other side did not name.
func missingIn(offered []KnownRenewal, theirs [][]byte) []KnownRenewal {
	return slices.DeleteFunc(slices.Clone(offered), func(x KnownRenewal) bool { return hasID(theirs, RenewalID(x.Entry.Note)) })
}

// syncOnce is one comparison as the caller; false if the peer wanted something it may not have now.
func syncOnce(s *KeyShare, c *RPCConn) (bool, error) {
	// what the peer may have depends on the tokens it is just showing
	select {
	case <-HelloTokens(c):
	case <-RPCDone(c):
		return false, ErrClosed
	case <-s.ctx.Done():
		return false, s.ctx.Err()
	}
	ctx, cancel := context.WithTimeout(s.ctx, KeySyncTimeout)
	defer cancel()
	offered := OfferedRenewals(s.Options.Trust, shareRing(s))
	st, err := OpenStream(ctx, c, KeySyncID, KindDuplex, []any{renewalIDs(offered)})
	if err != nil {
		return false, err
	}
	given, err := syncStream(ctx, s, c, st, offered)
	if err != nil {
		StreamCancel(st)
	}
	return given, err
}

func syncStream(ctx context.Context, s *KeyShare, c *RPCConn, st *Stream, offered []KnownRenewal) (given bool, err error) {
	given = true
	first, err := StreamRecv(ctx, st)
	if err != nil && err != io.EOF {
		return false, err
	}
	if err == nil {
		want, ok := idsFrom(first)
		if !ok {
			return false, NewCallError(CodeBadRequest, "not a list of renewal IDs")
		}
		// the ring first, then the question, as in KeySyncMethod
		ring := shareRing(s)
		if len(want) > 0 {
			given = MayHaveKeys(s.Options.Trust, c.Peer)
		}
		for _, x := range offered {
			if given && hasID(want, RenewalID(x.Entry.Note)) {
				if err := StreamSend(ctx, st, renewalItem(ring, x)); err != nil {
					return false, err
				}
			}
		}
		// a call that has ended meanwhile says so below
		if err := StreamCloseSend(st); err != nil && !streamEnded(st) {
			return false, err
		}
		if err := takeItems(s, c, MaxRenewals, Items(ctx, st)); err != nil {
			return false, err
		}
	}
	_, err = StreamResult(ctx, st)
	return given, err
}

// SyncKeys compares the renewals with the peer of a connection. If a comparison is running there
// already, another one follows it. An older node, which does not say that it knows the method, is not
// asked: the ID may belong to something else there. After an error it is tried again later, see
// KeySweep.
func SyncKeys(s *KeyShare, c *RPCConn) {
	if c.Peer == "" || Closed(c) || !saysFeature(c, FeatureKeySync) {
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if busy := s.running[c]; busy != nil {
		busy.again = true
		return
	}
	run := &keySyncRun{again: true}
	s.running[c] = run
	delete(s.later, c)
	var wait time.Duration
	// also after an error: there is something new since then
	for run.again && !Closed(c) {
		run.again = false
		s.mu.Unlock()
		given, err := syncOnce(s, c)
		s.mu.Lock()
		var ce *CallError
		switch {
		case err == nil && given:
			wait = 0
		case err == nil || errors.As(err, &ce) && ce.Code == CodeForbidden:
			wait = KeyRefused
		default:
			wait = KeyAgain
		}
	}
	delete(s.running, c)
	if wait > 0 && !Closed(c) {
		askLater(s, c, wait)
	}
}

// startSync is SyncKeys in the background; not any more after StopKeyShare.
func startSync(s *KeyShare, c *RPCConn) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if !s.stopped {
		s.runs.Go(func() { SyncKeys(s, c) })
	}
}

// MeetKeys: a new connection: whoever dialed it asks if one of the two sides has renewals. The other one
// asks only if the first renewal has come since its HELLO: the one who dialed does not know of it. In a
// network that has never renewed its key, nothing is sent.
func MeetKeys(s *KeyShare, c *RPCConn) {
	asks := len(shareRing(s).Renewals) > 0
	if c.SC.Initiator {
		asks = asks || saysFeature(c, FeatureRenewed)
	} else {
		asks = asks && c.SC.named&FeatureRenewed == 0
	}
	if asks {
		startSync(s, c)
	}
}

// ShareKeys: something new: every connected peer hears of it, except the one it came from.
func ShareKeys(s *KeyShare, except *RPCConn) {
	for _, c := range s.Options.Conns() {
		if c != except {
			startSync(s, c)
		}
	}
}

// KeySweep makes comparisons again that have failed or brought something refused for now, once their time
// has come; forgets closed connections.
func KeySweep(s *KeyShare, now time.Time) {
	s.mu.Lock()
	maps.DeleteFunc(s.later, func(c *RPCConn, _ time.Time) bool { return Closed(c) })
	maps.DeleteFunc(s.asked, func(c *RPCConn, _ keySyncAsked) bool { return Closed(c) })
	var due []*RPCConn
	for c, at := range s.later {
		if !now.Before(at) {
			due = append(due, c)
		}
	}
	s.mu.Unlock()
	for _, c := range due {
		startSync(s, c)
	}
}

// ---- Without an own node ----

// LearnKeys is for a caller without a node, e.g. a command that calls another computer: it takes over
// what the called node knows about the network key and gives nothing. It believes that node, so ring
// may only be used for calls to this one. True if there was something new; an error 403 if the caller
// shows no valid token.
func LearnKeys(ctx context.Context, c *RPCConn, ring *KeyRing, nowMs uint64) (bool, error) {
	if !saysFeature(c, FeatureKeySync) || !saysFeature(c, FeatureRenewed) {
		return false, nil
	}
	ctx, cancel := context.WithTimeout(ctx, KeySyncTimeout)
	defer cancel()
	st, err := OpenStream(ctx, c, KeySyncID, KindDuplex, []any{renewalIDs(ring.Renewals)})
	if err != nil {
		return false, err
	}
	news, err := learnStream(ctx, st, ring, nowMs)
	if err != nil {
		StreamCancel(st)
		return false, err
	}
	return news, nil
}

func learnStream(ctx context.Context, st *Stream, ring *KeyRing, nowMs uint64) (news bool, err error) {
	// a call that has ended already says so below
	if err := StreamCloseSend(st); err != nil && !streamEnded(st) {
		return false, err
	}
	i := 0
	for v, err := range Items(ctx, st) {
		if err != nil {
			return false, err
		}
		// first what the node wants to have, then what it hands over
		if i == 0 {
			if _, ok := idsFrom(v); !ok {
				return false, NewCallError(CodeBadRequest, "not a renewal")
			}
		} else {
			took := "invalid"
			if i <= MaxRenewals {
				took = takeInto(ring, v, nowMs, func(Renewal, RenewalEntry, [][]byte) (RenewalTrust, bool) { return RenewalTrust{}, true })
			}
			if took == "invalid" {
				return false, NewCallError(CodeBadRequest, "not a renewal")
			}
			news = news || took == "ok"
		}
		i++
	}
	_, err = StreamResult(ctx, st)
	return news, err
}
