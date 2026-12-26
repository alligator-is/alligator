// nattest is the Go driver for the NAT test environment (PLANUNG 67 step 4b.6, D3).
//
//	nattest run <node.json> [connect <peer> <multiaddr>]... [reach] [dial <peer> <multiaddr> [punch] [measure] | forward <peer> <multiaddr> <name> | find <peer> | watch]
//
// It runs the node and prints {"peer": …}; connects to helpers, waits with reach until the
// reachability is known (12.2) and prints {"reach": …}, dials the target (also over a relay
// address), calls echo, tries hole punching and prints one JSON line. With measure it prints
// {"phase": "ready"} before dialing and {"phase": "relay"} before hole punching and each time
// waits for a line on stdin, so the environment can read its byte counters (step 4b.7). The
// node folders come from the Rust driver (nattest init).
//
// Connection manager (step 4f.8): watch prints every state of a peer (12.1) and takes
// commands from stdin, find <peer> is watch with a first command; see watch.go.
//
// WebSocket (PLANUNG WS.6): the first line also names the URLs of the WebSocket listeners;
// ALLIGATOR_WS_IDLE_MS shortens ping and dead time of the listeners; after the echo the dial
// calls admin.status, with ALLIGATOR_WS_QUIET_MS stays quiet that long and calls echo again,
// then closes gently and reports how long that took (closeMs). seenAs is the own address in
// the target's admin.peers (behind a proxy from Forwarded, WS.7); ALLIGATOR_DIAL_TRIES limits
// the dial attempts (default 150, 200 ms apart).
//
// QUIC (SPEC 3.2): the first line names the addresses for TCP and QUIC, too; <multiaddr> may be several
// with commas between them, which race; the dial reports what won as transport, and what hole punching
// has brought as directTransport.
//
// Port forwarding (SPEC 12.6): see forward.go.
package main

import (
	"bufio"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"slices"
	"strconv"
	"strings"
	"time"

	alligator "alligator.is/go"
)

func main() {
	args := os.Args[1:]
	if len(args) < 2 || args[0] != "run" {
		fmt.Fprintln(os.Stderr, "usage: nattest run <node.json> [connect <peer> <ma>]… [reach] [dial <peer> <ma> [punch] [measure] | forward <peer> <ma> <name> | find <peer> | watch]")
		os.Exit(2)
	}
	os.Exit(run(args[1:]))
}

func emit(v any) {
	b, _ := json.Marshal(v)
	fmt.Println(string(b))
}

// target reads <peer> <multiaddr>[,<multiaddr>]…
func target(args []string, i int) (alligator.PeerID, [][]byte) {
	p, err := alligator.ParsePeerIDText(args[i])
	if err != nil {
		panic(err)
	}
	var addrs [][]byte
	for s := range strings.SplitSeq(args[i+1], ",") {
		ma, err := alligator.ParseMultiaddr(s)
		if err != nil {
			panic(err)
		}
		addrs = append(addrs, ma)
	}
	return p, addrs
}

func run(args []string) int {
	idle := time.Duration(envMs("ALLIGATOR_WS_IDLE_MS")) * time.Millisecond
	opts := alligator.RunOptions{Methods: []alligator.ServiceMethod{
		{Name: "echo", ID: 8, Handler: func(_ context.Context, r alligator.Request) (any, error) { return r.Args[0], nil }},
	}, WSTimers: alligator.WSTimers{Idle: idle, Dead: idle}}
	watching := slices.Contains(args, "watch") || slices.Contains(args, "find")
	if watching {
		opts.OnPeer, opts.OnNetChange = printState, printNetChange
	}
	var commands []string
	if err := alligator.MainlineTestOnly(args[0]); err != nil {
		fmt.Fprintln(os.Stderr, "nattest:", err)
		return 2
	}
	n, err := alligator.RunNode(args[0], opts)
	if err != nil {
		fmt.Fprintln(os.Stderr, "nattest:", err)
		return 2
	}
	emit(map[string]any{"peer": n.Peer, "addresses": n.Addresses, "webSockets": n.WebSockets, "quic": n.QUIC})
	ctx := context.Background()
	dialed, code := false, 0
	for i := 1; i < len(args); {
		switch args[i] {
		case "connect":
			peer, ma := target(args, i+1)
			var err error
			for range 100 {
				var c *alligator.RPCConn
				if c, err = alligator.NodeDial(ctx, n, peer, ma); err == nil {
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
		case "forward":
			peer, ma := target(args, i+1)
			forward(ctx, n, peer, ma, args[i+3])
			i += 4
		case "find":
			commands = append(commands, "find "+args[i+1])
			i += 2
		case "watch":
			i++
		default:
			fmt.Fprintln(os.Stderr, "nattest: unknown", args[i])
			return 2
		}
	}
	if dialed {
		alligator.CloseNode(n)
		return code
	}
	if watching {
		watch(ctx, n, commands)
		alligator.CloseNode(n)
		return 0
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

func dial(ctx context.Context, n *alligator.RunningNode, peer alligator.PeerID, ma [][]byte, punch, measure bool) int {
	in := bufio.NewReader(os.Stdin)
	if measure {
		pause(in, "ready")
	}
	t0 := time.Now()
	var conn *alligator.RPCConn
	last := ""
	tries := 150
	if t := envMs("ALLIGATOR_DIAL_TRIES"); t > 0 {
		tries = t
	}
	for range tries { // until the target's reservation holds
		c, err := alligator.NodeDial(ctx, n, peer, ma)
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
		"transport": alligator.TransportOf(conn), "relayed": conn.SC.Conn.RemoteAddr().Network() == "relay", "addr": conn.SC.Conn.RemoteAddr().String()}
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
			out["directTransport"] = alligator.TransportOf(d)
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
