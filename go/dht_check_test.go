package alligator

// Whom to check next against the independent model (vectors/dht-check.json, SPEC 2.3).

import (
	"encoding/json"
	"fmt"
	"os"
	"testing"
)

func TestDHTCheckVectors(t *testing.T) {
	b, err := os.ReadFile("../spec/vectors/dht-check.json")
	if err != nil {
		t.Fatal(err)
	}
	var v struct {
		Cases []struct {
			Name  string
			Steps []struct {
				Event, Key, Source, Dropped string
				Urgent, Wanted, Ok, Paused  bool
				Clock                       int64
				Start                       []string
			}
		}
		Renewals [][4]any
	}
	if err := json.Unmarshal(b, &v); err != nil || len(v.Cases) == 0 || len(v.Renewals) == 0 {
		t.Fatalf("%d cases, %d renewals, %v", len(v.Cases), len(v.Renewals), err)
	}
	// every second time the sources that count no more are forgotten before each step (14.3); the
	// answers stay the same
	for n := range 2 * len(v.Cases) {
		c, sweep := v.Cases[n/2], n%2 == 1
		s := NewDHTChecks()
		for i, st := range c.Steps {
			at := fmt.Sprintf("%s, step %d, sweep %v", c.Name, i, sweep)
			if sweep {
				DHTCheckSweep(s, st.Clock)
			}
			switch st.Event {
			case "want":
				wanted, dropped := DHTCheckWant(s, st.Key, st.Source, st.Urgent, st.Clock)
				wantEqual(t, at, fmt.Sprint(wanted, dropped), fmt.Sprint(st.Wanted, st.Dropped))
			case "next":
				wantEqual(t, at, fmt.Sprint(DHTCheckNext(s, st.Clock)), fmt.Sprint(st.Start))
			case "done":
				DHTCheckDone(s, st.Key, st.Ok, st.Clock)
			case "forget":
				DHTCheckForget(s, st.Key)
			case "paused":
				wantEqual(t, at, DHTCheckPaused(s, st.Key, st.Clock), st.Paused)
			default:
				t.Fatalf("%s: %s", at, st.Event)
			}
		}
	}
	for _, r := range v.Renewals {
		n := func(i int) int64 { return int64(r[i].(float64)) }
		wantEqual(t, fmt.Sprint("renewal ", r), DHTRenewDue(n(0), n(1), n(2)), r[3])
	}
}

func TestDHTCheckMemory(t *testing.T) {
	s := NewDHTChecks()
	for i := range DHTCheckMemory + 1 {
		k := fmt.Sprint(i)
		DHTCheckWant(s, k, k, false, 0)
		DHTCheckNext(s, 0)
		DHTCheckDone(s, k, false, 0)
	}
	if len(s.failed) != 1 || len(s.sources) != 1 {
		t.Errorf("%d contacts and %d sources remembered", len(s.failed), len(s.sources))
	}
}
