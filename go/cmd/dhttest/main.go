// dhttest is the Go driver for the interop of the own DHT (SPEC 2.3, 2.4,
// interop/dht.ts):
//
//	dhttest serve <node.json>
//	    runs the node (dials loopback, looks every 100 ms what the DHT has to do), prints
//	    {"peer", "dhtPort"} and one line for each line of stdin, whose end stops it:
//	      lookup <peer>   the addresses found in the DHT, joined by "+", or "none"
//	      call <peer> [<method>]
//	                      node.dht.info of the peer, connected only with its peer ID
//	      status          state, contacts, entries for others and servers with the own entry,
//	                      with "verify" also the verified contacts
//	      revoke <peer> <hex>
//	                      passes a signed revocation on to the peer (admin.revocations.put)
//	      mlookup <peer>  the addresses found in the Mainline DHT (2.5), or "none"
//	      mstatus         its state, contacts and nodes with the own entry
//	      clock <ms>      shifts the clock of the node to this many ms from the real time
//	      later <ms>      the same, and its waiting times are over so much earlier (only forward)
//	    It does not start with the public start contacts of the Mainline DHT.
//	dhttest ask <appKey> <n> <ip>:<port> <peer> [<peer>]…
//	    a server of the DHT on 127.0.0.1 (seed: 32 times the byte n) asks the node at this
//	    address: ping, store of its own entry (address /ip4/192.0.2.<n>/tcp/4100) twice and once
//	    with a changed seq, find_value of it, find_node of itself until the node has taken it into
//	    its table, then find_value and opening of the entry of each further peer. Prints one line,
//	    the same in all languages.
//	dhttest find <appKey> <paths> <peer> <ip>:<port> [<ip>:<port>]…
//	    a client of the DHT that knows only the servers at these addresses and searches on so many
//	    separate paths; prints the addresses in the entry of the peer, or "none"
//
// Same in js/src/bin/dhttest.ts and rust/src/bin/dhttest.rs.
package main

import (
	"bufio"
	"bytes"
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"net"
	"net/netip"
	"os"
	"strconv"
	"strings"
	"sync/atomic"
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
	case len(args) >= 5 && args[0] == "find":
		paths, err := strconv.Atoi(args[2])
		check(err)
		fmt.Println(find(args[1], paths, args[3], args[4:]))
	default:
		fmt.Fprintln(os.Stderr, "usage: dhttest serve <node.json> | ask <appKey> <n> <ip>:<port> <peer> [<peer>]… | find <appKey> <paths> <peer> <ip>:<port> [<ip>:<port>]…")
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
	var offset, ahead atomic.Int64
	start := time.Now()
	clock := func() int64 { return time.Since(start).Milliseconds() + ahead.Load() }
	node, err := alligator.LoadNodeConfig(path)
	check(err)
	check(alligator.MainlineTestOnly(&node.Config))
	n, err := alligator.RunNode(path, alligator.RunOptions{
		Now:          func() time.Time { return time.Now().Add(time.Duration(offset.Load()) * time.Millisecond) },
		DialLoopback: true,
		DHTTest:      alligator.DHTTest{Tick: 100 * time.Millisecond, Clock: clock},
		MainlineTest: alligator.MainlineTest{Tick: 100 * time.Millisecond, Clock: clock},
	})
	check(err)
	command := func(name, arg string) (string, error) {
		switch name {
		case "lookup", "call", "mlookup":
			arg, method, _ := strings.Cut(arg, " ")
			peer, err := alligator.ParsePeerIDText(arg)
			if err != nil {
				return "", err
			}
			if name == "call" {
				if method == "" {
					method = "node.dht.info"
				}
				v, err := alligator.NodeCall(context.Background(), n, peer, method, []any{}, alligator.ConnectOptions{})
				b, _ := json.Marshal(v)
				return string(b), err
			}
			if name == "mlookup" {
				addrs, err := alligator.NodeMainlineLookup(context.Background(), n, peer)
				if err != nil || addrs == nil {
					return "none", err
				}
				return addrsText(addrs), nil
			}
			record, err := alligator.NodeDHTLookup(context.Background(), n, peer)
			if err != nil || record == nil {
				return "none", err
			}
			return recordText(record), nil
		case "mstatus":
			m, ok := alligator.NodeMainlineStatus(n)
			if !ok {
				return "off", nil
			}
			return fmt.Sprintf("%s contacts=%d published=%d", m.State, m.Contacts, m.Published), nil
		case "revoke":
			peer, entry, _ := strings.Cut(arg, " ")
			id, err := alligator.ParsePeerIDText(peer)
			if err != nil {
				return "", err
			}
			b, err := hex.DecodeString(entry)
			if err == nil {
				_, err = alligator.NodeCall(context.Background(), n, id, "admin.revocations.put", []any{b}, alligator.ConnectOptions{})
			}
			return "ok", err
		case "clock", "later":
			ms, err := strconv.ParseInt(arg, 10, 64)
			offset.Store(ms)
			if name == "later" {
				ahead.Store(ms)
			}
			return "ok", err
		}
		s, ok := alligator.NodeDHTStatus(n)
		if !ok {
			return "off", nil
		}
		line := fmt.Sprintf("%s contacts=%d stored=%d published=%d", s.State, s.Contacts, s.Stored, s.Published)
		if s.Verified >= 0 {
			line += fmt.Sprintf(" verified=%d", s.Verified)
		}
		return line, nil
	}
	b, _ := json.Marshal(map[string]any{"peer": n.Peer, "dhtPort": n.DHTPort})
	fmt.Println(string(b))
	for in := bufio.NewScanner(os.Stdin); in.Scan(); {
		name, arg, _ := strings.Cut(in.Text(), " ")
		line, err := command(name, arg)
		if err != nil {
			line = "error " + err.Error()
		}
		fmt.Println(line)
	}
	alligator.CloseNode(n)
}

func recordText(record []byte) string {
	r, err := alligator.ParseAddressRecord(record)
	check(err)
	return addrsText(r.Addrs)
}

func addrsText(addrs [][]byte) string {
	var texts []string
	for _, a := range addrs {
		t, err := alligator.MultiaddrText(a)
		check(err)
		texts = append(texts, t)
	}
	return strings.Join(texts, "+")
}

func find(appKey string, paths int, peer string, servers []string) string {
	seed := make([]byte, 32)
	rand.Read(seed)
	id, err := alligator.NewIdentity(seed, alligator.ProfileClassic)
	check(err)
	s, err := alligator.StartDHT(alligator.DHTServiceOptions{Identity: id, KNet: alligator.NetKey(appKey), IPs: []string{"127.0.0.1"}, Server: func() bool { return false }, PerSubnet: 2, Paths: paths})
	check(err)
	defer alligator.CloseDHT(s)
	for _, addr := range servers {
		at, err := netip.ParseAddrPort(addr)
		check(err)
		_, err = alligator.DHTAsk(context.Background(), s, alligator.DHTAddress{IP: at.Addr().AsSlice(), Port: at.Port()}, alligator.DHTQuery{Kind: alligator.DHTPing})
		check(err)
	}
	wanted, err := alligator.ParsePeerIDText(peer)
	check(err)
	record := alligator.DHTLookup(context.Background(), s, wanted, nil)
	if record == nil {
		return "none"
	}
	return recordText(record)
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
			return recordText(rec)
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
