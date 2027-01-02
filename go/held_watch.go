package alligator

// The own tokens of a running node (SPEC 11.4, PLANUNG SA2): it reads held/ again when another program
// has put a token there or taken one away, and says in time which token ends. Same behaviour as
// js/src/held-watch.ts and rust/src/held_watch.rs.

import (
	"bytes"
	"context"
	"encoding/hex"
	"fmt"
	"maps"
	"os"
	"slices"
	"sync"
	"time"
)

// TokenEndsSoon: an own token that ends within this time is reported.
const TokenEndsSoon = 14 * 24 * time.Hour

// TokenEnd is an own token that ends soon or has ended.
type TokenEnd struct {
	// Ref is its token-ref.
	Ref []byte
	// Until is when it ends.
	Until time.Time
	// Peer: it is only for this peer; empty = for every one.
	Peer PeerID
}

// String is a line for the log: which token, and until when it holds.
func (t TokenEnd) String() string {
	to := ""
	if t.Peer != "" {
		to = " for " + PeerIDText(t.Peer)
	}
	return fmt.Sprintf("a token of this node%s is valid until %s", to, t.Until.UTC().Format(time.RFC3339))
}

// heldWatch: the own tokens of a running node and when they end.
type heldWatch struct {
	setup *NodeSetup
	now   func() time.Time
	// onTokenEnds is called once when a token ends soon, and once when it has ended
	onTokenEnds func(TokenEnd)

	mu sync.Mutex
	// ends by token-ref (hex)
	ends map[string]*heldEnd
}

type heldEnd struct {
	until time.Time // zero without an end
	told  int       // 0 nothing, 1 it ends soon, 2 it has ended
}

func newHeldWatch(n *NodeSetup, now func() time.Time, onTokenEnds func(TokenEnd)) *heldWatch {
	return &heldWatch{setup: n, now: now, onTokenEnds: onTokenEnds, ends: map[string]*heldEnd{}}
}

// heldWatchTick looks now: takes over what has changed in held/, then reports the tokens that end.
func heldWatchTick(w *heldWatch) {
	rereadHeld(w.setup)
	held := heldOf(w.setup)
	now := w.now()
	var tell []TokenEnd
	w.mu.Lock()
	seen := map[string]bool{}
	for _, b := range held {
		key := hex.EncodeToString(TokenRef(b.Token))
		seen[key] = true
		if w.ends[key] == nil {
			until, _ := tokenExpiry(b.Token)
			w.ends[key] = &heldEnd{until: until}
		}
	}
	for key := range w.ends {
		if !seen[key] {
			delete(w.ends, key)
		}
	}
	for _, t := range endingLocked(w, held, now) {
		state := 1
		if !t.Until.After(now) {
			state = 2
		}
		if e := w.ends[hex.EncodeToString(t.Ref)]; e.told != state {
			e.told = state
			tell = append(tell, t)
		}
	}
	w.mu.Unlock()
	if w.onTokenEnds != nil {
		for _, t := range tell {
			w.onTokenEnds(t)
		}
	}
}

// endingTokens are the own tokens that end soon or have ended, the earliest first (admin.status).
func endingTokens(w *heldWatch) []TokenEnd {
	held, now := heldOf(w.setup), w.now()
	w.mu.Lock()
	defer w.mu.Unlock()
	return endingLocked(w, held, now)
}

func endingLocked(w *heldWatch, held []TokenBundle, now time.Time) []TokenEnd {
	var out []TokenEnd
	for _, b := range held {
		ref := TokenRef(b.Token)
		e := w.ends[hex.EncodeToString(ref)]
		if e == nil || e.until.IsZero() || e.until.After(now.Add(TokenEndsSoon)) {
			continue
		}
		t := TokenEnd{Ref: ref, Until: e.until}
		if from, ok := loadHeldFrom(HeldDir(w.setup.Path), ref); ok {
			t.Peer = inviterOf(from)
		}
		out = append(out, t)
	}
	slices.SortStableFunc(out, func(a, b TokenEnd) int { return a.Until.Compare(b.Until) })
	return out
}

