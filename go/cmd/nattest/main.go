// nattest is the Go driver for the NAT test environment (PLANUNG 67 step 4b.6, D3).
//
//	nattest run <node.json> [connect <peer> <multiaddr>]... [dial <peer> <multiaddr> [punch]]
//
// It runs the node and prints {"peer": …}; connects to helpers, dials the target (also over
// a relay address), calls echo, tries hole punching and prints one JSON line. The node
// folders come from the Rust driver (nattest init).
//
// WebSocket (PLANUNG WS.6): the first line also names the URLs of the WebSocket listeners;
// ALLIGATOR_WS_IDLE_MS shortens ping and dead time of the listeners; after the echo the dial
// calls admin.status, with ALLIGATOR_WS_QUIET_MS stays quiet that long and calls echo again,
// then closes gently and reports how long that took (closeMs). seenAs is the own address in
// the target's admin.peers (behind a proxy from Forwarded, WS.7); ALLIGATOR_DIAL_TRIES limits
// the dial attempts (default 150, 200 ms apart).
package main

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"strconv"
	"time"

	"alligator"
)

func main() {
	args := os.Args[1:]
	if len(args) < 2 || args[0] != "run" {
		fmt.Fprintln(os.Stderr, "usage: nattest run <node.json> [connect <peer> <ma>]… [dial <peer> <ma> [punch]]")
		os.Exit(2)
	}
	os.Exit(run(args[1:]))
}

func emit(v any) {
	b, _ := json.Marshal(v)
	fmt.Println(string(b))
}

func target(args []string, i int) (alligator.PeerID, []byte) {
	p, err := alligator.ParsePeerIDText(args[i])
	if err != nil {
		panic(err)
	}
	ma, err := alligator.ParseMultiaddr(args[i+1])
	if err != nil {
		panic(err)
	}
	return p, ma
}

func run(args []string) int {
	idle := time.Duration(envMs("ALLIGATOR_WS_IDLE_MS")) * time.Millisecond
	n, err := alligator.RunNode(args[0], alligator.RunOptions{Methods: []alligator.ServiceMethod{
		{Name: "echo", ID: 8, Handler: func(_ context.Context, r alligator.Request) (any, error) { return r.Args[0], nil }},
	}, WSTimers: alligator.WSTimers{Idle: idle, Dead: idle}})
	if err != nil {
		fmt.Fprintln(os.Stderr, "nattest:", err)
		return 2
	}
	emit(map[string]any{"peer": n.Peer, "webSockets": n.WebSockets})
	ctx := context.Background()
	dialed, code := false, 0
	for i := 1; i < len(args); {
		switch args[i] {
		case "connect":
			peer, ma := target(args, i+1)
			for range 100 {
				if _, err := alligator.NodeDial(ctx, n, peer, [][]byte{ma}); err == nil {
					break
				}
				time.Sleep(200 * time.Millisecond)
			}
			i += 3
		case "dial":
			peer, ma := target(args, i+1)
			punch := i+3 < len(args) && args[i+3] == "punch"
			code, dialed = dial(ctx, n, peer, ma, punch), true
			i += 3
			if punch {
				i++
			}
		default:
			fmt.Fprintln(os.Stderr, "nattest: unknown", args[i])
			return 2
		}
	}
	if dialed {
		alligator.CloseNode(n)
		return code
	}
	// serve until stdin ends, then stop cleanly (port mapping is deleted, D7)
	io.Copy(io.Discard, os.Stdin)
	alligator.CloseNode(n)
	return 0
}

func dial(ctx context.Context, n *alligator.RunningNode, peer alligator.PeerID, ma []byte, punch bool) int {
	t0 := time.Now()
	var conn *alligator.RPCConn
	last := ""
	tries := 150
	if t := envMs("ALLIGATOR_DIAL_TRIES"); t > 0 {
		tries = t
	}
	for range tries { // until the target's reservation holds
		c, err := alligator.NodeDial(ctx, n, peer, [][]byte{ma})
		if err == nil {
			conn = c
			break
		}
		last = err.Error()
		time.Sleep(200 * time.Millisecond)
	}
	if conn == nil {
		emit(map[string]any{"connected": false, "error": last, "failMs": time.Since(t0).Milliseconds()})
		return 1
	}
	out := map[string]any{"connected": true, "connectMs": time.Since(t0).Milliseconds(),
		"relayed": conn.SC.Conn.RemoteAddr().Network() == "relay"}
	_, err := alligator.InvokeName(ctx, conn, "echo", []any{"x"})
	out["echo"] = err == nil
	_, aerr := alligator.InvokeName(ctx, conn, "admin.status", []any{})
	out["admin"] = aerr == nil
	if s, err := alligator.Source(ctx, conn, "admin.peers", false); err == nil {
		for v, err := range alligator.Items(ctx, s) {
			if err != nil {
				break
			}
			if m, ok := v.(map[any]any); ok {
				if id, ok := m["peer-id"].([]byte); ok && string(id) == string(n.PeerID) {
					out["seenAs"] = m["address"]
				}
			}
		}
	}
	if quiet := envMs("ALLIGATOR_WS_QUIET_MS"); quiet > 0 {
		time.Sleep(time.Duration(quiet) * time.Millisecond)
		_, qerr := alligator.InvokeName(ctx, conn, "echo", []any{"q"})
		out["quietEcho"] = qerr == nil
	}
	if punch {
		t1 := time.Now()
		d, perr := alligator.HolePunch(ctx, n, conn)
		out["punchMs"] = time.Since(t1).Milliseconds()
		out["direct"] = perr == nil
		if perr == nil {
			_, e := alligator.InvokeName(ctx, d, "echo", []any{"y"})
			out["directEcho"] = e == nil
		} else {
			out["punchError"] = perr.Error()
			_, e := alligator.InvokeName(ctx, conn, "echo", []any{"z"}) // the relay still works
			out["relayEcho"] = e == nil
		}
	}
	t2 := time.Now()
	alligator.CloseRPCGracefully(conn, 2*time.Second)
	out["closeMs"] = time.Since(t2).Milliseconds()
	emit(out)
	if err != nil {
		return 1
	}
	return 0
}

// envMs reads a number of milliseconds from the environment (WebSocket checks, WS.6).
func envMs(name string) int {
	n, _ := strconv.Atoi(os.Getenv(name))
	return n
}
