package alligator

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"fmt"
	"net"
	"os"
	"path/filepath"
	"reflect"
	"runtime"
	"strings"
	"testing"
	"time"
)

type localNode struct {
	tcp   *testNode
	path  string
	svc   *Service
	cfg   NodeConfig
	notes chan any // arguments of the NOTIFY note
}

// testLocalPath: own address per test so that parallel runs do not interfere.
func testLocalPath(dir string) string {
	if runtime.GOOS == "windows" {
		b := make([]byte, 8)
		rand.Read(b)
		return LocalPipePrefix + "test-" + hex.EncodeToString(b)
	}
	return filepath.Join(dir, "node.sock")
}

// shortLocalPath: like testLocalPath, but in a short temporary folder of its own; macOS allows
// only 104 bytes for a socket path, and t.TempDir() contains the name of the test.
func shortLocalPath(t *testing.T) string {
	if runtime.GOOS == "windows" {
		return testLocalPath("")
	}
	dir, err := os.MkdirTemp("", "al")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { os.RemoveAll(dir) })
	return filepath.Join(dir, "n.sock")
}

// startLocalNode: fresh node (no roots, no adminRemote) on TCP and local.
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
	notes := make(chan any, 8)
	methods := []ServiceMethod{
		{Name: "echo", ID: 8, Handler: func(_ context.Context, c Request) (any, error) { return c.Args[0], nil }},
		{Name: "note", ID: 9, Kind: KindNotify, Handler: func(_ context.Context, c Request) (any, error) {
			notes <- c.Args[0]
			return nil, nil
		}},
	}
	methods = append(append(methods, AdminMethods(admin, AdminIDs)...), AdminWriteMethods(n, AdminWriteIDs)...)
	svc, err := NewService(methods)
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	t.Cleanup(cancel)
	cfg := NodeConfig{Accept: AcceptConfig{Handshake: n.Handshake, FailureDelay: -1}, Limits: n.Limits,
		RPCFunc: func() RPCConfig { return NodeRPC(n) }, OnConn: func(c *RPCConn) { TrackConn(admin, c, "in") }}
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
	return &localNode{tcp: &testNode{addr: ln.Addr().String(), stop: cancel}, path: path, svc: svc, cfg: cfg, notes: notes}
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
	// Over the network: token of the own root, the only one a fresh node knows
	remote := dialSeed(t, ln.tcp, ln.svc, seedOf(1), []TokenBundle{nodeToken(t, seedOf(2), peerOf(1),
		`right("admin.roots.add"); right("admin.roots.ls"); right("admin.config.set");`)})
	if c := callCode(remote, "admin.roots.add", root7); c != CodeForbidden {
		t.Fatal(c)
	}
	if c := callCode(remote, "admin.config.set", map[any]any{"mode": "open"}); c != CodeForbidden {
		t.Fatal(c)
	}
	// Local without token, with an arbitrary key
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
	if v := must(t, local, "echo", "local"); v != "local" {
		t.Fatal(v)
	}
	// The new root applies immediately over the network
	user := dialSeed(t, ln.tcp, ln.svc, seedOf(3), []TokenBundle{nodeToken(t, seedOf(7), peerOf(3), `right("echo");`)})
	if v := must(t, user, "echo", "network"); v != "network" {
		t.Fatal(v)
	}
	// admin.peers shows the local connection without address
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
		found = found || v.(map[any]any)["address"] == "local"
	}
	if !found {
		t.Fatal("no local connection in admin.peers")
	}
}

func TestLocalWrongNodeAndBusy(t *testing.T) {
	ln := startLocalNode(t)
	other, _ := NewIdentity(seedOf(3), ProfileClassic)
	if _, err := dialLocal(t, ln, seedOf(5), other.PeerID); err == nil {
		t.Fatal("client expects another node")
	}
	if l, err := ListenLocal(ln.path); err == nil {
		l.Close()
		t.Fatal("second node on the same address")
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
		want = `\\.\pipe\alligator-` + PeerIDText(id.PeerID)
	}
	if p != want {
		t.Fatal(p)
	}
}

// TestLocalPathTooLong: a path that does not fit into a Unix socket address says so (PLANUNG CI16).
func TestLocalPathTooLong(t *testing.T) {
	for goos, want := range map[string]int{"windows": 0, "linux": 107, "darwin": 103} {
		if got := socketPathMax(goos); got != want {
			t.Fatal(goos, got)
		}
	}
	if runtime.GOOS == "windows" {
		return
	}
	path := filepath.Join(t.TempDir(), strings.Repeat("n", 110), "node.sock")
	os.Mkdir(filepath.Dir(path), 0o700)
	_, err := ListenLocal(path)
	if err == nil {
		t.Fatal("a path that is too long was taken")
	}
	if text := localFault(path, err).Error(); !strings.Contains(text, "the path is too long") {
		t.Fatal(text)
	}
}

// TestConfigLocalPath: key `local` in node.json (11.4).
func TestConfigLocalPath(t *testing.T) {
	id, _ := NewIdentity(seedOf(2), ProfileClassic)
	dir := filepath.Join("x", "y")
	if p, err := ConfigLocalPath(nil, id.PeerID, dir); err != nil || p != LocalPath(id.PeerID, dir) {
		t.Fatal("default", p, err)
	}
	if p, err := ConfigLocalPath(false, id.PeerID, dir); err != nil || p != "" {
		t.Fatal("disabled", p, err)
	}
	pipe := `\\.\pipe\my-node`
	p, err := ConfigLocalPath(pipe, id.PeerID, dir)
	if runtime.GOOS == "windows" {
		if err != nil || p != pipe {
			t.Fatal("pipe", p, err)
		}
		if _, err := ConfigLocalPath("admin.sock", id.PeerID, dir); err == nil {
			t.Fatal("file accepted on Windows")
		}
	} else if p, err = ConfigLocalPath("admin.sock", id.PeerID, dir); err != nil || p != filepath.Join(dir, "admin.sock") {
		t.Fatal("relative", p, err)
	}
}

// TestLocalNoPerIPLimits: 20 local connections at once, above handshakeRate (10/s) and
// connectionsPerIp (16); for the local transport these limits do not apply (9.2, 11.1).
// Graceful close over the local transport: the queued NOTIFY arrives, and closing does not
// wait for the deadline (a named pipe cannot close only its write side, SPEC 6.6).
func TestLocalGracefulClose(t *testing.T) {
	ln := startLocalNode(t)
	for i := range 3 {
		c, err := dialLocal(t, ln, seedOf(byte(10+i)), "")
		if err != nil {
			t.Fatal(err)
		}
		want := fmt.Sprintf("n%d", i)
		if err := Notify(context.Background(), c, "note", want); err != nil {
			t.Fatal(err)
		}
		t0 := time.Now()
		CloseRPCGracefully(c, 5*time.Second)
		if d := time.Since(t0); d > time.Second {
			t.Fatalf("closing took %v", d)
		}
		select {
		case v := <-ln.notes:
			if v != want {
				t.Fatalf("argument: %v", v)
			}
		case <-time.After(3 * time.Second):
			t.Fatalf("NOTIFY %d did not arrive", i)
		}
	}
}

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
