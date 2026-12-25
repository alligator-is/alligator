package alligator

// The Mainline DHT of a running node (SPEC 2.5, 11.4, PLANUNG DH21, DH24): what "mainline" in
// node.json means for the client in mainline_service.go and the loop in mainline_run.go. Part of
// run.go. Same rules as js/src/mainline-node.ts and rust/src/mainline_node.rs.

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"slices"
	"time"
)

// MainlineCacheFile is the name of the file with the last contacts, next to node.json.
const MainlineCacheFile = "mainline.cache"

// MainlineTest is for tests of Mainline in a node: other times, another clock for its waiting times
// (ms, never set back). 0 and nil = the usual ones.
type MainlineTest struct {
	Tick, Timeout time.Duration
	Clock         func() int64
}

// MainlineStatus is the state for admin.status and NodeMainlineStatus.
type MainlineStatus struct {
	MainlineRunStatus
	// WeakKey: the appKey that applies is short enough to guess (IsWeakAppKey).
	WeakKey bool
}

// nodeMainline is Mainline in a node with what it shows about the settings.
type nodeMainline struct {
	run     *MainlineRun
	weakKey func() bool
}

func mainlineStatusOf(m *nodeMainline) MainlineStatus {
	return MainlineStatus{MainlineRunStatusOf(m.run), m.weakKey()}
}

type mainlineNodeOptions struct {
	path     string // of node.json
	announce func() [][]byte
	kNets    func() [][]byte // under which it publishes, first the one that applies (2.6)
	weakKey  func() bool     // is that one short enough to guess?
	now      func() time.Time
	random   func() float64
	MainlineTest
}

// startNodeMainline starts Mainline for the node: ips are those of all its listeners, also of
// WebSocket, announce the addresses of its record; only public ones go out. nil with
// "mainline": false: then there is no UDP socket and no name is looked up.
func startNodeMainline(c *NodeConfigFile, id Identity, ips []string, o mainlineNodeOptions) (*nodeMainline, error) {
	m := c.Mainline
	if !m.On {
		return nil, nil
	}
	port := 0
	if m.Port != nil {
		port = *m.Port
	}
	s, err := StartMainline(MainlineServiceOptions{IPs: ips, Port: uint16(port), Now: o.now, Clock: o.Clock, Timeout: o.Timeout})
	if err != nil {
		return nil, err
	}
	run := StartMainlineRun(s, MainlineRunOptions{
		Identity:  id,
		KNets:     o.kNets,
		Addrs:     func() [][]byte { return mainlineOwnAddrs(o.announce(), s.Loopback) },
		Bootstrap: m.Bootstrap,
		Cache:     filepath.Join(filepath.Dir(o.path), MainlineCacheFile),
		Tick:      o.Tick,
		Random:    o.random,
	})
	return &nodeMainline{run, o.weakKey}, nil
}

// mainlineOwnAddrs is what goes out of the own record: public addresses, also through a relay; on
// loopback all of them.
func mainlineOwnAddrs(announce [][]byte, loopback bool) [][]byte {
	if loopback {
		return announce
	}
	return slices.DeleteFunc(slices.Clone(announce), func(a []byte) bool { return AddrScope(a) != ScopePublic })
}

// MainlineTestOnly is for the drivers of the tests, before they start the node.json at path: an error
// if "mainline" is on with one of the public start contacts, so that no test ever sends a packet to
// the real network. It reads only the settings, as the seed may not exist yet; whatever else is
// wrong the start says.
func MainlineTestOnly(path string) error {
	data, err := os.ReadFile(path)
	if err != nil {
		return err
	}
	dec := json.NewDecoder(bytes.NewReader(data))
	dec.UseNumber()
	var raw any
	if err := dec.Decode(&raw); err != nil {
		return err
	}
	c, _ := CheckNodeConfig(raw)
	if c != nil && c.Mainline.On && slices.ContainsFunc(c.Mainline.Bootstrap, func(b string) bool { return slices.Contains(MainlineBootstrap, b) }) {
		return errors.New(`alligator: tests with "mainline" need their own "bootstrap"`)
	}
	return nil
}

// NodeMainlineLookup looks for the addresses of peer in the Mainline DHT (2.5) and nowhere else, at
// most 15 s; nil: not found. They come from others: whoever uses them drops those that do not belong
// into a public network. It fails if "mainline" is off in node.json. To connect you do not need it:
// NodeConnect asks there by itself.
func NodeMainlineLookup(ctx context.Context, n *RunningNode, peer PeerID) ([][]byte, error) {
	m := adminMainline(n.Admin)
	if m == nil {
		return nil, errors.New(`alligator: "mainline" is off in node.json`)
	}
	addrs, _ := MainlineLookup(ctx, m.run.Service, n.find.kNet(), peer, nil)
	return addrs, nil
}

// NodeMainlineStatus returns the state of the Mainline DHT as in admin.status (2.5); false:
// "mainline" is off in node.json.
func NodeMainlineStatus(n *RunningNode) (MainlineStatus, bool) {
	m := adminMainline(n.Admin)
	if m == nil {
		return MainlineStatus{}, false
	}
	return mainlineStatusOf(m), true
}
