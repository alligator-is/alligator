package alligator

import (
	"encoding/hex"
	"encoding/json"
	"testing"
	"time"
)

type authorizerVectors struct {
	Node   string            `json:"node"`
	Peers  map[string]string `json:"peers"`
	Access string            `json:"access"`
	Limits struct {
		Facts, Iterations, TimeMs, TokenSize, TokenBlocks int
	} `json:"limits"`
	Tokens map[string]struct {
		Token     string `json:"token"`
		Seal      string `json:"seal"`
		RootPQKey string `json:"root_pq_key"`
	} `json:"tokens"`
	Scenarios []struct {
		Name          string   `json:"name"`
		Profile       string   `json:"profile"`
		Roots         []string `json:"roots"`
		TokensPerPeer int      `json:"tokensPerPeer"`
		Limits        *struct {
			Facts, Iterations, TimeMs int
		} `json:"limits"`
		Access      string `json:"access"`
		AdminRemote bool   `json:"adminRemote"`
		Scopes      []struct {
			Root  string    `json:"root"`
			Scope RootScope `json:"scope"`
		} `json:"scopes"`
		Steps []struct {
			Add *struct {
				Peer  string `json:"peer"`
				Token string `json:"token"`
			} `json:"add"`
			Call *struct {
				Peer   string `json:"peer"`
				Method string `json:"method"`
				Kind   int    `json:"kind"`
				Args   string `json:"args"`
				Time   string `json:"time"`
			} `json:"call"`
			Groups *struct {
				Peer  string   `json:"peer"`
				Time  string   `json:"time"`
				Roots []string `json:"roots"`
			} `json:"groups"`
			Scope *struct {
				Root  string     `json:"root"`
				Scope *RootScope `json:"scope"`
			} `json:"scope"`
			Revoke []string `json:"revoke"`
			Expect any      `json:"expect"`
		} `json:"steps"`
	} `json:"scenarios"`
	Facts []struct {
		Name   string  `json:"name"`
		Peer   string  `json:"peer"`
		Method string  `json:"method"`
		Kind   int     `json:"kind"`
		Args   string  `json:"args"`
		Time   string  `json:"time"`
		Facts  *string `json:"facts"`
	} `json:"facts"`
	TokenGroups []struct {
		Token  string   `json:"token"`
		Groups []string `json:"groups"`
	} `json:"tokenGroups"`
}

func unhexOrNil(t *testing.T, s string) []byte {
	if s == "" {
		return nil
	}
	return unhexT(t, s)
}

func decodeArgs(t *testing.T, s string) []any {
	v, err := DecodeValue(unhexT(t, s))
	if err != nil {
		t.Fatal(err)
	}
	return v.([]any)
}

func TestAuthorizerVectors(t *testing.T) {
	var v authorizerVectors
	readJSON(t, "../spec/vectors/authorizer.json", &v)
	access, err := ParseAccess(v.Access)
	if err != nil {
		t.Fatal(err)
	}
	for _, sc := range v.Scenarios {
		t.Run(sc.Name, func(t *testing.T) {
			var roots [][]byte
			for _, r := range sc.Roots {
				roots = append(roots, unhexT(t, r))
			}
			facts, iters, ms := v.Limits.Facts, v.Limits.Iterations, v.Limits.TimeMs
			if sc.Limits != nil {
				facts, iters, ms = sc.Limits.Facts, sc.Limits.Iterations, sc.Limits.TimeMs
			}
			acc := access
			if sc.Access != "" {
				var err error
				if acc, err = ParseAccess(sc.Access); err != nil {
					t.Fatal(err)
				}
			}
			profile := ProfileClassic
			if sc.Profile == "pq" {
				profile = ProfilePQ
			}
			az, err := NewAuthorizer(AuthorizerOptions{Profile: profile, Node: unhexT(t, v.Node), Roots: roots, Access: acc,
				Limits: &AuthorizerLimits{Facts: facts, Iterations: iters, TimeMs: ms,
					TokenSize: v.Limits.TokenSize, TokenBlocks: v.Limits.TokenBlocks, TokensPerPeer: sc.TokensPerPeer}, AdminRemote: sc.AdminRemote})
			if err != nil {
				t.Fatal(err)
			}
			for _, x := range sc.Scopes {
				if !SetRootScope(az, unhexT(t, x.Root), &x.Scope) {
					t.Fatal("scope")
				}
			}
			for i, s := range sc.Steps {
				switch {
				case s.Scope != nil:
					if !SetRootScope(az, unhexT(t, s.Scope.Root), s.Scope.Scope) {
						t.Fatalf("step %d: scope", i+1)
					}
				case s.Add != nil:
					tk := v.Tokens[s.Add.Token]
					got := AddToken(az, unhexT(t, v.Peers[s.Add.Peer]), TokenBundle{Token: unhexT(t, tk.Token), Seal: unhexOrNil(t, tk.Seal), RootPQKey: unhexOrNil(t, tk.RootPQKey)})
					if got != s.Expect {
						t.Errorf("step %d: add %s = %s, expected %v", i+1, s.Add.Token, got, s.Expect)
					}
				case s.Revoke != nil:
					var ids [][]byte
					for _, r := range s.Revoke {
						ids = append(ids, unhexT(t, r))
					}
					Revoke(az, ids)
				case s.Call != nil:
					c := s.Call
					now, _ := time.Parse(time.RFC3339, c.Time)
					SweepBusyChecks(az, time.Now().Add(time.Hour)) // the decision alone, however slow the computer is
					d := Authorize(az, CallFacts{Peer: unhexT(t, v.Peers[c.Peer]), Method: c.Method, Kind: c.Kind, Args: decodeArgs(t, c.Args), Now: now})
					want := s.Expect.(map[string]any)
					busy, _ := want["busy"].(bool) // missing = false
					if b, ok := want["busy"]; ok && b == nil {
						busy = d.Busy // null: depends on the library
					}
					if d.Allow != want["allow"] || d.Cached != want["cached"] || d.Busy != busy {
						t.Errorf("step %d: %s %s = %+v, expected %v", i+1, c.Method, c.Time, d, want)
					}
				case s.Groups != nil:
					g := s.Groups
					now, _ := time.Parse(time.RFC3339, g.Time)
					var roots [][]byte
					if g.Roots != nil {
						roots = [][]byte{}
						for _, r := range g.Roots {
							roots = append(roots, unhexT(t, r))
						}
					}
					res := PeerGroups(az, unhexT(t, v.Peers[g.Peer]), now, roots)
					got, _ := json.Marshal(map[string]any{"groups": res.Groups, "cached": res.Cached})
					want, _ := json.Marshal(s.Expect)
					if string(got) != string(want) {
						t.Errorf("step %d: groups %s %s = %s, expected %s", i+1, g.Peer, g.Time, got, want)
					}
				}
			}
		})
	}
	az, _ := NewAuthorizer(AuthorizerOptions{Profile: ProfileClassic, Node: unhexT(t, v.Node)})
	for _, f := range v.Facts {
		now, _ := time.Parse(time.RFC3339Nano, f.Time)
		got, ok := CallFactsText(az, CallFacts{Peer: unhexT(t, f.Peer), Method: f.Method, Kind: f.Kind, Args: decodeArgs(t, f.Args), Now: now})
		if (f.Facts == nil) != !ok || (ok && got != *f.Facts) {
			t.Errorf("facts %s:\n%s\nexpected\n%v", f.Name, got, f.Facts)
		}
	}
}

