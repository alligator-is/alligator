// peer is the test peer for the interop tests (interop/run.ts).
//
//	peer -listen 127.0.0.1:0 -seed <hex> [-app-key k] [-profile pq|classic] [-level n] [-tokens n]
//	    prints "listening <address> <peer-id>" and offers echo (8) and callback (9)
//	peer -connect <address> -remote <peer-id> -seed <hex> [-app-key k] [-profile pq|classic] [-level n] [-tokens n] [-measure]
//	    calls the server's methods (see client) and prints "ok level=<level>"
//	peer -config node.json [-check] [-listen …]
//	    seed, appKey, profile and address from node.json (PLANUNG 3.2); invalid = exit 2
//
// Access (PLANUNG 3.4): -root <hex> switches the server to closed mode with this
// root (deadline -admission-ms); -token <hex> makes the client check access and
// print "ok access" (flow as in js/src/bin/peer.ts).
//
// Revocation (PLANUNG 3.5): the server with -root polls revocations every -poll-ms; the client
// with -token, -root and -revocation <entry> checks that echo is rejected after the entry
// and prints "ok revoked".
//
// Audit log (PLANUNG 3.6): the server with -audit <dir> writes its audit log there.
//
// Acceptance phase 3 (PLANUNG 5.3): the server with -access <datalog> takes these local
// group rights and additionally offers kontakte.put (30) and lb.addrs (31). The client with
// -token and -example checks the example from SPEC 8.9 ("ok example"), with -measure only
// echo("hi") cold and warm with the token in the HELLO ("ok token"). With -closed (with or without
// -token) it expects the server to give no manifest and to close ("ok closed <ms>").
//
// Node from node.json (PLANUNG 3b.0): the server with -config takes roots, mode,
// access.datalog, limits and the stores next to the file (NodeFromConfig); if the
// configuration has local group rights, it also offers kontakte.put and lb.addrs.
//
// Admin API (PLANUNG 3b.1): the server with -config offers admin.status, admin.peers and
// admin.log. The client with -token and -admin calls all three and prints a line
// that must be the same in all languages ("ok admin …").
//
// Admin API writes (PLANUNG 3b.2): the server with -config also offers the writing
// methods. The client with -token and -admin-write runs a fixed flow and prints
// only codes and numbers ("ok write …"), the same in all languages.
//
// Local transport (PLANUNG 3b.3): the server with -config additionally listens on the named
// pipe or Unix socket (-local <path>, otherwise the default address); there every call is
// allowed without a token. The client with -local <path>, -remote and -root adds the root locally,
// removes it again and prints a line, the same in all languages ("ok local …").
//
// -tokens: number of token-refs in the HELLO (default 1). -measure: only echo("hi") cold (with
// $manifest) and warm, for the byte counting in interop/run.ts.
package main

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"flag"
	"fmt"
	"io"
	"net"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"time"

	alligator "alligator.is/go"
)

