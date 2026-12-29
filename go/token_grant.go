package alligator

// A right that outlives the connection its token came over (SPEC 2.3, PLANUNG DH14): until when
// the tokens of a peer give it, and whether they still do; and what a token says at this moment,
// without the cache for decisions (2.6, 11.5). Same behaviour as tokenGrant, bundleAllows,
// holdsValidToken and tokenHere in js/src/authorizer.ts and rust/src/token_grant.rs.

import (
	"bytes"
	"encoding/hex"
	"slices"
	"time"
)

// TokenGrant is a right of a peer: Until is when its tokens end, at most the time asked for;
// Holds says whether they still give the right, to be asked again when AuthorizerVersion has
// changed.
type TokenGrant struct {
	Until time.Time
	Holds func(now time.Time) bool
}

// AuthorizerVersion counts the changes of roots, scopes, group rights and revocations.
func AuthorizerVersion(az *Authorizer) uint64 {
	az.mu.Lock()
	defer az.mu.Unlock()
	return az.version
}

// NewTokenGrant is the right of a peer to call method, from the tokens it has presented on its
// connection; without the cache for decisions. False: it has none now. The right holds as long as
// one of the tokens gives it, at most for ahead. When a token ends is found by asking it about
// later times, so any form of an expiry counts, also in an added block.
func NewTokenGrant(az *Authorizer, peer []byte, method string, now time.Time, ahead time.Duration) (TokenGrant, bool) {
	az.mu.Lock()
	defer az.mu.Unlock()
	start, last := now.Unix(), now.Unix()+int64(ahead/time.Second)
	at := func(t *storedToken, s int64) string {
		return az.ask(t, CallFacts{Peer: peer, Method: method, Now: time.Unix(s, 0)})
	}
	var tokens []*storedToken
	until := start
	for _, t := range az.peers[hex.EncodeToString(peer)] {
		if at(t, start) != "allow" {
			continue
		}
		tokens = append(tokens, t)
		end := last
		if at(t, last) != "allow" {
			for good := start; end-good > 1; {
				if mid := good + (end-good)/2; at(t, mid) == "allow" {
					good = mid
				} else {
					end = mid
				}
			}
		}
		until = max(until, end)
	}
	holds := func(now time.Time) bool {
		az.mu.Lock()
		defer az.mu.Unlock()
		return slices.ContainsFunc(tokens, func(t *storedToken) bool {
			revoked := slices.ContainsFunc(t.revocationIDs, func(id string) bool { return az.isRevoked(id, t.root.id) })
			// a run limit reached under load takes nothing away that has been given
			return !revoked && at(t, now.Unix()) != "deny"
		})
	}
	return TokenGrant{time.Unix(until, 0), holds}, len(tokens) > 0
}

// evaluate is what one token says about a call, inside counted: allow, deny, limit or busy. full as with
// run. The caller holds az.mu.
func (az *Authorizer) evaluate(t *storedToken, c CallFacts, full bool) string {
	return az.anyRule(t, c.Now, func(root *azRoot) string { return az.evaluateAs(root, t, c, full) })
}

// evaluateAs is what a token says about a call, by the scope of root: that of its root, or that of a
// mandate.
func (az *Authorizer) evaluateAs(root *azRoot, t *storedToken, c CallFacts, full bool) string {
	takeover := IsTakeoverMethod(c.Method)
	if takeover && !az.adminRemote {
		return "deny"
	}
	local := az.local
	if takeover {
		local = az.strict
	}
	if root.scope != nil {
		// PLANUNG ZB1, TK1: a restricted root grants direct rights only within its prefixes and group
		// rights only outside admin.* and as access.datalog says; never the takeover methods.
		direct, groups := ScopeRules(*root.scope, c.Method, az.rights)
		if !direct && len(groups) == 0 {
			return "deny"
		}
		var err error
		if local, err = az.scopedPolicies(direct, groups); err != nil {
			return "deny"
		}
	}
	facts, err := az.callBlock(c)
	if err != nil {
		return "deny"
	}
	return az.run(t, underMandate(facts, root), local, 0, full)
}

