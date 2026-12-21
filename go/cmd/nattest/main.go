// nattest is the Go driver for the NAT test environment (PLANUNG 67 step 4b.6, D3).
//
//	nattest run <node.json> [connect <peer> <multiaddr>]... [dial <peer> <multiaddr> [punch]]
//
// It runs the node and prints {"peer": …}; connects to helpers, dials the target (also over
// a relay address), calls echo, tries hole punching and prints one JSON line. The node
// folders come from the Rust driver (nattest init).
package main

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"os"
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
	n, err := alligator.RunNode(args[0], alligator.RunOptions{Methods: []alligator.ServiceMethod{
		{Name: "echo", ID: 8, Handler: func(_ context.Context, r alligator.Request) (any, error) { return r.Args[0], nil }},
	}})
	if err != nil {
		fmt.Fprintln(os.Stderr, "nattest:", err)
		return 2
	}
	emit(map[string]any{"peer": n.Peer})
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
	for range 150 { // until the target's reservation holds
		c, err := alligator.NodeDial(ctx, n, peer, [][]byte{ma})
		if err == nil {
			conn = c
			break
		}
		time.Sleep(200 * time.Millisecond)
	}
	if conn == nil {
		emit(map[string]any{"connected": false})
		return 1
	}
	out := map[string]any{"connected": true, "connectMs": time.Since(t0).Milliseconds(),
		"relayed": conn.SC.Conn.RemoteAddr().Network() == "relay"}
	_, err := alligator.InvokeName(ctx, conn, "echo", []any{"x"})
	out["echo"] = err == nil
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
	emit(out)
	if err != nil {
		return 1
	}
	return 0
}