func main() {
	listen := flag.String("listen", "", "address to listen on")
	connect := flag.String("connect", "", "address to connect to")
	localFlag := flag.String("local", "", "server with -config: address of the local transport; client: connect through it")
	remote := flag.String("remote", "", "peer ID of the target (text form)")
	seedHex := flag.String("seed", "", "seed (hex, 32 bytes)")
	appKey := flag.String("app-key", "interop", "appKey")
	profileName := flag.String("profile", "pq", "profile: pq (default) or classic")
	level := flag.Int("level", 0, "desired metadata level (0–2)")
	tokens := flag.Int("tokens", 1, "number of token-refs in the HELLO")
	measure := flag.Bool("measure", false, "only echo(\"hi\") cold and warm")
	phase2 := flag.Bool("phase2", false, "flow for phase 2 (streams, NOTIFY, cancellation, limits)")
	hisN := flag.Int("his", -1, "only read n × \"hi\" as a source (byte counting)")
	configPath := flag.String("config", "", "node.json (PLANUNG 3.2): seed, appKey, profile and address from the file")
	check := flag.Bool("check", false, "with -config: only check and print one line")
	rootHex := flag.String("root", "", "server: closed mode with this root ID (hex)")
	admissionMs := flag.Int("admission-ms", 10000, "server: deadline until admission")
	tokenHex := flag.String("token", "", "client: check access with this token (hex or text form alt1…)")
	pollMs := flag.Int("poll-ms", 900000, "server: poll interval for revocations")
	auditDir := flag.String("audit", "", "server: directory for the audit log")
	revocationHex := flag.String("revocation", "", "client: check revocation with this entry (hex, with -token and -root)")
	accessText := flag.String("access", "", "server: local group rights (datalog like access.datalog)")
	example := flag.Bool("example", false, "client: check the example from SPEC 8.9 (with -token)")
	closed := flag.Bool("closed", false, "client: expects no manifest and a closed connection")
	adminFlag := flag.Bool("admin", false, "client: call the admin API (with -token)")
	adminWrite := flag.Bool("admin-write", false, "client: call the writing admin API (with -token)")
	announceFlag := flag.String("announce", "", "server: addresses of the own record (multiaddrs, comma-separated)")
	flag.BoolVar(&announceSelf, "announce-self", false, "server: publish the bound address (tests only)")
	flag.StringVar(&joinAddr, "join", "", "server: before \"listening\" connect to this node and ask $lookup")
	flag.StringVar(&joinRemote, "join-remote", "", "server: peer ID of the node from -join")
	find := flag.String("find", "", "client: look up the record of this peer ID at the node from -connect, dial, echo")
	dialLoopback := flag.Bool("dial-loopback", false, "client with -find: dial loopback from foreign records (tests only)")
	flag.StringVar(&mdnsFlag, "mdns", "", "server: mDNS responder, \"multicast\" or host:port (unicast, tests only)")
	mdnsFind := flag.String("mdns-find", "", "client: look up this peer ID via mDNS, dial, echo")
	mdnsAt := flag.String("mdns-at", "", "client with -mdns-find: query via unicast to host:port (tests only)")
	flag.StringVar(&pkarrFlag, "pkarr", "", "server: publish at the pkarr relay (URL)")
	pkarrFind := flag.String("pkarr-find", "", "client: look up this peer ID via pkarr, dial, echo")
	pkarrRelay := flag.String("pkarr-relay", "", "client with -pkarr-find: URL of the pkarr relay")
	flag.StringVar(&workName, "work", "", "server: offer lb.work, which answers this text (PLANUNG 4e.4)")
	flag.IntVar(&workFail, "work-fail", 0, "server with -work: lb.work answers this error code instead")
	flag.BoolVar(&loadFlag, "load", false, "server: offer node.load.get and node.load.watch (13.5)")
	balance := flag.String("balance", "", "client: host:port=peer,… distribute -calls calls of lb.work over them")
	calls := flag.Int("calls", 9, "client with -balance: number of calls")
	heldText := flag.String("held", "", "server: own token (hex or text form alt1…), its ref goes into HELLO_R (PLANUNG 4e.6)")
	scopedRoot := flag.String("scoped-root", "", "client with -balance: another root <hex>=<g1,g2> that only confirms these groups (PLANUNG BR9)")
	groupFlag := flag.String("group", "", "client with -balance: must prove one of these groups (comma-separated) with a token of -root")
	flag.Parse()
	withExample = *accessText != ""
	// -connect also as multiaddr /ip4|ip6|dns…/…/tcp/… (SPEC 2)
	if strings.HasPrefix(*connect, "/") {
		if _, err := alligator.ParseMultiaddr(*connect); err != nil {
			fail("-connect: " + err.Error())
		}
		*connect = alligator.ListenHostPort(*connect)
	}
	var seed []byte
	var loaded *alligator.LoadedNode
	if *configPath != "" {
		node, err := alligator.LoadNodeConfig(*configPath)
		if err != nil {
			fmt.Fprintln(os.Stderr, err)
			os.Exit(2)
		}
		if *check {
			fmt.Println(alligator.ConfigSummary(node))
			return
		}
		*appKey, *profileName = node.Config.AppKey, node.Config.Profile
		seed = node.Seed
		loaded = node
		// level from node.json (11.4), unless -level is given explicitly
		levelSet := false
		flag.Visit(func(f *flag.Flag) { levelSet = levelSet || f.Name == "level" })
		if !levelSet {
			*level = node.Config.Metadata
		}
		withExample = withExample || len(node.Access) > 0
		mdnsOff = !node.Config.MDNS
		pkarrRelays = node.Config.Pkarr
		if *listen == "" && len(node.Config.Listen) > 0 {
			*listen = alligator.ListenHostPort(node.Config.Listen[0])
		}
	} else {
		var err error
		seed, err = hex.DecodeString(*seedHex)
		if err != nil || len(seed) != 32 {
			fail("seed missing or invalid")
		}
	}
	profile := alligator.ProfileClassic
	if *profileName != "classic" {
		profile = alligator.ProfilePQ
	}
	cfg := alligator.HandshakeConfig{Profile: profile, AppKey: *appKey, Seed: seed}
	local := alligator.Hello{Features: uint64(*level)}
	for range *tokens {
		local.TokenRefs = append(local.TokenRefs, bytes.Repeat([]byte{1}, alligator.HashSize))
	}
	switch {
	case *listen != "":
		var access *alligator.Access
		var revs *alligator.RevocationStore
		if *rootHex != "" {
			local, err := alligator.ParseAccess(*accessText)
			if err != nil {
				fail(err.Error())
			}
			access = newAccess(seed, profile, *rootHex, local, time.Duration(*admissionMs)*time.Millisecond)
			revs = newRevocations(*rootHex, time.Duration(*pollMs)*time.Millisecond, nil)
		}
		var log *alligator.AuditLog
		if *auditDir != "" {
			l, err := alligator.NewAuditLog(alligator.AuditOptions{Dir: *auditDir}, time.Now())
			if err != nil {
				fail(err.Error())
			}
			log = l
		}
		id, err := alligator.NewIdentity(seed, profile)
		if err != nil {
			fail(err.Error())
		}
		rpc := alligator.RPCConfig{Access: access, Revocations: revs, Audit: log, Lookup: alligator.NewLookup(id, alligator.NewAddressBook(0), nil, 0)}
		if *heldText != "" {
			rpc.Tokens = []alligator.TokenBundle{tokenArg(*heldText)}
		}
		var limits alligator.Limits
		if loaded != nil {
			n, err := alligator.NodeFromConfig(loaded, time.Now())
			if err != nil {
				fail(err.Error())
			}
			rpc, limits = n.RPC, n.Limits
			admin = alligator.NewAdmin(n.Identity.PeerID, profile, *level, n.RPC.Audit, time.Now())
			node = n
			localAt = *localFlag
			if localAt == "" {
				if localAt, err = alligator.ConfigLocalPath(loaded.Config.Local, n.Identity.PeerID, filepath.Dir(*configPath)); err != nil {
					fail(err.Error())
				}
			}
		}
		if *announceFlag != "" {
			var addrs [][]byte
			for _, m := range strings.Split(*announceFlag, ",") {
				b, err := alligator.ParseMultiaddr(m)
				if err != nil {
					fail(err.Error())
				}
				addrs = append(addrs, b)
			}
			alligator.SetAnnounce(rpc.Lookup, addrs)
		}
		serve(*listen, cfg, profile, local, rpc, limits)
	case *balance != "":
		var access *alligator.Access
		if *rootHex != "" {
			access = newAccess(seed, profile, *rootHex, nil, 0)
			access.Open = true
			if h, g, ok := strings.Cut(*scopedRoot, "="); ok {
				id, err := hex.DecodeString(h)
				if err != nil {
					fail("invalid -scoped-root")
				}
				groups := []string{}
				if g != "" {
					groups = strings.Split(g, ",")
				}
				alligator.AddRoot(access.Authorizer, id, nil)
				alligator.SetRootScope(access.Authorizer, id, &alligator.RootScope{Prefixes: []string{}, Groups: groups})
			}
		}
		fmt.Println(balanceClient(cfg, local, *balance, *calls, access, *groupFlag))
	case *pkarrFind != "":
		target, err := alligator.ParsePeerIDText(*pkarrFind)
		if err != nil {
			fail("invalid peer ID")
		}
		if *pkarrRelay == "" {
			fail("-pkarr-relay missing")
		}
		fmt.Println(pkarrClient(cfg, target, *pkarrRelay, *dialLoopback))
	case *mdnsFind != "":
		target, err := alligator.ParsePeerIDText(*mdnsFind)
		if err != nil {
			fail("invalid peer ID")
		}
		fmt.Println(mdnsClient(cfg, target, *mdnsAt))
	case *localFlag != "":
		p, err := alligator.ParsePeerIDText(*remote)
		if err != nil {
			fail("invalid peer ID")
		}
		cfg.Remote = p
		root, err := hex.DecodeString(*rootHex)
		if err != nil {
			fail("invalid root ID")
		}
		fmt.Println(localClient(*localFlag, cfg, root))
	case *connect != "":
		p, err := alligator.ParsePeerIDText(*remote)
		if err != nil {
			fail("invalid peer ID")
		}
		cfg.Remote = p
		if *find != "" {
			target, err := alligator.ParsePeerIDText(*find)
			if err != nil {
				fail("invalid peer ID")
			}
			fmt.Println(findClient(*connect, cfg, target, *dialLoopback))
			return
		}
		var bundles []alligator.TokenBundle
		if *tokenHex != "" {
			bundles = []alligator.TokenBundle{tokenArg(*tokenHex)}
		}
		if *closed {
			fmt.Printf("ok closed %d\n", closedClient(*connect, cfg, bundles))
			return
		}
		if *tokenHex != "" {
			if *adminWrite {
				fmt.Println(adminWriteClient(*connect, cfg, bundles[0]))
				return
			}
			if *adminFlag {
				fmt.Println(adminClient(*connect, cfg, bundles[0]))
				return
			}
			if *example {
				exampleClient(*connect, cfg, bundles[0])
				fmt.Println("ok example")
				return
			}
			if *measure {
				tokenMeasure(*connect, cfg, bundles[0])
				fmt.Println("ok token")
				return
			}
			if *revocationHex != "" {
				entry, err := hex.DecodeString(*revocationHex)
				if err != nil {
					fail("invalid entry")
				}
				revocationClient(*connect, cfg, bundles[0], *rootHex, entry)
				fmt.Println("ok revoked")
				return
			}
			accessClient(*connect, cfg, bundles[0])
			fmt.Println("ok access")
			return
		}
		client(*connect, cfg, local, *measure, *phase2, *hisN)
	default:
		fail("specify -listen, -connect or -local")
	}
}

