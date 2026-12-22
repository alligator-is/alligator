package alligator

import (
	"encoding/hex"
	"encoding/json"
	"errors"
	"math"
	"os"
	"reflect"
	"testing"
)

type balanceWire struct {
	ID        string    `json:"id"`
	RttMs     float64   `json:"rttMs"`
	OwnOpen   uint64    `json:"ownOpen"`
	Load      any       `json:"load"`
	LoadAgeMs *float64  `json:"loadAgeMs"`
	Hw        any       `json:"hw"`
	Measured  *Measured `json:"measured"`
	State     string    `json:"state"`
	Groups    []string  `json:"groups"`
}

type balanceVectors struct {
	Choice []struct {
		Name      string        `json:"name"`
		Needs     any           `json:"needs"`
		Baseline  any           `json:"baseline"`
		Providers []balanceWire `json:"providers"`
		Expect    struct {
			Ranked []struct {
				ID   string  `json:"id"`
				Tier int     `json:"tier"`
				F    float64 `json:"f"`
				D    float64 `json:"d"`
				Cost float64 `json:"cost"`
			} `json:"ranked"`
			Excluded []struct {
				ID     string `json:"id"`
				Reason string `json:"reason"`
			} `json:"excluded"`
			Picks []struct {
				U1 float64 `json:"u1"`
				U2 float64 `json:"u2"`
				ID *string `json:"id"`
			} `json:"picks"`
			Keys []struct {
				Key string  `json:"key"`
				ID  *string `json:"id"`
			} `json:"keys"`
			Turns []*string `json:"turns"`
		} `json:"expect"`
	} `json:"choice"`
	Parse []struct {
		Name   string `json:"name"`
		What   string `json:"what"`
		Value  any    `json:"value"`
		OK     bool   `json:"ok"`
		Result any    `json:"result"`
	} `json:"parse"`
	Health []struct {
		Name   string `json:"name"`
		Events []struct {
			T       float64 `json:"t"`
			Outcome string  `json:"outcome"`
			Probe   bool    `json:"probe"`
			Query   string  `json:"query"`
		} `json:"events"`
	} `json:"health"`
	Retry []struct {
		Outcome    string `json:"outcome"`
		Idempotent bool   `json:"idempotent"`
		ItemSeen   bool   `json:"itemSeen"`
		Retry      bool   `json:"retry"`
	} `json:"retry"`
	Durations []struct {
		Ms    float64 `json:"ms"`
		Mean  float64 `json:"mean"`
		Count int     `json:"count"`
	} `json:"durations"`
}

func loadBalanceVectors(t *testing.T) balanceVectors {
	t.Helper()
	raw, err := os.ReadFile("../spec/vectors/balance.json")
	if err != nil {
		t.Fatal(err)
	}
	var v balanceVectors
	if err := json.Unmarshal(raw, &v); err != nil {
		t.Fatal(err)
	}
	return v
}

func balanceCandidate(t *testing.T, w balanceWire) *Candidate {
	id, _ := hex.DecodeString(w.ID)
	c := &Candidate{ID: id, RttMs: w.RttMs, OwnOpen: w.OwnOpen, Measured: w.Measured, State: w.State, Groups: w.Groups}
	if w.Load != nil {
		l, hw, err := ParseLoad(w.Load)
		if err != nil {
			t.Fatal(err)
		}
		c.Load, c.Hw = l, hw
	}
	if w.LoadAgeMs != nil {
		c.LoadAgeMs = *w.LoadAgeMs
	}
	if w.Hw != nil {
		hw, err := ParseHw(w.Hw)
		if err != nil {
			t.Fatal(err)
		}
		c.Hw = hw
	}
	return c
}

func idOf(r *Ranked) *string {
	if r == nil {
		return nil
	}
	s := hex.EncodeToString(r.Candidate.ID)
	return &s
}

func strOrNil(s *string) string {
	if s == nil {
		return "null"
	}
	return *s
}

