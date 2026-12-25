package alligator

// What a running node does with several network keys (SPEC 2.6): what it publishes under each, whom
// it closes and when it looks at renewals.key. Part of run.go.

import (
	"context"
	"crypto/rand"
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

// startNodeKeyWatch: a newer renewals.key, the time of a switch, excluded peers. publish is that of
// pkarr, nil without relays.
func startNodeKeyWatch(n *RunningNode, path string, publish func() error, tick time.Duration) {
	n.keys = StartKeyWatch(KeyWatchOptions{
		Keys: n.Setup.Keys,
		File: filepath.Join(filepath.Dir(path), RenewalsFile),
		Changed: func() {
			for _, conn := range n.Admin.Conns() {
				closeExcluded(n, conn)
			}
		},
		Names: func() {
			if publish != nil {
				go publish()
			}
		},
		Tick: tick,
	})
}

// closeExcluded closes the connection if its peer is excluded from the network.
func closeExcluded(n *RunningNode, conn *RPCConn) {
	if conn.Peer != "" && IsExcluded(NodeRing(n.Setup.Keys), []byte(conn.Peer)) {
		CloseRPC(conn)
	}
}

// meetDHT: a server of the DHT among the peers is a start contact (2.4), under every key.
func meetDHT(ctx context.Context, d *NodeDHT, conn *RPCConn) {
	for _, r := range DHTRuns(d) {
		go dhtMeetConn(ctx, r, conn)
	}
}
