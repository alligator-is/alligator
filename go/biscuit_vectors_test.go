package alligator

// Cross-check (step 3.1): tokens from alligator-admin (TypeScript) are read and decided
// the same way in Go; the revocation (SPEC 8.8, profile classic) is checked here.

import (
	"bytes"
	"crypto/ed25519"
	"encoding/hex"
	"fmt"
	"slices"
	"testing"
	"time"

	"github.com/eclipse-biscuit/biscuit-go/v2"
	"github.com/eclipse-biscuit/biscuit-go/v2/datalog"
	"github.com/eclipse-biscuit/biscuit-go/v2/parser"
)

type tokenVectors struct {
	RootPublicKey string              `json:"root_public_key"`
	RootID        string              `json:"root_id"`
	Authorizer    string              `json:"authorizer"`
	Tokens        map[string]string   `json:"tokens"`
	RevocationIDs map[string][]string `json:"revocation_ids"`
	Cases         []struct {
		Name   string `json:"name"`
		Token  string `json:"token"`
		Peer   string `json:"peer"`
		Method string `json:"method"`
		Time   string `json:"time"`
		Allow  bool   `json:"allow"`
	} `json:"cases"`
	Revocation struct {
		Entry        string `json:"entry"`
		Seq          uint64 `json:"seq"`
		RevocationID string `json:"revocation_id"`
		Until        uint64 `json:"until"`
	} `json:"revocation"`
}

const policies = `
allow if peer($p), holder($p), method($m), right($m);
allow if peer($p), holder($p), method($m), right_prefix($x), $m.starts_with($x);
allow if peer($p), holder($p), method($m), group($g), group_right($g, $m);
allow if peer($p), holder($p), method($m), group($g), group_prefix($g, $x), $m.starts_with($x);
deny if true;`

func unhexT(t *testing.T, s string) []byte {
	t.Helper()
	b, err := hex.DecodeString(s)
	if err != nil {
		t.Fatal(err)
	}
	return b
}

func TestTokensFromAdmin(t *testing.T) {
	var v tokenVectors
	readJSON(t, "../spec/vectors/tokens.json", &v)
	pub := ed25519.PublicKey(unhexT(t, v.RootPublicKey))
	parsed := map[string]*biscuit.Biscuit{}
	for name, h := range v.Tokens {
		raw := unhexT(t, h)
		if _, err := TokenPrecheck(raw, DefaultTokenLimits); err != nil {
			t.Fatalf("%s: precheck %v", name, err)
		}
		tok, err := biscuit.Unmarshal(raw)
		if err != nil {
			t.Fatal(err)
		}
		var ids []string
		for _, id := range tok.RevocationIds() {
			ids = append(ids, hex.EncodeToString(id))
		}
		if !slices.Equal(ids, v.RevocationIDs[name]) {
			t.Errorf("%s: Revocation-IDs %v", name, ids)
		}
		parsed[name] = tok
	}
	for _, c := range v.Cases {
		tm, err := time.Parse(time.RFC3339, c.Time)
		if err != nil {
			t.Fatal(err)
		}
		a, err := parsed[c.Token].Authorizer(pub, biscuit.WithWorldOptions(datalog.WithMaxFacts(1000), datalog.WithMaxIterations(100), datalog.WithMaxDuration(50*time.Millisecond)))
		if err != nil {
			t.Fatal(err)
		}
		code := fmt.Sprintf("peer(hex:%s); method(%q); time(%s); %s %s", c.Peer, c.Method, tm.UTC().Format(time.RFC3339), v.Authorizer, policies)
		pa, err := parser.FromStringAuthorizer(code)
		if err != nil {
			t.Fatal(err)
		}
		a.AddAuthorizer(pa)
		if got := a.Authorize() == nil; got != c.Allow {
			t.Errorf("%s (%s, %s): allowed=%v", c.Name, c.Token, c.Method, got)
		}
	}
}

func TestRevocationFromAdmin(t *testing.T) {
	var v tokenVectors
	readJSON(t, "../spec/vectors/tokens.json", &v)
	entry, err := DecodeValue(unhexT(t, v.Revocation.Entry))
	if err != nil {
		t.Fatal(err)
	}
	arr, ok := entry.([]any)
	if !ok || len(arr) != 4 {
		t.Fatalf("COSE_Sign1 expected: %#v", entry)
	}
	prot, _ := arr[0].([]byte)
	payload, _ := arr[2].([]byte)
	sig, _ := arr[3].([]byte)
	if want, _ := EncodeValue(map[any]any{int64(1): int64(-8)}); !bytes.Equal(prot, want) {
		t.Fatalf("protected %x", prot)
	}
	tbs, err := EncodeValue([]any{"Signature1", prot, []byte("alligator/2 revoke"), payload})
	if err != nil {
		t.Fatal(err)
	}
	if !ed25519.Verify(unhexT(t, v.RootPublicKey), tbs, sig) {
		t.Fatal("signature of the revocation invalid")
	}
	p, err := DecodeValue(payload)
	if err != nil {
		t.Fatal(err)
	}
	want, _ := EncodeValue([]any{unhexT(t, v.RootID), v.Revocation.Seq, unhexT(t, v.Revocation.RevocationID), v.Revocation.Until})
	if got, _ := EncodeValue(p); !bytes.Equal(got, want) || !bytes.Equal(payload, want) {
		t.Fatalf("Payload %x", payload)
	}
	bad := slices.Clone(sig)
	bad[0] ^= 1
	if ed25519.Verify(unhexT(t, v.RootPublicKey), tbs, bad) {
		t.Fatal("modified signature accepted")
	}
}

func TestTokenTextVectors(t *testing.T) {
	var v struct {
		TokenText struct {
			Valid []struct {
				Name  string `json:"name"`
				Text  string `json:"text"`
				Token string `json:"token"`
			} `json:"valid"`
			Invalid []struct {
				Name string `json:"name"`
				Text string `json:"text"`
			} `json:"invalid"`
		} `json:"token_text"`
	}
	readJSON(t, "../spec/vectors/tokens.json", &v)
	if len(v.TokenText.Valid) == 0 {
		t.Fatal("token_text missing")
	}
	for _, x := range v.TokenText.Valid {
		b, err := ParseTokenText(x.Text)
		if err != nil || hex.EncodeToString(b.Token) != x.Token {
			t.Errorf("%s: %v", x.Name, err)
		}
	}
	for _, x := range v.TokenText.Invalid {
		if _, err := ParseTokenText(x.Text); err == nil {
			t.Errorf("accepted: %s", x.Name)
		}
	}
}