// withExample: offer the methods from the example in SPEC 8.9 (server with -access).
var withExample bool

// admin: offer the admin API (server with -config).
var admin *alligator.AdminState

// node: node from node.json (server with -config), for the writing admin API.
var node *alligator.NodeSetup

// localAt: address of the local transport (server with -config).
var localAt string

// burst is the number of concurrent calls in the client (below the limit of 64).
const burst = 50

// service: echo (8) returns the argument; callback (9) calls echo on the caller.
func service() *alligator.Service {
	svc, err := alligator.NewService(append([]alligator.ServiceMethod{
		{Name: "echo", ID: 8, Describe: map[string]any{"desc": "returns the argument"},
			Handler: func(_ context.Context, c alligator.Request) (any, error) {
				if len(c.Args) != 1 {
					return nil, alligator.NewCallError(alligator.CodeBadRequest, "one argument")
				}
				return c.Args[0], nil
			}},
		{Name: "callback", ID: 9, Handler: func(ctx context.Context, c alligator.Request) (any, error) {
			return alligator.InvokeName(ctx, c.Conn, "echo", c.Args)
		}},
	}, append(phase2Methods(), append(exampleMethods(), append(balanceMethods(), adminMethods()...)...)...)...))
	if err != nil {
		fail(err.Error())
	}
	return svc
}

func serve(addr string, cfg alligator.HandshakeConfig, profile alligator.Profile, local alligator.Hello, rpc alligator.RPCConfig, limits alligator.Limits) {
	id, err := alligator.NewIdentity(cfg.Seed, profile)
	if err != nil {
		fail(err.Error())
	}
	ln, err := net.Listen("tcp", addr)
	if err != nil {
		fail(err.Error())
	}
	var onConn func(*alligator.RPCConn)
	if admin != nil {
		onConn = func(c *alligator.RPCConn) { alligator.TrackConn(admin, c, "in") }
	}
	var rpcFunc func() alligator.RPCConfig
	if node != nil {
		// own tokens from held/ change at run time (admin.tokens.*)
		rpcFunc = func() alligator.RPCConfig { return alligator.NodeRPC(node) }
	}
	svc := service()
	nc := alligator.NodeConfig{Accept: alligator.AcceptConfig{Handshake: cfg}, Hello: local, RPC: rpc, RPCFunc: rpcFunc, Limits: limits, OnConn: onConn}
	if localAt != "" {
		lln, err := alligator.ListenLocal(localAt)
		if err != nil {
			fail("local transport " + localAt + ": " + err.Error())
		}
		go alligator.ServeLocal(context.Background(), lln, svc, nc)
	}
	if announceSelf {
		a := ln.Addr().(*net.TCPAddr)
		proto := "ip4"
		if a.IP.To4() == nil {
			proto = "ip6"
		}
		b, err := alligator.ParseMultiaddr(fmt.Sprintf("/%s/%s/tcp/%d", proto, a.IP, a.Port))
		if err != nil {
			fail(err.Error())
		}
		alligator.SetAnnounce(rpc.Lookup, [][]byte{b})
	}
	if joinAddr != "" {
		// Register with the other node: keep the connection open, $lookup once (SPEC 4)
		jr, err := alligator.ParsePeerIDText(joinRemote)
		if err != nil {
			fail("join: invalid peer ID")
		}
		jc := cfg
		jc.Remote = jr
		sc, err := alligator.DialHello(context.Background(), "tcp", joinAddr, jc, alligator.Hello{Features: local.Features, ManifestHash: svc.ManifestHash})
		if err != nil {
			fail("join: " + err.Error())
		}
		j := alligator.ServeRPC(sc, svc, rpc)
		if _, err := alligator.LookupPeer(context.Background(), j, jr); err != nil {
			fail("join: " + err.Error())
		}
	}
	// mDNS (4.6): only with -mdns; can be switched off in node.json with "mdns": false
	mdnsAt := ""
	if mdnsFlag != "" && !mdnsOff {
		a := ln.Addr().(*net.TCPAddr)
		o := alligator.MDNSServeOptions{KNet: alligator.NetKey(cfg.AppKey), Peer: id.PeerID, TCPPort: uint16(a.Port),
			IPs: func() [][]byte { return alligator.LocalIPs(a.IP.String()) }}
		if mdnsFlag != "multicast" {
			o.Bind = mdnsFlag
		}
		r, err := alligator.ServeMDNS(o)
		if err != nil {
			fail("mDNS: " + err.Error())
		}
		mdnsAt = fmt.Sprintf(" mdns=%d", r.Addr().(*net.UDPAddr).Port)
	}
	// pkarr (4.7): only with -pkarr or "pkarr" in node.json; the addresses of the own
	// record, then again every 45 min
	relays := pkarrRelays
	if pkarrFlag != "" {
		relays = []string{pkarrFlag}
	}
	pkarrAt := ""
	if len(relays) > 0 {
		publish := func() error {
			nonce := make([]byte, 12)
			rand.Read(nonce)
			payload, err := alligator.CreatePkarr(&id, alligator.NetKey(cfg.AppKey), alligator.Announce(rpc.Lookup), uint64(time.Now().UnixMicro()), nonce)
			if err != nil {
				return err
			}
			for _, r := range relays {
				ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
				err := alligator.PublishPkarr(ctx, r, id.PeerID, payload)
				cancel()
				if err != nil {
					return err
				}
			}
			return nil
		}
		if err := publish(); err != nil {
			fail("pkarr: " + err.Error())
		}
		go func() {
			for range time.Tick(alligator.PkarrRepublish) {
				publish()
			}
		}()
		pkarrAt = fmt.Sprintf(" pkarr=%d", len(relays))
	}
	fmt.Printf("listening %s %s%s%s\n", ln.Addr(), alligator.PeerIDText(id.PeerID), mdnsAt, pkarrAt)
	err = alligator.ServeListener(context.Background(), ln, svc, nc)
	fail(fmt.Sprint(err))
}

