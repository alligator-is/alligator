package alligator

import (
	"encoding/hex"
	"encoding/json"
	"maps"
	"os"
	"slices"
	"testing"
)

type dhtTableVectors struct {
	Limits map[string]uint64 `json:"limits"`
	Cases  []struct {
		Case struct {
			Name      string `json:"name"`
			Self      string `json:"self"`
			PerSubnet int    `json:"perSubnet"`
			LAN       bool   `json:"lan"`
			Loopback  bool   `json:"loopback"`
			MaxStored int    `json:"maxStored"`
			PerIP     int    `json:"maxStoredPerIp"`
		} `json:"case"`
		Steps []json.RawMessage `json:"steps"`
	} `json:"cases"`
}

type dhtTableStep struct {
	Event  string `json:"event"`
	Now    uint64 `json:"now"`
	Node   []any  `json:"node"`
	ID     string `json:"id"`
	Target string `json:"target"`
	N      int    `json:"n"`
	Seq    uint64 `json:"seq"`
	Exp    uint64 `json:"exp"`
	Entry  string `json:"entry"`
	IP     string `json:"ip"`
	Valid  bool   `json:"valid"`
}

func dhtVectorNode(t *testing.T, v []any) DHTNode {
	t.Helper()
	id := unhexT(t, v[0].(string))
	n := DHTNode{ID: id, PeerID: PeerID(id), IP: unhexT(t, v[1].(string)), Port: uint16(v[2].(float64))}
	if tcp, ok := v[3].(float64); ok {
		n.TCPPort = uint16(tcp)
	}
	return n
}

func dhtNodeJSON(n *DHTNode) []any {
	if n == nil {
		return nil
	}
	var tcp any
	if n.TCPPort != 0 {
		tcp = n.TCPPort
	}
	return []any{hex.EncodeToString(n.ID), hex.EncodeToString(n.IP), n.Port, tcp}
}

func dhtListJSON(list []DHTTableContact) []any {
	out := []any{}
	for _, c := range list {
		var moved any
		if c.Moved != nil {
			moved = dhtNodeJSON(c.Moved)[1:]
		}
		out = append(out, append(dhtNodeJSON(&c.Node), c.LastSeen, c.Fails, moved))
	}
	return out
}

func dhtTableJSON(t *DHTTable) []any {
	out := []any{}
	for i, b := range t.Buckets {
		if len(b.Contacts)+len(b.Replacements) > 0 {
			out = append(out, []any{i, dhtListJSON(b.Contacts), dhtListJSON(b.Replacements)})
		}
	}
	return out
}

func dhtStoreJSON(s *DHTStore) map[string]any {
	entries, sources := []any{}, []any{}
	for _, k := range slices.Sorted(maps.Keys(s.Entries)) {
		e := s.Entries[k]
		entries = append(entries, []any{hex.EncodeToString([]byte(k)), e.Seq, e.Exp, hex.EncodeToString(e.Entry)})
	}
	for _, k := range slices.Sorted(maps.Keys(s.Sources)) {
		sources = append(sources, []any{hex.EncodeToString([]byte(k)), s.Sources[k]})
	}
	return map[string]any{"entries": entries, "sources": sources}
}