// ask is evaluate for a question of its own: it asks the limit before and counts what it cost.
func (az *Authorizer) ask(t *storedToken, c CallFacts) string {
	return counted(az, c.Peer, func() string { return az.evaluate(t, c, az.isFull(c.Peer)) })
}

// unscopedRoots are the IDs of the trusted roots without a scope.
func unscopedRoots(az *Authorizer) [][]byte {
	az.mu.Lock()
	defer az.mu.Unlock()
	var out [][]byte
	for _, r := range az.roots {
		if r.scope == nil {
			out = append(out, r.id)
		}
	}
	return out
}

// bundleAllows: does a token that came along with something its holder has signed give peer the right
// to method now (2.6)? Only tokens of roots count. Nothing is stored.
func bundleAllows(az *Authorizer, peer []byte, t TokenBundle, method string, now time.Time, roots [][]byte) bool {
	az.mu.Lock()
	defer az.mu.Unlock()
	st, _, r := az.verifyToken(peer, t, nil, now)
	if r != "ok" || !hasID(roots, st.root.id) {
		return false
	}
	return az.ask(st, CallFacts{Peer: peer, Method: method, Now: now}) == "allow"
}

// holdsValidToken: has the peer presented a token that is valid at this moment, whatever it is for
// (2.6)? Without the caches: a decision may be a minute old. A token only for certain methods counts
// if one of calls is among them; their Peer and Now do not count. These may be many: together the tokens
// may take as long as calls that follow each other, each its part of it, so that a slow one does not hide a
// good one behind it (9.2, PLANUNG NS13).
func holdsValidToken(az *Authorizer, peer []byte, now time.Time, calls []CallFacts) bool {
	az.mu.Lock()
	defer az.mu.Unlock()
	full, list, facts := az.isFull(peer), az.peers[hex.EncodeToString(peer)], az.groupFacts(peer, now)
	return slices.ContainsFunc(list, func(t *storedToken) bool {
		// at least two: a single one may have ended because the computer was busy
		own := busyChecks{n: BusyChecks - max(2, BusyChecks/len(list)), took: BusyWindow/BusyShare - BusyWindow/BusyShare/time.Duration(len(list))}
		holds := func(f func() string) bool { return !isSpent(own) && countedToo(az, peer, &own, f) == "allow" }
		return holds(func() string {
			return az.anyRule(t, now, func(root *azRoot) string { return az.runGroups(t, root, facts, full) })
		}) || slices.ContainsFunc(calls, func(c CallFacts) bool {
			c.Peer, c.Now = peer, now
			return holds(func() string { return az.evaluate(t, c, full) })
		})
	})
}

// tokenHere is a token the peer has presented, by its ref, if it holds on this node at now (EL24): its
// root and the groups it gives here. Without the caches: a decision may be a minute old.
func tokenHere(az *Authorizer, peer, ref []byte, now time.Time) (root []byte, groups []string, ok bool) {
	az.mu.Lock()
	defer az.mu.Unlock()
	r, list := hex.EncodeToString(ref), az.peers[hex.EncodeToString(peer)]
	i := slices.IndexFunc(list, func(t *storedToken) bool { return t.ref == r })
	if i < 0 {
		return nil, nil, false
	}
	t := list[i]
	ok = counted(az, peer, func() bool {
		ok, full, facts := false, az.isFull(peer), az.groupFacts(peer, now)
		for _, root := range az.rulesFor(t, now) {
			if az.runGroups(t, root, facts, full) != "allow" {
				continue
			}
			ok = true
			for _, g := range scopedGroups(t, root) {
				if !slices.Contains(groups, g) {
					groups = append(groups, g)
				}
			}
		}
		return ok
	})
	if !ok {
		return nil, nil, false
	}
	return bytes.Clone(t.root.id), groups, true
}

func hasID(list [][]byte, id []byte) bool {
	return slices.ContainsFunc(list, func(x []byte) bool { return bytes.Equal(x, id) })
}