func client(addr string, cfg alligator.HandshakeConfig, local alligator.Hello, measure, phase2 bool, hisN int) {
	svc := service()
	local.ManifestHash = svc.ManifestHash
	ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
	defer cancel()
	sc, err := alligator.DialHello(ctx, "tcp", addr, cfg, local)
	if err != nil {
		fail("Handshake: " + err.Error())
	}
	if len(sc.RemoteHello.TokenRefs) != len(local.TokenRefs) || !bytes.Equal(sc.RemoteHello.ManifestHash, svc.ManifestHash) {
		fail("HELLO_R does not match")
	}
	// Phase 2: own limit above 64, so that the 65th call reaches the server (429).
	c := alligator.ServeRPC(sc, svc, alligator.RPCConfig{MaxOutbound: 128})
	defer alligator.CloseRPC(c)
	if phase2 {
		if err := phase2Client(ctx, c); err != nil {
			fail("phase 2: " + err.Error())
		}
		fmt.Println("ok phase2")
		return
	}
	if hisN >= 0 {
		if err := his(ctx, c, uint64(hisN)); err != nil {
			fail(err.Error())
		}
		fmt.Println("ok his")
		return
	}
	check := func(what string, ok bool) {
		if !ok {
			fail(what)
		}
	}
	same := func(a, b any) bool {
		x, err1 := alligator.EncodeValue(a)
		y, err2 := alligator.EncodeValue(b)
		return err1 == nil && err2 == nil && bytes.Equal(x, y)
	}
	if measure {
		// cold: $manifest and echo; warm: only echo (manifest in the cache)
		for range 2 {
			r, err := alligator.InvokeName(ctx, c, "echo", []any{"hi"})
			check(fmt.Sprintf("echo: %v", err), err == nil && r == "hi")
		}
		if cfg.Profile == alligator.ProfilePQ {
			// Profile pq: one more connection setup with known keys (normal case, SPEC 4.1)
			sc2, err := alligator.DialHello(ctx, "tcp", addr, cfg, local)
			check(fmt.Sprintf("second setup: %v", err), err == nil)
			sc2.Conn.Close()
		}
		fmt.Printf("ok level=%d\n", sc.Level)
		return
	}
	values := []any{
		"hi",
		map[any]any{"a": []any{uint64(1), int64(-2), 1.5, nil, true, []byte{1, 2, 3}}, "b": "ü", uint64(7): false},
		bytes.Repeat([]byte{0xab}, 60000),
	}
	for _, v := range values {
		r, err := alligator.InvokeName(ctx, c, "echo", []any{v})
		check(fmt.Sprintf("echo: %v", err), err == nil && same(r, v))
	}
	_, err = alligator.Invoke(ctx, c, 99, nil)
	check(fmt.Sprintf("unknown method: %v", err), code(err) == alligator.CodeNotFound)
	_, err = alligator.InvokeName(ctx, c, "echo", nil)
	check(fmt.Sprintf("echo without argument: %v", err), code(err) == alligator.CodeBadRequest)
	d, err := alligator.Describe(ctx, c)
	dm, _ := d.(map[any]any)
	em, _ := dm["echo"].(map[any]any)
	check(fmt.Sprintf("$describe: %v", err), err == nil && em["desc"] == "returns the argument")
	r, err := alligator.InvokeName(ctx, c, "callback", []any{"back"})
	check(fmt.Sprintf("callback: %v", err), err == nil && r == "back")
	for i := range 100 {
		r, err := alligator.Invoke(ctx, c, 8, []any{"hi"})
		check(fmt.Sprintf("echo %d: %v", i, err), err == nil && r == "hi")
	}
	// 50 concurrent calls: go out bundled and come back bundled.
	m0, _ := alligator.SentStats(c)
	errs := make(chan error, burst)
	for i := range burst {
		go func() {
			r, err := alligator.Invoke(ctx, c, 8, []any{uint64(i)})
			if err == nil && r != uint64(i) {
				err = fmt.Errorf("%d instead of %d", r, i)
			}
			errs <- err
		}()
	}
	for range burst {
		if err := <-errs; err != nil {
			check(fmt.Sprintf("concurrent calls: %v", err), false)
		}
	}
	m1, _ := alligator.SentStats(c)
	check(fmt.Sprintf("bundling: %d messages for %d calls", m1-m0, burst), m1-m0 < burst)
	fmt.Printf("ok level=%d\n", sc.Level)
}

