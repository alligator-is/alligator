package alligator

// What a partner or a stranger can cost a node, and what a token bound to a mandate says (SPEC 8.13, PLANUNG
// DK33 to DK42). Same as js/src/partner-limits.test.ts.

import (
	"bytes"
	"context"
	"encoding/hex"
	"fmt"
	"path/filepath"
	"sync"
	"testing"
	"time"
)

// limitsMandate is one of root 7 for the root of this seed; n makes it another one, that ends n days later.
func limitsMandate(t *testing.T, seed byte, n int, groups ...string) []byte {
	t.Helper()
	now := uint64(time.Now().Unix())
	m, err := SignMandate(partnerRoot(t, 7), Mandate{Partner: partnerRoot(t, seed).ID, Scope: RootScope{Prefixes: []string{"shop."}, Groups: groups, MaxDays: 30}, From: now - 60, Until: now + uint64(90+n)*daySeconds})
	if err != nil {
		t.Fatal(err)
	}
	return m
}

// forgedMandate names a root the node trusts, but that has not signed it.
func forgedMandate(t *testing.T, seed byte, groups ...string) []byte {
	t.Helper()
	m := limitsMandate(t, seed, 0, groups...)
	m[len(m)-1] ^= 1
	return m
}

// limitsToken is a token for peer 1 with a right to right.
func limitsToken(t *testing.T, seed byte, right string, mandates ...[]byte) TokenBundle {
	t.Helper()
	b := nodeToken(t, seedOf(seed), peerOf(1), fmt.Sprintf(`right_prefix(%q); check if time($t), $t < %s;`, right, time.Now().Add(20*24*time.Hour).UTC().Format(time.RFC3339)))
	for _, m := range mandates {
		b.Mandates = append(b.Mandates, BundleMandate{Mandate: m})
	}
	return b
}

func TestPartnerTokenIsBound(t *testing.T) {
	a, b, c := partnerRoot(t, 7).ID, partnerRoot(t, 8).ID, partnerRoot(t, 9).ID
	is := func(id []byte) string { return fmt.Sprintf("mandate(hex:%x)", id) }
	for _, x := range []struct {
		name, code string
		want       [][]byte
	}{
		{"none", "", nil},
		{"one", "check if " + is(a) + ";", [][]byte{a}},
		{"one of two", "check if " + is(a) + " or " + is(b) + ";", [][]byte{a, b}},
		{"both checks", "check if " + is(a) + " or " + is(b) + "; check if " + is(b) + " or " + is(c) + ";", [][]byte{b}},
		{"nobody", "check if " + is(a) + "; check if " + is(b) + ";", [][]byte{}},
		{"with a variable", "check if mandate($m);", nil},
		{"with more", "check if " + is(a) + `, right_prefix("x");`, nil},
		{"or something else", "check if " + is(a) + ` or right_prefix("x");`, nil},
		{"with a condition", "check if " + is(a) + ", 1 < 2;", nil},
		{"as a fact", is(a) + ";", nil},
	} {
		wantEqual(t, x.name, tokenMandateFrom(nodeToken(t, seedOf(8), peerOf(1), x.code).Token), x.want)
	}
}

func TestPartnerRevocationID(t *testing.T) {
	var v partnerVectors
	readJSON(t, "../spec/vectors/partner.json", &v)
	for _, x := range []string{"", "pq "} {
		wantEqual(t, x, hex.EncodeToString(PartnerRevocationID(unhexT(t, v.Roots[x+"partner"]))), v.IDs[x+"everything of partner"])
	}
}

// A token of an unknown root is tried once with each partner, not with each mandate.
func TestPartnerTriedOnce(t *testing.T) {
	az := newAccess(t, false, "", 0).Authorizer
	var list [][]byte
	for n := range MaxPartnerMandates {
		list = append(list, limitsMandate(t, 8, n))
	}
	wantEqual(t, "partner", AddToken(az, peerOf(1), limitsToken(t, 8, "", list...)), "ok")
	wantEqual(t, "mandates", len(az.mandates), MaxPartnerMandates)
	wantEqual(t, "tried", len(partnersOf(az.mandates)), 1)
	wantEqual(t, "another partner", AddToken(az, peerOf(1), limitsToken(t, 9, "", limitsMandate(t, 9, 0))), "ok")
	wantEqual(t, "tried with both", len(partnersOf(az.mandates)), 2)
	wantEqual(t, "stranger", AddToken(az, peerOf(1), limitsToken(t, 66, "")), "root")
}

