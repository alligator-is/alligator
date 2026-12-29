package alligator

// Mandates in a node (SPEC 8.13, PLANUNG DK20 to DK41): the vectors, and over a connection. Same as
// js/src/partner.test.ts.

import (
	"bytes"
	"context"
	"encoding/hex"
	"encoding/json"
	"iter"
	"os"
	"path/filepath"
	"slices"
	"testing"
	"time"
)

type partnerStep struct {
	Present *struct{ Peer, Token string }  `json:"present"`
	Call    *struct{ Peer, Method string } `json:"call"`
	Groups  string                         `json:"groups"`
	Admits  string                         `json:"admits"`
	// Partners is there for a list that may be empty.
	Partners *[]string `json:"partners"`
	Revoke   *struct {
		Root string
		IDs  []string
	} `json:"revoke"`
	Scope *struct {
		Root  string
		Scope *RootScope
	} `json:"scope"`
	AddRoot    string                        `json:"addRoot"`
	RemoveRoot string                        `json:"removeRoot"`
	PQKeys     map[string]bool               `json:"pqKeys"`
	Kept       *struct{ Peer, Token string } `json:"kept"`
	Roots      []string                      `json:"roots"`
	At         int64                         `json:"at"`
	Expect     json.RawMessage               `json:"expect"`
}

type partnerVectors struct {
	Node   string            `json:"node"`
	Peers  map[string]string `json:"peers"`
	Access string            `json:"access"`
	Limits AuthorizerLimits  `json:"limits"`
	Roots  map[string]string `json:"roots"`
	IDs    map[string]string `json:"ids"`
	Tokens map[string]string `json:"tokens"`
	Forms  []struct {
		Name, Value string
		OK          bool
	} `json:"forms"`
	Scenarios []struct {
		Name    string            `json:"name"`
		Profile string            `json:"profile"`
		Hybrid  bool              `json:"hybrid"`
		Roots   []string          `json:"roots"`
		Keys    map[string]string `json:"keys"`
		Steps   []partnerStep     `json:"steps"`
	} `json:"scenarios"`
}

func bundleOf(t *testing.T, raw string) (TokenBundle, bool) {
	t.Helper()
	v, err := DecodeValue(unhexT(t, raw))
	if err != nil {
		t.Fatal(err)
	}
	return BundleFromValue(v)
}

func TestPartnerBundle(t *testing.T) {
	var v partnerVectors
	readJSON(t, "../spec/vectors/partner.json", &v)
	for _, f := range v.Forms {
		b, ok := bundleOf(t, f.Value)
		if ok != f.OK {
			t.Errorf("%s: %v", f.Name, ok)
		}
		if !ok {
			continue
		}
		raw, _ := EncodeValue(BundleValue(b))
		wantEqual(t, f.Name, hex.EncodeToString(raw), f.Value)
		back, err := ParseTokenText(TokenText(b))
		if err != nil {
			t.Fatal(f.Name, err)
		}
		wantEqual(t, f.Name+" as text", back, b)
	}
}