func code(err error) uint64 {
	if ce, ok := err.(*alligator.CallError); ok {
		return ce.Code
	}
	return 0
}

func fail(msg string) {
	fmt.Fprintln(os.Stderr, msg)
	os.Exit(1)
}

// exampleMethods: kontakte.put and lb.addrs from SPEC 8.9, only for the server with -access.
func exampleMethods() []alligator.ServiceMethod {
	if !withExample {
		return nil
	}
	return []alligator.ServiceMethod{
		{Name: "kontakte.put", ID: 30, Handler: func(context.Context, alligator.Request) (any, error) { return nil, nil }},
		{Name: "lb.addrs", ID: 31, Handler: func(context.Context, alligator.Request) (any, error) { return []any{}, nil }},
	}
}

// adminMethods: admin.status, admin.peers and admin.log, only for the server with -config.
func adminMethods() []alligator.ServiceMethod {
	if admin == nil {
		return nil
	}
	m := append(alligator.AdminMethods(admin, alligator.AdminIDs), alligator.AdminWriteMethods(node, alligator.AdminWriteIDs)...)
	m = append(m, alligator.AdminPrivacyMethods(node, admin, alligator.DefaultAdminPrivacyIDs)...)
	// invitations without .accept (the peer does not dial as a node)
	return append(m, alligator.AdminInviteMethods(node, admin, alligator.AdminInviteIDs, nil)...)
}

// adminWriteClient: fixed flow of the writing admin API (as in js/src/bin/peer.ts); an
// error prints its code, a success 0 or a number from the result.
func adminWriteClient(addr string, cfg alligator.HandshakeConfig, tok alligator.TokenBundle) string {
	ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
	defer cancel()
	c := openWith(ctx, addr, cfg, []alligator.TokenBundle{tok})
	defer alligator.CloseRPC(c)
	run := func(m string, args []any, f func(any) string) string {
		v, err := alligator.InvokeName(ctx, c, m, args)
		var ce *alligator.CallError
		if errors.As(err, &ce) {
			return fmt.Sprint(ce.Code)
		}
		if err != nil {
			fail(m + ": " + err.Error())
		}
		if f == nil {
			return "0"
		}
		return f(v)
	}
	count := func(v any) string { return fmt.Sprint(len(v.([]any))) }
	out := []string{
		"roots=" + run("admin.roots.ls", nil, count),
		"config.set=" + run("admin.config.set", []any{map[any]any{"limits": map[any]any{"admissionS": uint64(2)}}}, nil),
		"groups.set=" + run("admin.groups.set", []any{"ops", []any{"echo"}, []any{"kontakte."}}, nil),
		"groups=" + run("admin.groups.ls", nil, count),
		"config=" + run("admin.config.get", nil, func(v any) string {
			m := v.(map[any]any)
			return fmt.Sprintf("%v/%v", m["mode"], m["limits"].(map[any]any)["admissionS"])
		}),
		"tokens=" + run("admin.tokens.ls", nil, count),
		"rev=" + run("admin.revocations.put", []any{[]byte{1, 2, 3}}, nil),
	}
	return "ok write " + strings.Join(out, " ")
}

// localClient: local transport (as in js/src/bin/peer.ts) without token: roots.ls, roots.add,
// roots.ls, roots.remove, roots.ls and echo.
func localClient(path string, cfg alligator.HandshakeConfig, root []byte) string {
	ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
	defer cancel()
	c := openWith(ctx, "local:"+path, cfg, nil)
	defer alligator.CloseRPC(c)
	run := func(m string, args []any, f func(any) string) string {
		v, err := alligator.InvokeName(ctx, c, m, args)
		var ce *alligator.CallError
		if errors.As(err, &ce) {
			return fmt.Sprint(ce.Code)
		}
		if err != nil {
			fail(m + ": " + err.Error())
		}
		if f == nil {
			return "0"
		}
		return f(v)
	}
	count := func(v any) string { return fmt.Sprint(len(v.([]any))) }
	before := run("admin.roots.ls", nil, count)
	add := run("admin.roots.add", []any{root}, nil)
	added := run("admin.roots.ls", nil, count)
	remove := run("admin.roots.remove", []any{root}, nil)
	after := run("admin.roots.ls", nil, count)
	echo := run("echo", []any{"local"}, func(v any) string { return fmt.Sprint(v) })
	// 3b.4: hash of $describe and a schema violation
	d, err := alligator.Describe(ctx, c)
	if err != nil {
		fail("$describe: " + err.Error())
	}
	b, _ := alligator.EncodeValue(d)
	sum := sha256.Sum256(b)
	bad := "0"
	var ce *alligator.CallError
	if _, err := alligator.InvokeName(ctx, c, "admin.config.set", []any{map[any]any{"seed": "x"}}); errors.As(err, &ce) {
		bad = fmt.Sprint(ce.Code, " ", ce.Message)
	} else if err != nil {
		fail("admin.config.set: " + err.Error())
	}
	return fmt.Sprintf("ok local roots=%s/%s/%s add=%s remove=%s echo=%s describe=%x schema=%s", before, added, after, add, remove, echo, sum[:8], bad)
}

