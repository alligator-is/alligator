package wire

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"net"
	"path/filepath"
	"reflect"
	"runtime"
	"testing"
	"time"
)

type localNode struct {
	tcp  *testNode
	path string
	svc  *Service
	cfg  NodeConfig
}

// testLocalPath: eigene Adresse pro Test, damit parallele Läufe sich nicht stören.
func testLocalPath(dir string) string {
	if runtime.GOOS == "windows" {
		b := make([]byte, 8)
		rand.Read(b)
		return LocalPipePrefix + "test-" + hex.EncodeToString(b)
	}
	return filepath.Join(dir, "node.sock")
}

// startLocalNode: frischer Knoten (keine Roots, kein adminRemote) auf TCP und lokal.
func startLocalNode(t *testing.T) *localNode {
	t.Helper()
	dir := nodeDir(t, `, "limits": {"datalogTimeMs": 1000}`, "")
	loaded, err := LoadNodeConfig(filepath.Join(dir, "node.json"))
	if err != nil {
		t.Fatal(err)
	}
	n, err := NodeFromConfig(loaded, time.Now())
	if err != nil {
		t.Fatal(err)
	}
	admin := NewAdmin(n.Identity.PeerID, ProfileClassic, 0, n.RPC.Audit, time.Now())
	methods := []ServiceMethod{{Name: "echo", ID: 8, Handler: func(_ context.Context, c Request) (any, error) { return c.Args[0], nil }}}
	methods = append(append(methods, AdminMethods(admin, AdminIDs)...), AdminWriteMethods(n, AdminWriteIDs)...)
	svc, err := NewService(methods)
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	t.Cleanup(cancel)
	cfg := NodeConfig{Accept: AcceptConfig{Handshake: n.Handshake, FailureDelay: -1}, Limits: n.Limits,
		RPCFunc: func() RPCConfig { return NodeRPC(n) }, OnConn: func(c *RPCConn) { TrackConn(admin, c, "ein") }}
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	go ServeListener(ctx, ln, svc, cfg)
	path := testLocalPath(dir)
	lln, err := ListenLocal(path)
	if err != nil {
		t.Fatal(err)
	}
	go ServeLocal(ctx, lln, svc, cfg)
	return &localNode{tcp: &testNode{addr: ln.Addr().String(), stop: cancel}, path: path, svc: svc, cfg: cfg}
}

func dialLocal(t *testing.T, ln *localNode, seed []byte, remote PeerID) (*RPCConn, error) {
	t.Helper()
	hc, _ := cfgs(t)
	hc.Seed = seed
	if remote != "" {
		hc.Remote = remote
	}
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	sc, err := DialHelloLocal(ctx, ln.path, hc, Hello{ManifestHash: ln.svc.ManifestHash})
	if err != nil {
		return nil, err
	}
	c := ServeRPC(sc, ln.svc, RPCConfig{})
	t.Cleanup(func() { CloseRPC(c) })
	return c, nil
}

func TestLocalFirstRoots(t *testing.T) {
	ln := startLocalNode(t)
	root7, _, _ := OwnRootID(seedOf(7), ProfileClassic)
	// Über das Netz: Token des eigenen Roots, des einzigen, den ein frischer Knoten kennt
	remote := dialSeed(t, ln.tcp, ln.svc, seedOf(1), []TokenBundle{nodeToken(t, seedOf(2), peerOf(1),
		`right("admin.roots.add"); right("admin.roots.ls"); right("admin.config.set");`)})
	if c := callCode(remote, "admin.roots.add", root7); c != CodeForbidden {
		t.Fatal(c)
	}
	if c := callCode(remote, "admin.config.set", map[any]any{"mode": "open"}); c != CodeForbidden {
		t.Fatal(c)
	}
	// Lokal ohne Token, mit beliebigem Schlüssel
	local, err := dialLocal(t, ln, seedOf(5), "")
	if err != nil {
		t.Fatal(err)
	}
	if v := must(t, local, "admin.roots.ls"); !reflect.DeepEqual(v, []any{}) {
		t.Fatal(v)
	}
	must(t, local, "admin.roots.add", root7)
	must(t, local, "admin.config.set", map[any]any{"limits": map[any]any{"admissionS": uint64(2)}})
	if v := must(t, local, "admin.roots.ls"); !reflect.DeepEqual(v, []any{root7}) {
		t.Fatal(v)
	}
	if v := must(t, local, "echo", "lokal"); v != "lokal" {
		t.Fatal(v)
	}
	// Der neue Root gilt sofort über das Netz
	user := dialSeed(t, ln.tcp, ln.svc, seedOf(3), []TokenBundle{nodeToken(t, seedOf(7), peerOf(3), `right("echo");`)})
	if v := must(t, user, "echo", "netz"); v != "netz" {
		t.Fatal(v)
	}
	// admin.peers zeigt die lokale Verbindung ohne Adresse
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	s, err := OpenStreamName(ctx, local, "admin.peers", []any{false})
	if err != nil {
		t.Fatal(err)
	}
	found := false
	for {
		v, err := StreamRecv(ctx, s)
		if err != nil {
			break
		}
		found = found || v.(map[any]any)["adresse"] == "lokal"
	}
	if !found {
		t.Fatal("keine lokale Verbindung in admin.peers")
	}
}

