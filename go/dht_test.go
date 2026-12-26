package alligator

import (
	"bytes"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"reflect"
	"testing"
)

type dhtVecFile struct {
	Derived []struct {
		Name      string
		PeerID    string `json:"peer_id"`
		AppKey    string `json:"app_key"`
		Day       uint32
		KNet      string `json:"k_net"`
		PacketKey string `json:"packet_key"`
		NodeID    string `json:"node_id"`
		BlindKey  string `json:"blind_key"`
		Target    string
		RecordKey string `json:"record_key"`
	}
	Entries []struct {
		Name, Seed, Profile, Nonce, Record, Hex string
		PeerID                                  string `json:"peer_id"`
		AppKey                                  string `json:"app_key"`
		Addrs                                   []string
		TTL, Now, Exp                           uint64
		Day                                     uint32
		Kept                                    int
	}
	Opened []struct {
		Name, Hex, Result string
		AppKey            string `json:"app_key"`
		PeerID            string `json:"peer_id"`
		Day               uint32
		Now               uint64
		Verifies          bool
	}
	BadEntries []dhtBadVec `json:"bad_entries"`
	PacketKey  string      `json:"packet_key"`
	Messages   []struct {
		Name, Seed, To, Hex, Nonce, Packet string
		Request, Answer                    json.RawMessage
	}
	BadSignatures []struct{ Name, To, Hex string } `json:"bad_signatures"`
	BadMessages   []dhtBadVec                      `json:"bad_messages"`
	BadPackets    []dhtBadVec                      `json:"bad_packets"`
}

type dhtBadVec struct{ Name, Hex string }

func readDHTVectors(t *testing.T) dhtVecFile {
	t.Helper()
	var v dhtVecFile
	readJSON(t, "../spec/vectors/dht.json", &v)
	if len(v.Derived) < 5 || len(v.Entries) < 5 || len(v.Opened) < 20 || len(v.BadEntries) < 15 || len(v.Messages) < 15 ||
		len(v.BadSignatures) < 5 || len(v.BadMessages) < 40 || len(v.BadPackets) < 15 {
		t.Fatal("vectors missing")
	}
	return v
}

func TestDHTDerived(t *testing.T) {
	for _, x := range readDHTVectors(t).Derived {
		peer, err := ParsePeerID(unhexT(t, x.PeerID))
		if err != nil {
			t.Fatal(err)
		}
		kNet := NetKey(x.AppKey)
		key, err := DHTBlindKey(kNet, peer, x.Day)
		if err != nil {
			t.Fatal(err)
		}
		for _, y := range [][2]string{{hex.EncodeToString(kNet), x.KNet}, {hex.EncodeToString(DHTPacketKey(kNet)), x.PacketKey},
			{hex.EncodeToString(DHTNodeID(kNet, peer)), x.NodeID}, {hex.EncodeToString(key), x.BlindKey},
			{hex.EncodeToString(DHTTarget(key)), x.Target}, {hex.EncodeToString(DHTRecordKey(kNet, peer, x.Day)), x.RecordKey}} {
			if y[0] != y[1] {
				t.Errorf("%s: %s, expected %s", x.Name, y[0], y[1])
			}
		}
	}
}