// adminClient calls admin.status, admin.peers [false] and admin.log [0, false]. The
// line contains only what must be the same in all languages (as in js/src/bin/peer.ts).
func adminClient(addr string, cfg alligator.HandshakeConfig, tok alligator.TokenBundle) string {
	ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
	defer cancel()
	c := openWith(ctx, addr, cfg, []alligator.TokenBundle{tok})
	defer alligator.CloseRPC(c)
	v, err := alligator.InvokeName(ctx, c, "admin.status", nil)
	if err != nil {
		fail("admin.status: " + err.Error())
	}
	st := v.(map[any]any)
	collect := func(name string, args []any) ([]any, any) {
		s, err := alligator.OpenStreamName(ctx, c, name, args)
		if err != nil {
			fail(name + ": " + err.Error())
		}
		var items []any
		for {
			v, err := alligator.StreamRecv(ctx, s)
			if err == io.EOF {
				break
			}
			if err != nil {
				fail(name + ": " + err.Error())
			}
			items = append(items, v)
		}
		r, err := alligator.StreamResult(ctx, s)
		if err != nil {
			fail(name + ": " + err.Error())
		}
		return items, r
	}
	peers, np := collect("admin.peers", []any{false})
	log, nl := collect("admin.log", []any{uint64(0), false})
	ipPort := regexp.MustCompile(`^(\d+\.){3}\d+:\d+$`)
	var p, l []string
	for _, x := range peers {
		m := x.(map[any]any)
		a := "?"
		if ipPort.MatchString(m["address"].(string)) {
			a = "ip"
		}
		p = append(p, fmt.Sprintf("%v:%v:%s", m["direction"], m["open-calls"], a))
	}
	for _, x := range log {
		e := x.([]any)
		l = append(l, fmt.Sprintf("%v:%v", e[1], e[4]))
	}
	return fmt.Sprintf("ok admin %v %v s%v c%v peers=%v[%s] log=%v[%s]", st["version"], st["profile"], st["metadata-level"], st["connections"], np, strings.Join(p, ","), nl, strings.Join(l, ","))
}

// openWith: connection with the tokens in the HELLO (acceptance phase 3, as in js/src/bin/peer.ts).
func openWith(ctx context.Context, addr string, cfg alligator.HandshakeConfig, tokens []alligator.TokenBundle) *alligator.RPCConn {
	svc := service()
	h := alligator.Hello{ManifestHash: svc.ManifestHash, TokenRefs: alligator.TokenRefsOf(tokens)}
	var sc *alligator.SecureConn
	var err error
	if localPath, ok := strings.CutPrefix(addr, "local:"); ok {
		sc, err = alligator.DialHelloLocal(ctx, localPath, cfg, h)
	} else {
		sc, err = alligator.DialHello(ctx, "tcp", addr, cfg, h)
	}
	if err != nil {
		fail("Handshake: " + err.Error())
	}
	return alligator.ServeRPC(sc, svc, alligator.RPCConfig{Tokens: tokens})
}

// exampleClient checks the example from SPEC 8.9.
func exampleClient(addr string, cfg alligator.HandshakeConfig, tok alligator.TokenBundle) {
	ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
	defer cancel()
	c := openWith(ctx, addr, cfg, []alligator.TokenBundle{tok})
	defer alligator.CloseRPC(c)
	if v, err := alligator.InvokeName(ctx, c, "kontakte.put", []any{"k", "v"}); err != nil || v != nil {
		fail(fmt.Sprint("kontakte.put: ", v, err))
	}
	if v, err := alligator.InvokeName(ctx, c, "lb.addrs", nil); err != nil {
		fail(fmt.Sprint("lb.addrs: ", v, err))
	} else if _, ok := v.([]any); !ok {
		fail(fmt.Sprint("lb.addrs: ", v))
	}
	if v, err := alligator.InvokeName(ctx, c, "echo", []any{"hi"}); err != nil || v != "hi" {
		fail(fmt.Sprint("echo: ", v, err))
	}
	if _, err := alligator.InvokeName(ctx, c, "callback", []any{"x"}); code(err) != alligator.CodeForbidden {
		fail(fmt.Sprint("callback not 403: ", err))
	}
}

// tokenMeasure: echo("hi") cold (with $manifest) and warm, with the token in the HELLO.
func tokenMeasure(addr string, cfg alligator.HandshakeConfig, tok alligator.TokenBundle) {
	ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
	defer cancel()
	c := openWith(ctx, addr, cfg, []alligator.TokenBundle{tok})
	defer alligator.CloseRPC(c)
	for range 2 {
		if v, err := alligator.InvokeName(ctx, c, "echo", []any{"hi"}); err != nil || v != "hi" {
			fail(fmt.Sprint("echo: ", v, err))
		}
	}
}

// closedClient: closed mode (8.10), no manifest, connection closed; time in ms.
func closedClient(addr string, cfg alligator.HandshakeConfig, tokens []alligator.TokenBundle) int64 {
	ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
	defer cancel()
	c := openWith(ctx, addr, cfg, tokens)
	defer alligator.CloseRPC(c)
	t0 := time.Now()
	if _, err := alligator.RemoteManifest(ctx, c); err == nil {
		fail("manifest received")
	} else if code(err) != alligator.CodeConnectionLost {
		fail("error " + err.Error())
	}
	return time.Since(t0).Milliseconds()
}

func newAccess(seed []byte, profile alligator.Profile, rootHex string, local []alligator.AccessFact, admission time.Duration) *alligator.Access {
	id, err := alligator.NewIdentity(seed, profile)
	if err != nil {
		fail(err.Error())
	}
	root, err := hex.DecodeString(rootHex)
	if err != nil {
		fail("invalid root")
	}
	az, err := alligator.NewAuthorizer(alligator.AuthorizerOptions{Profile: profile, Node: []byte(id.PeerID), Roots: [][]byte{root}, Access: local})
	if err != nil {
		fail(err.Error())
	}
	return &alligator.Access{Authorizer: az, Admission: admission}
}

// accessClient checks access like js/src/bin/peer.ts: first without token (tokens apply
// per peer as long as a connection is open, 8.5), then with token in the HELLO, then with $present.
var mdnsFlag string
var mdnsOff bool
var pkarrFlag string
var pkarrRelays []string