// tokenEndValues is tokens-end in admin.status.
func tokenEndValues(ends []TokenEnd) []any {
	out := []any{}
	for _, t := range ends {
		v := map[string]any{"ref": t.Ref, "until": uint64(max(0, t.Until.Unix()))}
		if t.Peer != "" {
			v["peer-id"] = []byte(t.Peer)
		}
		out = append(out, v)
	}
	return out
}

func heldOf(n *NodeSetup) []TokenBundle {
	n.mu.Lock()
	defer n.mu.Unlock()
	return slices.Clone(n.held)
}

// rereadHeld takes over what another program has changed in held/: a new token is presented on the
// open connections, one whose file is gone is not shown any more. True if something was different.
func rereadHeld(n *NodeSetup) bool {
	dir := HeldDir(n.Path)
	n.mu.Lock()
	defer n.mu.Unlock()
	entries, err := os.ReadDir(dir)
	if err != nil {
		return false // not to be read at this moment: next time
	}
	names := map[string]bool{}
	for _, e := range entries {
		if heldName.MatchString(e.Name()) {
			names[e.Name()] = true
		}
	}
	nameOf := func(b TokenBundle) string { return hex.EncodeToString(TokenRef(b.Token)) }
	kept := slices.DeleteFunc(slices.Clone(n.held), func(b TokenBundle) bool { return !names[nameOf(b)] })
	changed := len(kept) != len(n.held)
	for _, b := range kept {
		delete(names, nameOf(b))
	}
	var added []TokenBundle
	for _, e := range entries { // in the order of the folder
		if names[e.Name()] {
			if b, ok := readHeld(dir, e.Name()); ok && IsHolder(b, n.Identity.PeerID) {
				added = append(added, b)
			}
		}
	}
	if !changed && len(added) == 0 {
		return false
	}
	n.held = append(kept, added...)
	refreshKnownPeers(n)
	for _, b := range added {
		presentHeld(n, b, nil)
	}
	return true
}

// presentHeld presents a new own token at once on the open connections, not only on the next one
// (PLANUNG 4e.6): only where it is among the tokens for that peer (HeldFor, PLANUNG EL26), and not to
// strangers (GZ14). Not on but, where the peer has just handed it out. Under n.mu.
func presentHeld(n *NodeSetup, b TokenBundle, but *RPCConn) {
	if n.Conns == nil {
		return
	}
	ref := TokenRef(b.Token)
	for _, c := range n.Conns() {
		if c == but || !slices.ContainsFunc(heldFor(n, c.Peer), func(x TokenBundle) bool { return bytes.Equal(TokenRef(x.Token), ref) }) {
			continue
		}
		go presentOn(c, []TokenBundle{b})
	}
}

// presentLate presents on a connection that has just joined the open ones the own tokens for its peer that
// came while it was being made (PLANUNG CI45): its HELLO does not name them, and presentHeld did not see it
// yet. Mostly there are none, and nothing goes out.
func presentLate(n *NodeSetup, c *RPCConn) {
	if c.Peer == "" {
		return
	}
	c.mu.Lock()
	named := maps.Clone(c.own)
	c.mu.Unlock()
	isNamed := func(b TokenBundle) bool { _, ok := named[string(TokenRef(b.Token))]; return ok }
	n.mu.Lock()
	var late []TokenBundle
	if slices.ContainsFunc(n.held, func(b TokenBundle) bool { return !isNamed(b) }) {
		late = slices.DeleteFunc(heldFor(n, c.Peer), isNamed)
	}
	n.mu.Unlock()
	if len(late) > 0 {
		go presentOn(c, late)
	}
}

// presentOn presents these own tokens, unless the peer is a stranger.
func presentOn(c *RPCConn, bundles []TokenBundle) {
	if !showsTokens(c) {
		return
	}
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	_ = PresentTokens(ctx, c, bundles)
}

// missingToken: why a peer may have refused a call or ended the connection without an answer, as far as
// this node can tell (PLANUNG SA3): it has no token for the peer, or none that still holds. Empty if that is not the reason.
func missingToken(n *NodeSetup, peer PeerID, now time.Time) string {
	mine := HeldFor(n, peer)
	if len(mine) == 0 {
		return "this node has no token for this peer"
	}
	for _, b := range mine {
		if until, ok := tokenExpiry(b.Token); !ok || until.After(now) {
			return ""
		}
	}
	return "the token of this node for this peer has ended"
}
