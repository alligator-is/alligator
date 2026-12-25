package main

import (
	"context"
	"errors"
	"fmt"
	"net"
	"strings"
	"time"

	alligator "alligator.is/go"
)

// forward <peer> <multiaddr> <name> (SPEC 12.6) dials and passes every connection to an own TCP
// port on to the target name of the peer: {"forward": "127.0.0.1:…"}, then one line for each
// connection when it ends, {"end": "ok"} or the error. The end of stdin stops the node.
func forward(ctx context.Context, n *alligator.RunningNode, peer alligator.PeerID, ma []byte, name string) {
	conn, err := alligator.NodeDial(ctx, n, peer, [][]byte{ma})
	for i := 0; err != nil && i < 150; i++ {
		time.Sleep(200 * time.Millisecond)
		conn, err = alligator.NodeDial(ctx, n, peer, [][]byte{ma})
	}
	var ln net.Listener
	if err == nil {
		ln, err = net.Listen("tcp", "127.0.0.1:0")
	}
	if err != nil {
		emit(map[string]any{"error": err.Error()})
		return
	}
	go func() {
		for {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			go func() {
				emit(map[string]any{"end": said(alligator.ForwardTo(ctx, conn, name, c))})
			}()
		}
	}()
	emit(map[string]any{"forward": ln.Addr().String()})
}

func said(err error) string {
	var ce *alligator.CallError
	if errors.As(err, &ce) {
		return strings.TrimSpace(fmt.Sprint(ce.Code, " ", ce.Message))
	}
	if err != nil {
		return err.Error()
	}
	return "ok"
}