// pkarrClient (PLANUNG 4.7, same as in js/src/bin/peer.ts): fetch the entry from the relay,
// open it, filter addresses like foreign ones, dial and call echo.
func pkarrClient(cfg alligator.HandshakeConfig, target alligator.PeerID, relay string, loopback bool) string {
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	payload, err := alligator.FetchPkarr(ctx, relay, target)
	if err != nil {
		fail("pkarr: " + err.Error())
	}
	if payload == nil {
		return "ok pkarr none"
	}
	addrs, _, e := alligator.OpenPkarr(payload, target, alligator.NetKey(cfg.AppKey), uint64(time.Now().UnixMicro()))
	if e != "" {
		return "ok pkarr error=" + e
	}
	dialable := addrs
	if !loopback {
		dialable = alligator.DialableForeignAddrs(addrs)
	}
	if len(dialable) > 0 {
		svc := service()
		tc := cfg
		tc.Remote = target
		sc, err := alligator.DialAddrs(ctx, dialable, tc, alligator.Hello{ManifestHash: svc.ManifestHash})
		if err != nil {
			fail("dial: " + err.Error())
		}
		c := alligator.ServeRPC(sc, svc, alligator.RPCConfig{})
		if v, err := alligator.InvokeName(ctx, c, "echo", []any{"hi"}); err != nil || v != "hi" {
			fail(fmt.Sprint("echo: ", v, err))
		}
		alligator.CloseRPC(c)
	}
	return fmt.Sprintf("ok pkarr addrs=%d dialable=%d", len(addrs), len(dialable))
}

// mdnsClient (PLANUNG 4.6, same as in js/src/bin/peer.ts): look up target via mDNS,
// dial and call echo.
func mdnsClient(cfg alligator.HandshakeConfig, target alligator.PeerID, at string) string {
	ctx := context.Background()
	addrs, err := alligator.FindMDNS(ctx, alligator.MDNSFindOptions{KNet: alligator.NetKey(cfg.AppKey), Peer: target, To: at})
	if err != nil {
		fail("mDNS: " + err.Error())
	}
	if len(addrs) > 0 {
		svc := service()
		tc := cfg
		tc.Remote = target
		sc, err := alligator.DialAddrs(ctx, addrs, tc, alligator.Hello{ManifestHash: svc.ManifestHash})
		if err != nil {
			fail("dial: " + err.Error())
		}
		c := alligator.ServeRPC(sc, svc, alligator.RPCConfig{})
		if v, err := alligator.InvokeName(ctx, c, "echo", []any{"hi"}); err != nil || v != "hi" {
			fail(fmt.Sprint("echo: ", v, err))
		}
		alligator.CloseRPC(c)
	}
	return fmt.Sprintf("ok mdns addrs=%d", len(addrs))
}

// Finding addresses (PLANUNG 4.5, same as in js/src/bin/peer.ts): ask the node for the
// record of target, take it over, filter, dial and call echo.
var announceSelf bool
var joinAddr, joinRemote string

func findClient(addr string, cfg alligator.HandshakeConfig, target alligator.PeerID, loopback bool) string {
	ctx := context.Background()
	svc := service()
	sc, err := alligator.DialHello(ctx, "tcp", addr, cfg, alligator.Hello{ManifestHash: svc.ManifestHash})
	if err != nil {
		fail("Handshake: " + err.Error())
	}
	c := alligator.ServeRPC(sc, svc, alligator.RPCConfig{})
	recs, err := alligator.LookupPeer(ctx, c, target)
	if err != nil {
		fail("$lookup: " + err.Error())
	}
	list := make([]any, len(recs))
	for i, r := range recs {
		list[i] = r
	}
	r, ok := alligator.TakeLookupResult(alligator.NewAddressBook(0), target, list, uint64(time.Now().UnixMilli()))
	alligator.CloseRPC(c)
	if !ok {
		fail("$lookup: no record")
	}
	dialable := r.Addrs
	if !loopback {
		dialable = alligator.DialableForeignAddrs(r.Addrs)
	}
	if len(dialable) > 0 {
		tc := cfg
		tc.Remote = target
		sc2, err := alligator.DialAddrs(ctx, dialable, tc, alligator.Hello{ManifestHash: svc.ManifestHash})
		if err != nil {
			fail("dial: " + err.Error())
		}
		c2 := alligator.ServeRPC(sc2, svc, alligator.RPCConfig{})
		if v, err := alligator.InvokeName(ctx, c2, "echo", []any{"hi"}); err != nil || v != "hi" {
			fail(fmt.Sprint("echo: ", v, err))
		}
		alligator.CloseRPC(c2)
	}
	return fmt.Sprintf("ok find addrs=%d dialable=%d", len(r.Addrs), len(dialable))
}

func accessClient(addr string, cfg alligator.HandshakeConfig, tok alligator.TokenBundle) {
	svc := service()
	ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
	defer cancel()
	open := func(refs [][]byte, tokens []alligator.TokenBundle) *alligator.RPCConn {
		sc, err := alligator.DialHello(ctx, "tcp", addr, cfg, alligator.Hello{ManifestHash: svc.ManifestHash, TokenRefs: refs})
		if err != nil {
			fail("Handshake: " + err.Error())
		}
		return alligator.ServeRPC(sc, svc, alligator.RPCConfig{Tokens: tokens})
	}
	// 1. without token: the server defers and closes after the deadline
	c0 := open(nil, nil)
	if _, err := alligator.InvokeName(ctx, c0, "echo", []any{"x"}); code(err) != alligator.CodeConnectionLost {
		fail(fmt.Sprint("not closed without token: ", err))
	}
	alligator.CloseRPC(c0)
	// 2. token in the HELLO: echo allowed, callback 403
	c1 := open(alligator.TokenRefsOf([]alligator.TokenBundle{tok}), []alligator.TokenBundle{tok})
	if v, err := alligator.InvokeName(ctx, c1, "echo", []any{"hi"}); err != nil || v != "hi" {
		fail(fmt.Sprint("echo: ", v, err))
	}
	if _, err := alligator.InvokeName(ctx, c1, "callback", []any{"x"}); code(err) != alligator.CodeForbidden {
		fail(fmt.Sprint("callback not 403: ", err))
	}
	alligator.CloseRPC(c1)
	time.Sleep(200 * time.Millisecond) // server sees the connection closed
	// 3. supplied later with $present: the deferred call then goes through
	c2 := open(nil, nil)
	res := make(chan any, 1)
	go func() {
		v, err := alligator.InvokeName(ctx, c2, "echo", []any{"late"})
		if err != nil {
			v = err
		}
		res <- v
	}()
	time.Sleep(100 * time.Millisecond)
	if err := alligator.PresentTokens(ctx, c2, []alligator.TokenBundle{tok}); err != nil {
		fail("$present: " + err.Error())
	}
	if v := <-res; v != "late" {
		fail(fmt.Sprint("echo after $present: ", v))
	}
	alligator.CloseRPC(c2)
}

