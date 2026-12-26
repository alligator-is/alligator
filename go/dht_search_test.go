package alligator

// Search order, times of publishing and dht.cache against the independent model
// (vectors/dht-search.json, SPEC 2.4).

import (
	"bytes"
	"encoding/hex"
	"net"
	"os"
	"path/filepath"
	"reflect"
	"slices"
	"strconv"
	"strings"
	"testing"
	"time"
)

type dhtSearchVectors struct {
	Searches, PathSearches []struct {
		Name, Target, Self string
		Paths              int
		Start, Found       []string
		Steps              []struct {
			Event, ID  string
			Named, Ask []string
			Done       bool
		}
	}
	SubnetSearches []struct {
		Name, Target, Self string
		Paths, PerSubnet   int
		Start, Found       []string
		Steps              []struct {
			Event, ID  string
			Named, Ask []string
			Done       bool
		}
	}
	StartRetries [][2]int
	Buckets      [][]any
	Schedules    []struct {
		Name  string
		Steps []struct {
			Event  string
			Now    uint64
			Random float64
			Day    *uint32
			OK     bool
			Days   [][]any
		}
	}
	SearchDays [][]any
	Caches     []struct {
		Name                  string
		Now                   uint64
		Table, Before, Merged [][]any
		File                  string
	}
	BadCaches [][2]string
}

func dhtSearchVector(t *testing.T) dhtSearchVectors {
	t.Helper()
	var v dhtSearchVectors
	readJSON(t, "../spec/vectors/dht-search.json", &v)
	return v
}

func TestDHTSearchVectors(t *testing.T) {
	node := func(text string) DHTNode { // "<id>" has port 4100, or "<id>@<port>"
		id, at, other := strings.Cut(text, "@")
		port := 4100
		if other {
			port, _ = strconv.Atoi(at)
		}
		b := unhexT(t, id)
		return DHTNode{ID: b, PeerID: PeerID(b), IP: []byte{203, 0, 113, 1}, Port: uint16(port)}
	}
	nodes := func(ids []string) []DHTNode {
		var out []DHTNode
		for _, id := range ids {
			out = append(out, node(id))
		}
		return out
	}
	ids := func(nodes []DHTNode) []string {
		out := []string{}
		for _, n := range nodes {
			text := hex.EncodeToString(n.ID)
			if n.Port != 4100 {
				text += "@" + strconv.Itoa(int(n.Port))
			}
			out = append(out, text)
		}
		return out
	}
	v := dhtSearchVector(t)
	if len(v.Searches) == 0 || len(v.PathSearches) == 0 || len(v.Buckets) == 0 {
		t.Fatal("no vectors")
	}
	for _, c := range append(v.Searches, v.PathSearches...) {
		s := NewDHTSearch(unhexT(t, c.Target), unhexT(t, c.Self), nodes(c.Start), c.Paths, 0)
		for i, st := range c.Steps {
			switch st.Event {
			case "answered":
				DHTSearchAnswered(s, node(st.ID), nodes(st.Named))
			case "slow":
				DHTSearchSlow(s, node(st.ID))
			case "failed":
				DHTSearchFailed(s, node(st.ID))
			}
			if ask, done := ids(DHTSearchNext(s)), DHTSearchDone(s); !slices.Equal(ask, st.Ask) || done != st.Done {
				t.Errorf("%s, step %d: ask %v, done %v; want %v, %v", c.Name, i, ask, done, st.Ask, st.Done)
			}
		}
		if found := ids(DHTSearchFound(s)); !slices.Equal(found, c.Found) {
			t.Errorf("%s: found %v, want %v", c.Name, found, c.Found)
		}
	}
	for _, b := range v.Buckets {
		self, bucket := unhexT(t, b[0].(string)), int(b[1].(float64))
		got := DHTBucketTarget(self, bucket, unhexT(t, b[2].(string)))
		if hex.EncodeToString(got) != b[3] || DHTCommonBits(self, got) != bucket {
			t.Errorf("target in bucket %d: %x, want %v", bucket, got, b[3])
		}
	}
}

// Few of one subnet: attackers with many IDs near the target do not take every place (DX1).
func TestDHTSubnetVectors(t *testing.T) {
	node := func(text string) DHTNode { // "<id> <ip>"
		id, ip, _ := strings.Cut(text, " ")
		addr := net.ParseIP(ip)
		if v4 := addr.To4(); v4 != nil {
			addr = v4
		}
		b := unhexT(t, id)
		return DHTNode{ID: b, PeerID: PeerID(b), IP: addr, Port: 4100}
	}
	nodes := func(texts []string) []DHTNode {
		var out []DHTNode
		for _, x := range texts {
			out = append(out, node(x))
		}
		return out
	}
	texts := func(nodes []DHTNode) []string {
		out := []string{}
		for _, n := range nodes {
			out = append(out, hex.EncodeToString(n.ID)+" "+n.IP.String())
		}
		return out
	}
	v := dhtSearchVector(t)
	if len(v.SubnetSearches) == 0 {
		t.Fatal("no vectors")
	}
	for _, c := range v.SubnetSearches {
		s := NewDHTSearch(unhexT(t, c.Target), unhexT(t, c.Self), nodes(c.Start), c.Paths, c.PerSubnet)
		for i, st := range c.Steps {
			switch st.Event {
			case "answered":
				DHTSearchAnswered(s, node(st.ID), nodes(st.Named))
			case "slow":
				DHTSearchSlow(s, node(st.ID))
			case "failed":
				DHTSearchFailed(s, node(st.ID))
			}
			if ask, done := texts(DHTSearchNext(s)), DHTSearchDone(s); !slices.Equal(ask, st.Ask) || done != st.Done {
				t.Errorf("%s, step %d: ask %v, done %v; want %v, %v", c.Name, i, ask, done, st.Ask, st.Done)
			}
		}
		if found := texts(DHTSearchFound(s)); !slices.Equal(found, c.Found) {
			t.Errorf("%s: found %v, want %v", c.Name, found, c.Found)
		}
	}
}

