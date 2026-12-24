package alligator

// Pure parts of the Mainline DHT against vectors/mainline.json (SPEC 2.5): bencoding, messages,
// entry, cache.

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"os"
	"reflect"
	"slices"
	"strings"
	"testing"
	"time"
)

type mainlineVecItem struct {
	K, Sig, V string
	Seq       uint64
}

type mainlineVectors struct {
	Keys []struct {
		Seed, PeerID, AppKey, KNet, Factor, Scalar, MKey, Target string
		Day                                                      uint32
	}
	Bep44 struct {
		K, Scalar, Prefix, V, Signable, Target, Sig string
		Seq                                         uint64
	}
	Bencode struct {
		Valid []struct {
			Hex   string
			Value json.RawMessage
		}
		Invalid []struct{ What, Hex string }
	}
	Requests []struct {
		Kind, T, ID, Target, Token, Hex string
		Item                            *mainlineVecItem
	}
	Answers []struct {
		What, Hex string
		Result    *struct {
			T, ID   string
			Refused bool
			Nodes   [][3]any
			Token   *string
			Item    *mainlineVecItem
		}
	}
	Created []struct {
		What, Seed, Profile, PeerID, AppKey, Nonce, K, Sig, V string
		Day                                                   uint32
		Addrs                                                 []string
		Seq                                                   uint64
	}
	Read []struct {
		What, PeerID, AppKey string
		Day                  uint32
		NowMs                uint64
		Item                 mainlineVecItem
		Result               struct {
			Addrs []string
			Error string
		}
	}
	Paddings [][2]*int
	Cache    struct {
		Contacts [][4]any
		Hex      string
		Invalid  []struct{ What, Hex string }
	}
}

func mainlineVec(t *testing.T) mainlineVectors {
	t.Helper()
	raw, err := os.ReadFile("../spec/vectors/mainline.json")
	if err != nil {
		t.Fatal(err)
	}
	var v mainlineVectors
	if err := json.Unmarshal(raw, &v); err != nil {
		t.Fatal(err)
	}
	if len(v.Keys) == 0 || len(v.Bencode.Invalid) == 0 || len(v.Answers) == 0 || len(v.Read) == 0 || len(v.Paddings) == 0 {
		t.Fatal("vectors are missing")
	}
	return v
}

func mainlineEntryOf(t *testing.T, x mainlineVecItem) MainlineEntry {
	return MainlineEntry{K: unhexP(t, x.K), Seq: x.Seq, Sig: unhexP(t, x.Sig), V: unhexP(t, x.V)}
}

// bencodeValue is a value of the vectors: {s: hex}, {i}, {l: []} or {d: [[hex, value]]}.
func bencodeValue(t *testing.T, raw json.RawMessage) any {
	t.Helper()
	var j struct {
		S *string
		I *int64
		L []json.RawMessage
		D [][2]json.RawMessage
	}
	if err := json.Unmarshal(raw, &j); err != nil {
		t.Fatal(err)
	}
	switch {
	case j.S != nil:
		return unhexP(t, *j.S)
	case j.I != nil:
		return *j.I
	case j.L != nil:
		out := []any{}
		for _, x := range j.L {
			out = append(out, bencodeValue(t, x))
		}
		return out
	default:
		out := map[string]any{}
		for _, x := range j.D {
			var k string
			if err := json.Unmarshal(x[0], &k); err != nil {
				t.Fatal(err)
			}
			out[string(unhexP(t, k))] = bencodeValue(t, x[1])
		}
		return out
	}
}

func TestBencodeVectors(t *testing.T) {
	v := mainlineVec(t)
	for _, x := range v.Bencode.Valid {
		want := bencodeValue(t, x.Value)
		if got, err := DecodeBencode(unhexP(t, x.Hex)); err != nil || !reflect.DeepEqual(got, want) {
			t.Errorf("%s: %v %v", x.Hex, got, err)
		}
		if got, err := DecodeBencode(EncodeBencode(want)); err != nil || !reflect.DeepEqual(got, want) {
			t.Errorf("%s again: %v %v", x.Hex, got, err)
		}
	}
	for _, x := range v.Bencode.Invalid {
		if got, err := DecodeBencode(unhexP(t, x.Hex)); err != ErrBencode {
			t.Errorf("%s: %v %v", x.What, got, err)
		}
	}
}