func TestDHTEntries(t *testing.T) {
	v := readDHTVectors(t)
	for _, x := range v.Entries {
		profile := ProfilePQ
		if x.Profile == "classic" {
			profile = ProfileClassic
		}
		id, err := NewIdentity(unhexT(t, x.Seed), profile)
		if err != nil {
			t.Fatal(err)
		}
		var addrs [][]byte
		for _, a := range x.Addrs {
			b, err := ParseMultiaddr(a)
			if err != nil {
				t.Fatal(err)
			}
			addrs = append(addrs, b)
		}
		e, err := CreateDHTEntry(id, NetKey(x.AppKey), addrs, x.TTL, x.Now, x.Day, unhexT(t, x.Nonce))
		if err != nil {
			t.Fatalf("%s: %v", x.Name, err)
		}
		if b, _ := EncodeDHTEntry(e); hex.EncodeToString(b) != x.Hex || e.Exp != x.Exp || e.Seq != x.Now {
			t.Errorf("%s: %x", x.Name, b)
		}
		rec, why := OpenDHTEntry(e, NetKey(x.AppKey), id.PeerID, x.Day, x.Now)
		if why != "" || hex.EncodeToString(rec) != x.Record || len(rec) > DHTMaxRecordLen {
			t.Errorf("%s: %q, record %x", x.Name, why, rec)
		}
		if r, err := ParseAddressRecord(rec); err != nil || len(r.Addrs) != x.Kept {
			t.Errorf("%s: %v, %d addresses", x.Name, err, len(r.Addrs))
		}
	}
	for _, x := range v.Opened {
		b := unhexT(t, x.Hex)
		e, err := DecodeDHTEntry(b)
		if err != nil {
			t.Fatalf("%s: %v", x.Name, err)
		}
		if re, _ := EncodeDHTEntry(e); !bytes.Equal(re, b) {
			t.Errorf("%s: encoded differently", x.Name)
		}
		if got := VerifyDHTEntry(e); got != x.Verifies {
			t.Errorf("%s: signature %v", x.Name, got)
		}
		if rec, got := OpenDHTEntry(e, NetKey(x.AppKey), PeerID(unhexT(t, x.PeerID)), x.Day, x.Now); got != x.Result || (rec != nil) != (got == "") {
			t.Errorf("%s: %q, expected %q", x.Name, got, x.Result)
		}
	}
	for _, x := range v.BadEntries {
		if _, err := DecodeDHTEntry(unhexT(t, x.Hex)); err == nil {
			t.Errorf("%s: accepted", x.Name)
		}
	}
}

func TestDHTEntryRefuses(t *testing.T) {
	id, err := NewIdentity(bytes.Repeat([]byte{1}, 32), ProfilePQ)
	if err != nil {
		t.Fatal(err)
	}
	kNet, nonce, now := NetKey("x"), make([]byte, 12), uint64(20810)*86_400_000
	udp, err := ParseMultiaddr("/ip4/203.0.113.7/udp/4100")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := CreateDHTEntry(id, kNet, [][]byte{udp}, 7200, now, 20810, nonce); err == nil {
		t.Error("start contact of the DHT in a record")
	}
	if _, err := CreateDHTEntry(id, kNet, nil, 7200, now, 20810, nonce[:11]); err == nil {
		t.Error("nonce of 11 bytes")
	}
	if _, err := CreateDHTEntry(id, kNet, nil, 0, now, 20810, nonce); err == nil {
		t.Error("ttl 0")
	}
	// the day has been over for more than an hour
	if _, err := CreateDHTEntry(id, kNet, nil, 7200, now+3_600_001, 20809, nonce); err == nil {
		t.Error("entry that is expired from the start")
	}
}

func dhtPortJSON(p uint16) any {
	if p == 0 {
		return nil
	}
	return float64(p)
}

func dhtMessageJSON(t *testing.T, m DHTMessage) map[string]any {
	entry := func(e *DHTEntry) string {
		b, err := EncodeDHTEntry(*e)
		if err != nil {
			t.Fatal(err)
		}
		return hex.EncodeToString(b)
	}
	if r := m.Request; r != nil {
		q := map[string]any{"kind": r.Query.Kind}
		if r.Query.Target != nil {
			q["target"] = hex.EncodeToString(r.Query.Target)
		}
		if r.Query.Entry != nil {
			q["entry"] = entry(r.Query.Entry)
		}
		var sender any
		if r.Sender != nil {
			sender = map[string]any{"peer_id": hex.EncodeToString([]byte(r.Sender.PeerID)), "tcp_port": dhtPortJSON(r.Sender.TCPPort)}
		}
		return map[string]any{"txid": hex.EncodeToString(r.TxID), "t": float64(r.T), "query": q, "sender": sender}
	}
	a := m.Answer
	r := map[string]any{"kind": a.Reply.Kind}
	switch {
	case a.Reply.Kind == DHTPing:
		r["observed"] = map[string]any{"ip": hex.EncodeToString(a.Reply.ObservedIP), "port": float64(a.Reply.ObservedPort)}
		r["tcp_port"] = dhtPortJSON(a.Reply.TCPPort)
	case a.Reply.Kind == DHTStoreCall:
		r["result"] = a.Reply.Result
	case a.Reply.Entry != nil:
		r["entry"] = entry(a.Reply.Entry)
	default:
		list := []any{}
		for _, c := range a.Reply.Contacts {
			list = append(list, map[string]any{"peer_id": hex.EncodeToString([]byte(c.PeerID)), "ip": hex.EncodeToString(c.IP), "port": float64(c.Port)})
		}
		r["contacts"] = list
	}
	return map[string]any{"txid": hex.EncodeToString(a.TxID), "reply": r, "peer_id": hex.EncodeToString([]byte(a.PeerID)), "sig": hex.EncodeToString(a.Sig)}
}

