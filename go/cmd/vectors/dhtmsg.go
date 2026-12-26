package main

import (
	"bytes"
	"encoding/binary"
	"encoding/hex"
	"math"
	"net"

	"golang.org/x/crypto/chacha20poly1305"

	alligator "alligator.is/go"
)

func dhtHexEntry(e *alligator.DHTEntry) string {
	b, err := alligator.EncodeDHTEntry(*e)
	must(err)
	return hex.EncodeToString(b)
}

func dhtPortJSON(p uint16) any {
	if p == 0 {
		return nil
	}
	return p
}

func dhtRequestJSON(r alligator.DHTRequest) map[string]any {
	q := map[string]any{"kind": r.Query.Kind}
	if r.Query.Target != nil {
		q["target"] = hex.EncodeToString(r.Query.Target)
	}
	if r.Query.Entry != nil {
		q["entry"] = dhtHexEntry(r.Query.Entry)
	}
	var sender any
	if r.Sender != nil {
		sender = map[string]any{"peer_id": hex.EncodeToString([]byte(r.Sender.PeerID)), "tcp_port": dhtPortJSON(r.Sender.TCPPort)}
	}
	return map[string]any{"txid": hex.EncodeToString(r.TxID), "t": r.T, "query": q, "sender": sender}
}

func dhtAnswerJSON(a alligator.DHTAnswer) map[string]any {
	r := map[string]any{"kind": a.Reply.Kind}
	contacts := func() {
		list := make([]any, len(a.Reply.Contacts))
		for i, c := range a.Reply.Contacts {
			list[i] = map[string]any{"peer_id": hex.EncodeToString([]byte(c.PeerID)), "ip": hex.EncodeToString(c.IP), "port": c.Port}
		}
		r["contacts"] = list
	}
	switch a.Reply.Kind {
	case alligator.DHTPing:
		r["observed"] = map[string]any{"ip": hex.EncodeToString(a.Reply.ObservedIP), "port": a.Reply.ObservedPort}
		r["tcp_port"] = dhtPortJSON(a.Reply.TCPPort)
	case alligator.DHTFindNode:
		contacts()
	case alligator.DHTFindValue:
		if a.Reply.Entry != nil {
			r["entry"] = dhtHexEntry(a.Reply.Entry)
		} else {
			contacts()
		}
	default:
		r["result"] = a.Reply.Result
	}
	return map[string]any{"txid": hex.EncodeToString(a.TxID), "reply": r, "peer_id": hex.EncodeToString([]byte(a.PeerID)), "sig": hex.EncodeToString(a.Sig)}
}

