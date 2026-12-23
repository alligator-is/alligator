// dhttest is the Go driver for the interop of the own DHT (SPEC 2.3, interop/dht.ts):
//
//	dhttest serve <node.json>
//	    runs the node, prints {"peer", "dhtPort"}; the end of stdin stops it
//	dhttest ask <appKey> <n> <ip>:<port> <peer> [<peer>]…
//	    a server of the DHT on 127.0.0.1 (seed: 32 times the byte n) asks the node at this
//	    address: ping, store of its own entry (address /ip4/192.0.2.<n>/tcp/4100) twice and once
//	    with a changed seq, find_value of it, find_node of itself until the node has taken it into
//	    its table, then find_value and opening of the entry of each further peer. Prints one line,
//	    the same in all languages.
//
// Same in js/src/bin/dhttest.ts and rust/src/bin/dhttest.rs.
package main

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/netip"
	"os"
	"strconv"
	"strings"
	"time"

	alligator "alligator.is/go"
)

func main() {
	args := os.Args[1:]
	switch {
	case len(args) == 2 && args[0] == "serve":
		serve(args[1])
	case len(args) >= 5 && args[0] == "ask":
		n, err := strconv.ParseUint(args[2], 10, 8)
		check(err)
		fmt.Println(ask(args[1], byte(n), args[3], args[4], args[5:]))
	default:
		fmt.Fprintln(os.Stderr, "usage: dhttest serve <node.json> | ask <appKey> <n> <ip>:<port> <peer> [<peer>]…")
		os.Exit(2)
	}
}

func check(err error) {
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}

func serve(path string) {
	n, err := alligator.RunNode(path, alligator.RunOptions{})
	check(err)
	b, _ := json.Marshal(map[string]any{"peer": n.Peer, "dhtPort": n.DHTPort})
	fmt.Println(string(b))
	io.Copy(io.Discard, os.Stdin)
	alligator.CloseNode(n)
}

func ask(appKey string, n byte, addr, peer string, peers []string) string {
	kNet := alligator.NetKey(appKey)
	id, err := alligator.NewIdentity(bytes.Repeat([]byte{n}, 32), alligator.ProfileClassic)
	check(err)
	s, err := alligator.StartDHT(alligator.DHTServiceOptions{Identity: id, KNet: kNet, IPs: []string{"127.0.0.1"}, Server: func() bool { return true }, PerSubnet: 2})
	check(err)
	defer alligator.CloseDHT(s)
	at, err := netip.ParseAddrPort(addr)
	check(err)
	server, err := alligator.ParsePeerIDText(peer)
	check(err)
	to := alligator.DHTAddress{IP: at.Addr().AsSlice(), Port: at.Port(), PeerID: server}
	call := func(q alligator.DHTQuery) alligator.DHTReply {
		a, err := alligator.DHTAsk(context.Background(), s, to, q)
		check(err)
		return a.Reply
	}
	var out []string

	pong, ping := call(alligator.DHTQuery{Kind: alligator.DHTPing}), "ok"
	if !pong.ObservedIP.Equal(net.IPv4(127, 0, 0, 1)) || pong.ObservedPort != s.Port || pong.TCPPort != at.Port() {
		ping = fmt.Sprintf("%+v", pong)
	}
	out = append(out, "ping="+ping)

	own, err := alligator.ParseMultiaddr(fmt.Sprintf("/ip4/192.0.2.%d/tcp/4100", n))
	check(err)
	nonce := make([]byte, 12)
	rand.Read(nonce)
	now := uint64(time.Now().UnixMilli())
	entry, err := alligator.CreateDHTEntry(id, kNet, [][]byte{own}, 3600, now, uint32(now/86_400_000), nonce)
	check(err)
	forged := entry
	forged.Seq++
	var results []string
	for _, e := range []alligator.DHTEntry{entry, entry, forged} {
		results = append(results, call(alligator.DHTQuery{Kind: alligator.DHTStoreCall, Entry: &e}).Result)
	}
	out = append(out, "store="+strings.Join(results, ","))

	find := func(target []byte) *alligator.DHTEntry {
		return call(alligator.DHTQuery{Kind: alligator.DHTFindValue, Target: target}).Entry
	}
	value := "wrong"
	if e := find(alligator.DHTTarget(entry.BlindKey)); e != nil && bytes.Equal(e.Sig, entry.Sig) {
		value = "same"
	}
	out = append(out, "value="+value)

	node := "missing"
	for i := 0; i < 30 && node == "missing"; i++ {
		r := call(alligator.DHTQuery{Kind: alligator.DHTFindNode, Target: alligator.DHTNodeID(kNet, id.PeerID)})
		switch {
		case len(r.Contacts) == 0 || r.Contacts[0].PeerID != id.PeerID:
			time.Sleep(100 * time.Millisecond)
		case r.Contacts[0].Port == s.Port:
			node = "self"
		default:
			node = "wrong port"
		}
	}
	out = append(out, "node="+node)

	read := func(p alligator.PeerID) string {
		at := uint64(time.Now().UnixMilli())
		today := uint32(at / 86_400_000)
		for _, day := range []uint32{today, today - 1} {
			key, err := alligator.DHTBlindKey(kNet, p, day)
			check(err)
			e := find(alligator.DHTTarget(key))
			if e == nil {
				continue
			}
			rec, why := alligator.OpenDHTEntry(*e, kNet, p, day, at)
			if why != "" {
				return why
			}
			r, err := alligator.ParseAddressRecord(rec)
			check(err)
			var texts []string
			for _, a := range r.Addrs {
				t, err := alligator.MultiaddrText(a)
				check(err)
				texts = append(texts, t)
			}
			return strings.Join(texts, "+")
		}
		return "none"
	}
	var texts []string
	for _, p := range peers {
		id, err := alligator.ParsePeerIDText(p)
		check(err)
		texts = append(texts, read(id))
	}
	out = append(out, "read="+strings.Join(texts, ","), fmt.Sprintf("contacts=%d", alligator.DHTStatusOf(s).Contacts))
	return strings.Join(out, " ")
}
