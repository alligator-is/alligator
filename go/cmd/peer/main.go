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
// group rights and additionally offers contacts.put (30) and lb.addrs (31). The client with
// -token and -example checks the example from SPEC 8.9 ("ok example"), with -measure only
// echo("hi") cold and warm with the token in the HELLO ("ok token"). With -closed (with or without
// -token) it expects the server to give no manifest and to close ("ok closed <ms>").
//
// Node from node.json (PLANUNG 3b.0): the server with -config takes roots, mode,
// access.datalog, limits and the stores next to the file (NodeFromConfig); if the
// configuration has local group rights, it also offers contacts.put and lb.addrs.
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
	"encoding/hex"
	"flag"
	"fmt"
	"os"
	"path/filepath"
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
	level := flag.Int("level", 0, "desired metadata level (0 or 1; 2 must fail)")
	tokens := flag.Int("tokens", 1, "number of token-refs in the HELLO")
	measure := flag.Bool("measure", false, "only echo(\"hi\") cold and warm")
	phase2 := flag.Bool("phase2", false, "flow for phase 2 (streams, NOTIFY, cancellation, limits)")
	fast := flag.Bool("fast", false, "flow for fast data (5.7)")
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
	flag.BoolVar(&loadFlag, "load", false, "server: offer node.load.get and node.load.watch (12.5)")
	balance := flag.String("balance", "", "client: host:port=peer,… distribute -calls calls of lb.work over them")
	calls := flag.Int("calls", 9, "client with -balance: number of calls")
	untilPaused := flag.String("until-paused", "", "client with -balance: after the calls go on until this provider is paused")
	heldText := flag.String("held", "", "server: own token (hex or text form alt1…), its ref goes into HELLO_R (PLANUNG 4e.6)")
	scopedRoot := flag.String("scoped-root", "", "client with -balance: another root <hex>=<g1,g2> that only confirms these groups (PLANUNG BR9)")
	groupFlag := flag.String("group", "", "client with -balance: must prove one of these groups (comma-separated) with a token of -root")
	describeFlag := flag.String("describe", "-", "client: text of echo in these languages (comma-separated, an empty one asks with [])")
	quicListen := flag.String("quic-listen", "", "server over QUIC, without RPC (interop/quic.ts)")
	quicConnect := flag.String("quic-connect", "", "client over QUIC, without RPC (with -remote)")
	flag.BoolVar(&overQUIC, "quic", false, "with -listen and -connect: over QUIC instead of TCP")
	quicHalf := flag.Int("quic-half-open", 0, "with -quic-connect: only dial this many times, each from its own port")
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
		mdnsOff = !node.Config.MDNS.Answer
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
	if *quicListen != "" {
		quicServer(*quicListen, cfg, local)
		return
	}
	if *quicConnect != "" {
		var err error
		if cfg.Remote, err = alligator.ParsePeerIDText(*remote); err != nil {
			fail(err.Error())
		}
		if *quicHalf > 0 {
			quicHalfOpen(*quicConnect, *quicHalf, cfg, local)
		} else {
			quicClient(*quicConnect, cfg, local)
		}
		return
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
		// without node.json: the interop clients fetch the static key many times in a row from 127.0.0.1 (Q9)
		limits := alligator.DefaultLimits()
		limits.KeyFetchesPerIP = 1_000_000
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
		fmt.Println(balanceClient(cfg, local, *balance, *calls, access, *groupFlag, *untilPaused))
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
		if *describeFlag != "-" {
			fmt.Println(describeClient(*connect, cfg, strings.Split(*describeFlag, ",")))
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
		client(*connect, cfg, local, *measure, *phase2, *fast, *hisN)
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
		{Name: "echo", ID: 8, Describe: map[string]any{"desc": map[string]string{
			"en": "returns the argument", "de": "gibt das Argument zurück", "fr": "renvoie l'argument"}},
			Handler: func(_ context.Context, c alligator.Request) (any, error) {
				if len(c.Args) != 1 {
					return nil, alligator.NewCallError(alligator.CodeBadRequest, "one argument")
				}
				return c.Args[0], nil
			}},
		{Name: "callback", ID: 9, Handler: func(ctx context.Context, c alligator.Request) (any, error) {
			return alligator.InvokeName(ctx, c.Conn, "echo", c.Args)
		}},
	}, append(fastMethods(), append(phase2Methods(), append(exampleMethods(), append(balanceMethods(), adminMethods()...)...)...)...)...))
	if err != nil {
		fail(err.Error())
	}
	return svc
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
