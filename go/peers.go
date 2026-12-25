package alligator

// Other nodes by name: "peers" in node.json (SPEC 11.4, PLANUNG PF5), where `alligator allow`
// enters the services a node may call. Same in TS (config-check.ts, run.ts) and Rust
// (peers.rs).

import (
	"errors"
	"fmt"
	"maps"
	"regexp"
	"slices"
	"strings"
)

// MaxNamedPeers: at most this many entries in "peers" (11.4).
const MaxNamedPeers = 64

// peerName: names in "peers", 1 to 64 of these characters.
var peerName = regexp.MustCompile(`^[A-Za-z0-9._-]{1,64}$`)

// ErrPeerName: no such name under "peers" in node.json (NamedPeer).
var ErrPeerName = errors.New("alligator: no peer with this name under \"peers\" in node.json (alligator allow enters it)")

// KeepHints are the hints of an entry of connect.keep or peers: the addresses of a ticket, none
// for a peer ID.
func KeepHints(s string) [][]byte {
	if !strings.HasPrefix(s, TicketPrefix) {
		return nil
	}
	t, err := ParseTicket(s)
	if err != nil {
		return nil
	}
	return t.Addrs
}

// parsePeers reads "peers" (11.4): name → peer ID or ticket. Two names may mean the same peer.
func parsePeers(v any, present bool, add func(path, code, msg string)) map[string]string {
	out := map[string]string{}
	if !present {
		return out
	}
	m, ok := v.(map[string]any)
	if !ok {
		add("peers", "type", "\"peers\" must be an object")
		return out
	}
	for name, x := range m {
		path := "peers." + name
		s, isText := x.(string)
		if !peerName.MatchString(name) {
			add(path, "format", "a name has 1 to 64 characters A–Z a–z 0–9 - _ .")
		} else if !isText {
			add(path, "type", "must be a peer ID or a ticket")
		} else if _, err := KeepPeer(s); err != nil {
			add(path, "format", "not a peer ID or ticket (mistyped or incomplete?): "+string([]rune(s)[:min(16, len([]rune(s)))])+"…")
		} else {
			out[name] = s
		}
	}
	if len(m) > MaxNamedPeers {
		add("peers", "range", fmt.Sprintf("at most %d peers", MaxNamedPeers))
	}
	return out
}

// peerNames are the peer IDs of "peers" by name.
func peerNames(peers map[string]string) map[string]PeerID {
	names := map[string]PeerID{}
	for name, s := range peers {
		names[name], _ = KeepPeer(s)
	}
	return names
}

// managerTickets makes the addresses of the tickets in node.json hints of every connection to
// their peers: first those of kept peers (12.1), then those of other nodes by name (11.4).
// Before the manager is used.
func managerTickets(m *manager, keep []string, peers map[string]string) {
	list := slices.Clone(keep)
	for _, name := range slices.Sorted(maps.Keys(peers)) {
		list = append(list, peers[name])
	}
	for _, s := range list {
		peer, _ := KeepPeer(s)
		m.tickets[peer] = addNew(m.tickets[peer], KeepHints(s))
	}
}

// withTickets: the given hints and after them those from the tickets in node.json, each once.
func withTickets(m *manager, peer PeerID, hints [][]byte) [][]byte {
	return addNew(hints, m.tickets[peer])
}

// addNew: list and after it the addresses of more that it does not have.
func addNew(list, more [][]byte) [][]byte {
	seen := map[string]bool{}
	for _, a := range list {
		seen[string(a)] = true
	}
	out := slices.Clone(list)
	for _, a := range more {
		if !seen[string(a)] {
			out = append(out, a)
		}
	}
	return out
}

// NamedPeer is the peer ID of a name under "peers" in node.json (11.4), where `alligator allow`
// enters the services this node may call; the addresses of a ticket there are hints of every
// connection to it. ErrPeerName if the name is missing.
//
//	images, err := NamedPeer(n, "images")
//	…
//	v, err := NodeCall(ctx, n, images, "images.resize", []any{uint64(800)}, ConnectOptions{})
func NamedPeer(n *RunningNode, name string) (PeerID, error) {
	peer, ok := n.names[name]
	if !ok {
		return peer, fmt.Errorf("%w: %q", ErrPeerName, name)
	}
	return peer, nil
}