func TestTokenGroupsVectors(t *testing.T) {
	var v authorizerVectors
	readJSON(t, "../spec/vectors/authorizer.json", &v)
	if len(v.TokenGroups) < 10 {
		t.Fatal("tokenGroups missing")
	}
	for _, c := range v.TokenGroups {
		got, err := TokenGroups(unhexT(t, v.Tokens[c.Token].Token))
		g, _ := json.Marshal(got)
		w, _ := json.Marshal(c.Groups)
		if err != nil || string(g) != string(w) {
			t.Errorf("%s: %s %v, expected %s", c.Token, g, err, w)
		}
	}
}

func TestOwnRoot(t *testing.T) {
	var v authorizerVectors
	readJSON(t, "../spec/vectors/authorizer.json", &v)
	seed := make([]byte, 32)
	for i := range seed {
		seed[i] = 7
	}
	p1 := unhexT(t, v.Peers["P1"])
	tok := func(name string) TokenBundle {
		x := v.Tokens[name]
		return TokenBundle{Token: unhexT(t, x.Token), Seal: unhexOrNil(t, x.Seal), RootPQKey: unhexOrNil(t, x.RootPQKey)}
	}
	classic, _ := NewAuthorizer(AuthorizerOptions{Profile: ProfileClassic, Node: unhexT(t, v.Node)})
	if got := AddToken(classic, p1, tok("basis")); got != "root" {
		t.Fatal(got)
	}
	id, err := AddOwnRoot(classic, seed)
	if err != nil || hex.EncodeToString(id) != v.Scenarios[0].Roots[0] {
		t.Fatal(hex.EncodeToString(id), err)
	}
	if got := AddToken(classic, p1, tok("basis")); got != "ok" {
		t.Fatal(got)
	}
	// In profile pq the own ML-DSA key is known: no RootPQKey needed.
	pq, _ := NewAuthorizer(AuthorizerOptions{Profile: ProfilePQ, Node: unhexT(t, v.Node)})
	id, err = AddOwnRoot(pq, seed)
	want := ""
	for _, sc := range v.Scenarios {
		if sc.Profile == "pq" {
			want = sc.Roots[0]
		}
	}
	if err != nil || hex.EncodeToString(id) != want {
		t.Fatal(hex.EncodeToString(id), err)
	}
	if got := AddToken(pq, p1, tok("pq_without_key")); got != "ok" {
		t.Fatal(got)
	}
	now, _ := time.Parse(time.RFC3339, "2027-01-01T00:00:00Z")
	if d := Authorize(pq, CallFacts{Peer: p1, Method: "contacts.list", Now: now}); !d.Allow {
		t.Fatal(d)
	}
}

func TestTokenRef(t *testing.T) {
	if got := hex.EncodeToString(TokenRef(nil)); len(got) != 32 {
		t.Fatal(got)
	}
}
