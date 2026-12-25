package alligator

// A right that outlives the connection its token came over (SPEC 2.3, PLANUNG DH14): until when
// the tokens of a peer give it, and whether they still do. Same behaviour as tokenGrant in
// js/src/authorizer.ts and rust/src/token_grant.rs.

import (
	"bytes"
	"encoding/hex"
	"slices"
	"time"

	"github.com/eclipse-biscuit/biscuit-go/v2/parser"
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
		return az.evaluate(t, CallFacts{Peer: peer, Method: method, Now: time.Unix(s, 0)}, az.isFull(peer))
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
			revoked := slices.ContainsFunc(t.revocationIDs, func(id string) bool { return az.revoked[id] })
			// a run limit reached under load takes nothing away that has been given
			return !revoked && at(t, now.Unix()) != "deny"
		})
	}
	return TokenGrant{time.Unix(until, 0), holds}, len(tokens) > 0
}

// evaluate is what one token says about a call: allow, deny, limit or busy. full as with run. The
// caller holds az.mu.
func (az *Authorizer) evaluate(t *storedToken, c CallFacts, full bool) string {
	text, ok := CallFactsText(az, c)
	takeover := IsTakeoverMethod(c.Method)
	i := slices.IndexFunc(az.roots, func(r *azRoot) bool { return bytes.Equal(r.id, t.root.id) })
	if !ok || i < 0 || (takeover && !az.adminRemote) {
		return "deny"
	}
	facts, err := parser.FromStringBlock(text)
	if err != nil {
		return "deny"
	}
	local := az.local
	if takeover {
		local = az.strict
	}
	if root := az.roots[i]; root.scope != nil {
		// PLANUNG ZB1: a restricted root grants direct rights only within its prefixes and group
		// rights only outside admin.*; never the takeover methods.
		switch direct, groups := ScopeRules(*root.scope, c.Method); {
		case direct && groups:
			local = root.scoped[2]
		case groups:
			local = root.scoped[1]
		case direct:
			local = root.scoped[0]
		default:
			return "deny"
		}
	}
	return az.run(c.Peer, t, facts, local, 0, full)
}
