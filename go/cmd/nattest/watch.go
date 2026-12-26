package main

// Commands for the checks of the connection manager (PLANUNG step 4f.8). Every state of a
// peer (12.1) is printed as {"state", "peer", "at"} (at in Unix ms); stdin takes one command per
// line, each answered with one JSON line; the end of stdin stops the node:
//
//	find <peer>    connects with nothing but the peer ID: {"find", "start", "ms", "via"},
//	               via is direct or relay
//	conns <peer>   the open connections to the peer:
//	               {"at", "conns": [{"via", "addr", "transport", "out"}]}, out: dialed by this node
//	echo <peer>    calls echo, at most 5 s: {"echo", "ms"}, with "error" when it fails
//	status <peer>  the peer's admin.status: {"status", "reach", "addresses", "relays", "keep"} with
//	               the addresses of its record, the held reservations and the state of each kept peer

import (
	"bufio"
	"context"
	"os"
	"strings"
	"time"

	alligator "alligator.is/go"
)

func printState(peer alligator.PeerID, state string) {
	emit(map[string]any{"state": state, "peer": alligator.PeerIDText(peer), "at": time.Now().UnixMilli()})
}

// printNetChange: the node acted on a network change (VM14).
func printNetChange(parts []string) {
	emit(map[string]any{"state": strings.Join(parts, "+"), "peer": "net", "at": time.Now().UnixMilli()})
}

// watch runs the first commands and then those from stdin until it ends.
func watch(ctx context.Context, n *alligator.RunningNode, first []string) {
	for _, line := range first {
		emit(command(ctx, n, line))
	}
	in := bufio.NewScanner(os.Stdin)
	for in.Scan() {
		if line := strings.TrimSpace(in.Text()); line != "" {
			emit(command(ctx, n, line))
		}
	}
}

func via(c *alligator.RPCConn) string {
	if alligator.RelayedConn(c) {
		return "relay"
	}
	return "direct"
}

func command(ctx context.Context, n *alligator.RunningNode, line string) map[string]any {
	cmd, id, _ := strings.Cut(line, " ")
	peer, err := alligator.ParsePeerIDText(id)
	if err != nil {
		return map[string]any{"error": err.Error()}
	}
	start := time.Now()
	since := func() int64 { return time.Since(start).Milliseconds() }
	switch cmd {
	case "find":
		out := map[string]any{"find": true, "start": start.UnixMilli()}
		c, err := alligator.NodeConnect(ctx, n, peer, alligator.ConnectOptions{})
		out["ms"] = since()
		if err != nil {
			out["find"], out["error"] = false, err.Error()
			return out
		}
		out["via"] = via(c)
		return out
	case "conns":
		conns := []any{}
		for _, c := range alligator.NodeConns(n, peer) {
			conns = append(conns, map[string]any{"via": via(c), "addr": c.SC.Conn.RemoteAddr().String(),
				"transport": alligator.TransportOf(c), "out": c.SC.Initiator})
		}
		return map[string]any{"at": start.UnixMilli(), "conns": conns}
	case "echo":
		ectx, cancel := context.WithTimeout(ctx, 5*time.Second)
		defer cancel()
		v, err := alligator.NodeCall(ectx, n, peer, "echo", []any{"x"}, alligator.ConnectOptions{})
		if err != nil {
			return map[string]any{"echo": false, "error": errText(err), "ms": since()}
		}
		return map[string]any{"echo": v == "x", "ms": since()}
	case "status":
		v, err := alligator.NodeCall(ctx, n, peer, "admin.status", []any{}, alligator.ConnectOptions{})
		m, ok := v.(map[any]any)
		if err != nil || !ok {
			return map[string]any{"status": false, "error": errText(err)}
		}
		relays, keep := []any{}, map[string]any{}
		for _, r := range list(m["relays"]) {
			relays = append(relays, r["reserved"])
		}
		for _, k := range list(m["keep"]) {
			if p, ok := k["peer"].(string); ok {
				keep[p] = k["state"]
			}
		}
		return map[string]any{"status": true, "reach": m["reach"], "addresses": m["addresses"], "relays": relays, "keep": keep}
	}
	return map[string]any{"error": "unknown command " + cmd}
}

// list: the maps of a CBOR array.
func list(v any) []map[any]any {
	a, _ := v.([]any)
	var out []map[any]any
	for _, x := range a {
		if m, ok := x.(map[any]any); ok {
			out = append(out, m)
		}
	}
	return out
}

func errText(err error) string {
	if err == nil {
		return "unexpected answer"
	}
	return err.Error()
}
