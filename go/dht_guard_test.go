package alligator

import (
	"encoding/json"
	"net"
	"os"
	"testing"
)

type dhtGuardVectors struct {
	Limits map[string]int `json:"limits"`
	Cases  []struct {
		Case struct {
			What     string `json:"what"`
			Requests int    `json:"requestsPerIp"`
			Stores   int    `json:"storesPerIp"`
			Nonces   int    `json:"nonces"`
			PerNet   int    `json:"noncesPerNet"`
			Pings    int    `json:"pings"`
		} `json:"case"`
		Steps []struct {
			Event      string `json:"event"`
			IP         string `json:"ip"`
			Nonce      string `json:"nonce"`
			T          uint64 `json:"t"`
			Now        uint64 `json:"now"`
			Clock      int64  `json:"clock"`
			Want       any    `json:"want"`
			Remembered int    `json:"remembered"`
		} `json:"steps"`
	} `json:"cases"`
}

func TestDHTGuardVectors(t *testing.T) {
	b, err := os.ReadFile("../spec/vectors/dht-guard.json")
	if err != nil {
		t.Fatal(err)
	}
	var v dhtGuardVectors
	if err := json.Unmarshal(b, &v); err != nil {
		t.Fatal(err)
	}
	d := DefaultDHTGuardLimits()
	if l := v.Limits; len(l) != 6 || l["noncesPerNet"] != d.NoncesPerNet || l["timeWindowS"] != DHTTimeWindowS || l["requestsPerIp"] != d.RequestsPerIP || l["storesPerIp"] != d.StoresPerIP || l["nonces"] != d.Nonces || l["pings"] != d.Pings {
		t.Fatalf("limits: %v", l)
	}
	for _, c := range v.Cases {
		g := NewDHTGuard(DHTGuardLimits{c.Case.Requests, c.Case.Stores, c.Case.Nonces, c.Case.PerNet, c.Case.Pings})
		for i, s := range c.Steps {
			source, _ := ipKeyOf(net.ParseIP(s.IP))
			var got any
			switch s.Event {
			case "store":
				got = DHTAdmitStore(g, source, s.Clock)
			case "ping":
				got = DHTAdmitPing(g, s.Clock)
			default:
				got = string(DHTAdmit(g, source, dhtNetOf(source), s.Nonce, s.T, s.Now, s.Clock))
				if g.Remembered != s.Remembered {
					t.Errorf("%s, step %d: %d nonces, want %d", c.Case.What, i, g.Remembered, s.Remembered)
				}
			}
			if got != s.Want {
				t.Errorf("%s, step %d: %v, want %v", c.Case.What, i, got, s.Want)
			}
		}
	}
}
