// invitetest is the Go driver for the acceptance of invitations behind NATs (PLANUNG 68 step
// 4c.9):
//
//	invitetest run <node.json>
//
// It runs the node with two methods, chat.send (ID 8, gives its argument back) and chat.secret
// (ID 9), and prints {"peer": …}. The inviting node only serves; the invitations are created
// over its local transport. The invited one gets one command per line on stdin and answers each
// with one JSON line; the end of stdin stops the node:
//
//	accept <text>          redeems the invitation and calls chat.send at once:
//	                       {"ok", "acceptMs", "ms", "via", "peer", "ref"}; ms runs from
//	                       reading the text to the answer of the first call
//	direct <peer>          waits (at most 20 s) for a direct connection and calls chat.send:
//	                       {"ok", "ms", "via"}; ms runs since the last accept
//	call <peer> <method> [bytes]
//	                       {"ok", "ms", "via"}; with so many bytes as argument; if a new
//	                       connection is needed, over the addresses of the last accept
//
// A failed call is {"ok": false, "code", "message", "ms"}. The text of an invitation is a
// secret and never printed. Same driver in TS (js/src/bin/invitetest.ts) and Rust
// (rust/src/bin/invitetest.rs), environment in interop/nat-invite.ts.
package main

import (
	"bufio"
	"context"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"os"
	"strconv"
	"strings"
	"time"

	alligator "alligator.is/go"
)

func emit(v any) {
	b, _ := json.Marshal(v)
	fmt.Println(string(b))
}

// since is the time since t in ms with one decimal.
func since(t time.Time) float64 {
	return math.Round(float64(time.Since(t).Microseconds())/100) / 10
}

func via(n *alligator.RunningNode, peer alligator.PeerID) string {
	for _, c := range alligator.NodeConns(n, peer) {
		if !alligator.RelayedConn(c) {
			return "direct"
		}
	}
	return "relay"
}

// send calls chat.send at the peer over the preferred connection.
func send(ctx context.Context, n *alligator.RunningNode, peer alligator.PeerID) error {
	v, err := alligator.NodeCall(ctx, n, peer, "chat.send", []any{"hello"}, alligator.ConnectOptions{})
	if err == nil && v != "hello" {
		err = errors.New("wrong answer")
	}
	return err
}

func failed(err error, ms float64) map[string]any {
	var ce *alligator.CallError
	if errors.As(err, &ce) {
		return map[string]any{"ok": false, "code": ce.Code, "message": ce.Message, "ms": ms}
	}
	return map[string]any{"ok": false, "message": err.Error(), "ms": ms}
}

var (
	accepted time.Time
	// addresses of the last accept, for a new connection
	addrs [][]byte
)

func command(ctx context.Context, n *alligator.RunningNode, line string) map[string]any {
	f := append(strings.Split(line, " "), "", "", "")
	t0 := time.Now()
	if f[0] == "accept" {
		accepted = t0
		inv, err := alligator.ParseInvite(f[1])
		if err != nil {
			return failed(err, since(t0))
		}
		addrs = inv.Addrs
		var a alligator.InviteAccepted
		if inv.Flags&alligator.InviteDevice != 0 {
			a, err = alligator.AcceptDevice(ctx, n, f[1])
		} else {
			a, err = alligator.AcceptInvite(ctx, n, f[1], nil)
		}
		if err != nil {
			return failed(err, since(t0))
		}
		acceptMs := since(t0)
		if err := send(ctx, n, a.Peer); err != nil {
			return failed(err, since(t0))
		}
		return map[string]any{"ok": true, "acceptMs": acceptMs, "ms": since(t0), "via": via(n, a.Peer),
			"peer": alligator.PeerIDText(a.Peer), "ref": hex.EncodeToString(a.Ref)}
	}
	peer, err := alligator.ParsePeerIDText(f[1])
	if err != nil {
		return failed(err, since(t0))
	}
	switch f[0] {
	case "direct":
		for via(n, peer) != "direct" {
			if time.Since(t0) > 20*time.Second {
				return map[string]any{"ok": false, "message": "no direct connection", "ms": since(accepted)}
			}
			time.Sleep(2 * time.Millisecond)
		}
		if err := send(ctx, n, peer); err != nil {
			return failed(err, since(accepted))
		}
		return map[string]any{"ok": true, "ms": since(accepted), "via": via(n, peer)}
	case "call":
		arg := any("x")
		if size, err := strconv.Atoi(f[3]); err == nil {
			arg = make([]byte, size)
		}
		if _, err := alligator.NodeCall(ctx, n, peer, f[2], []any{arg}, alligator.ConnectOptions{Addrs: addrs}); err != nil {
			return failed(err, since(t0))
		}
		return map[string]any{"ok": true, "ms": since(t0), "via": via(n, peer)}
	}
	return map[string]any{"ok": false, "message": "unknown command"}
}

func main() {
	if len(os.Args) != 3 || os.Args[1] != "run" {
		fmt.Fprintln(os.Stderr, "usage: invitetest run <node.json>")
		os.Exit(2)
	}
	if err := alligator.MainlineTestOnly(os.Args[2]); err != nil {
		fmt.Fprintln(os.Stderr, "invitetest:", err)
		os.Exit(2)
	}
	n, err := alligator.RunNode(os.Args[2], alligator.RunOptions{Methods: []alligator.ServiceMethod{
		{Name: "chat.send", ID: 8, Handler: func(_ context.Context, r alligator.Request) (any, error) { return r.Args[0], nil }},
		{Name: "chat.secret", ID: 9, Handler: func(context.Context, alligator.Request) (any, error) { return nil, nil }},
	}})
	if err != nil {
		fmt.Fprintln(os.Stderr, "invitetest:", err)
		os.Exit(2)
	}
	emit(map[string]any{"peer": n.Peer})
	in := bufio.NewScanner(os.Stdin)
	for in.Scan() {
		if line := strings.TrimSpace(in.Text()); line != "" {
			emit(command(context.Background(), n, line))
		}
	}
	alligator.CloseNode(n)
}