func TestLocalWrongNodeAndBusy(t *testing.T) {
	ln := startLocalNode(t)
	other, _ := NewIdentity(seedOf(3), ProfileClassic)
	if _, err := dialLocal(t, ln, seedOf(5), other.PeerID); err == nil {
		t.Fatal("Client erwartet einen anderen Knoten")
	}
	if l, err := ListenLocal(ln.path); err == nil {
		l.Close()
		t.Fatal("zweiter Knoten auf derselben Adresse")
	}
	c, err := dialLocal(t, ln, seedOf(5), "")
	if err != nil {
		t.Fatal(err)
	}
	if v := must(t, c, "echo", uint64(1)); v != uint64(1) {
		t.Fatal(v)
	}
}

func TestLocalPath(t *testing.T) {
	id, _ := NewIdentity(seedOf(2), ProfileClassic)
	p := LocalPath(id.PeerID, filepath.Join("x", "y"))
	want := filepath.Join("x", "y", "node.sock")
	if runtime.GOOS == "windows" {
		want = `\\.\pipe\alligator-wire-` + PeerIDText(id.PeerID)
	}
	if p != want {
		t.Fatal(p)
	}
}

// TestConfigLocalPath: Schlüssel `local` in node.json (11.4).
func TestConfigLocalPath(t *testing.T) {
	id, _ := NewIdentity(seedOf(2), ProfileClassic)
	dir := filepath.Join("x", "y")
	if p, err := ConfigLocalPath(nil, id.PeerID, dir); err != nil || p != LocalPath(id.PeerID, dir) {
		t.Fatal("Standard", p, err)
	}
	if p, err := ConfigLocalPath(false, id.PeerID, dir); err != nil || p != "" {
		t.Fatal("abgeschaltet", p, err)
	}
	pipe := `\\.\pipe\mein-knoten`
	p, err := ConfigLocalPath(pipe, id.PeerID, dir)
	if runtime.GOOS == "windows" {
		if err != nil || p != pipe {
			t.Fatal("Pipe", p, err)
		}
		if _, err := ConfigLocalPath("admin.sock", id.PeerID, dir); err == nil {
			t.Fatal("Datei unter Windows angenommen")
		}
	} else if p, err = ConfigLocalPath("admin.sock", id.PeerID, dir); err != nil || p != filepath.Join(dir, "admin.sock") {
		t.Fatal("relativ", p, err)
	}
}

// TestLocalNoPerIPLimits: 20 lokale Verbindungen auf einmal, über handshakeRate (10/s) und
// connectionsPerIp (16); für den lokalen Transport gelten diese Grenzen nicht (9.2, 11.1).
func TestLocalNoPerIPLimits(t *testing.T) {
	ln := startLocalNode(t)
	errs := make(chan error, 20)
	conns := make(chan *RPCConn, 20)
	for i := range 20 {
		go func() {
			c, err := dialLocal(t, ln, seedOf(byte(10+i)), "")
			errs <- err
			conns <- c
		}()
	}
	for range 20 {
		if err := <-errs; err != nil {
			t.Fatal(err)
		}
	}
	for range 20 {
		c := <-conns
		if code := callCode(c, "admin.status"); code != 0 {
			t.Fatal(code)
		}
	}
}