// What a stranger has written into a mandate reaches no parser before the signature of the issuer is checked.
func TestPartnerForgedGroups(t *testing.T) {
	az := newAccess(t, false, "", 0).Authorizer
	groups := make([]string, MaxScopeEntries)
	for i := range groups {
		groups[i] = fmt.Sprintf("group-%d", i)
	}
	before := len(az.scoped)
	for _, seed := range []byte{66, 67} {
		b := limitsToken(t, seed, "", forgedMandate(t, seed, groups...), forgedMandate(t, seed, groups[1:]...))
		wantEqual(t, "forged", AddToken(az, peerOf(1), b), "mandate")
	}
	wantEqual(t, "parsed", len(az.scoped), before)
	wantEqual(t, "kept", len(az.mandates), 0)
	wantEqual(t, "signed", AddToken(az, peerOf(1), limitsToken(t, 8, "", limitsMandate(t, 8, 0, groups...))), "ok")
	wantEqual(t, "parsed once", len(az.scoped), before+1)
}

// What a node remembers of the list of a partner has an end, and the end costs no signature.
func TestPartnerListEnd(t *testing.T) {
	s, _ := NewRevocationStore([]RevocationRootConfig{{RootID: partnerRoot(t, 7).ID}}, "", 0, time.Now())
	partner := partnerRoot(t, 8).ID
	setPartners(s, []RevocationRootConfig{{RootID: partner}})
	list := s.roots[hex.EncodeToString(partner)]
	past := uint64(time.Now().Add(-10 * time.Second).Unix())
	entry := func(seq, until uint64) []byte {
		return signRevocationClassic(t, seedOf(8), seq, bytes.Repeat([]byte{byte(seq)}, 64), until)
	}
	want := func(what string, e []byte, result string) {
		t.Helper()
		got, _ := AddRevocation(s, e, time.Now())
		wantEqual(t, what, got, result)
	}
	good := entry(1, inADay())
	want("one", good, "ok")
	want("over", entry(3, past), "expired")
	for q := uint64(4); len(list.entries)+len(list.seen) < MaxPartnerRevocations; q++ {
		list.seen[q] = true // as if they had come
	}
	broken := entry(20_000, past)
	broken[len(broken)-1] ^= 1
	want("its signature is not looked at", broken, "full")
	want("there already", good, "known")
	wantEqual(t, "remembered", len(list.entries)+len(list.seen), MaxPartnerRevocations)
	delete(list.seen, 4)
	want("with room", broken, "invalid")
	want("with room and signed", entry(20_000, past), "expired")
}

// deniedMandates: how many tokens the node has checked and refused.
func (x *partnerNode) deniedMandates() int {
	n := 0
	for _, e := range AuditEntries(x.audit, 0) {
		if e.Kind == "token" && e.Detail == "mandate" {
			n++
		}
	}
	return n
}

// dialAll connects as peer 1 with these tokens.
func (x *partnerNode) dialAll(t *testing.T, tokens ...TokenBundle) *RPCConn {
	t.Helper()
	c := ServeRPC(dialSeedHello(t, x.n, 1, TokenRefsOf(tokens)), x.svc, RPCConfig{Tokens: tokens})
	t.Cleanup(func() { CloseRPC(c) })
	return c
}

func echoes(t *testing.T, c *RPCConn) {
	t.Helper()
	if v, err := InvokeName(context.Background(), c, "shop.echo", []any{"a"}); err != nil || v != "a" {
		t.Fatal(v, err)
	}
}