func dhtVectors() dhtFile {
	pq, classic := dhtIdentity(1, alligator.ProfilePQ), dhtIdentity(2, alligator.ProfileClassic)
	server := dhtIdentity(3, alligator.ProfilePQ)
	kDHT := alligator.DHTPacketKey(alligator.NetKey(dhtAppKey))
	f := dhtFile{
		Comment: []string{
			"Alligator v2, SPEC section 2 (own DHT), PLANUNG 69. Generated with go/cmd/vectors.",
			"derived: everything derived from appKey, peer ID and day; day = whole days since 1970 (UTC). blind_key: see dht-blind.json.",
			"entries: the peer (seed, profile) makes the entry hex from addrs, ttl (s), now (ms, = seq), day and nonce; kept: how many addresses fit into the record of at most 768 bytes. record: the address record in it.",
			"opened: opening hex as the entry of peer_id for day at now (ms) gives result, empty = valid. The first check that fails counts: key, signature, future, expired, exp, decrypt, record, seq, exp. verifies: whether the signature holds, all that a server can check. All of them have the right form.",
			"bad_entries: bytes that MUST NOT be accepted as a dht-entry.",
			"messages: request or answer <-> hex; nonce and packet_key give packet. An answer is signed with seed and answers the request to (hex): its signature covers it. tcp_port null = none, sender null = a client.",
			"bad_signatures: answers of the right form whose signature MUST NOT hold as answer to the request to.",
			"bad_messages: bytes that MUST NOT be accepted as a message. bad_packets: packets that MUST be dropped.",
		},
		Derived: dhtDerivedVectors(pq, classic),
		Entries: dhtEntryVectors(pq, classic),
		Opened:  dhtOpenVectors(pq, classic),
		AppKey:  dhtAppKey, PacketKey: hex.EncodeToString(kDHT),
	}
	entryBytes, err := hex.DecodeString(f.Entries[0].Hex)
	must(err)
	f.BadEntries = dhtBadEntries(entryBytes)
	entry, err := alligator.DecodeDHTEntry(entryBytes)
	must(err)
	target := alligator.DHTTarget(entry.BlindKey)
	txid := []byte{1, 2, 3, 4, 5, 6, 7, 8}
	t := dhtNoon / 1000
	ip4, ip6 := net.IP{203, 0, 113, 9}, net.ParseIP("2001:db8::9")
	var contacts []alligator.DHTContact
	for i := range 8 {
		ip := net.IP{198, 51, 100, byte(i + 1)}
		if i%2 == 1 {
			ip = net.ParseIP("2001:db8::1")
			ip[15] = byte(i + 1)
		}
		contacts = append(contacts, alligator.DHTContact{PeerID: dhtIdentity(byte(0x40+i), alligator.ProfilePQ).PeerID, IP: ip, Port: uint16(65535 - i)})
	}
	contacts[2].PeerID = classic.PeerID

	n := byte(0x30)
	add := func(name string, v dhtMessageVec, b []byte) {
		n++
		p, err := alligator.SealDHTPacket(kDHT, b, dhtNonce(n))
		must(err)
		v.Name, v.Hex, v.Nonce, v.Packet = name, hex.EncodeToString(b), hex.EncodeToString(dhtNonce(n)), hex.EncodeToString(p)
		f.Messages = append(f.Messages, v)
	}
	sender := &alligator.DHTSender{PeerID: server.PeerID, TCPPort: 4100}
	requests := map[string][]byte{}
	for _, x := range []struct {
		name string
		r    alligator.DHTRequest
	}{
		{"ping of a client", alligator.DHTRequest{Query: alligator.DHTQuery{Kind: alligator.DHTPing}}},
		{"ping of a server", alligator.DHTRequest{Query: alligator.DHTQuery{Kind: alligator.DHTPing}, Sender: sender}},
		{"ping of a server without TCP", alligator.DHTRequest{Query: alligator.DHTQuery{Kind: alligator.DHTPing}, Sender: &alligator.DHTSender{PeerID: classic.PeerID}}},
		{"find_node", alligator.DHTRequest{Query: alligator.DHTQuery{Kind: alligator.DHTFindNode, Target: target}, Sender: sender}},
		{"find_value", alligator.DHTRequest{Query: alligator.DHTQuery{Kind: alligator.DHTFindValue, Target: target}}},
		{"store of a client", alligator.DHTRequest{Query: alligator.DHTQuery{Kind: alligator.DHTStoreCall, Entry: &entry}}},
		{"store of a server", alligator.DHTRequest{Query: alligator.DHTQuery{Kind: alligator.DHTStoreCall, Entry: &entry}, Sender: sender}},
	} {
		x.r.TxID, x.r.T = txid, t
		b, err := alligator.EncodeDHTRequest(x.r)
		must(err)
		requests[x.name] = b
		add(x.name, dhtMessageVec{Request: dhtRequestJSON(x.r)}, b)
	}
	answers := map[string][]byte{}
	toOf := map[string]string{alligator.DHTPing: "ping of a server", alligator.DHTFindNode: "find_node", alligator.DHTFindValue: "find_value", alligator.DHTStoreCall: "store of a client"}
	type answer struct {
		name string
		id   alligator.Identity
		r    alligator.DHTReply
	}
	list := []answer{
		{"pong", server, alligator.DHTReply{Kind: alligator.DHTPing, ObservedIP: ip4, ObservedPort: 40000, TCPPort: 4100}},
		{"pong over IPv6, without TCP, profile classic", classic, alligator.DHTReply{Kind: alligator.DHTPing, ObservedIP: ip6, ObservedPort: 1}},
		{"eight contacts", server, alligator.DHTReply{Kind: alligator.DHTFindNode, Contacts: contacts}},
		{"no contact", server, alligator.DHTReply{Kind: alligator.DHTFindNode}},
		{"found", server, alligator.DHTReply{Kind: alligator.DHTFindValue, Entry: &entry}},
		{"not found, three contacts", server, alligator.DHTReply{Kind: alligator.DHTFindValue, Contacts: contacts[:3]}},
	}
	for _, r := range alligator.DHTResults {
		list = append(list, answer{"store: " + r, server, alligator.DHTReply{Kind: alligator.DHTStoreCall, Result: r}})
	}
	for _, x := range list {
		to := requests[toOf[x.r.Kind]]
		a, err := alligator.CreateDHTAnswer(x.id, to, txid, x.r)
		must(err)
		b, err := alligator.EncodeDHTAnswer(a)
		must(err)
		if !alligator.VerifyDHTAnswer(to, a) {
			panic("signature: " + x.name)
		}
		answers[x.name] = b
		add(x.name, dhtMessageVec{Answer: dhtAnswerJSON(a), Seed: hex.EncodeToString(x.id.Seed[:]), To: hex.EncodeToString(to)}, b)
	}
	f.BadSignatures = dhtBadSignatures(requests, answers, classic)
	f.BadMessages = dhtBadMessages(requests, answers, contacts)
	f.BadPackets = dhtBadPackets(kDHT, requests, answers)
	return f
}