func dhtRunStep(t *testing.T, table *DHTTable, store *DHTStore, st dhtTableStep) map[string]any {
	t.Helper()
	switch st.Event {
	case "candidate":
		return map[string]any{"ping": dhtNodeJSON(DHTCandidate(table, dhtVectorNode(t, st.Node)))}
	case "pong":
		return map[string]any{"ping": dhtNodeJSON(DHTAnswered(table, dhtVectorNode(t, st.Node), st.Now))}
	case "fail":
		return map[string]any{"ping": dhtNodeJSON(DHTFailed(table, dhtVectorNode(t, st.Node)))}
	case "remove":
		return map[string]any{"ping": dhtNodeJSON(DHTRemove(table, unhexT(t, st.ID)))}
	case "nearest":
		target, ids := unhexT(t, st.Target), []any{}
		for _, n := range DHTNearest(table, target, st.N) {
			ids = append(ids, hex.EncodeToString(n.ID))
		}
		return map[string]any{"nearest": ids, "closer": DHTCloserCount(table, target)}
	case "store":
		target, checks := unhexT(t, st.Target), 0
		put := DHTPut{Target: target, Seq: st.Seq, Exp: st.Exp, Entry: unhexT(t, st.Entry), IP: unhexT(t, st.IP), Closer: DHTCloserCount(table, target)}
		result := DHTStorePut(store, put, func() bool { checks++; return st.Valid }, st.Now)
		if checks > 1 {
			t.Fatal("signature checked more than once")
		}
		return map[string]any{"result": result, "checked": checks == 1}
	case "read":
		var entry any
		if e, ok := DHTStoreGet(store, unhexT(t, st.Target), st.Now); ok {
			entry = hex.EncodeToString(e)
		}
		return map[string]any{"entry": entry}
	case "sweep":
		return map[string]any{"dropped": DHTStoreSweep(store, st.Now)}
	}
	t.Fatalf("unknown event %s", st.Event)
	return nil
}

func TestDHTTableVectors(t *testing.T) {
	raw, err := os.ReadFile("../spec/vectors/dht-table.json")
	if err != nil {
		t.Fatal(err)
	}
	var v dhtTableVectors
	if err := json.Unmarshal(raw, &v); err != nil {
		t.Fatal(err)
	}
	limits := map[string]uint64{
		"bucketSize": DHTBucketSize, "replacements": DHTReplacements, "maxFails": DHTMaxFails, "perSubnet": DHTPerSubnet,
		"maxStored": DHTMaxStored, "maxStoredPerIp": DHTMaxStoredPerIP, "maxCloser": DHTMaxCloser,
		"maxSeqAheadMs": DHTMaxSeqAheadMs, "maxExpAheadMs": DHTMaxExpAheadMs,
	}
	if !maps.Equal(v.Limits, limits) || len(v.Cases) == 0 {
		t.Fatalf("header of the vectors does not match: %v", v.Limits)
	}
	for _, c := range v.Cases {
		h := c.Case
		table := NewDHTTable(unhexT(t, h.Self), DHTTableOptions{PerSubnet: h.PerSubnet, LAN: h.LAN, Loopback: h.Loopback})
		store := NewDHTStore(h.MaxStored, h.PerIP)
		for i, raw := range c.Steps {
			var st dhtTableStep
			var want map[string]json.RawMessage
			if json.Unmarshal(raw, &st) != nil || json.Unmarshal(raw, &want) != nil {
				t.Fatalf("%s, step %d: not readable", h.Name, i+1)
			}
			got := dhtRunStep(t, table, store, st)
			if want["table"] != nil {
				got["table"] = dhtTableJSON(table)
			}
			if want["store"] != nil {
				got["store"] = dhtStoreJSON(store)
			}
			for k, g := range got {
				if !jsonEqual(t, g, want[k]) {
					j, _ := json.Marshal(g)
					t.Fatalf("%s, step %d (%s), %s:\n got %s\nwant %s", h.Name, i+1, st.Event, k, j, want[k])
				}
			}
		}
	}
}

func TestDHTTableKeepsItsOwnCopy(t *testing.T) {
	table := NewDHTTable(make([]byte, 2), DHTTableOptions{PerSubnet: DHTPerSubnet})
	node := DHTNode{ID: []byte{0x80, 1}, IP: []byte{192, 0, 2, 1}, Port: 4001}
	DHTAnswered(table, node, 1)
	node.ID[0], node.IP[0] = 0, 0
	got := DHTNearest(table, []byte{0x80, 1}, 1)
	if len(got) != 1 || got[0].ID[0] != 0x80 || got[0].IP[0] != 192 {
		t.Fatalf("the table shares memory with the caller: %v", got)
	}
}