func TestDHTScheduleVectors(t *testing.T) {
	v := dhtSearchVector(t)
	if len(v.Schedules) == 0 || len(v.SearchDays) == 0 {
		t.Fatal("no vectors")
	}
	for _, c := range v.Schedules {
		s := DHTSchedule{}
		for i, st := range c.Steps {
			switch st.Event {
			case "due":
				day, ok := DHTScheduleDue(s, st.Now, st.Random)
				if ok != (st.Day != nil) || (ok && day != *st.Day) {
					t.Errorf("%s, step %d: due %d %v, want %v", c.Name, i, day, ok, st.Day)
				}
			case "done":
				DHTScheduleDone(s, *st.Day, st.Now, st.OK)
			case "changed":
				DHTScheduleChanged(s, st.Now, st.Random)
			}
			want := DHTSchedule{}
			for _, d := range st.Days {
				want[uint32(d[0].(float64))] = DHTPlanned{Due: uint64(d[1].(float64)), Fails: int(d[2].(float64)), Out: d[3].(bool)}
			}
			if !reflect.DeepEqual(s, want) {
				t.Errorf("%s, step %d: %v, want %v", c.Name, i, s, want)
			}
		}
	}
	for _, x := range v.SearchDays {
		var want []uint32
		for _, d := range x[1].([]any) {
			want = append(want, uint32(d.(float64)))
		}
		if got := DHTSearchDays(uint64(x[0].(float64))); !slices.Equal(got, want) {
			t.Errorf("days at %v: %v, want %v", x[0], got, want)
		}
	}
	var waits []time.Duration
	for _, n := range []int{1, 2, 3, 4, 5, 6, 100} {
		waits = append(waits, DHTRetry(n)/time.Minute)
	}
	wantEqual(t, "waiting times", waits, []time.Duration{1, 2, 4, 8, 10, 10, 10})
	for _, x := range v.StartRetries {
		wantEqual(t, "waiting time without a start contact", DHTStartRetry(x[0]).Milliseconds(), int64(x[1]))
	}
}

func TestDHTCacheVectors(t *testing.T) {
	list := func(rows [][]any) []DHTCached {
		out := []DHTCached{}
		for _, r := range rows {
			out = append(out, DHTCached{PeerID: PeerID(unhexT(t, r[0].(string))), IP: unhexT(t, r[1].(string)), Port: uint16(r[2].(float64)), Seen: uint64(r[3].(float64))})
		}
		return out
	}
	v := dhtSearchVector(t)
	if len(v.Caches) == 0 || len(v.BadCaches) == 0 {
		t.Fatal("no vectors")
	}
	file := filepath.Join(t.TempDir(), DHTCacheFile)
	for _, c := range v.Caches {
		want := list(c.Merged)
		merged := DHTCacheMerge(list(c.Table), list(c.Before), c.Now)
		wantEqual(t, c.Name, merged, want)
		if b, err := EncodeDHTCache(merged); err != nil || hex.EncodeToString(b) != c.File {
			t.Errorf("%s: file %x (%v), want %s", c.Name, b, err, c.File)
		}
		if read, err := DecodeDHTCache(unhexT(t, c.File)); err != nil || !reflect.DeepEqual(read, want) {
			t.Errorf("%s: read %v (%v)", c.Name, read, err)
		}
		if err := SaveDHTCache(file, merged); err != nil {
			t.Fatal(err)
		}
		if got := LoadDHTCache(file, c.Now); len(got) != len(want) || (len(want) > 0 && !reflect.DeepEqual(got, want)) {
			t.Errorf("%s: from the file %v", c.Name, got)
		}
	}
	for _, c := range v.BadCaches {
		b := unhexT(t, c[1])
		if got, err := DecodeDHTCache(b); err == nil {
			t.Errorf("%s: read as %v", c[0], got)
		}
		if err := os.WriteFile(file, bytes.Clone(b), 0o600); err != nil {
			t.Fatal(err)
		}
		if got := LoadDHTCache(file, 0); len(got) != 0 {
			t.Errorf("%s: contacts %v", c[0], got)
		}
	}
	if err := SaveDHTCache(file, nil); err != nil {
		t.Error(err)
	}
	if _, err := os.Stat(file); !os.IsNotExist(err) {
		t.Errorf("no contacts, no file: %v", err)
	}
	wantEqual(t, "without a file", len(LoadDHTCache(file, 0)), 0)
}