func TestDHTMessages(t *testing.T) {
	v := readDHTVectors(t)
	key := unhexT(t, v.PacketKey)
	for _, x := range v.Messages {
		b := unhexT(t, x.Hex)
		m, err := DecodeDHTMessage(b)
		if err != nil {
			t.Fatalf("%s: %v", x.Name, err)
		}
		var re []byte
		want := x.Request
		if m.Request != nil {
			re, err = EncodeDHTRequest(*m.Request)
		} else {
			want = x.Answer
			to := unhexT(t, x.To)
			if !VerifyDHTAnswer(to, *m.Answer) {
				t.Errorf("%s: signature", x.Name)
			}
			profile := PeerIDProfile(m.Answer.PeerID)
			id, _ := NewIdentity(unhexT(t, x.Seed), profile)
			a, _ := CreateDHTAnswer(id, to, m.Answer.TxID, m.Answer.Reply)
			re, err = EncodeDHTAnswer(a)
		}
		if err != nil || !bytes.Equal(re, b) {
			t.Errorf("%s: %x, %v", x.Name, re, err)
		}
		var fields map[string]any
		if err := json.Unmarshal(want, &fields); err != nil {
			t.Fatal(err)
		}
		if got := dhtMessageJSON(t, m); !reflect.DeepEqual(got, fields) {
			t.Errorf("%s:\n%v\nexpected\n%v", x.Name, got, fields)
		}
		p, err := SealDHTPacket(key, b, unhexT(t, x.Nonce))
		if err != nil || hex.EncodeToString(p) != x.Packet {
			t.Errorf("%s: packet, %v", x.Name, err)
		}
		if o, err := OpenDHTPacket(key, p); err != nil || !bytes.Equal(o, b) {
			t.Errorf("%s: opened %x, %v", x.Name, o, err)
		}
	}
	for _, x := range v.BadSignatures {
		if m, err := DecodeDHTMessage(unhexT(t, x.Hex)); err != nil || VerifyDHTAnswer(unhexT(t, x.To), *m.Answer) {
			t.Errorf("%s: %v", x.Name, err)
		}
	}
	for _, x := range v.BadMessages {
		if _, err := DecodeDHTMessage(unhexT(t, x.Hex)); err == nil {
			t.Errorf("%s: accepted", x.Name)
		}
	}
	for _, x := range v.BadPackets {
		if _, err := OpenDHTPacket(key, unhexT(t, x.Hex)); err == nil {
			t.Errorf("%s: accepted", x.Name)
		}
	}
}

