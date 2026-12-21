// peer ist der Test-Peer für die Interop-Tests (interop/run.ts).
//
//	peer -listen 127.0.0.1:0 -seed <hex> [-app-key k] [-profile pq|classic] [-level n] [-tokens n]
//	    gibt "listening <adresse> <peer-id>" aus und bietet echo (8) und callback (9) an
//	peer -connect <adresse> -remote <peer-id> -seed <hex> [-app-key k] [-profile pq|classic] [-level n] [-tokens n] [-measure]
//	    ruft die Methoden des Servers auf (siehe client) und gibt "ok level=<Stufe>" aus
//	peer -config node.json [-check] [-listen …]
//	    Seed, appKey, Profil und Adresse aus node.json (PLANUNG 3.2); ungültig = Exit 2
//
// Zugang (PLANUNG 3.4): -root <hex> schaltet beim Server den geschlossenen Modus mit diesem
// Root ein (Frist -admission-ms); -token <hex> lässt den Client den Zugang prüfen und
// "ok access" ausgeben (Ablauf wie js/src/bin/peer.ts).
//
// Widerruf (PLANUNG 3.5): Der Server mit -root fragt alle -poll-ms Widerrufe ab; der Client
// mit -token, -root und -revocation <eintrag> prüft, dass echo nach dem Eintrag abgelehnt
// wird, und gibt "ok revoked" aus.
//
// Audit-Log (PLANUNG 3.6): Der Server mit -audit <ordner> schreibt sein Audit-Log dorthin.
//
// Abnahme Phase 3 (PLANUNG 5.3): Der Server mit -access <datalog> nimmt diese lokalen
// Gruppenrechte und bietet zusätzlich kontakte.put (30) und lb.addrs (31) an. Der Client mit
// -token und -example prüft das Beispiel aus SPEC 8.9 ("ok example"), mit -measure nur
// echo("hi") kalt und warm mit dem Token im HELLO ("ok token"). Mit -closed (mit oder ohne
// -token) erwartet er, dass der Server kein Manifest gibt und schließt ("ok closed <ms>").
//
// Knoten aus node.json (PLANUNG 3b.0): Der Server mit -config nimmt Roots, Modus,
// access.datalog, Grenzen und die Speicher neben der Datei (NodeFromConfig); hat die
// Konfiguration lokale Gruppenrechte, bietet er auch kontakte.put und lb.addrs an.
//
// Admin-API (PLANUNG 3b.1): Der Server mit -config bietet admin.status, admin.peers und
// admin.log an. Der Client mit -token und -admin ruft alle drei auf und gibt eine Zeile
// aus, die in allen Sprachen gleich sein muss ("ok admin …").
//
// Admin-API schreiben (PLANUNG 3b.2): Der Server mit -config bietet auch die schreibenden
// Methoden an. Der Client mit -token und -admin-write ruft einen festen Ablauf auf und gibt
// nur Codes und Zahlen aus ("ok write …"), gleich in allen Sprachen.
//
// Lokaler Transport (PLANUNG 3b.3): Der Server mit -config lauscht zusätzlich auf der Named
// Pipe bzw. dem Unix-Socket (-local <Pfad>, sonst die Standardadresse); dort ist jeder Aufruf
// ohne Token erlaubt. Der Client mit -local <Pfad>, -remote und -root fügt den Root lokal
// hinzu, entfernt ihn wieder und gibt eine Zeile aus, gleich in allen Sprachen ("ok local …").
//
// -tokens: Zahl der token-refs im HELLO (Standard 1). -measure: nur echo("hi") kalt (mit
// $manifest) und warm, für die Byte-Zählung in interop/run.ts.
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
	"strings"
	"time"

	wire "alligator-wire"
)