func TestBencodeFromStrangers(t *testing.T) {
	for _, s := range []string{strings.Repeat("l", 1500), strings.Repeat("d1:a", 300)} {
		if _, err := DecodeBencode([]byte(s)); err != ErrBencode {
			t.Error(err)
		}
	}
	if _, err := DecodeBencode([]byte(strings.Repeat("l", BencodeDepth) + strings.Repeat("e", BencodeDepth))); err != nil {
		t.Error(err)
	}
	var starts [][]byte
	for _, x := range mainlineVec(t).Answers {
		starts = append(starts, unhexP(t, x.Hex))
	}
	noise := make([]byte, 64)
	for i := range 20_000 {
		b := slices.Clone(starts[i%len(starts)])
		rand.Read(noise)
		if len(b) > 0 {
			b[int(noise[0])%len(b)] = noise[1]
			b[int(noise[2])*7%len(b)] = "dlie0123456789:"[noise[3]%15]
		}
		DecodeMainlineAnswer(b) // never panics
		DecodeMainlineAnswer(noise[4 : 4+i%60])
	}
}

func TestMainlineMessageVectors(t *testing.T) {
	v := mainlineVec(t)
	for _, x := range v.Requests {
		q := MainlineQuery{Kind: x.Kind}
		if x.Target != "" {
			q.Target = unhexP(t, x.Target)
		}
		if x.Item != nil {
			e := mainlineEntryOf(t, *x.Item)
			q.Token, q.Entry = unhexP(t, x.Token), &e
		}
		if got := hex.EncodeToString(EncodeMainlineQuery(unhexP(t, x.T), unhexP(t, x.ID), q)); got != x.Hex {
			t.Errorf("%s: %s", x.Kind, got)
		}
		if _, ok := DecodeMainlineAnswer(unhexP(t, x.Hex)); ok {
			t.Errorf("%s: the node answers no question", x.Kind)
		}
	}
	for _, x := range v.Answers {
		a, ok := DecodeMainlineAnswer(unhexP(t, x.Hex))
		if ok != (x.Result != nil) {
			t.Errorf("%s: read %v", x.What, ok)
		}
		if !ok || x.Result == nil {
			continue
		}
		want := x.Result
		if hex.EncodeToString(a.TxID) != want.T || a.Refused != want.Refused {
			t.Errorf("%s: %+v", x.What, a)
			continue
		}
		if a.Refused {
			continue
		}
		var nodes [][3]any
		for _, n := range a.Nodes {
			nodes = append(nodes, [3]any{hex.EncodeToString(n.ID), n.IP.String(), float64(n.Port)})
		}
		if hex.EncodeToString(a.ID) != want.ID || len(nodes) != len(want.Nodes) || (len(nodes) > 0 && !reflect.DeepEqual(nodes, want.Nodes)) {
			t.Errorf("%s: %+v", x.What, a)
		}
		if (a.Token != nil) != (want.Token != nil) || (want.Token != nil && hex.EncodeToString(a.Token) != *want.Token) {
			t.Errorf("%s: token %x", x.What, a.Token)
		}
		if (a.Entry != nil) != (want.Item != nil) || (want.Item != nil && !reflect.DeepEqual(*a.Entry, mainlineEntryOf(t, *want.Item))) {
			t.Errorf("%s: entry %+v", x.What, a.Entry)
		}
	}
}

func TestMainlineBEP44Example(t *testing.T) {
	x := mainlineVec(t).Bep44
	signable := PkarrSignable(x.Seq, unhexP(t, x.V))
	if hex.EncodeToString(signable) != x.Signable || hex.EncodeToString(MainlineTarget(unhexP(t, x.K))) != x.Target {
		t.Error("signable or target")
	}
	if !VerifyEd25519(unhexP(t, x.Sig), signable, unhexP(t, x.K)) {
		t.Error("the signature of the example is not valid")
	}
	var k BlindedKey
	copy(k.PublicKey[:], unhexP(t, x.K))
	copy(k.Scalar[:], unhexP(t, x.Scalar))
	copy(k.Prefix[:], unhexP(t, x.Prefix))
	if sig, err := SignBlinded(k, signable); err != nil || hex.EncodeToString(sig) != x.Sig {
		t.Errorf("signature %x %v", sig, err)
	}
}

