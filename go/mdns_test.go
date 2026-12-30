package alligator

import (
	"bytes"
	"context"
	"encoding/hex"
	"encoding/json"
	"net"
	"os"
	"slices"
	"strconv"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

type mdnsVectors struct {
	NetKey []struct{ AppKey, KNet string } `json:"netKey"`
	Bid    []struct {
		AppKey, Seed, Profile, Bid string
		Day                        uint32
	} `json:"bid"`
	Days []struct {
		NowMs int64
		Days  []uint32
	} `json:"days"`
	Near []struct {
		IP   string
		Own  []string
		Near bool
	} `json:"near"`
	Query []struct {
		AppKey, Seed, Profile, Hex string
		NowMs                      int64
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
	for _, c := range v.Days {
		if got := MDNSDays(c.NowMs); !slices.Equal(got, c.Days) {
			t.Errorf("days at %d: %v", c.NowMs, got)
		}
	}
	for _, c := range v.Near {
		var own [][]byte
		for _, s := range c.Own {
			own = append(own, IPBytes(s))
		}
		if MDNSNear(IPBytes(c.IP), own) != c.Near {
			t.Errorf("near: %s, %v", c.IP, c.Own)
		}
	}
	for _, c := range v.Query {
		b, names := MDNSQuery(NetKey(c.AppKey), mdnsPeer(t, c.Seed, c.Profile), MDNSDays(c.NowMs), c.ID)
		if hex.EncodeToString(b) != c.Hex || !slices.Equal(names, c.Names) {
			t.Errorf("question")
		}
	}
	for _, c := range v.Reply {
		q, _ := hex.DecodeString(c.Query)
		var ips [][]byte
		for _, s := range c.IPs {
			ips = append(ips, IPBytes(s))
		}
		r := MDNSReply(q, c.Bid, c.Port, func() [][]byte { return ips }, c.ViaLoopback)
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

// findOne searches until the first answer; it waits long only for one that must come (PLANUNG CI43).
func findOne(o MDNSFindOptions, comes bool) ([][]byte, error) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	o.Timeout, o.Found = 300*time.Millisecond, func([][]byte) { cancel() }
	if comes {
		o.Timeout = 20 * time.Second
	}
	return FindMDNS(ctx, o)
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
	found, err := findOne(MDNSFindOptions{KNet: kNet, Peer: peer, To: to}, true)
	if err != nil || len(found) != 2 {
		t.Fatalf("found: %v %v", found, err)
	}
	if s, _ := MultiaddrText(found[0]); s != "/ip4/127.0.0.1/tcp/4100" {
		t.Errorf("address %s", s)
	}
	if f, _ := findOne(MDNSFindOptions{KNet: NetKey("other"), Peer: peer, To: to}, false); len(f) != 0 {
		t.Errorf("wrong appKey: %v", f)
	}
}

var mdnsMidnight = time.Unix(20_808*86_400, 0)

// TestMDNSMidnight: around midnight a clock that is off by a few minutes finds the peer nevertheless.
func TestMDNSMidnight(t *testing.T) {
	peer, kNet := dhtTestID(t, 2).PeerID, NetKey("test")
	var node atomic.Int64
	node.Store(120)
	r, err := ServeMDNS(MDNSServeOptions{KNets: func() [][]byte { return [][]byte{kNet} }, Peer: peer, TCPPort: 4100, IPs: func() [][]byte { return [][]byte{IPBytes("127.0.0.1")} },
		Bind: "127.0.0.1:0", Now: func() time.Time { return mdnsMidnight.Add(time.Duration(node.Load()) * time.Second) }})
	if err != nil {
		t.Fatal(err)
	}
	defer CloseMDNS(r)
	at := func(s int, comes bool) int {
		f, _ := findOne(MDNSFindOptions{KNet: kNet, Peer: peer, To: r.Addr().String(),
			Now: func() time.Time { return mdnsMidnight.Add(time.Duration(s) * time.Second) }}, comes)
		return len(f)
	}
	if at(-60, true) != 1 {
		t.Error("the clock of the searcher is behind")
	}
	node.Store(-60)
	if at(120, true) != 1 {
		t.Error("the clock of the searcher is ahead")
	}
	if at(43_200, false) != 0 {
		t.Error("by day only the name of today")
	}
}

// TestMDNSFalseAnswers: a false answer that comes first does not hide the real one, and nobody outside
// the LAN is dialled.
func TestMDNSFalseAnswers(t *testing.T) {
	peer, kNet := dhtTestID(t, 2).PeerID, NetKey("test")
	listen := func() net.PacketConn {
		c, err := net.ListenPacket("udp4", "127.0.0.1:0")
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { c.Close() })
		return c
	}
	s := listen()
	var others []net.PacketConn
	for range 6 {
		others = append(others, listen())
	}
	type send func(from net.PacketConn, ip string)
	var script atomic.Pointer[func(send)]
	go func() {
		buf := make([]byte, 9001)
		for {
			n, from, err := s.ReadFrom(buf)
			if err != nil {
				return
			}
			q := bytes.Clone(buf[:n])
			(*script.Load())(func(c net.PacketConn, ip string) {
				c.WriteTo(MDNSReply(q, BlindedID(kNet, peer, MDNSDay(time.Now().UnixMilli())), 4100, func() [][]byte { return [][]byte{IPBytes(ip)} }, false), from)
			})
		}
	}()
	// ends with the real answer, which always comes last; the deadline is only for a test that fails
	find := func(f func(send)) []string {
		script.Store(&f)
		ctx, cancel := context.WithCancel(context.Background())
		defer cancel()
		var parts []string
		all, err := FindMDNS(ctx, MDNSFindOptions{KNet: kNet, Peer: peer, To: s.LocalAddr().String(), Timeout: 20 * time.Second, Found: func(a [][]byte) {
			for _, x := range a {
				text, _ := MultiaddrText(x)
				ip := strings.TrimSuffix(strings.TrimPrefix(text, "/ip4/"), "/tcp/4100")
				parts = append(parts, ip)
				if ip == "192.168.1.9" {
					cancel()
				}
			}
		}})
		if err != nil || len(all) != len(parts) {
			t.Fatal(all, parts, err)
		}
		return parts
	}
	later := func(send send) { time.Sleep(50 * time.Millisecond); send(s, "192.168.1.9") }
	wantEqual(t, "both", find(func(send send) { send(others[0], "10.9.9.9"); later(send) }), []string{"10.9.9.9", "192.168.1.9"})
	wantEqual(t, "one sender counts once", find(func(send send) {
		for i := range 8 {
			send(others[0], "10.9.9."+strconv.Itoa(i+1))
		}
		later(send)
	}), []string{"10.9.9.1", "192.168.1.9"})
	wantEqual(t, "outside the LAN", find(func(send send) {
		for _, o := range others {
			send(o, "203.0.113.9")
		}
		later(send)
	}), []string{"192.168.1.9"})
	began := time.Now()
	if got := find(func(send send) {
		for i, o := range others {
			send(o, "10.9.9."+strconv.Itoa(i+1))
		}
	}); len(got) != MDNSAnswers || time.Since(began) > 15*time.Second {
		t.Errorf("four senders are enough: %v after %v", got, time.Since(began))
	}
}

// TestMDNSRepeats: one that repeats a question gets at most five answers in a second.
func TestMDNSRepeats(t *testing.T) {
	peer, kNet := dhtTestID(t, 2).PeerID, NetKey("test")
	r, err := ServeMDNS(MDNSServeOptions{KNets: func() [][]byte { return [][]byte{kNet} }, Peer: peer, TCPPort: 4100, IPs: func() [][]byte { return [][]byte{IPBytes("127.0.0.1")} },
		Bind: "127.0.0.1:0", Now: func() time.Time { return mdnsMidnight.Add(12 * time.Hour) }})
	if err != nil {
		t.Fatal(err)
	}
	defer CloseMDNS(r)
	c, err := net.Dial("udp4", r.Addr().String())
	if err != nil {
		t.Fatal(err)
	}
	defer c.Close()
	q, _ := MDNSQuery(kNet, peer, []uint32{20_808}, 7)
	for range 12 {
		c.Write(q)
	}
	c.SetReadDeadline(time.Now().Add(20 * time.Second))
	got := 0
	for buf := make([]byte, 9001); ; {
		if _, err := c.Read(buf); err != nil {
			break
		}
		if got++; got == MDNSRepliesPerIP {
			c.SetReadDeadline(time.Now().Add(300 * time.Millisecond)) // no more than these
		}
	}
	wantEqual(t, "answers", got, MDNSRepliesPerIP)
}