func main() {
	listen := flag.String("listen", "", "Adresse zum Lauschen")
	connect := flag.String("connect", "", "Adresse zum Verbinden")
	localFlag := flag.String("local", "", "Server mit -config: Adresse des lokalen Transports; Client: darüber verbinden")
	remote := flag.String("remote", "", "Peer-ID des Ziels (Textform)")
	seedHex := flag.String("seed", "", "Seed (hex, 32 Byte)")
	appKey := flag.String("app-key", "interop", "appKey")
	profileName := flag.String("profile", "pq", "Profil: pq (Standard) oder classic")
	level := flag.Int("level", 0, "gewünschte Metadaten-Stufe (0–2)")
	tokens := flag.Int("tokens", 1, "Zahl der token-refs im HELLO")
	measure := flag.Bool("measure", false, "nur echo(\"hi\") kalt und warm")
	phase2 := flag.Bool("phase2", false, "Ablauf für Phase 2 (Streams, NOTIFY, Abbruch, Grenzen)")
	hisN := flag.Int("his", -1, "nur n × \"hi\" als Source lesen (Byte-Zählung)")
	configPath := flag.String("config", "", "node.json (PLANUNG 3.2): Seed, appKey, Profil und Adresse aus der Datei")
	check := flag.Bool("check", false, "mit -config: nur prüfen und eine Zeile ausgeben")
	rootHex := flag.String("root", "", "Server: geschlossener Modus mit dieser Root-ID (hex)")
	admissionMs := flag.Int("admission-ms", 10000, "Server: Frist bis zur Zulassung")
	tokenHex := flag.String("token", "", "Client: Zugang mit diesem Token prüfen (hex oder Textform alt1…)")
	pollMs := flag.Int("poll-ms", 900000, "Server: Abfrageintervall für Widerrufe")
	auditDir := flag.String("audit", "", "Server: Ordner für das Audit-Log")
	revocationHex := flag.String("revocation", "", "Client: Widerruf prüfen mit diesem Eintrag (hex, mit -token und -root)")
	accessText := flag.String("access", "", "Server: lokale Gruppenrechte (Datalog wie access.datalog)")
	example := flag.Bool("example", false, "Client: Beispiel aus SPEC 8.9 prüfen (mit -token)")
	closed := flag.Bool("closed", false, "Client: erwartet kein Manifest und eine geschlossene Verbindung")
	adminFlag := flag.Bool("admin", false, "Client: Admin-API aufrufen (mit -token)")
	adminWrite := flag.Bool("admin-write", false, "Client: schreibende Admin-API aufrufen (mit -token)")
	announceFlag := flag.String("announce", "", "Server: Adressen des eigenen Records (Multiaddrs, mit Komma getrennt)")
	flag.BoolVar(&announceSelf, "announce-self", false, "Server: die gebundene Adresse veröffentlichen (nur für Tests)")
	flag.StringVar(&joinAddr, "join", "", "Server: vor „listening“ mit diesem Knoten verbinden und $lookup fragen")
	flag.StringVar(&joinRemote, "join-remote", "", "Server: Peer-ID des Knotens aus -join")
	find := flag.String("find", "", "Client: Record dieser Peer-ID beim Knoten aus -connect suchen, wählen, echo")
	dialLoopback := flag.Bool("dial-loopback", false, "Client mit -find: Loopback aus fremden Records wählen (nur für Tests)")
	flag.StringVar(&mdnsFlag, "mdns", "", "Server: mDNS-Responder, „multicast“ oder host:port (Unicast, nur für Tests)")
	mdnsFind := flag.String("mdns-find", "", "Client: diese Peer-ID per mDNS suchen, wählen, echo")
	mdnsAt := flag.String("mdns-at", "", "Client mit -mdns-find: Frage per Unicast an host:port (nur für Tests)")
	flag.StringVar(&pkarrFlag, "pkarr", "", "Server: beim pkarr-Relay (URL) veröffentlichen")
	pkarrFind := flag.String("pkarr-find", "", "Client: diese Peer-ID per pkarr suchen, wählen, echo")
	pkarrRelay := flag.String("pkarr-relay", "", "Client mit -pkarr-find: URL des pkarr-Relays")
	flag.Parse()
	withExample = *accessText != ""
	// -connect auch als Multiaddr /ip4|ip6|dns…/…/tcp/… (SPEC 2)
	if strings.HasPrefix(*connect, "/") {
		if _, err := wire.ParseMultiaddr(*connect); err != nil {
			fail("-connect: " + err.Error())
		}
		*connect = wire.ListenHostPort(*connect)
	}
	var seed []byte
	var loaded *wire.LoadedNode
	if *configPath != "" {
		node, err := wire.LoadNodeConfig(*configPath)
		if err != nil {
			fmt.Fprintln(os.Stderr, err)
			os.Exit(2)
		}
		if *check {
			fmt.Println(wire.ConfigSummary(node))
			return
		}
		*appKey, *profileName = node.Config.AppKey, node.Config.Profile
		seed = node.Seed
		loaded = node
		// Stufe aus node.json (11.4), außer -level steht ausdrücklich da
		levelSet := false
		flag.Visit(func(f *flag.Flag) { levelSet = levelSet || f.Name == "level" })
		if !levelSet {
			*level = node.Config.Metadata
		}
		withExample = withExample || len(node.Access) > 0
		mdnsOff = !node.Config.MDNS
		pkarrRelays = node.Config.Pkarr
		if *listen == "" && len(node.Config.Listen) > 0 {
			*listen = wire.ListenHostPort(node.Config.Listen[0])
		}
	} else {
		var err error
		seed, err = hex.DecodeString(*seedHex)
		if err != nil || len(seed) != 32 {
			fail("Seed fehlt oder ungültig")
		}
	}
	profile := wire.ProfileClassic
	if *profileName != "classic" {
		profile = wire.ProfilePQ
	}
	cfg := wire.HandshakeConfig{Profile: profile, AppKey: *appKey, Seed: seed}
	local := wire.Hello{Features: uint64(*level)}
	for range *tokens {
		local.TokenRefs = append(local.TokenRefs, bytes.Repeat([]byte{1}, wire.HashSize))
	}
	switch {
	case *listen != "":
		var access *wire.Access
		var revs *wire.RevocationStore
		if *rootHex != "" {
			local, err := wire.ParseAccess(*accessText)
			if err != nil {
				fail(err.Error())
			}
			access = newAccess(seed, profile, *rootHex, local, time.Duration(*admissionMs)*time.Millisecond)
			revs = newRevocations(*rootHex, time.Duration(*pollMs)*time.Millisecond, nil)
		}
		var log *wire.AuditLog
		if *auditDir != "" {
			l, err := wire.NewAuditLog(wire.AuditOptions{Dir: *auditDir}, time.Now())
			if err != nil {
				fail(err.Error())
			}
			log = l
		}
		id, err := wire.NewIdentity(seed, profile)
		if err != nil {
			fail(err.Error())
		}
		rpc := wire.RPCConfig{Access: access, Revocations: revs, Audit: log, Lookup: wire.NewLookup(id, wire.NewAddressBook(0), nil, 0)}
		var limits wire.Limits
		if loaded != nil {
			n, err := wire.NodeFromConfig(loaded, time.Now())
			if err != nil {
				fail(err.Error())
			}
			rpc, limits = n.RPC, n.Limits
			admin = wire.NewAdmin(n.Identity.PeerID, profile, *level, n.RPC.Audit, time.Now())
			node = n
			localAt = *localFlag
			if localAt == "" {
				if localAt, err = wire.ConfigLocalPath(loaded.Config.Local, n.Identity.PeerID, filepath.Dir(*configPath)); err != nil {
					fail(err.Error())
				}
			}
		}
		if *announceFlag != "" {
			var addrs [][]byte
			for _, m := range strings.Split(*announceFlag, ",") {
				b, err := wire.ParseMultiaddr(m)
				if err != nil {
					fail(err.Error())
				}
				addrs = append(addrs, b)
			}
			wire.SetAnnounce(rpc.Lookup, addrs)
		}
		serve(*listen, cfg, profile, local, rpc, limits)
	case *pkarrFind != "":
		target, err := wire.ParsePeerIDText(*pkarrFind)
		if err != nil {
			fail("Peer-ID ungültig")
		}
		if *pkarrRelay == "" {
			fail("-pkarr-relay fehlt")
		}
		fmt.Println(pkarrClient(cfg, target, *pkarrRelay, *dialLoopback))
	case *mdnsFind != "":
		target, err := wire.ParsePeerIDText(*mdnsFind)
		if err != nil {
			fail("Peer-ID ungültig")
		}
		fmt.Println(mdnsClient(cfg, target, *mdnsAt))
	case *localFlag != "":
		p, err := wire.ParsePeerIDText(*remote)
		if err != nil {
			fail("Peer-ID ungültig")
		}
		cfg.Remote = p
		root, err := hex.DecodeString(*rootHex)
		if err != nil {
			fail("Root-ID ungültig")
		}
		fmt.Println(localClient(*localFlag, cfg, root))
	case *connect != "":
		p, err := wire.ParsePeerIDText(*remote)
		if err != nil {
			fail("Peer-ID ungültig")
		}
		cfg.Remote = p
		if *find != "" {
			target, err := wire.ParsePeerIDText(*find)
			if err != nil {
				fail("Peer-ID ungültig")
			}
			fmt.Println(findClient(*connect, cfg, target, *dialLoopback))
			return
		}
		var bundles []wire.TokenBundle
		if *tokenHex != "" {
			b, err := wire.ParseTokenText(*tokenHex)
			if !strings.HasPrefix(strings.ToLower(strings.TrimSpace(*tokenHex)), "alt1") {
				var tok []byte
				tok, err = hex.DecodeString(*tokenHex)
				b = wire.TokenBundle{Token: tok}
			}
			if err != nil {
				fail("Token ungültig")
			}
			bundles = []wire.TokenBundle{b}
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
					fail("Eintrag ungültig")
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
		fail("-listen, -connect oder -local angeben")
	}
}

// withExample: Methoden aus dem Beispiel in SPEC 8.9 anbieten (Server mit -access).
var withExample bool

// admin: Admin-API anbieten (Server mit -config).
var admin *wire.AdminState

// node: Knoten aus node.json (Server mit -config), für die schreibende Admin-API.
var node *wire.NodeSetup

// localAt: Adresse des lokalen Transports (Server mit -config).
var localAt string

// burst ist die Zahl gleichzeitiger Aufrufe im Client (unter der Grenze von 64).
const burst = 50

// service: echo (8) gibt das Argument zurück; callback (9) ruft echo beim Aufrufer auf.
func service() *wire.Service {
	svc, err := wire.NewService(append([]wire.ServiceMethod{
		{Name: "echo", ID: 8, Describe: map[string]any{"desc": "gibt das Argument zurück"},
			Handler: func(_ context.Context, c wire.Request) (any, error) {
				if len(c.Args) != 1 {
					return nil, wire.NewCallError(wire.CodeBadRequest, "ein Argument")
				}
				return c.Args[0], nil
			}},
		{Name: "callback", ID: 9, Handler: func(ctx context.Context, c wire.Request) (any, error) {
			return wire.InvokeName(ctx, c.Conn, "echo", c.Args)
		}},
	}, append(phase2Methods(), append(exampleMethods(), adminMethods()...)...)...))
	if err != nil {
		fail(err.Error())
	}
	return svc
}

func serve(addr string, cfg wire.HandshakeConfig, profile wire.Profile, local wire.Hello, rpc wire.RPCConfig, limits wire.Limits) {
	id, err := wire.NewIdentity(cfg.Seed, profile)
	if err != nil {
		fail(err.Error())
	}
	ln, err := net.Listen("tcp", addr)
	if err != nil {
		fail(err.Error())
	}
	var onConn func(*wire.RPCConn)
	if admin != nil {
		onConn = func(c *wire.RPCConn) { wire.TrackConn(admin, c, "ein") }
	}
	var rpcFunc func() wire.RPCConfig
	if node != nil {
		// eigene Tokens aus held/ ändern sich zur Laufzeit (admin.tokens.*)
		rpcFunc = func() wire.RPCConfig { return wire.NodeRPC(node) }
	}
	svc := service()
	nc := wire.NodeConfig{Accept: wire.AcceptConfig{Handshake: cfg}, Hello: local, RPC: rpc, RPCFunc: rpcFunc, Limits: limits, OnConn: onConn}
	if localAt != "" {
		lln, err := wire.ListenLocal(localAt)
		if err != nil {
			fail("lokaler Transport " + localAt + ": " + err.Error())
		}
		go wire.ServeLocal(context.Background(), lln, svc, nc)
	}
	if announceSelf {
		a := ln.Addr().(*net.TCPAddr)
		proto := "ip4"
		if a.IP.To4() == nil {
			proto = "ip6"
		}
		b, err := wire.ParseMultiaddr(fmt.Sprintf("/%s/%s/tcp/%d", proto, a.IP, a.Port))
		if err != nil {
			fail(err.Error())
		}
		wire.SetAnnounce(rpc.Lookup, [][]byte{b})
	}
	if joinAddr != "" {
		// Beim anderen Knoten anmelden: Verbindung offen lassen, einmal $lookup (SPEC 4)
		jr, err := wire.ParsePeerIDText(joinRemote)
		if err != nil {
			fail("join: Peer-ID ungültig")
		}
		jc := cfg
		jc.Remote = jr
		sc, err := wire.DialHello(context.Background(), "tcp", joinAddr, jc, wire.Hello{Features: local.Features, ManifestHash: svc.ManifestHash})
		if err != nil {
			fail("join: " + err.Error())
		}
		j := wire.ServeRPC(sc, svc, rpc)
		if _, err := wire.LookupPeer(context.Background(), j, jr); err != nil {
			fail("join: " + err.Error())
		}
	}
	// mDNS (4.6): nur mit -mdns; in node.json abschaltbar mit "mdns": false
	mdnsAt := ""
	if mdnsFlag != "" && !mdnsOff {
		a := ln.Addr().(*net.TCPAddr)
		o := wire.MDNSServeOptions{KNet: wire.NetKey(cfg.AppKey), Peer: id.PeerID, TCPPort: uint16(a.Port),
			IPs: func() [][]byte { return wire.LocalIPs(a.IP.String()) }}
		if mdnsFlag != "multicast" {
			o.Bind = mdnsFlag
		}
		r, err := wire.ServeMDNS(o)
		if err != nil {
			fail("mDNS: " + err.Error())
		}
		mdnsAt = fmt.Sprintf(" mdns=%d", r.Addr().(*net.UDPAddr).Port)
	}
	// pkarr (4.7): nur mit -pkarr oder "pkarr" in node.json; die Adressen des eigenen
	// Records, danach alle 45 min neu
	relays := pkarrRelays
	if pkarrFlag != "" {
		relays = []string{pkarrFlag}
	}
	pkarrAt := ""
	if len(relays) > 0 {
		publish := func() error {
			nonce := make([]byte, 12)
			rand.Read(nonce)
			payload, err := wire.CreatePkarr(&id, wire.NetKey(cfg.AppKey), wire.Announce(rpc.Lookup), uint64(time.Now().UnixMicro()), nonce)
			if err != nil {
				return err
			}
			for _, r := range relays {
				ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
				err := wire.PublishPkarr(ctx, r, id.PeerID, payload)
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
			for range time.Tick(wire.PkarrRepublish) {
				publish()
			}
		}()
		pkarrAt = fmt.Sprintf(" pkarr=%d", len(relays))
	}
	fmt.Printf("listening %s %s%s%s\n", ln.Addr(), wire.PeerIDText(id.PeerID), mdnsAt, pkarrAt)
	err = wire.ServeListener(context.Background(), ln, svc, nc)
	fail(fmt.Sprint(err))
}

func client(addr string, cfg wire.HandshakeConfig, local wire.Hello, measure, phase2 bool, hisN int) {
	svc := service()
	local.ManifestHash = svc.ManifestHash
	ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
	defer cancel()
	sc, err := wire.DialHello(ctx, "tcp", addr, cfg, local)
	if err != nil {
		fail("Handshake: " + err.Error())
	}
	if len(sc.RemoteHello.TokenRefs) != len(local.TokenRefs) || !bytes.Equal(sc.RemoteHello.ManifestHash, svc.ManifestHash) {
		fail("HELLO_R passt nicht")
	}
	// Phase 2: eigene Grenze über 64, damit der 65. Aufruf beim Server ankommt (429).
	c := wire.ServeRPC(sc, svc, wire.RPCConfig{MaxOutbound: 128})
	defer wire.CloseRPC(c)
	if phase2 {
		if err := phase2Client(ctx, c); err != nil {
			fail("Phase 2: " + err.Error())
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
		x, err1 := wire.EncodeValue(a)
		y, err2 := wire.EncodeValue(b)
		return err1 == nil && err2 == nil && bytes.Equal(x, y)
	}
	if measure {
		// kalt: $manifest und echo; warm: nur echo (Manifest im Cache)
		for range 2 {
			r, err := wire.InvokeName(ctx, c, "echo", []any{"hi"})
			check(fmt.Sprintf("echo: %v", err), err == nil && r == "hi")
		}
		if cfg.Profile == wire.ProfilePQ {
			// Profil pq: noch ein Aufbau mit bekannten Schlüsseln (Normalfall, SPEC 4.1)
			sc2, err := wire.DialHello(ctx, "tcp", addr, cfg, local)
			check(fmt.Sprintf("zweiter Aufbau: %v", err), err == nil)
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
		r, err := wire.InvokeName(ctx, c, "echo", []any{v})
		check(fmt.Sprintf("echo: %v", err), err == nil && same(r, v))
	}
	_, err = wire.Invoke(ctx, c, 99, nil)
	check(fmt.Sprintf("unbekannte Methode: %v", err), code(err) == wire.CodeNotFound)
	_, err = wire.InvokeName(ctx, c, "echo", nil)
	check(fmt.Sprintf("echo ohne Argument: %v", err), code(err) == wire.CodeBadRequest)
	d, err := wire.Describe(ctx, c)
	dm, _ := d.(map[any]any)
	em, _ := dm["echo"].(map[any]any)
	check(fmt.Sprintf("$describe: %v", err), err == nil && em["desc"] == "gibt das Argument zurück")
	r, err := wire.InvokeName(ctx, c, "callback", []any{"zurück"})
	check(fmt.Sprintf("callback: %v", err), err == nil && r == "zurück")
	for i := range 100 {
		r, err := wire.Invoke(ctx, c, 8, []any{"hi"})
		check(fmt.Sprintf("echo %d: %v", i, err), err == nil && r == "hi")
	}
	// 50 gleichzeitige Aufrufe: gehen gebündelt hinaus und kommen gebündelt zurück.
	m0, _ := wire.SentStats(c)
	errs := make(chan error, burst)
	for i := range burst {
		go func() {
			r, err := wire.Invoke(ctx, c, 8, []any{uint64(i)})
			if err == nil && r != uint64(i) {
				err = fmt.Errorf("%d statt %d", r, i)
			}
			errs <- err
		}()
	}
	for range burst {
		if err := <-errs; err != nil {
			check(fmt.Sprintf("gleichzeitige Aufrufe: %v", err), false)
		}
	}
	m1, _ := wire.SentStats(c)
	check(fmt.Sprintf("Bündelung: %d Nachrichten für %d Aufrufe", m1-m0, burst), m1-m0 < burst)
	fmt.Printf("ok level=%d\n", sc.Level)
}

func code(err error) uint64 {
	if ce, ok := err.(*wire.CallError); ok {
		return ce.Code
	}
	return 0
}

func fail(msg string) {
	fmt.Fprintln(os.Stderr, msg)
	os.Exit(1)
}

// exampleMethods: kontakte.put und lb.addrs aus SPEC 8.9, nur beim Server mit -access.
func exampleMethods() []wire.ServiceMethod {
	if !withExample {
		return nil
	}
	return []wire.ServiceMethod{
		{Name: "kontakte.put", ID: 30, Handler: func(context.Context, wire.Request) (any, error) { return nil, nil }},
		{Name: "lb.addrs", ID: 31, Handler: func(context.Context, wire.Request) (any, error) { return []any{}, nil }},
	}
}

// adminMethods: admin.status, admin.peers und admin.log, nur beim Server mit -config.
func adminMethods() []wire.ServiceMethod {
	if admin == nil {
		return nil
	}
	m := append(wire.AdminMethods(admin, wire.AdminIDs), wire.AdminWriteMethods(node, wire.AdminWriteIDs)...)
	return append(m, wire.AdminPrivacyMethods(node, admin, wire.DefaultAdminPrivacyIDs)...)
}

// adminWriteClient: fester Ablauf der schreibenden Admin-API (wie js/src/bin/peer.ts); ein
// Fehler gibt seinen Code aus, ein Erfolg 0 oder eine Zahl aus dem Ergebnis.
func adminWriteClient(addr string, cfg wire.HandshakeConfig, tok wire.TokenBundle) string {
	ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
	defer cancel()
	c := openWith(ctx, addr, cfg, []wire.TokenBundle{tok})
	defer wire.CloseRPC(c)
	run := func(m string, args []any, f func(any) string) string {
		v, err := wire.InvokeName(ctx, c, m, args)
		var ce *wire.CallError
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

// localClient: lokaler Transport (wie js/src/bin/peer.ts) ohne Token: roots.ls, roots.add,
// roots.ls, roots.remove, roots.ls und echo.
func localClient(path string, cfg wire.HandshakeConfig, root []byte) string {
	ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
	defer cancel()
	c := openWith(ctx, "local:"+path, cfg, nil)
	defer wire.CloseRPC(c)
	run := func(m string, args []any, f func(any) string) string {
		v, err := wire.InvokeName(ctx, c, m, args)
		var ce *wire.CallError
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
	echo := run("echo", []any{"lokal"}, func(v any) string { return fmt.Sprint(v) })
	// 3b.4: Hash von $describe und ein Verstoß gegen das Schema
	d, err := wire.Describe(ctx, c)
	if err != nil {
		fail("$describe: " + err.Error())
	}
	b, _ := wire.EncodeValue(d)
	sum := sha256.Sum256(b)
	bad := "0"
	var ce *wire.CallError
	if _, err := wire.InvokeName(ctx, c, "admin.config.set", []any{map[any]any{"seed": "x"}}); errors.As(err, &ce) {
		bad = fmt.Sprint(ce.Code, " ", ce.Message)
	} else if err != nil {
		fail("admin.config.set: " + err.Error())
	}
	return fmt.Sprintf("ok local roots=%s/%s/%s add=%s remove=%s echo=%s describe=%x schema=%s", before, added, after, add, remove, echo, sum[:8], bad)
}

// adminClient ruft admin.status, admin.peers [false] und admin.log [0, false] auf. Die
// Zeile enthält nur, was in allen Sprachen gleich sein muss (wie js/src/bin/peer.ts).
func adminClient(addr string, cfg wire.HandshakeConfig, tok wire.TokenBundle) string {
	ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
	defer cancel()
	c := openWith(ctx, addr, cfg, []wire.TokenBundle{tok})
	defer wire.CloseRPC(c)
	v, err := wire.InvokeName(ctx, c, "admin.status", nil)
	if err != nil {
		fail("admin.status: " + err.Error())
	}
	st := v.(map[any]any)
	collect := func(name string, args []any) ([]any, any) {
		s, err := wire.OpenStreamName(ctx, c, name, args)
		if err != nil {
			fail(name + ": " + err.Error())
		}
		var items []any
		for {
			v, err := wire.StreamRecv(ctx, s)
			if err == io.EOF {
				break
			}
			if err != nil {
				fail(name + ": " + err.Error())
			}
			items = append(items, v)
		}
		r, err := wire.StreamResult(ctx, s)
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
		if ipPort.MatchString(m["adresse"].(string)) {
			a = "ip"
		}
		p = append(p, fmt.Sprintf("%v:%v:%s", m["richtung"], m["offene-aufrufe"], a))
	}
	for _, x := range log {
		e := x.([]any)
		l = append(l, fmt.Sprintf("%v:%v", e[1], e[4]))
	}
	return fmt.Sprintf("ok admin %v %v s%v c%v peers=%v[%s] log=%v[%s]", st["version"], st["profil"], st["metadaten-stufe"], st["verbindungen"], np, strings.Join(p, ","), nl, strings.Join(l, ","))
}

// openWith: Verbindung mit den Tokens im HELLO (Abnahme Phase 3, wie js/src/bin/peer.ts).
func openWith(ctx context.Context, addr string, cfg wire.HandshakeConfig, tokens []wire.TokenBundle) *wire.RPCConn {
	svc := service()
	h := wire.Hello{ManifestHash: svc.ManifestHash, TokenRefs: wire.TokenRefsOf(tokens)}
	var sc *wire.SecureConn
	var err error
	if localPath, ok := strings.CutPrefix(addr, "local:"); ok {
		sc, err = wire.DialHelloLocal(ctx, localPath, cfg, h)
	} else {
		sc, err = wire.DialHello(ctx, "tcp", addr, cfg, h)
	}
	if err != nil {
		fail("Handshake: " + err.Error())
	}
	return wire.ServeRPC(sc, svc, wire.RPCConfig{Tokens: tokens})
}

// exampleClient prüft das Beispiel aus SPEC 8.9.
func exampleClient(addr string, cfg wire.HandshakeConfig, tok wire.TokenBundle) {
	ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
	defer cancel()
	c := openWith(ctx, addr, cfg, []wire.TokenBundle{tok})
	defer wire.CloseRPC(c)
	if v, err := wire.InvokeName(ctx, c, "kontakte.put", []any{"k", "v"}); err != nil || v != nil {
		fail(fmt.Sprint("kontakte.put: ", v, err))
	}
	if v, err := wire.InvokeName(ctx, c, "lb.addrs", nil); err != nil {
		fail(fmt.Sprint("lb.addrs: ", v, err))
	} else if _, ok := v.([]any); !ok {
		fail(fmt.Sprint("lb.addrs: ", v))
	}
	if v, err := wire.InvokeName(ctx, c, "echo", []any{"hi"}); err != nil || v != "hi" {
		fail(fmt.Sprint("echo: ", v, err))
	}
	if _, err := wire.InvokeName(ctx, c, "callback", []any{"x"}); code(err) != wire.CodeForbidden {
		fail(fmt.Sprint("callback nicht 403: ", err))
	}
}

// tokenMeasure: echo("hi") kalt (mit $manifest) und warm, mit dem Token im HELLO.
func tokenMeasure(addr string, cfg wire.HandshakeConfig, tok wire.TokenBundle) {
	ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
	defer cancel()
	c := openWith(ctx, addr, cfg, []wire.TokenBundle{tok})
	defer wire.CloseRPC(c)
	for range 2 {
		if v, err := wire.InvokeName(ctx, c, "echo", []any{"hi"}); err != nil || v != "hi" {
			fail(fmt.Sprint("echo: ", v, err))
		}
	}
}

// closedClient: geschlossener Modus (8.10), kein Manifest, Verbindung zu; Zeit in ms.
func closedClient(addr string, cfg wire.HandshakeConfig, tokens []wire.TokenBundle) int64 {
	ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
	defer cancel()
	c := openWith(ctx, addr, cfg, tokens)
	defer wire.CloseRPC(c)
	t0 := time.Now()
	if _, err := wire.RemoteManifest(ctx, c); err == nil {
		fail("Manifest erhalten")
	} else if code(err) != wire.CodeConnectionLost {
		fail("Fehler " + err.Error())
	}
	return time.Since(t0).Milliseconds()
}

func newAccess(seed []byte, profile wire.Profile, rootHex string, local []wire.AccessFact, admission time.Duration) *wire.Access {
	id, err := wire.NewIdentity(seed, profile)
	if err != nil {
		fail(err.Error())
	}
	root, err := hex.DecodeString(rootHex)
	if err != nil {
		fail("Root ungültig")
	}
	az, err := wire.NewAuthorizer(wire.AuthorizerOptions{Profile: profile, Node: []byte(id.PeerID), Roots: [][]byte{root}, Access: local})
	if err != nil {
		fail(err.Error())
	}
	return &wire.Access{Authorizer: az, Admission: admission}
}

// accessClient prüft den Zugang wie js/src/bin/peer.ts: zuerst ohne Token (Tokens gelten
// pro Peer, solange eine Verbindung offen ist, 8.5), dann mit Token im HELLO, dann mit $present.
var mdnsFlag string
var mdnsOff bool
var pkarrFlag string
var pkarrRelays []string

// pkarrClient (PLANUNG 4.7, gleich wie in js/src/bin/peer.ts): Eintrag vom Relay holen,
// öffnen, Adressen wie fremde filtern, wählen und echo aufrufen.
func pkarrClient(cfg wire.HandshakeConfig, target wire.PeerID, relay string, loopback bool) string {
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	payload, err := wire.FetchPkarr(ctx, relay, target)
	if err != nil {
		fail("pkarr: " + err.Error())
	}
	if payload == nil {
		return "ok pkarr none"
	}
	addrs, _, e := wire.OpenPkarr(payload, target, wire.NetKey(cfg.AppKey), uint64(time.Now().UnixMicro()))
	if e != "" {
		return "ok pkarr error=" + e
	}
	dialable := addrs
	if !loopback {
		dialable = wire.DialableForeignAddrs(addrs)
	}
	if len(dialable) > 0 {
		svc := service()
		tc := cfg
		tc.Remote = target
		sc, err := wire.DialAddrs(ctx, dialable, tc, wire.Hello{ManifestHash: svc.ManifestHash})
		if err != nil {
			fail("wählen: " + err.Error())
		}
		c := wire.ServeRPC(sc, svc, wire.RPCConfig{})
		if v, err := wire.InvokeName(ctx, c, "echo", []any{"hi"}); err != nil || v != "hi" {
			fail(fmt.Sprint("echo: ", v, err))
		}
		wire.CloseRPC(c)
	}
	return fmt.Sprintf("ok pkarr addrs=%d dialable=%d", len(addrs), len(dialable))
}

// mdnsClient (PLANUNG 4.6, gleich wie in js/src/bin/peer.ts): target per mDNS suchen,
// wählen und echo aufrufen.
func mdnsClient(cfg wire.HandshakeConfig, target wire.PeerID, at string) string {
	ctx := context.Background()
	addrs, err := wire.FindMDNS(ctx, wire.MDNSFindOptions{KNet: wire.NetKey(cfg.AppKey), Peer: target, To: at})
	if err != nil {
		fail("mDNS: " + err.Error())
	}
	if len(addrs) > 0 {
		svc := service()
		tc := cfg
		tc.Remote = target
		sc, err := wire.DialAddrs(ctx, addrs, tc, wire.Hello{ManifestHash: svc.ManifestHash})
		if err != nil {
			fail("wählen: " + err.Error())
		}
		c := wire.ServeRPC(sc, svc, wire.RPCConfig{})
		if v, err := wire.InvokeName(ctx, c, "echo", []any{"hi"}); err != nil || v != "hi" {
			fail(fmt.Sprint("echo: ", v, err))
		}
		wire.CloseRPC(c)
	}
	return fmt.Sprintf("ok mdns addrs=%d", len(addrs))
}

// Adressen finden (PLANUNG 4.5, gleich wie in js/src/bin/peer.ts): den Knoten nach dem
// Record von target fragen, übernehmen, filtern, wählen und echo aufrufen.
var announceSelf bool
var joinAddr, joinRemote string

func findClient(addr string, cfg wire.HandshakeConfig, target wire.PeerID, loopback bool) string {
	ctx := context.Background()
	svc := service()
	sc, err := wire.DialHello(ctx, "tcp", addr, cfg, wire.Hello{ManifestHash: svc.ManifestHash})
	if err != nil {
		fail("Handshake: " + err.Error())
	}
	c := wire.ServeRPC(sc, svc, wire.RPCConfig{})
	recs, err := wire.LookupPeer(ctx, c, target)
	if err != nil {
		fail("$lookup: " + err.Error())
	}
	list := make([]any, len(recs))
	for i, r := range recs {
		list[i] = r
	}
	r, ok := wire.TakeLookupResult(wire.NewAddressBook(0), target, list, uint64(time.Now().UnixMilli()))
	wire.CloseRPC(c)
	if !ok {
		fail("$lookup: kein Record")
	}
	dialable := r.Addrs
	if !loopback {
		dialable = wire.DialableForeignAddrs(r.Addrs)
	}
	if len(dialable) > 0 {
		tc := cfg
		tc.Remote = target
		sc2, err := wire.DialAddrs(ctx, dialable, tc, wire.Hello{ManifestHash: svc.ManifestHash})
		if err != nil {
			fail("wählen: " + err.Error())
		}
		c2 := wire.ServeRPC(sc2, svc, wire.RPCConfig{})
		if v, err := wire.InvokeName(ctx, c2, "echo", []any{"hi"}); err != nil || v != "hi" {
			fail(fmt.Sprint("echo: ", v, err))
		}
		wire.CloseRPC(c2)
	}
	return fmt.Sprintf("ok find addrs=%d dialable=%d", len(r.Addrs), len(dialable))
}

func accessClient(addr string, cfg wire.HandshakeConfig, tok wire.TokenBundle) {
	svc := service()
	ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
	defer cancel()
	open := func(refs [][]byte, tokens []wire.TokenBundle) *wire.RPCConn {
		sc, err := wire.DialHello(ctx, "tcp", addr, cfg, wire.Hello{ManifestHash: svc.ManifestHash, TokenRefs: refs})
		if err != nil {
			fail("Handshake: " + err.Error())
		}
		return wire.ServeRPC(sc, svc, wire.RPCConfig{Tokens: tokens})
	}
	// 1. ohne Token: der Server stellt zurück und schließt nach der Frist
	c0 := open(nil, nil)
	if _, err := wire.InvokeName(ctx, c0, "echo", []any{"x"}); code(err) != wire.CodeConnectionLost {
		fail(fmt.Sprint("ohne Token nicht geschlossen: ", err))
	}
	wire.CloseRPC(c0)
	// 2. Token im HELLO: echo erlaubt, callback 403
	c1 := open(wire.TokenRefsOf([]wire.TokenBundle{tok}), []wire.TokenBundle{tok})
	if v, err := wire.InvokeName(ctx, c1, "echo", []any{"hi"}); err != nil || v != "hi" {
		fail(fmt.Sprint("echo: ", v, err))
	}
	if _, err := wire.InvokeName(ctx, c1, "callback", []any{"x"}); code(err) != wire.CodeForbidden {
		fail(fmt.Sprint("callback nicht 403: ", err))
	}
	wire.CloseRPC(c1)
	time.Sleep(200 * time.Millisecond) // Server sieht die Verbindung zu
	// 3. nachgereicht mit $present: der zurückgestellte Aufruf kommt danach durch
	c2 := open(nil, nil)
	res := make(chan any, 1)
	go func() {
		v, err := wire.InvokeName(ctx, c2, "echo", []any{"spät"})
		if err != nil {
			v = err
		}
		res <- v
	}()
	time.Sleep(100 * time.Millisecond)
	if err := wire.PresentTokens(ctx, c2, []wire.TokenBundle{tok}); err != nil {
		fail("$present: " + err.Error())
	}
	if v := <-res; v != "spät" {
		fail(fmt.Sprint("echo nach $present: ", v))
	}
	wire.CloseRPC(c2)
}

func newRevocations(rootHex string, poll time.Duration, pqKey []byte) *wire.RevocationStore {
	root, err := hex.DecodeString(rootHex)
	if err != nil {
		fail("Root ungültig")
	}
	s, err := wire.NewRevocationStore([]wire.RevocationRootConfig{{RootID: root, RootPQKey: pqKey}}, "", poll, time.Now())
	if err != nil {
		fail(err.Error())
	}
	return s
}

// revocationClient: echo geht, Eintrag beim Client, echo 403 (wie js/src/bin/peer.ts).
func revocationClient(addr string, cfg wire.HandshakeConfig, tok wire.TokenBundle, rootHex string, entry []byte) {
	svc := service()
	ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
	defer cancel()
	store := newRevocations(rootHex, time.Hour, tok.RootPQKey)
	sc, err := wire.DialHello(ctx, "tcp", addr, cfg, wire.Hello{ManifestHash: svc.ManifestHash, TokenRefs: wire.TokenRefsOf([]wire.TokenBundle{tok})})
	if err != nil {
		fail("Handshake: " + err.Error())
	}
	c := wire.ServeRPC(sc, svc, wire.RPCConfig{Tokens: []wire.TokenBundle{tok}, Revocations: store})
	defer wire.CloseRPC(c)
	if v, err := wire.InvokeName(ctx, c, "echo", []any{"a"}); err != nil || v != "a" {
		fail(fmt.Sprint("echo: ", v, err))
	}
	if res, _ := wire.AddRevocation(store, entry, time.Now()); res != "ok" {
		fail("Eintrag: " + res)
	}
	t0 := time.Now()
	for {
		_, err := wire.InvokeName(ctx, c, "echo", []any{"b"})
		if code(err) == wire.CodeForbidden {
			return
		}
		if time.Since(t0) > 3*time.Second {
			fail(fmt.Sprint("nach 3 s nicht abgelehnt: ", err))
		}
		time.Sleep(50 * time.Millisecond)
	}
}
