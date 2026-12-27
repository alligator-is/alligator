// Starts the node: my-service <path of node.json>. What it offers is in methods.go.
package main

import (
	"context"
	"fmt"
	"os"
	"os/signal"
	"syscall"

	alligator "alligator.is/go"
)

func main() {
	path := "node/node.json"
	if len(os.Args) > 1 {
		path = os.Args[1]
	}
	node, err := alligator.RunNode(path, alligator.RunOptions{
		Methods: methods(),
		OnHandlerError: func(method string, err error) {
			fmt.Fprintf(os.Stderr, "%s: %v\n", method, err)
		},
		OnTokenEnds: func(t alligator.TokenEnd) { fmt.Fprintln(os.Stderr, t) },
	})
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
	if node.NewKey {
		fmt.Println("New key created, this node has a new peer ID.")
	}
	if node.SeedReadable {
		fmt.Fprintln(os.Stderr, "Other users can read the key file and pass for this node: chmod 600")
	}
	// Ctrl+C, and SIGTERM from Docker, systemd and Kubernetes
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	fmt.Printf("Node %s is running. Stop it with Ctrl+C.\n", node.Peer)
	for _, a := range node.Addresses {
		fmt.Println("Listening on", a)
	}
	for _, a := range node.QUIC {
		fmt.Println("Listening on", a, "(QUIC)")
	}

	<-ctx.Done()
	stop()                    // a second Ctrl+C ends at once
	alligator.CloseNode(node) // waits for running calls, at most limits.closeWaitS
}
