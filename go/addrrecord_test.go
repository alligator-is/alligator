package alligator

import (
	"bytes"
	"encoding/hex"
	"testing"
)

type arVecFile struct {
	Valid []struct {
		Name     string   `json:"name"`
		Seed     string   `json:"seed"`
		Profile  string   `json:"profile"`
		NowMs    uint64   `json:"now_ms"`
		Addrs    []string `json:"addrs"`
		TTL      uint64   `json:"ttl"`
		StaticEK bool     `json:"static_ek"`
		PeerID   string   `json:"peer_id"`
		Record   string   `json:"record"`
	} `json:"valid"`
	Invalid []struct {
		Name   string `json:"name"`
		Record string `json:"record"`
	} `json:"invalid"`
	Parse []struct {
		Name   string `json:"name"`
		Record string `json:"record"`
	} `json:"parse_valid"`
	Store []struct {
		Name     string `json:"name"`
		Capacity int    `json:"capacity"`
		Steps    []struct {
			Op     string `json:"op"`
			Record string `json:"record"`
			PeerID string `json:"peer_id"`
			NowMs  uint64 `json:"now_ms"`
			Result string `json:"result"`
		} `json:"steps"`
	} `json:"store"`
}

func TestAddressRecordVectors(t *testing.T) {
	var v arVecFile
	readJSON(t, "../spec/vectors/address-record.json", &v)
	for _, x := range v.Valid {
		p := ProfileClassic
		if x.Profile == "pq" {
			p = ProfilePQ
		}
		id, err := NewIdentity(unhexT(t, x.Seed), p)
		if err != nil {
			t.Fatal(err)
		}
		var addrs [][]byte
		for _, a := range x.Addrs {
			addrs = append(addrs, mustMa(t, a))
		}
		rec, err := CreateAddressRecord(id, addrs, x.TTL, x.NowMs, x.StaticEK)
		if err != nil || hex.EncodeToString(rec) != x.Record {
			t.Fatalf("%s: %v", x.Name, err)
		}
		r, err := ParseAddressRecord(rec)
		if err != nil || hex.EncodeToString([]byte(r.PeerID)) != x.PeerID || r.Seq != x.NowMs || r.TTL != x.TTL || len(r.Addrs) != len(addrs) || (r.StaticEK != nil) != x.StaticEK {
			t.Fatalf("%s: %+v %v", x.Name, r, err)
		}
		for i := range addrs {
			if !bytes.Equal(r.Addrs[i], addrs[i]) {
				t.Fatal(x.Name, i)
			}
		}
	}
	for _, x := range v.Invalid {
		if _, err := ParseAddressRecord(unhexT(t, x.Record)); err == nil {
			t.Fatalf("accepted: %s", x.Name)
		}
	}
	for _, x := range v.Parse {
		if _, err := ParseAddressRecord(unhexT(t, x.Record)); err != nil {
			t.Fatalf("rejected: %s", x.Name)
		}
	}
	for _, c := range v.Store {
		b := NewAddressBook(c.Capacity)
		for i, s := range c.Steps {
			switch s.Op {
			case "put":
				if _, res := PutAddressRecord(b, unhexT(t, s.Record), s.NowMs); res != s.Result {
					t.Fatalf("%s, step %d: %s instead of %s", c.Name, i, res, s.Result)
				}
			case "get":
				rec, _, ok := GetAddressRecord(b, PeerID(unhexT(t, s.PeerID)), s.NowMs)
				if hex.EncodeToString(rec) != s.Record || ok != (s.Record != "") {
					t.Fatalf("%s, step %d: %x", c.Name, i, rec)
				}
			}
		}
	}
}
