package alligator

import (
	"bytes"
	"encoding/hex"
	"errors"
	"reflect"
	"strings"
	"testing"
)

type mandateVectors struct {
	Seeds struct {
		Issuer  string `json:"issuer"`
		Partner string `json:"partner"`
	} `json:"seeds"`
	Cases []struct {
		Name        string `json:"name"`
		Entry       string `json:"entry"`
		IssuerPQKey string `json:"issuerPqKey"`
		Form        bool   `json:"form"`
		Valid       bool   `json:"valid"`
		Mandate     struct {
			Issuer  string    `json:"issuer"`
			Partner string    `json:"partner"`
			Scope   RootScope `json:"scope"`
			From    uint64    `json:"from"`
			Until   uint64    `json:"until"`
			Nonce   string    `json:"nonce"`
			ID      string    `json:"id"`
		} `json:"mandate"`
	} `json:"cases"`
	Holds []struct {
		Now   int64 `json:"now"`
		Holds bool  `json:"holds"`
	} `json:"holds"`
	Texts []struct {
		Name        string `json:"name"`
		Text        string `json:"text"`
		Mandate     string `json:"mandate"`
		IssuerPQKey string `json:"issuerPqKey"`
	} `json:"texts"`
}

func readMandateVectors(t *testing.T) mandateVectors {
	var v mandateVectors
	readJSON(t, "../spec/vectors/mandate.json", &v)
	return v
}

func TestMandateVectors(t *testing.T) {
	v := readMandateVectors(t)
	for _, c := range v.Cases {
		entry := unhexT(t, c.Entry)
		if _, ok := ReadMandate(entry); ok != c.Form {
			t.Errorf("%s: form %v", c.Name, ok)
		}
		m, err := VerifyMandate(entry, unhexOrNil(t, c.IssuerPQKey))
		if (err == nil) != c.Valid {
			t.Errorf("%s: %v", c.Name, err)
			continue
		}
		if err != nil {
			continue
		}
		w := c.Mandate
		want := Mandate{Issuer: unhexT(t, w.Issuer), Partner: unhexT(t, w.Partner), Scope: w.Scope, From: w.From, Until: w.Until, Nonce: unhexT(t, w.Nonce), ID: unhexT(t, w.ID)}
		if !reflect.DeepEqual(m, want) {
			t.Errorf("%s: %+v, expected %+v", c.Name, m, want)
		}
		// the same content gives the same payload, and so the same ID, in every language
		if p, err := mandatePayload(m); err != nil || !bytes.Contains(entry, p) {
			t.Errorf("%s: payload %s %v", c.Name, hex.EncodeToString(p), err)
		}
	}
	m, _ := ReadMandate(unhexT(t, v.Cases[0].Entry))
	for _, h := range v.Holds {
		if got := MandateHolds(m, h.Now); got != h.Holds {
			t.Errorf("at %d: %v", h.Now, got)
		}
	}
}

func TestSignMandate(t *testing.T) {
	v := readMandateVectors(t)
	for _, profile := range []Profile{ProfileClassic, ProfilePQ} {
		root, err := NewRootKey(unhexT(t, v.Seeds.Issuer), profile)
		if err != nil {
			t.Fatal(err)
		}
		partner, err := NewRootKey(unhexT(t, v.Seeds.Partner), profile)
		if err != nil {
			t.Fatal(err)
		}
		good := Mandate{Partner: partner.ID, Scope: RootScope{Prefixes: []string{"shop."}, Groups: []string{}, MaxDays: 30}, From: 1000, Until: 2000}
		var ids [2][]byte
		for i := range ids {
			b, err := SignMandate(root, good)
			if err != nil {
				t.Fatal(err)
			}
			m, err := VerifyMandate(b, root.PQKey)
			if err != nil || !bytes.Equal(m.Issuer, root.ID) || !bytes.Equal(m.Partner, partner.ID) || !reflect.DeepEqual(m.Scope, good.Scope) || len(m.ID) != 64 {
				t.Fatalf("%v: %+v %v", profile, m, err)
			}
			ids[i] = m.ID
		}
		if bytes.Equal(ids[0], ids[1]) {
			t.Errorf("%v: two mandates with the same ID", profile)
		}
		// nothing is signed that no node accepts
		for name, change := range map[string]func(*Mandate){
			"all methods":   func(m *Mandate) { m.Scope.Prefixes = []string{""} },
			"admin":         func(m *Mandate) { m.Scope.Prefixes = []string{"admin."} },
			"31 days":       func(m *Mandate) { m.Scope.MaxDays = 31 },
			"without days":  func(m *Mandate) { m.Scope.MaxDays = 0 },
			"negative days": func(m *Mandate) { m.Scope.MaxDays = -1 },
			"nothing":       func(m *Mandate) { m.Scope.Prefixes = nil },
			"no time":       func(m *Mandate) { m.Until = m.From },
			"366 days":      func(m *Mandate) { m.Until = m.From + 366*86_400 },
			"itself":        func(m *Mandate) { m.Partner = root.ID },
		} {
			m := good
			change(&m)
			if _, err := SignMandate(root, m); !errors.Is(err, ErrMandate) {
				t.Errorf("%v: %s: %v", profile, name, err)
			}
		}
	}
	if _, ok := ReadMandate(make([]byte, MaxMandateSize+1)); ok {
		t.Error("too large and read")
	}
}

func TestMandateText(t *testing.T) {
	for _, c := range readMandateVectors(t).Texts {
		b, err := ParseMandateText(c.Text)
		if (err == nil) != (c.Mandate != "") {
			t.Errorf("%s: %v", c.Name, err)
		}
		if err != nil || c.Mandate == "" {
			continue
		}
		if !bytes.Equal(b.Mandate, unhexT(t, c.Mandate)) || !bytes.Equal(b.IssuerPQKey, unhexOrNil(t, c.IssuerPQKey)) {
			t.Errorf("%s: other bytes", c.Name)
		}
		if got := MandateText(b); got != strings.ToLower(strings.TrimSpace(c.Text)) {
			t.Errorf("%s: %s", c.Name, got)
		}
	}
}