func TestMainlineEntryVectors(t *testing.T) {
	v := mainlineVec(t)
	peerOfHex := func(s string) PeerID {
		p, err := ParsePeerID(unhexP(t, s))
		if err != nil {
			t.Fatal(err)
		}
		return p
	}
	for _, x := range v.Keys {
		peer, kNet := peerOfHex(x.PeerID), NetKey(x.AppKey)
		h := MainlineBlindFactor(kNet, peer, x.Day)
		mKey, err := MainlineKey(kNet, peer, x.Day)
		if err != nil {
			t.Fatal(err)
		}
		k, err := NewBlindedKey(unhexP(t, x.Seed), h)
		if err != nil {
			t.Fatal(err)
		}
		got := []string{hex.EncodeToString(kNet), hex.EncodeToString(h), hex.EncodeToString(mKey), hex.EncodeToString(k.Scalar[:]), hex.EncodeToString(MainlineTarget(mKey))}
		if want := []string{x.KNet, x.Factor, x.MKey, x.Scalar, x.Target}; !slices.Equal(got, want) {
			t.Errorf("day %d: %v, want %v", x.Day, got, want)
		}
	}
	for _, x := range v.Created {
		id := pkarrIdentity(t, x.Seed, x.Profile)
		var addrs [][]byte
		for _, a := range x.Addrs {
			addrs = append(addrs, mustMA(t, a))
		}
		e, err := CreateMainlineEntry(*id, NetKey(x.AppKey), addrs, x.Seq, x.Day, unhexP(t, x.Nonce))
		if err != nil || id.PeerID != peerOfHex(x.PeerID) || !reflect.DeepEqual(e, mainlineEntryOf(t, mainlineVecItem{x.K, x.Sig, x.V, x.Seq})) {
			t.Errorf("%s: %x %v", x.What, e.V, err)
		}
		if m, ok := DecodeDNS(e.V); !ok || len(m.Additionals) != 1 || !slices.Contains(MainlineSizes, len(e.V)) {
			t.Errorf("%s: %d bytes", x.What, len(e.V))
		}
	}
	for _, x := range v.Read {
		peer, kNet := peerOfHex(x.PeerID), NetKey(x.AppKey)
		mKey, err := MainlineKey(kNet, peer, x.Day)
		if err != nil {
			t.Fatal(err)
		}
		addrs, why := OpenMainlineEntry(mainlineEntryOf(t, x.Item), mKey, peer, kNet, x.NowMs)
		if got := mainlineTexts(t, addrs); why != x.Result.Error || !slices.Equal(got, x.Result.Addrs) {
			t.Errorf("%s: %v %q, want %+v", x.What, got, why, x.Result)
		}
	}
}

func mainlineTexts(t *testing.T, addrs [][]byte) []string {
	t.Helper()
	var out []string
	for _, a := range addrs {
		s, err := MultiaddrText(a)
		if err != nil {
			t.Fatal(err)
		}
		out = append(out, s)
	}
	return out
}

