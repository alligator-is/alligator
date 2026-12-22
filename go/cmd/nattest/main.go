// nattest is the Go driver for the NAT test environment (PLANUNG 67 step 4b.6, D3).
//
//	nattest run <node.json> [connect <peer> <multiaddr>]... [reach] [dial <peer> <multiaddr> [punch] [measure]]
//
// It runs the node and prints {"peer": …}; connects to helpers, waits with reach until the
// reachability is known (13.2) and prints {"reach": …}, dials the target (also over a relay
// address), calls echo, tries hole punching and prints one JSON line. With measure it prints
// {"phase": "ready"} before dialing and {"phase": "relay"} before hole punching and each time
// waits for a line on stdin, so the environment can read its byte counters (step 4b.7). The
// node folders come from the Rust driver (nattest init).
package main

import (
	"bufio"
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
		fmt.Fprintln(os.Stderr, "usage: nattest run <node.json> [connect <peer> <ma>]… [reach] [dial <peer> <ma> [punch] [measure]]")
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
			var err error
			for range 100 {
				var c *alligator.RPCConn
				if c, err = alligator.NodeDial(ctx, n, peer, [][]byte{ma}); err == nil {
					// use it at once: a closed responder fetches our token only after our
					// first message (B7) and drops a silent connection after 10 s (8.10)
					_, err = alligator.RemoteManifest(ctx, c)
					break
				}
				time.Sleep(200 * time.Millisecond)
			}
			if err != nil {
				fmt.Fprintln(os.Stderr, "nattest: connect", args[i+2]+":", err)
			}
			i += 3
		case "reach":
			// until the first check is done (E1: every 30 s), at most 90 s
			state := n.Admin.Reach()
			for t0 := time.Now(); (state == "" || state == alligator.ReachUnknown) && time.Since(t0) < 90*time.Second; state = n.Admin.Reach() {
				time.Sleep(500 * time.Millisecond)
			}
			emit(map[string]any{"reach": state})
			i++
		case "dial":
			peer, ma := target(args, i+1)
			i += 3
			punch := i < len(args) && args[i] == "punch"
			if punch {
				i++
			}
			measure := i < len(args) && args[i] == "measure"
			if measure {
				i++
			}
			code, dialed = dial(ctx, n, peer, ma, punch, measure), true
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

// pause prints the phase and waits for a line on stdin (measure, step 4b.7).
func pause(in *bufio.Reader, phase string) {
	emit(map[string]any{"phase": phase})
	in.ReadString('\n')
}

func dial(ctx context.Context, n *alligator.RunningNode, peer alligator.PeerID, ma []byte, punch, measure bool) int {
	in := bufio.NewReader(os.Stdin)
	if measure {
		pause(in, "ready")
	}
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
		"relayed": conn.SC.Conn.RemoteAddr().Network() == "relay", "addr": conn.SC.Conn.RemoteAddr().String()}
	_, err := alligator.InvokeName(ctx, conn, "echo", []any{"x"})
	out["echo"] = err == nil
	if punch {
		if measure {
			pause(in, "relay")
		}
		t1 := time.Now()
		d, perr := alligator.HolePunch(ctx, n, conn)
		out["punchMs"] = time.Since(t1).Milliseconds()
		out["direct"] = perr == nil
		if perr == nil {
			_, e := alligator.InvokeName(ctx, d, "echo", []any{"y"})
			out["directEcho"] = e == nil
			out["directAddr"] = d.SC.Conn.RemoteAddr().String()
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