// A stranger cannot let a node check tokens without end.
func TestPartnerStrangerLimit(t *testing.T) {
	x := newPartnerNode(t, t.TempDir())
	x.a.Admission = 20 * time.Second
	c := x.dialAll(t)
	var bad []TokenBundle
	for i := range 24 {
		bad = append(bad, limitsToken(t, 66, fmt.Sprintf("x%d.", i), forgedMandate(t, 66)))
	}
	good := limitsToken(t, 8, "", limitsMandate(t, 8, 0))
	present := func(c *RPCConn, list ...TokenBundle) int {
		return int(codeOfErr(PresentTokens(context.Background(), c, list)))
	}
	for i := 0; i < maxRejectedTokens; i += 8 {
		wantEqual(t, "presented", present(c, bad[i:i+8]...), 0)
	}
	wantEqual(t, "checked", x.deniedMandates(), maxRejectedTokens)
	wantEqual(t, "more", present(c, bad[16:]...), CodeTooMany)
	wantEqual(t, "also a good one", present(c, good), CodeTooMany)
	wantEqual(t, "checked no more", x.deniedMandates(), maxRejectedTokens)
	wantEqual(t, "tokens", PeerTokenCount(x.a.Authorizer, peerOf(1)), 0)

	// on another connection it counts, and who is admitted may show more
	d := x.dialAll(t, good)
	echoes(t, d)
	for i := 0; i < len(bad); i += 8 {
		wantEqual(t, "admitted", present(d, bad[i:i+8]...), 0)
	}
	echoes(t, d)
}

// A node asks a stranger for no revocations, and one it admits at once.
func TestPartnerAsksNoStranger(t *testing.T) {
	x := newPartnerNode(t, t.TempDir())
	x.a.Admission = 20 * time.Second
	asked := func(seed byte) bool {
		x.store.mu.Lock()
		defer x.store.mu.Unlock()
		r := x.store.roots[hex.EncodeToString(partnerRoot(t, seed).ID)]
		return r != nil && !r.lastPoll.IsZero()
	}
	c := x.dialAll(t)
	if err := PresentTokens(context.Background(), c, []TokenBundle{limitsToken(t, 66, "")}); err != nil {
		t.Fatal(err)
	}
	time.Sleep(400 * time.Millisecond) // longer than the interval of the store
	if asked(7) {
		t.Fatal("asked a stranger")
	}
	if err := PresentTokens(context.Background(), c, []TokenBundle{limitsToken(t, 8, "", limitsMandate(t, 8, 0))}); err != nil {
		t.Fatal(err)
	}
	untilOK(t, "both are asked for", func() bool { return asked(7) && asked(8) })
}

// A node stores of a bundle only what it has checked.
func TestPartnerStoresChecked(t *testing.T) {
	x := newPartnerNode(t, t.TempDir())
	good := limitsMandate(t, 8, 0)
	b := limitsToken(t, 8, "", good, forgedMandate(t, 8), make([]byte, MaxMandateSize), good)
	echoes(t, x.dialAll(t, b))
	kept, ok := StoreGet(x.a.Store, TokenRef(b.Token))
	if !ok {
		t.Fatal("not stored")
	}
	wantEqual(t, "stored", kept.Mandates, []BundleMandate{{Mandate: good}})
}

// Two connections may bring what the store and the authorizer know of a partner together at the same time:
// what the partner has revoked counts afterwards exactly as long as it has a mandate.
func TestPartnerSyncAtOnce(t *testing.T) {
	dir := t.TempDir()
	az := newAccess(t, false, "", 0).Authorizer
	s, err := NewRevocationStore([]RevocationRootConfig{{RootID: partnerRoot(t, 7).ID}}, filepath.Join(dir, "revocations"), 0, time.Now())
	if err != nil {
		t.Fatal(err)
	}
	wantEqual(t, "token", AddToken(az, peerOf(1), limitsToken(t, 8, "", limitsMandate(t, 8, 0))), "ok")
	syncPartners(s, az)
	revoked := bytes.Repeat([]byte{1}, 64)
	if r, _ := AddRevocation(s, signRevocationClassic(t, seedOf(8), 1, revoked, inADay()), time.Now()); r != "ok" {
		t.Fatal(r)
	}
	held := az.mandates
	set := func(list []heldMandate) {
		az.mu.Lock()
		defer az.mu.Unlock()
		az.mandates = list
	}
	for range 400 {
		set(nil)
		syncPartners(s, az)
		var wg sync.WaitGroup
		for range 8 {
			wg.Go(func() { syncPartners(s, az) })
		}
		wg.Go(func() { set(held); syncPartners(s, az) })
		wg.Go(func() { LearnRootPQKeys(s, func(id []byte) []byte { return RootPQKeyOf(az, id) }) })
		wg.Wait()
		az.mu.Lock()
		ok := az.isRevoked(hex.EncodeToString(revoked), partnerRoot(t, 8).ID)
		az.mu.Unlock()
		if !ok {
			t.Fatal("what the partner has revoked counts again")
		}
	}
}
