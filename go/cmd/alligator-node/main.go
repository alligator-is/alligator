// alligator-node is the Go engine of `alligator run node.json --engine go` (PLANUNG 10.7), the
// counterpart of js/src/bin/node.ts:
//
//	alligator-node [node.json]
//
// runs a node from its configuration (default node.json) with the admin API. The first line
// on stdout is JSON for the caller: {"peer", "addresses", "webSockets", "quic", "local", "discovery",
// "methods"}, with "newKey": true if the seed file was missing and has just been created, with
// "seedReadable": true if other users may read it, and with the own DHT (SPEC 2.3) "dhtPort", its
// UDP port, and "dhtPortTaken", the one it should have had, if that was not available; "pkarrError"
// if a pkarr relay did not take its entry. SIGINT/SIGTERM close connections and listeners and exit
// with 0; start errors exit with 2.
//
// It has no own methods: those need an own program that calls alligator.RunNode.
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
	config := "node.json"
	if len(os.Args) > 1 {
		config = os.Args[1]
	}
	if len(os.Args) > 2 {
		fail("unexpected argument: " + os.Args[2])
	}
	path, err := filepath.Abs(config)
	if err != nil {
		fail(err.Error())
	}
	n, err := alligator.RunNode(path, alligator.RunOptions{})
	if err != nil {
		fail(err.Error())
	}
	var local any
	if n.Local != "" {
		local = n.Local
	}
	pkarr := ""
	if n.PkarrError != nil {
		pkarr = n.PkarrError.Error()
	}
	var line bytes.Buffer
	enc := json.NewEncoder(&line) // one line with "\n", without HTML escaping (as JSON.stringify)
	enc.SetEscapeHTML(false)
	err = enc.Encode(struct {
		Peer       string   `json:"peer"`
		Addresses  []string `json:"addresses"`
		WebSockets []string `json:"webSockets"`
		QUIC       []string `json:"quic"`
		Local      any      `json:"local"`
		Discovery  []string `json:"discovery"`
		Methods    int      `json:"methods"`
		NewKey     bool     `json:"newKey,omitempty"`
		SeedOpen   bool     `json:"seedReadable,omitempty"`
		DHTPort    int      `json:"dhtPort,omitempty"`
		DHTTaken   int      `json:"dhtPortTaken,omitempty"`
		PkarrError string   `json:"pkarrError,omitempty"`
	}{n.Peer, n.Addresses, n.WebSockets, n.QUIC, local, n.Discovery, 0, n.NewKey, n.SeedReadable, n.DHTPort, n.DHTPortTaken, pkarr})
	if err != nil {
		fail(err.Error())
	}
	os.Stdout.Write(line.Bytes())
	stop := make(chan os.Signal, 1)
	signal.Notify(stop, os.Interrupt, syscall.SIGTERM)
	<-stop
	signal.Stop(stop) // a second one ends at once
	alligator.CloseNode(n)
	os.Exit(0)
}
