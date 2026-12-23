// alligator-node is the Go engine of `alligator run --engine go` (PLANUNG 10.7), the
// counterpart of js/src/bin/node.ts:
//
//	alligator-node [node.json]
//
// runs a node from its configuration (default node.json) with the admin API. The first line
// on stdout is JSON for the caller: {"peer", "addresses", "webSockets", "local", "discovery", "methods"},
// with "newKey": true if the seed file was missing and has just been created;
// errors in handlers go to stderr as "handler <method>: <text>". SIGINT/SIGTERM close
// connections and listeners and exit with 0; start errors exit with 2.
//
// There are no modules in Go: own methods mean an own program that calls alligator.RunNode.
package main

import (
	"bytes"
	"encoding/json"
	"fmt"
	"os"
	"os/signal"
	"path/filepath"
	"syscall"

	alligator "alligator.is/go"
)

func fail(text string) {
	fmt.Fprintln(os.Stderr, text)
	os.Exit(2)
}

func main() {
	config := ""
	for _, a := range os.Args[1:] {
		switch {
		case a == "--module":
			fail("--module: no modules in Go; own methods need an own program with alligator.RunNode")
		case config == "":
			config = a
		default:
			fail("unexpected argument: " + a)
		}
	}
	if config == "" {
		config = "node.json"
	}
	path, err := filepath.Abs(config)
	if err != nil {
		fail(err.Error())
	}
	n, err := alligator.RunNode(path, alligator.RunOptions{
		OnHandlerError: func(method string, err error) {
			fmt.Fprintf(os.Stderr, "handler %s: %v\n", method, err)
		},
	})
	if err != nil {
		fail(err.Error())
	}
	var local any
	if n.Local != "" {
		local = n.Local
	}
	var line bytes.Buffer
	enc := json.NewEncoder(&line) // one line with "\n", without HTML escaping (as JSON.stringify)
	enc.SetEscapeHTML(false)
	err = enc.Encode(struct {
		Peer       string   `json:"peer"`
		Addresses  []string `json:"addresses"`
		WebSockets []string `json:"webSockets"`
		Local      any      `json:"local"`
		Discovery  []string `json:"discovery"`
		Methods    int      `json:"methods"`
		NewKey     bool     `json:"newKey,omitempty"`
	}{n.Peer, n.Addresses, n.WebSockets, local, n.Discovery, 0, n.NewKey})
	if err != nil {
		fail(err.Error())
	}
	os.Stdout.Write(line.Bytes())
	stop := make(chan os.Signal, 1)
	signal.Notify(stop, os.Interrupt, syscall.SIGTERM)
	<-stop
	alligator.CloseNode(n)
	os.Exit(0)
}