func TestBalanceChoiceVectors(t *testing.T) {
	v := loadBalanceVectors(t)
	if len(v.Choice) < 10 {
		t.Fatalf("only %d cases", len(v.Choice))
	}
	for _, c := range v.Choice {
		needs := &Needs{}
		if c.Needs != nil {
			var err error
			if needs, err = ParseNeeds(c.Needs); err != nil {
				t.Fatalf("%s: %v", c.Name, err)
			}
		}
		var cands []*Candidate
		for _, p := range c.Providers {
			cands = append(cands, balanceCandidate(t, p))
		}
		var baseline *Requirement
		if c.Baseline != nil {
			var err error
			if baseline, err = ParseRequirement(c.Baseline, "baseline"); err != nil {
				t.Fatalf("%s: %v", c.Name, err)
			}
		}
		ranked, excluded := RankBaseline(cands, needs, baseline)
		if len(ranked) != len(c.Expect.Ranked) {
			t.Fatalf("%s: %d ranked, expected %d", c.Name, len(ranked), len(c.Expect.Ranked))
		}
		for i, e := range c.Expect.Ranked {
			r := ranked[i]
			if hex.EncodeToString(r.Candidate.ID) != e.ID || r.Tier != e.Tier || math.Abs(r.F-e.F) > 1e-6 || math.Abs(r.D-e.D) > 1e-6 || math.Abs(r.Cost-e.Cost) > 1e-6 {
				t.Errorf("%s #%d: %x tier %d f %v d %v cost %v, expected %+v", c.Name, i, r.Candidate.ID[:1], r.Tier, r.F, r.D, r.Cost, e)
			}
		}
		if len(excluded) != len(c.Expect.Excluded) {
			t.Fatalf("%s: %d excluded, expected %d", c.Name, len(excluded), len(c.Expect.Excluded))
		}
		for i, e := range c.Expect.Excluded {
			if hex.EncodeToString(excluded[i].ID) != e.ID || excluded[i].Reason != e.Reason {
				t.Errorf("%s: excluded %d %+v, expected %+v", c.Name, i, excluded[i], e)
			}
		}
		for _, p := range c.Expect.Picks {
			if got := idOf(PickTwo(ranked, p.U1, p.U2)); strOrNil(got) != strOrNil(p.ID) {
				t.Errorf("%s: pick %v %v → %s, expected %s", c.Name, p.U1, p.U2, strOrNil(got), strOrNil(p.ID))
			}
		}
		for _, k := range c.Expect.Keys {
			if got := idOf(ByKey(ranked, k.Key)); strOrNil(got) != strOrNil(k.ID) {
				t.Errorf("%s: key %q → %s, expected %s", c.Name, k.Key, strOrNil(got), strOrNil(k.ID))
			}
		}
		for turn, id := range c.Expect.Turns {
			if got := idOf(RoundRobin(ranked, turn)); strOrNil(got) != strOrNil(id) {
				t.Errorf("%s: turn %d → %s, expected %s", c.Name, turn, strOrNil(got), strOrNil(id))
			}
		}
	}
}

func TestBalanceParseVectors(t *testing.T) {
	for _, p := range loadBalanceVectors(t).Parse {
		var out any
		var err error
		switch p.What {
		case "load":
			var l *Load
			var hw *Hw
			l, hw, err = ParseLoad(p.Value)
			m := map[string]any{"load": l}
			if hw != nil {
				m["hw"] = hw
			}
			out = m
		case "hw":
			out, err = ParseHw(p.Value)
		default:
			out, err = ParseNeeds(p.Value)
		}
		if !p.OK {
			if !errors.Is(err, ErrBalanceFormat) {
				t.Errorf("%s: %v, expected balance-format", p.Name, err)
			}
			continue
		}
		if err != nil {
			t.Fatalf("%s: %v", p.Name, err)
		}
		raw, _ := json.Marshal(out)
		var got any
		_ = json.Unmarshal(raw, &got)
		if !reflect.DeepEqual(got, p.Result) {
			t.Errorf("%s: %s, expected %v", p.Name, raw, p.Result)
		}
	}
}

func TestBalanceHealthRetryDurations(t *testing.T) {
	v := loadBalanceVectors(t)
	for _, h := range v.Health {
		health := NewHealth()
		who := make([]byte, 32)
		for i := range who {
			who[i] = 9
		}
		for _, e := range h.Events {
			switch {
			case e.Outcome != "":
				health.NoteOutcome(who, e.Outcome, e.T)
			case e.Probe:
				health.StartProbe(who)
			default:
				if got := health.State(who, e.T); got != e.Query {
					t.Errorf("%s at %v: %s, expected %s", h.Name, e.T, got, e.Query)
				}
			}
		}
	}
	for _, r := range v.Retry {
		if MayRetry(r.Outcome, r.Idempotent, r.ItemSeen) != r.Retry {
			t.Errorf("retry %+v", r)
		}
	}
	var m *Measured
	for _, d := range v.Durations {
		m = NoteDuration(m, d.Ms)
		if math.Abs(m.Ms-d.Mean) > 1e-6 || m.Count != d.Count {
			t.Errorf("duration %+v: %+v", d, m)
		}
	}
}