func TestPartnerVectors(t *testing.T) {
	var v partnerVectors
	readJSON(t, "../spec/vectors/partner.json", &v)
	access, err := ParseAccess(v.Access)
	if err != nil {
		t.Fatal(err)
	}
	if len(v.Scenarios) < 14 {
		t.Fatal(len(v.Scenarios))
	}
	for _, sc := range v.Scenarios {
		t.Run(sc.Name, func(t *testing.T) {
			x, profile := "", ProfileClassic
			if sc.Profile == "pq" {
				x, profile = "pq ", ProfilePQ
			} else if sc.Hybrid {
				x = "pq "
			}
			root := func(n string) []byte { return unhexT(t, v.Roots[x+n]) }
			roots := func(names []string) [][]byte {
				if names == nil {
					return nil
				}
				out := [][]byte{}
				for _, n := range names {
					out = append(out, root(n))
				}
				return out
			}
			peer := func(n string) []byte { return unhexT(t, v.Peers[n]) }
			az, err := NewAuthorizer(AuthorizerOptions{Profile: profile, Node: unhexT(t, v.Node), Roots: roots(sc.Roots), Access: access, Limits: &v.Limits})
			if err != nil {
				t.Fatal(err)
			}
			for n, k := range sc.Keys {
				if !SetRootPQKey(az, root(n), unhexT(t, k)) {
					t.Fatal("key of", n)
				}
			}
			for i, s := range sc.Steps {
				now := time.Unix(s.At, 0)
				var got any
				switch {
				case s.Present != nil:
					b, _ := bundleOf(t, v.Tokens[x+s.Present.Token])
					got = addTokenAt(az, peer(s.Present.Peer), b, now)
				case s.Call != nil:
					got = Authorize(az, CallFacts{Peer: peer(s.Call.Peer), Method: s.Call.Method, Now: now}).Allow
				case s.Groups != "":
					got = PeerGroups(az, peer(s.Groups), now, roots(s.Roots)).Groups
				case s.Admits != "":
					got = tokenAdmits(az, peer(s.Admits), now)
				case s.Partners != nil:
					ids := []string{}
					for _, r := range partnersNow(az, now) {
						ids = append(ids, hex.EncodeToString(r.RootID))
					}
					want := []string{}
					for _, n := range *s.Partners {
						want = append(want, v.Roots[x+n])
					}
					wantEqual(t, "partners", ids, want)
					continue
				case s.Revoke != nil:
					var list []RevokedBy
					for _, n := range s.Revoke.IDs {
						list = append(list, RevokedBy{root(s.Revoke.Root), unhexT(t, v.IDs[x+n])})
					}
					RevokeBy(az, list)
					continue
				case s.Scope != nil:
					if !SetRootScope(az, root(s.Scope.Root), s.Scope.Scope) {
						t.Fatal("scope", i+1)
					}
					continue
				case s.AddRoot != "":
					if !AddRoot(az, root(s.AddRoot), nil) {
						t.Fatal("root", i+1)
					}
					continue
				case s.PQKeys != nil:
					for n, known := range s.PQKeys {
						if (RootPQKeyOf(az, root(n)) != nil) != known {
							t.Errorf("step %d: key of %s, expected %v", i+1, n, known)
						}
					}
					continue
				case s.Kept != nil:
					b, ok := bundleOf(t, v.Tokens[x+s.Kept.Token])
					if !ok {
						t.Fatal("bundle", i+1)
					}
					raw, _ := EncodeValue(BundleValue(checkedBundle(az, peer(s.Kept.Peer), b)))
					got = hex.EncodeToString(raw)
				case s.RemoveRoot != "":
					RemoveRoot(az, root(s.RemoveRoot))
					continue
				default:
					t.Fatal("step", i+1)
				}
				if raw, _ := json.Marshal(got); string(raw) != compact(s.Expect) {
					t.Errorf("step %d %+v: %s, expected %s", i+1, s, raw, compact(s.Expect))
				}
			}
		})
	}
}

func partnersNow(az *Authorizer, now time.Time) []RevocationRootConfig {
	az.mu.Lock()
	defer az.mu.Unlock()
	return az.partnerRoots(now)
}

func compact(raw json.RawMessage) string {
	var b bytes.Buffer
	_ = json.Compact(&b, raw)
	return b.String()
}

// Over a connection

type partnerNode struct {
	n     *testNode
	a     *Access
	store *RevocationStore
	audit *AuditLog
	svc   *Service
}

func partnerRoot(t *testing.T, b byte) *RootKey {
	t.Helper()
	r, err := NewRootKey(seedOf(b), ProfileClassic)
	if err != nil {
		t.Fatal(err)
	}
	return r
}

// newPartnerNode trusts only the root 7; dir keeps its tokens and revocations.
func newPartnerNode(t *testing.T, dir string) *partnerNode {
	t.Helper()
	echo := func(_ context.Context, c Request) (any, error) { return c.Args[0], nil }
	watch := func(ctx context.Context, _ Request, _ iter.Seq2[any, error], out func(any) error) (any, error) {
		if err := out("on"); err != nil {
			return nil, err
		}
		<-ctx.Done()
		return nil, nil
	}
	svc, err := NewService([]ServiceMethod{{Name: "shop.echo", ID: 8, Handler: echo}, {Name: "base.echo", ID: 9, Handler: echo}, {Name: "shop.watch", ID: 10, Kind: KindOutput, Stream: watch}})
	if err != nil {
		t.Fatal(err)
	}
	x := &partnerNode{svc: svc, a: newAccess(t, false, filepath.Join(dir, "tokens"), 2*time.Second)}
	x.a.Look, x.a.Ask = 20*time.Millisecond, time.Hour
	if x.store, err = NewRevocationStore([]RevocationRootConfig{{RootID: partnerRoot(t, 7).ID}}, filepath.Join(dir, "revocations"), 200*time.Millisecond, time.Now()); err != nil {
		t.Fatal(err)
	}
	if x.audit, err = NewAuditLog(AuditOptions{}, time.Now()); err != nil {
		t.Fatal(err)
	}
	x.n = startNode(t, svc, RPCConfig{Access: x.a, Revocations: x.store, Audit: x.audit}, Limits{})
	return x
}

