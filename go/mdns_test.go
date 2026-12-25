package alligator

import (
	"bytes"
	"context"
	"encoding/hex"
	"encoding/json"
	"os"
	"testing"
	"time"
)

type mdnsVectors struct {
	NetKey []struct{ AppKey, KNet string } `json:"netKey"`
	Bid    []struct {
		AppKey, Seed, Profile, Bid string
		Day                        uint32
	} `json:"bid"`
	Query []struct {
		AppKey, Seed, Profile, Hex string
		Day                        uint32
		ID                         uint16
		Names                      []string
	} `json:"query"`
	Reply []struct {
		What, Query, Bid string
		Port             uint16
		IPs              []string `json:"ips"`
		ViaLoopback      bool
		Reply            *string
	} `json:"reply"`
	Result []struct {
		What, Response string
		ID             uint16
		Names          []string
		ViaLoopback    bool
		Addrs          *[]string
	} `json:"result"`
	Invalid []struct{ What, Hex string } `json:"invalid"`
}

func mdnsPeer(t *testing.T, seed, profile string) PeerID {
	s, _ := hex.DecodeString(seed)
	p := ProfileClassic
	if profile == "pq" {
		p = ProfilePQ
	}
	id, err := NewIdentity(s, p)
	if err != nil {
		t.Fatal(err)
	}
	return id.PeerID
}

func TestMDNSVectors(t *testing.T) {
	raw, err := os.ReadFile("../spec/vectors/mdns.json")
	if err != nil {
		t.Fatal(err)
	}
	var v mdnsVectors
	if err := json.Unmarshal(raw, &v); err != nil {
		t.Fatal(err)
	}
	for _, c := range v.NetKey {
		if hex.EncodeToString(NetKey(c.AppKey)) != c.KNet {
			t.Errorf("k_net %q", c.AppKey)
		}
	}
	for _, c := range v.Bid {
		if got := BlindedID(NetKey(c.AppKey), mdnsPeer(t, c.Seed, c.Profile), c.Day); got != c.Bid {
			t.Errorf("bid %s %d: %s", c.AppKey, c.Day, got)
		}
	}
	for _, c := range v.Query {
		b, names := MDNSQuery(NetKey(c.AppKey), mdnsPeer(t, c.Seed, c.Profile), c.Day, c.ID)
		if hex.EncodeToString(b) != c.Hex || len(names) != 3 || names[0] != c.Names[0] || names[2] != c.Names[2] {
			t.Errorf("question")
		}
	}
	for _, c := range v.Reply {
		q, _ := hex.DecodeString(c.Query)
		var ips [][]byte
		for _, s := range c.IPs {
			ips = append(ips, IPBytes(s))
		}
		r := MDNSReply(q, c.Bid, c.Port, ips, c.ViaLoopback)
		got := (*string)(nil)
		if r != nil {
			s := hex.EncodeToString(r)
			got = &s
			m, _ := DecodeDNS(r)
			if e, _ := EncodeDNS(m); !bytes.Equal(e, r) {
				t.Errorf("%s: round trip", c.What)
			}
		}
		if (got == nil) != (c.Reply == nil) || (got != nil && *got != *c.Reply) {
			t.Errorf("%s: reply %v", c.What, got)
		}
	}
	for _, c := range v.Result {
		resp, _ := hex.DecodeString(c.Response)
		r, ok := MDNSResult(resp, c.ID, c.Names, c.ViaLoopback)
		if ok != (c.Addrs != nil) {
			t.Errorf("%s: ok=%v", c.What, ok)
			continue
		}
		if !ok {
			continue
		}
		var texts []string
		for _, a := range r {
			s, _ := MultiaddrText(a)
			texts = append(texts, s)
		}
		if len(texts) != len(*c.Addrs) {
			t.Errorf("%s: %v", c.What, texts)
			continue
		}
		for i := range texts {
			if texts[i] != (*c.Addrs)[i] {
				t.Errorf("%s: %v", c.What, texts)
			}
		}
	}
	for _, c := range v.Invalid {
		b, _ := hex.DecodeString(c.Hex)
		if _, ok := DecodeDNS(b); ok {
			t.Errorf("valid: %s", c.What)
		}
	}
}

func TestMDNSLoopback(t *testing.T) {
	peer := mdnsPeer(t, "0202020202020202020202020202020202020202020202020202020202020202", "classic")
	kNet := NetKey("test")
	r, err := ServeMDNS(MDNSServeOptions{KNets: func() [][]byte { return [][]byte{kNet} }, Peer: peer, TCPPort: 4100, IPs: func() [][]byte { return [][]byte{IPBytes("127.0.0.1"), IPBytes("192.168.1.9")} }, Bind: "127.0.0.1:0"})
	if err != nil {
		t.Fatal(err)
	}
	defer CloseMDNS(r)
	to := r.Addr().String()
	ctx := context.Background()
	found, err := FindMDNS(ctx, MDNSFindOptions{KNet: kNet, Peer: peer, To: to, Timeout: 2 * time.Second})
	if err != nil || len(found) != 2 {
		t.Fatalf("found: %v %v", found, err)
	}
	if s, _ := MultiaddrText(found[0]); s != "/ip4/127.0.0.1/tcp/4100" {
		t.Errorf("address %s", s)
	}
	if f, _ := FindMDNS(ctx, MDNSFindOptions{KNet: NetKey("other"), Peer: peer, To: to, Timeout: 300 * time.Millisecond}); len(f) != 0 {
		t.Errorf("wrong appKey: %v", f)
	}
	yesterday := func() time.Time { return time.Now().Add(-24 * time.Hour) }
	if f, _ := FindMDNS(ctx, MDNSFindOptions{KNet: kNet, Peer: peer, To: to, Timeout: 2 * time.Second, Now: yesterday}); len(f) != 2 {
		t.Errorf("neighbouring day: %v", f)
	}
}