func dhtBadSignatures(requests, answers map[string][]byte, classic alligator.Identity) []dhtBadSig {
	pong, stored := answers["pong"], answers["store: ok"]
	ping, store := requests["ping of a server"], requests["store of a client"]
	sigOf := func(b []byte) any {
		v, err := alligator.DecodeValue(b)
		must(err)
		return v.([]any)[4]
	}
	flipped := bytes.Clone(sigOf(pong).([]byte))
	flipped[0] ^= 1
	var out []dhtBadSig
	for _, x := range []struct {
		name  string
		to, b []byte
	}{
		{"signature changed", ping, dhtChanged(pong, dhtSet(4, flipped))},
		{"signature zero", ping, dhtChanged(pong, dhtSet(4, make([]byte, 64)))},
		{"other txid", ping, dhtChanged(pong, dhtSet(1, []byte{1, 2, 3, 4, 5, 6, 7, 9}))},
		{"other peer ID", ping, dhtChanged(pong, dhtSet(3, []byte(classic.PeerID)))},
		{"other result", store, dhtChanged(stored, dhtSet(2, []any{uint64(1)}))},
		{"signature of another answer", store, dhtChanged(stored, dhtSet(4, sigOf(pong)))},
		{"answer to another ping with the same txid", requests["ping of a client"], pong},
		{"answer to a question for another target", dhtChanged(requests["find_node"], dhtSet(3, []any{bytes.Repeat([]byte{7}, 32)})), answers["eight contacts"]},
		{"answer to the same question at another time", dhtChanged(requests["find_node"], dhtSet(2, dhtNoon/1000+1)), answers["eight contacts"]},
	} {
		m, err := alligator.DecodeDHTMessage(x.b)
		must(err)
		if alligator.VerifyDHTAnswer(x.to, *m.Answer) {
			panic("signature holds: " + x.name)
		}
		out = append(out, dhtBadSig{x.name, hex.EncodeToString(x.to), hex.EncodeToString(x.b)})
	}
	return out
}