func (x *partnerNode) dial(t *testing.T, seed byte, b TokenBundle, revocations *RevocationStore) *RPCConn {
	t.Helper()
	tokens := []TokenBundle{b}
	c := ServeRPC(dialSeedHello(t, x.n, seed, TokenRefsOf(tokens)), x.svc, RPCConfig{Tokens: tokens, Revocations: revocations})
	t.Cleanup(func() { CloseRPC(c) })
	return c
}

func partnerToken(t *testing.T, seed byte, mandates ...[]byte) TokenBundle {
	t.Helper()
	b := nodeToken(t, seedOf(8), peerOf(seed), `right_prefix(""); check if time($t), $t < `+time.Now().Add(20*24*time.Hour).UTC().Format(time.RFC3339)+`;`)
	for _, m := range mandates {
		b.Mandates = append(b.Mandates, BundleMandate{Mandate: m})
	}
	return b
}

func TestPartnerOverConnection(t *testing.T) {
	dir := t.TempDir()
	x := newPartnerNode(t, dir)
	now := uint64(time.Now().Unix())
	m, err := SignMandate(partnerRoot(t, 7), Mandate{Partner: partnerRoot(t, 8).ID, Scope: RootScope{Prefixes: []string{"shop."}, Groups: []string{}, MaxDays: 30}, From: now, Until: now + 90*86400})
	if err != nil {
		t.Fatal(err)
	}
	ann, ben := partnerToken(t, 1, m), partnerToken(t, 3, m)
	call := func(c *RPCConn, name string) error {
		_, err := InvokeName(context.Background(), c, name, []any{"a"})
		return err
	}
	c := x.dial(t, 1, ann, nil)
	if err := call(c, "shop.echo"); err != nil {
		t.Fatal(err)
	}
	wantForbidden(t, "outside of the mandate", call(c, "base.echo"))
	running(t, c, "shop.watch")

	// the partner withdraws a token of its own: its node has the list, and this one asks for it
	list, _ := NewRevocationStore([]RevocationRootConfig{{RootID: partnerRoot(t, 8).ID}}, "", time.Hour, time.Now())
	if r, _ := AddRevocation(list, signRevocationClassic(t, seedOf(8), 1, revocationIDOf(t, ben.Token), inADay()), time.Now()); r != "ok" {
		t.Fatal(r)
	}
	b := x.dial(t, 3, ben, list)
	untilOK(t, "the node knows the list of the partner", func() bool { return len(RevokedIDs(x.store)) == 1 })
	untilOK(t, "the token is gone", func() bool { return PeerTokenCount(x.a.Authorizer, peerOf(3)) == 0 })
	if call(b, "shop.echo") == nil {
		t.Fatal("revoked by the partner")
	}
	if err := call(c, "shop.echo"); err != nil {
		t.Fatal("nobody else is concerned:", err)
	}

	// after a restart: token and mandate come out of the store, and so does what the partner has revoked
	x = newPartnerNode(t, dir)
	wantEqual(t, "known without a mandate", len(RevokedIDs(x.store)), 0)
	d := x.dial(t, 1, ann, nil)
	if err := call(d, "shop.echo"); err != nil {
		t.Fatal(err)
	}
	wantEqual(t, "known with it", len(RevokedIDs(x.store)), 1)
	if e := x.dial(t, 3, ben, nil); call(e, "shop.echo") == nil {
		t.Fatal("revoked by the partner")
	}
	var logged []string
	for _, e := range AuditEntries(x.audit, 0) {
		if e.Kind == "token" {
			logged = append(logged, e.Detail)
		}
	}
	wantEqual(t, "log", logged, []string{"revoked"})

	// the own root ends the mandate: a running stream too
	s := running(t, d, "shop.watch")
	r, _ := ReadMandate(m)
	res, rev := AddRevocation(x.store, signRevocationClassic(t, seedOf(7), 1, r.ID, now+90*86400), time.Now())
	if res != "ok" {
		t.Fatal(res)
	}
	RevokeBy(x.a.Authorizer, revokedBy([]Revocation{rev}))
	wantForbidden(t, "without the mandate", recvErr(s))
	if tokenAdmits(x.a.Authorizer, peerOf(1), time.Now()) {
		t.Error("the token still admits")
	}
}

