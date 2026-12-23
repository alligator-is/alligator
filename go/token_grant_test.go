package alligator

// A right that outlives the connection (SPEC 2.3, PLANUNG DH14).

import (
	"fmt"
	"testing"
	"time"

	"github.com/eclipse-biscuit/biscuit-go/v2"
)

func TestTokenGrant(t *testing.T) {
	rootID, _, _ := OwnRootID(seedOf(7), ProfileClassic)
	peer := peerOf(1)
	base := time.Now().Truncate(time.Second)
	now := base.Add(400 * time.Millisecond)
	at := func(s int) time.Time { return base.Add(time.Duration(s) * time.Second) }
	token := func(prefix string, s int) TokenBundle {
		return nodeToken(t, seedOf(7), peer, fmt.Sprintf(`right_prefix("%s"); check if time($t), $t < %s;`, prefix, at(s).UTC().Format(time.RFC3339)))
	}
	fresh := func(tokens ...TokenBundle) *Authorizer {
		t.Helper()
		limits := DefaultAuthorizerLimits
		limits.TimeMs = 1000
		az, err := NewAuthorizer(AuthorizerOptions{Profile: ProfileClassic, Node: peerOf(2), Roots: [][]byte{rootID}, Limits: &limits})
		if err != nil {
			t.Fatal(err)
		}
		for _, b := range tokens {
			wantEqual(t, "AddToken", AddToken(az, peer, b), "ok")
		}
		return az
	}
	grant := func(az *Authorizer, ahead time.Duration) (TokenGrant, bool) {
		return NewTokenGrant(az, peer, "node.dht.join", now, ahead)
	}
	short, long, other := token("node.", 100), token("node.dht.", 5000), token("admin.", 9000)
	for _, az := range []*Authorizer{fresh(), fresh(other)} {
		if _, ok := grant(az, DHTJoinAhead); ok {
			t.Error("a right without a token for it")
		}
	}
	g, _ := grant(fresh(short), DHTJoinAhead)
	wantEqual(t, "one token", g.Until.Unix(), at(100).Unix())
	az := fresh(short, long, other)
	g, _ = grant(az, time.Minute)
	wantEqual(t, "not further than asked for", g.Until.Unix(), at(60).Unix())
	g, _ = grant(az, DHTJoinAhead)
	wantEqual(t, "the last one", g.Until.Unix(), at(5000).Unix())

	// it does not need the connection, but follows the rules
	before := AuthorizerVersion(az)
	RemovePeer(az, peer)
	if _, ok := grant(az, DHTJoinAhead); ok {
		t.Error("a new one without a connection")
	}
	wantEqual(t, "after the connection", fmt.Sprint(AuthorizerVersion(az) == before, g.Holds(at(4999)), g.Holds(at(5000))), "true true false")
	SetRootScope(az, rootID, &RootScope{Prefixes: []string{"admin."}})
	wantEqual(t, "with a scope", fmt.Sprint(AuthorizerVersion(az) > before, g.Holds(now)), "true false")
	SetRootScope(az, rootID, nil)
	wantEqual(t, "without it again", g.Holds(now), true)
	b, err := biscuit.Unmarshal(long.Token)
	if err != nil {
		t.Fatal(err)
	}
	Revoke(az, [][]byte{b.RevocationIds()[0]})
	wantEqual(t, "the other token still gives it", fmt.Sprint(g.Holds(at(99)), g.Holds(at(100))), "true false")
	RemoveRoot(az, rootID)
	wantEqual(t, "without the root", g.Holds(now), false)
}