func newRevocations(rootHex string, poll time.Duration, pqKey []byte) *alligator.RevocationStore {
	root, err := hex.DecodeString(rootHex)
	if err != nil {
		fail("invalid root")
	}
	s, err := alligator.NewRevocationStore([]alligator.RevocationRootConfig{{RootID: root, RootPQKey: pqKey}}, "", poll, time.Now())
	if err != nil {
		fail(err.Error())
	}
	return s
}

// revocationClient: echo works, entry at the client, echo 403 (as in js/src/bin/peer.ts).
func revocationClient(addr string, cfg alligator.HandshakeConfig, tok alligator.TokenBundle, rootHex string, entry []byte) {
	svc := service()
	ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
	defer cancel()
	store := newRevocations(rootHex, time.Hour, tok.RootPQKey)
	sc, err := alligator.DialHello(ctx, "tcp", addr, cfg, alligator.Hello{ManifestHash: svc.ManifestHash, TokenRefs: alligator.TokenRefsOf([]alligator.TokenBundle{tok})})
	if err != nil {
		fail("Handshake: " + err.Error())
	}
	c := alligator.ServeRPC(sc, svc, alligator.RPCConfig{Tokens: []alligator.TokenBundle{tok}, Revocations: store})
	defer alligator.CloseRPC(c)
	if v, err := alligator.InvokeName(ctx, c, "echo", []any{"a"}); err != nil || v != "a" {
		fail(fmt.Sprint("echo: ", v, err))
	}
	if res, _ := alligator.AddRevocation(store, entry, time.Now()); res != "ok" {
		fail("entry: " + res)
	}
	t0 := time.Now()
	for {
		_, err := alligator.InvokeName(ctx, c, "echo", []any{"b"})
		if code(err) == alligator.CodeForbidden {
			return
		}
		if time.Since(t0) > 3*time.Second {
			fail(fmt.Sprint("not rejected after 3 s: ", err))
		}
		time.Sleep(50 * time.Millisecond)
	}
}

// Load balancing (PLANUNG 4e.4): -work, -work-fail and -load on the server.
var (
	workName string
	workFail int
	loadFlag bool
)

// balanceMethods: lb.work answers -work or the error -work-fail; -load offers node.load.*.
func balanceMethods() []alligator.ServiceMethod {
	var ms []alligator.ServiceMethod
	if workName != "" {
		ms = append(ms, alligator.ServiceMethod{Name: "lb.work", ID: 32, Handler: func(context.Context, alligator.Request) (any, error) {
			if workFail != 0 {
				return nil, alligator.NewCallError(uint64(workFail), "")
			}
			return workName, nil
		}})
	}
	if loadFlag {
		ms = append(ms, alligator.LoadMethods(alligator.NewLoadMeter(nil, 64, func() uint64 { return 0 }))...)
	}
	return ms
}

// tokenArg reads a token as hex (only the token) or in the text form alt1… (11.2).
func tokenArg(t string) alligator.TokenBundle {
	b, err := alligator.ParseTokenText(t)
	if !strings.HasPrefix(strings.ToLower(strings.TrimSpace(t)), "alt1") {
		var tok []byte
		tok, err = hex.DecodeString(t)
		b = alligator.TokenBundle{Token: tok}
	}
	if err != nil {
		fail("invalid token")
	}
	return b
}

// balanceClient distributes calls of lb.work round robin over exactly the given providers
// (dialed when needed) and prints the answers and the state of each provider. With group
// only providers that prove one of the groups with a token of the roots of access (4e.6).
func balanceClient(cfg alligator.HandshakeConfig, local alligator.Hello, list string, calls int, access *alligator.Access, group string) string {
	type prov struct {
		addr string
		peer alligator.PeerID
	}
	var ps []prov
	var peers []alligator.PeerID
	for _, x := range strings.Split(list, ",") {
		addr, peerText, _ := strings.Cut(x, "=")
		p, err := alligator.ParsePeerIDText(peerText)
		if err != nil {
			fail("invalid peer ID")
		}
		ps = append(ps, prov{addr, p})
		peers = append(peers, p)
	}
	b := alligator.NewBalancer(alligator.BalancerOptions{
		Providers: peers,
		Only:      true,
		Dial: func(ctx context.Context, peer alligator.PeerID) (*alligator.RPCConn, error) {
			for _, p := range ps {
				if p.peer == peer {
					c := cfg
					c.Remote = peer
					sc, err := alligator.DialHello(ctx, "tcp", p.addr, c, local)
					if err != nil {
						return nil, err
					}
					return alligator.ServeRPC(sc, nil, alligator.RPCConfig{Access: access}), nil
				}
			}
			return nil, fmt.Errorf("unknown provider")
		},
	})
	defer alligator.CloseBalancer(b)
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	names := map[string]bool{}
	ok := 0
	for range calls {
		o := alligator.BalanceOptions{Mode: "roundRobin"}
		if group != "" {
			o.Needs = &alligator.Needs{Must: &alligator.Requirement{Groups: [][]string{strings.Split(group, ",")}}}
		}
		v, err := alligator.BalancedCall(ctx, b, "lb.work", nil, o)
		if err != nil {
			fail("lb.work: " + err.Error())
		}
		names[fmt.Sprint(v)] = true
		ok++
	}
	var answered, states []string
	for n := range names {
		answered = append(answered, n)
	}
	for _, p := range ps {
		states = append(states, alligator.PeerIDText(p.peer)+":"+alligator.ProviderState(b, p.peer))
	}
	slices.Sort(answered)
	slices.Sort(states)
	return fmt.Sprintf("balance ok=%d answered=%s states=%s", ok, strings.Join(answered, ","), strings.Join(states, ","))
}