// A stored token whose mandate is over is fetched once more: the peer may have a newer one (DK26).
func TestPartnerNewMandate(t *testing.T) {
	x := newPartnerNode(t, t.TempDir())
	now := uint64(time.Now().Unix())
	mandate := func(from, until uint64) []byte {
		m, err := SignMandate(partnerRoot(t, 7), Mandate{Partner: partnerRoot(t, 8).ID, Scope: RootScope{Prefixes: []string{"shop."}, Groups: []string{}, MaxDays: 30}, From: from, Until: until})
		if err != nil {
			t.Fatal(err)
		}
		return m
	}
	old := partnerToken(t, 1, mandate(now-86400, now-1))
	if err := StorePut(x.a.Store, old); err != nil {
		t.Fatal(err)
	}
	fresh := old
	fresh.Mandates = []BundleMandate{{Mandate: mandate(now, now+86400)}}
	if _, err := InvokeName(context.Background(), x.dial(t, 1, fresh, nil), "shop.echo", []any{"a"}); err != nil {
		t.Fatal(err)
	}
	b, _ := StoreGet(x.a.Store, TokenRef(old.Token))
	wantEqual(t, "stored", b.Mandates, fresh.Mandates)
}

func setPartners(s *RevocationStore, list []RevocationRootConfig) (added, gone []Revocation) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.setPartnerRoots(list, time.Now())
}

func TestPartnerList(t *testing.T) {
	dir := t.TempDir()
	own, partner := partnerRoot(t, 7).ID, partnerRoot(t, 8).ID
	s, _ := NewRevocationStore([]RevocationRootConfig{{RootID: own}}, dir, 0, time.Now())
	set := func(ids ...[]byte) (int, int) {
		var list []RevocationRootConfig
		for _, id := range ids {
			list = append(list, RevocationRootConfig{RootID: id})
		}
		added, gone := setPartners(s, list)
		return len(added), len(gone)
	}
	want := func(what string, added, gone, wantAdded, wantGone int) {
		t.Helper()
		wantEqual(t, what, []int{added, gone}, []int{wantAdded, wantGone})
	}
	entry := func(seq uint64) string {
		r, _ := AddRevocation(s, signRevocationClassic(t, seedOf(8), seq, bytes.Repeat([]byte{byte(seq)}, 64), inADay()), time.Now())
		return r
	}
	a, g := set(partner)
	want("new", a, g, 0, 0)
	wantEqual(t, "entry", entry(1), "ok")
	a, g = set(partner)
	want("still there", a, g, 0, 0)
	a, g = set()
	want("without a mandate", a, g, 0, 1)
	wantEqual(t, "the own root stays", len(s.roots), 1)
	if _, err := os.Stat(filepath.Join(dir, hex.EncodeToString(partner))); err != nil {
		t.Error("the file stays (11.4):", err)
	}
	a, g = set(partner)
	want("with a new one", a, g, 1, 0)

	// it does not grow without end
	root := s.roots[hex.EncodeToString(partner)]
	one := root.entries[1]
	for q := uint64(2); q <= MaxPartnerRevocations; q++ {
		root.entries[1<<32+q] = one // as if they were there
	}
	wantEqual(t, "one too many", entry(2), "full")
	wantEqual(t, "a known one", entry(1), "known")
	wantEqual(t, "asked for again later", []uint64{root.maxSeq, root.gapless}, []uint64{1, 1})
	delete(root.entries, 1<<32+2)
	wantEqual(t, "with room", entry(2), "ok")
	if !slices.Contains(sortedSeqs(root, 0), 2) {
		t.Error("not stored")
	}
}