func dhtBadMessages(requests, answers map[string][]byte, contacts []alligator.DHTContact) []dhtBadVec {
	ping, find, store := requests["ping of a server"], requests["find_node"], requests["store of a client"]
	pong, nodes, found, missed, stored := answers["pong"], answers["eight contacts"], answers["found"], answers["not found, three contacts"], answers["store: ok"]
	contact := func(peer, ip, port any) []any { return []any{peer, ip, port} }
	peer := []byte(contacts[0].PeerID)
	ip := []byte{198, 51, 100, 1}
	nodesWith := func(c ...any) []byte { return dhtChanged(nodes, dhtSet(2, []any{c})) }
	pongWith := func(observed, tcp any) []byte { return dhtChanged(pong, dhtSet(2, []any{observed, tcp})) }
	inEntry := func(i int, x any) []byte {
		return dhtChanged(store, func(a []any) any {
			a[3].([]any)[0].([]any)[i] = x
			return a
		})
	}
	mapped := append(append(make([]byte, 10), 0xff, 0xff), ip...)
	minusZero := math.Copysign(0, -1) // equal to 0 in JavaScript, but no integer
	nine := make([]any, 9)
	for i := range nine {
		nine[i] = contact(peer, ip, uint64(i+1))
	}
	var out []dhtBadVec
	for _, x := range []struct {
		name string
		b    []byte
	}{
		{"empty", []byte{}},
		{"null", []byte{0xf6}},
		{"map", []byte{0xa0}},
		{"empty array", []byte{0x80}},
		{"byte after the message", append(bytes.Clone(ping), 0)},
		{"last byte missing", ping[:len(ping)-1]},
		{"unknown request type 4", dhtChanged(ping, dhtSet(0, uint64(4)))},
		{"type 127", dhtChanged(ping, dhtSet(0, uint64(127)))},
		{"unknown answer type 132", dhtChanged(pong, dhtSet(0, uint64(132)))},
		{"type as float -0.0", dhtChanged(ping, dhtSet(0, minusZero))},
		{"type negative", dhtChanged(ping, dhtSet(0, int64(-1)))},
		{"type not in shortest form", append([]byte{ping[0], 0x18}, ping[1:]...)},
		{"txid of 7 bytes", dhtChanged(ping, dhtSet(1, []byte{1, 2, 3, 4, 5, 6, 7}))},
		{"txid of 9 bytes", dhtChanged(ping, dhtSet(1, []byte{1, 2, 3, 4, 5, 6, 7, 8, 9}))},
		{"txid as text", dhtChanged(ping, dhtSet(1, "12345678"))},
		{"t null", dhtChanged(ping, dhtSet(2, nil))},
		{"t as float -0.0", dhtChanged(ping, dhtSet(2, minusZero))},
		{"t negative", dhtChanged(ping, dhtSet(2, int64(-1)))},
		{"t larger than 2^53 - 1", dhtChanged(ping, dhtSet(2, uint64(1)<<53))},
		{"body null", dhtChanged(ping, dhtSet(3, nil))},
		{"ping with an argument", dhtChanged(ping, dhtSet(3, []any{uint64(1)}))},
		{"request with six parts", dhtChanged(ping, func(a []any) any { return append(a, nil) })},
		{"request with three parts", dhtChanged(ping, func(a []any) any { return a[:3] })},
		{"sender null", dhtChanged(ping, dhtSet(4, nil))},
		{"sender without port", dhtChanged(ping, dhtSet(4, []any{peer}))},
		{"sender with port 0", dhtChanged(ping, dhtSet(4, []any{peer, uint64(0)}))},
		{"sender with port 65536", dhtChanged(ping, dhtSet(4, []any{peer, uint64(65536)}))},
		{"sender with a broken peer ID", dhtChanged(ping, dhtSet(4, []any{peer[:67], nil}))},
		{"find_node without target", dhtChanged(find, dhtSet(3, []any{}))},
		{"target of 31 bytes", dhtChanged(find, dhtSet(3, []any{make([]byte, 31)}))},
		{"target of 33 bytes", dhtChanged(find, dhtSet(3, []any{make([]byte, 33)}))},
		{"store without entry", dhtChanged(store, dhtSet(3, []any{nil}))},
		{"entry in store with a blind-key of 31 bytes", inEntry(0, make([]byte, 31))},
		{"entry in store with a short ct", inEntry(3, make([]byte, alligator.DHTSealedRecordLen-1))},
		{"entry in store with a long ct", inEntry(3, make([]byte, alligator.DHTSealedRecordLen+1))},
		{"entry in store with a signature of 63 bytes", inEntry(4, make([]byte, 63))},
		{"answer with four parts", dhtChanged(pong, func(a []any) any { return a[:4] })},
		{"answer with a signature of 63 bytes", dhtChanged(pong, dhtSet(4, make([]byte, 63)))},
		{"answer with a broken peer ID", dhtChanged(pong, dhtSet(3, []byte{0xed, 0x01}))},
		{"pong without address", dhtChanged(pong, dhtSet(2, []any{uint64(4100)}))},
		{"pong with an address of 3 bytes", pongWith([]any{ip[:3], uint64(1)}, nil)},
		{"pong with IPv4 in IPv6", pongWith([]any{mapped, uint64(1)}, nil)},
		{"pong with address port 0", pongWith([]any{ip, uint64(0)}, nil)},
		{"pong with TCP port 0", pongWith([]any{ip, uint64(1)}, uint64(0))},
		{"nine contacts", nodesWith(nine...)},
		{"contact with two parts", nodesWith([]any{peer, ip})},
		{"contact with an address of 5 bytes", nodesWith(contact(peer, make([]byte, 5), uint64(1)))},
		{"contact with IPv4 in IPv6", nodesWith(contact(peer, mapped, uint64(1)))},
		{"contact with port 0", nodesWith(contact(peer, ip, uint64(0)))},
		{"contact with port 65536", nodesWith(contact(peer, ip, uint64(65536)))},
		{"contact without port", nodesWith(contact(peer, ip, nil))},
		{"contact with a broken peer ID", nodesWith(contact(make([]byte, 34), ip, uint64(1)))},
		{"find_value with unknown case 2", dhtChanged(missed, dhtSet(2, []any{uint64(2), []any{}}))},
		{"find_value with the case as float -0.0", dhtChanged(missed, func(a []any) any { a[2].([]any)[0] = minusZero; return a })},
		{"found, but contacts", dhtChanged(found, dhtSet(2, []any{uint64(1), []any{}}))},
		{"not found, but an entry", dhtChanged(found, func(a []any) any { a[2].([]any)[0] = uint64(0); return a })},
		{"unknown result 8", dhtChanged(stored, dhtSet(2, []any{uint64(8)}))},
		{"result as float -0.0", dhtChanged(stored, dhtSet(2, []any{minusZero}))},
		{"result as text", dhtChanged(stored, dhtSet(2, []any{"ok"}))},
	} {
		if _, err := alligator.DecodeDHTMessage(x.b); err == nil {
			panic("accepted: " + x.name)
		}
		out = append(out, dhtBadVec{x.name, hex.EncodeToString(x.b)})
	}
	return out
}