func TestMainlinePacketSizes(t *testing.T) {
	small, large := MainlineSizes[0], MainlineSizes[1]
	header := func(n int) []byte {
		p := make([]byte, n)
		p[2] = 0x84
		return p
	}
	for _, x := range [][2]int{{12, small}, {small - 12, small}, {small - 11, large}, {large - 12, large}} {
		if got, err := fillMainlinePacket(header(x[0])); err != nil || len(got) != x[1] {
			t.Errorf("%d: %d %v", x[0], len(got), err)
		}
	}
	if _, err := fillMainlinePacket(header(large - 11)); !errors.Is(err, ErrMainlineSize) {
		t.Error(err)
	}
	name := "_alligator." + Z32Encode(make([]byte, 32))
	for _, x := range mainlineVec(t).Paddings {
		var data []byte
		for left := *x[0]; ; left -= 255 {
			n := min(left, 255)
			data = append(append(data, byte(n)), bytes.Repeat([]byte("a"), n)...)
			if left <= 255 {
				break
			}
		}
		packet, err := EncodeDNS(DNSMessage{Flags: 0x8400, Answers: []DNSRecord{{Name: name, Type: DNSTypeTXT, Cls: dnsClassIN, TTL: 300, Data: data}}})
		if err != nil {
			t.Fatal(err)
		}
		got, err := fillMainlinePacket(packet)
		if (x[1] == nil && !errors.Is(err, ErrMainlineSize)) || (x[1] != nil && (err != nil || len(got) != *x[1])) {
			t.Errorf("text of %d: %d %v", *x[0], len(got), err)
		}
	}
}

func TestMainlineCacheVectors(t *testing.T) {
	v := mainlineVec(t).Cache
	var list []DHTCached
	for _, c := range v.Contacts {
		list = append(list, DHTCached{PeerID: PeerID(unhexP(t, c[0].(string))), IP: net.ParseIP(c[1].(string)).To4(), Port: uint16(c[2].(float64)), Seen: uint64(c[3].(float64))})
	}
	if got, err := EncodeDHTCache(list); err != nil || hex.EncodeToString(got) != v.Hex {
		t.Errorf("%x %v", got, err)
	}
	got, err := DecodeMainlineCache(unhexP(t, v.Hex))
	if err != nil || !reflect.DeepEqual(got, list) {
		t.Errorf("%v %v", got, err)
	}
	for _, x := range v.Invalid {
		if _, err := DecodeMainlineCache(unhexP(t, x.Hex)); err == nil {
			t.Error(x.What)
		}
	}
}

// mainlineLongAddrs are more than fit into an entry.
func mainlineLongAddrs() (out []string) {
	for i := range 8 {
		out = append(out, fmt.Sprintf("/dns/%sn%d.example/tcp/443/tls/ws", strings.Repeat(strings.Repeat("x", 60)+".", 3), i))
	}
	return out
}

func TestMainlineFits(t *testing.T) {
	peer := dhtTestID(t, 1).PeerID
	var long [][]byte
	for _, a := range mainlineLongAddrs() {
		long = append(long, mustMA(t, a))
	}
	wantEqual(t, "eight long ones", MainlineFits(peer, dhtTestNet, long), false)
	wantEqual(t, "two short ones", MainlineFits(peer, dhtTestNet, [][]byte{mustMA(t, mainlineTestAt), mustMA(t, mainlineTestAt)}), true)
}

// Names of start contacts: only IPv4, all at once, and one without an answer does not hold up the
// others.
func TestMainlineResolve(t *testing.T) {
	lookup := func(ctx context.Context, network, host string) ([]net.IP, error) {
		switch {
		case network != "ip4":
			t.Error("asked for", network)
		case host == "good":
			return []net.IP{net.ParseIP("192.0.2.1"), net.ParseIP("192.0.2.2")}, nil
		case host == "bad":
			return nil, errors.New("no such name")
		}
		<-ctx.Done()
		return nil, ctx.Err()
	}
	resolve := func(loopback bool, contacts ...string) (out []string) {
		for _, a := range mainlineResolve(context.Background(), loopback, contacts, lookup, 200*time.Millisecond) {
			out = append(out, fmt.Sprintf("%s:%d", a.IP, a.Port))
		}
		return out
	}
	start := time.Now()
	wantEqual(t, "found", resolve(false, "slow:1", "192.0.2.9:5", "slower:2", "bad:3", "good:4"), []string{"192.0.2.9:5", "192.0.2.1:4", "192.0.2.2:4"})
	if d := time.Since(start); d > 390*time.Millisecond {
		t.Error("one after the other:", d)
	}
	wantEqual(t, "on loopback nobody asks for a name", resolve(true, "127.0.0.1:5", "good:4"), []string{"127.0.0.1:5"})
}