// TestDHTSizes: what a server sends back is at most three times as large as the request, also for
// the largest messages there can be, and every request and answer fits its size (DH5).
func TestDHTSizes(t *testing.T) {
	id, err := NewIdentity(bytes.Repeat([]byte{1}, 32), ProfilePQ)
	if err != nil {
		t.Fatal(err)
	}
	random := func(n int) []byte { b := make([]byte, n); rand.Read(b); return b }
	key, txid := random(32), random(DHTTxIDLen)
	entry := &DHTEntry{random(32), maxSafeInt, maxSafeInt, random(DHTSealedRecordLen), random(64)}
	ip6 := append([]byte{0x20, 0x01}, make([]byte, 14)...)
	var contacts []DHTContact
	for range DHTMaxContacts {
		contacts = append(contacts, DHTContact{id.PeerID, ip6, 65535})
	}
	for _, x := range []struct {
		q       DHTQuery
		request int
		replies []DHTReply
		answer  int
	}{
		{DHTQuery{Kind: DHTPing}, DHTPacketSmall, []DHTReply{{Kind: DHTPing, ObservedIP: ip6, ObservedPort: 65535, TCPPort: 65535}}, DHTPacketSmall},
		{DHTQuery{Kind: DHTFindNode, Target: random(32)}, DHTPacketMedium, []DHTReply{{Kind: DHTFindNode, Contacts: contacts}}, DHTPacketLarge},
		{DHTQuery{Kind: DHTFindValue, Target: random(32)}, DHTPacketMedium, []DHTReply{{Kind: DHTFindValue, Entry: entry}, {Kind: DHTFindValue, Contacts: contacts}}, DHTPacketLarge},
		{DHTQuery{Kind: DHTStoreCall, Entry: entry}, DHTPacketLarge, []DHTReply{{Kind: DHTStoreCall, Result: "full"}}, DHTPacketSmall},
	} {
		b, err := EncodeDHTRequest(DHTRequest{txid, maxSafeInt, x.q, &DHTSender{id.PeerID, 65535}})
		if err != nil {
			t.Fatal(err)
		}
		request := b
		p, err := SealDHTPacket(key, b, random(12))
		if err != nil || len(p) != x.request {
			t.Fatalf("%s: %d bytes, %v", x.q.Kind, len(p), err)
		}
		for _, r := range x.replies {
			a, err := CreateDHTAnswer(id, request, txid, r)
			if err != nil {
				t.Fatal(err)
			}
			if b, err = EncodeDHTAnswer(a); err != nil {
				t.Fatal(err)
			}
			q, err := SealDHTPacket(key, b, random(12))
			if err != nil || len(q) != x.answer || len(q) > 3*len(p) {
				t.Fatalf("answer to %s: %d bytes, %v", r.Kind, len(q), err)
			}
		}
	}
	if len(entry.CT) != 798 {
		t.Fatalf("ct has %d bytes", len(entry.CT))
	}
}

func TestDHTBootstrapTarget(t *testing.T) {
	id, _ := NewIdentity(bytes.Repeat([]byte{1}, 32), ProfilePQ)
	peer := PeerIDText(id.PeerID)
	for _, x := range []struct {
		text string
		want DHTBootstrap
	}{
		{"/ip4/203.0.113.7/udp/4100", DHTBootstrap{"udp", "203.0.113.7", 4100, ""}},
		{"/ip6/2001:db8::7/udp/1/alg-dht/" + peer, DHTBootstrap{"udp", "2001:db8::7", 1, id.PeerID}},
		{"/dns/dht.example.org/udp/65535", DHTBootstrap{"udp", "dht.example.org", 65535, ""}},
		{"/dns4/dht.example.org/udp/4100", DHTBootstrap{"udp4", "dht.example.org", 4100, ""}},
		{"/dns6/dht.example.org/udp/4100", DHTBootstrap{"udp6", "dht.example.org", 4100, ""}},
		{"/ip4/203.0.113.7/udp/0", DHTBootstrap{}},
		{"/ip4/203.0.113.7/tcp/4100", DHTBootstrap{}},
		{"/ip4/203.0.113.7/tcp/4100/udp/4100", DHTBootstrap{}},
		{"/ip4/203.0.113.7/udp/4100/tcp/4100", DHTBootstrap{}},
		{"/udp/4100/alg-dht/" + peer, DHTBootstrap{}},
		{"/udp/4100", DHTBootstrap{}},
		{"/unix/udp/4100", DHTBootstrap{}},
	} {
		b, err := ParseMultiaddr(x.text)
		if err != nil {
			t.Fatal(err)
		}
		if got, err := DHTBootstrapTarget(b); got != x.want || (err == nil) != (x.want.Port != 0) {
			t.Errorf("%s: %+v, %v", x.text, got, err)
		}
	}
}