func dhtBadPackets(kDHT []byte, requests, answers map[string][]byte) []dhtBadVec {
	ping, find, store := requests["ping of a client"], requests["find_node"], requests["store of a client"]
	pong, nodes := answers["pong"], answers["no contact"]
	aad := []byte("alligator/2 dht")
	nonce := dhtNonce(0x70)
	seal := func(key, plain, aad []byte) []byte {
		aead, err := chacha20poly1305.New(key)
		must(err)
		return aead.Seal(bytes.Clone(nonce), nonce, plain, aad)
	}
	// plaintext of a packet of this size with any length in front
	plain := func(message []byte, n, size int) []byte {
		p := make([]byte, size-28)
		binary.BigEndian.PutUint16(p, uint16(n))
		copy(p[2:], message)
		return p
	}
	good, err := alligator.SealDHTPacket(kDHT, ping, nonce)
	must(err)
	flip := func(i int) []byte { b := bytes.Clone(good); b[i] ^= 1; return b }
	rest := plain(ping, len(ping), 256)
	rest[len(rest)-1] = 1
	var out []dhtBadVec
	for _, x := range []struct {
		name string
		b    []byte
	}{
		{"empty", []byte{}},
		{"one byte too short", good[:255]},
		{"one byte too long", append(bytes.Clone(good), 0)},
		{"message without padding", seal(kDHT, plain(ping, len(ping), 28+2+len(ping)), aad)},
		{"nonce changed", flip(0)},
		{"ciphertext changed", flip(12)},
		{"tag changed", flip(255)},
		{"other appKey", seal(alligator.DHTPacketKey(alligator.NetKey("other-network")), plain(ping, len(ping), 256), aad)},
		{"without additional data", seal(kDHT, plain(ping, len(ping), 256), nil)},
		{"length 0", seal(kDHT, plain(ping, 0, 256), aad)},
		{"length larger than the packet", seal(kDHT, plain(ping, 227, 256), aad)},
		{"length one too small", seal(kDHT, plain(ping, len(ping)-1, 256), aad)},
		{"padding not zero", seal(kDHT, rest, aad)},
		{"unknown type", seal(kDHT, plain([]byte{0x84, 0x04}, 2, 256), aad)},
		{"ping in 416 bytes", seal(kDHT, plain(ping, len(ping), 416), aad)},
		{"ping in 1232 bytes", seal(kDHT, plain(ping, len(ping), 1232), aad)},
		{"find_node in 256 bytes", seal(kDHT, plain(find, len(find), 256), aad)},
		{"find_node in 1232 bytes", seal(kDHT, plain(find, len(find), 1232), aad)},
		{"pong in 416 bytes", seal(kDHT, plain(pong, len(pong), 416), aad)},
		{"answer to find_node in 416 bytes", seal(kDHT, plain(nodes, len(nodes), 416), aad)},
		{"store cut off at 416 bytes", seal(kDHT, plain(store, 386, 416), aad)},
	} {
		m, err := alligator.OpenDHTPacket(kDHT, x.b)
		if err == nil {
			panic("accepted: " + x.name + " " + hex.EncodeToString(m))
		}
		out = append(out, dhtBadVec{x.name, hex.EncodeToString(x.b)})
	}
	return out
}
