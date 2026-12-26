package alligator

// What a running node does with several network keys (SPEC 2.6): what it publishes under each, whom
// it closes, when it looks at renewals.key, and how a new key gets to its peers. Part of run.go.

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"path/filepath"
	"time"
)

// publishNodePkarr hands the own entry to the relays; before a switch also under the new key, so
// that the node is found there at once.
func publishNodePkarr(ctx context.Context, setup *NodeSetup, relays []string, now time.Time) error {
	type entry struct {
		name    string
		payload []byte
	}
	var entries []entry
	for _, kNet := range AnnounceKeys(setup.Keys, 0, SwitchAhead) {
		nonce := make([]byte, 12)
		rand.Read(nonce)
		name, payload, err := CreatePkarr(&setup.Identity, kNet, Announce(setup.Lookup), uint64(now.UnixMicro()), nonce)
		if err != nil {
			return err
		}
		entries = append(entries, entry{name, payload})
	}
	for _, r := range relays {
		for _, e := range entries {
			pctx, cancel := context.WithTimeout(ctx, 10*time.Second)
			err := PublishPkarr(pctx, r, e.name, e.payload)
			cancel()
			if err != nil {
				return err
			}
		}
	}
	return nil
}

// newNodeRenewals prepares the handover of renewals and the renewing by the node itself; self returns
// the node once it is there.
func newNodeRenewals(c *NodeConfigFile, setup *NodeSetup, admin *AdminState, self func() *RunningNode, part *float64) (*KeyShare, *KeyRenew, error) {
	if err := NoteInviter(setup); err != nil {
		return nil, nil, err
	}
	own, err := OwnRootOf(setup)
	if err != nil {
		return nil, nil, err
	}
	trust := &KeyTrust{Setup: setup, OwnRoot: own, Named: namedPeers(c), Calls: func() []CallFacts { return tokenCalls(self().svc, c.Forward) }}
	// until the watch is there, it only closes: the first look compares ring and file
	written := func() {
		if w := self().keys.Load(); w != nil {
			KeysChanged(w)
		} else {
			closeAllExcluded(self())
		}
	}
	share := NewKeyShare(context.Background(), KeyShareOptions{Trust: trust, Conns: admin.Conns, Changed: written})
	renewer := NewKeyRenew(trust, func() {
		written()
		ShareKeys(share, nil)
	}, part)
	setup.OnLost = func(peer PeerID, reported bool) (bool, error) { return DeviceLost(renewer, peer, reported) }
	setup.OnAccepted = func(conn *RPCConn) { startSync(share, conn) }
	return share, renewer, nil
}

// namedPeers are the peers the own node.json names, as hex: whom it may hand the keys (2.6).
func namedPeers(c *NodeConfigFile) map[string]bool {
	out := map[string]bool{}
	add := func(p PeerID, ok bool) {
		if ok {
			out[hex.EncodeToString([]byte(p))] = true
		}
	}
	for _, k := range c.Connect.Keep {
		p, err := KeepPeer(k)
		add(p, err == nil)
	}
	for _, k := range c.Peers {
		p, err := KeepPeer(k)
		add(p, err == nil)
	}
	for _, a := range c.Relay.Use {
		b, _ := ParseMultiaddr(a)
		_, p, ok := RelayBase(b)
		add(p, ok)
	}
	return out
}

// tokenCalls are the calls a token may be limited to: the methods of the node, and
// node.forward.open for each of its targets.
func tokenCalls(svc *Service, forward map[string]string) []CallFacts {
	var out []CallFacts
	for _, m := range svc.handlers {
		out = append(out, CallFacts{Method: m.Name, Kind: int(m.Kind)})
	}
	for name := range forward {
		out = append(out, CallFacts{Method: ForwardOpen, Kind: KindDuplex, Args: []any{name}})
	}
	return out
}

// startNodeKeyWatch: a newer renewals.key, the time of a switch, excluded peers. publish is that of
// pkarr, nil without relays.
func startNodeKeyWatch(n *RunningNode, path string, publish func() error, tick time.Duration) {
	n.keys.Store(StartKeyWatch(KeyWatchOptions{
		Keys:    n.Setup.Keys,
		File:    filepath.Join(filepath.Dir(path), RenewalsFile),
		Changed: func() { closeAllExcluded(n) },
		Read:    func() { ShareKeys(n.share, nil) },
		Duty:    func() error { return KeyDuty(n.renewer) },
		Firm:    func() [][]byte { return FirmIDs(n.renewer.Trust) },
		Names: func() {
			if publish != nil {
				go publish()
			}
		},
		Tick: tick,
	}))
}

// closeExcluded closes the connection if its peer is excluded from the network.
func closeExcluded(n *RunningNode, conn *RPCConn) {
	if conn.Peer != "" && IsExcluded(NodeRing(n.Setup.Keys), []byte(conn.Peer)) {
		CloseRPC(conn)
	}
}

// closeAllExcluded follows from a ring that says something new. Without the lock of the node.
func closeAllExcluded(n *RunningNode) {
	// who came here with somebody excluded now is a stranger again
	n.Setup.mu.Lock()
	refreshKnownPeers(n.Setup)
	n.Setup.mu.Unlock()
	for _, conn := range n.Admin.Conns() {
		closeExcluded(n, conn)
	}
}

// meetDHT: a server of the DHT among the peers is a start contact (2.4), under every key.
func meetDHT(ctx context.Context, d *NodeDHT, conn *RPCConn) {
	for _, r := range DHTRuns(d) {
		go dhtMeetConn(ctx, r, conn)
	}
}
