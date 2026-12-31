// loadtest is the Go driver for interop/load.ts (PLANUNG HL.2): how much two nodes manage.
//
//	loadtest serve <node.json>
//	    runs the node with echo (8, returns its argument), data (9, a source of <count> items
//	    of <size> bytes), wait (10, answers after <ms>) and who (11, the own peer ID), prints
//	    {"peer", "addresses", "quic"}; the end of stdin stops it
//	loadtest run <node.json> <peer> <multiaddr> <what> <seconds>
//	    runs the node, measures against the peer and prints one JSON line; what:
//	    one    echo with 16 bytes, one call after the other
//	    many   the same, 64 calls at once
//	    data   items of 60 KiB from data
//	    steady 200 calls per second, whether or not the earlier ones are answered
//	    dial   connect, first answer and close, one after the other
//	    again  the same, but only until the answer: how long one waits for a peer one knows
//	    first  once until the answer, as a node the peer has never seen; <seconds> does not count
//	    The answer is {"perSecond", "p50", "p99"} with the times in ms, for data {"mbPerSecond"}.
//	loadtest nodes <dir>
//	    runs the node of each <dir>/<n>/node.json, prints {"peers"}; then see nodes.go
//	loadtest cert <cert.pem> <key.pem>
//	    writes a certificate for localhost, signed by itself
//	loadtest http-serve <cert.pem> <key.pem>
//	loadtest http-run <cert.pem> <port> <1|2> <what> <seconds>
//	    the same over HTTPS for comparison, see js/src/bin/loadtest.ts and http.go
package main

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"iter"
	"os"
	"slices"
	"strconv"
	"sync"
	"sync/atomic"
	"time"

	alligator "alligator.is/go"
)

const (
	block  = 61_440 // an item has to fit into one message (at most 65 519 bytes, SPEC 5)
	atOnce = 64
	// after its start a node still prepares things in the background; first is about one that runs
	settled = 200 * time.Millisecond
)

func main() {
	a := os.Args[1:]
	var err error
	switch {
	case len(a) == 2 && a[0] == "serve":
		err = serve(a[1])
	case len(a) == 2 && a[0] == "nodes":
		err = serveNodes(a[1])
	case len(a) == 6 && a[0] == "run":
		err = run(a[1], a[2], a[3], a[4], seconds(a[5]))
	case len(a) == 3 && a[0] == "cert":
		err = writeCert(a[1], a[2])
	case len(a) == 3 && a[0] == "http-serve":
		err = httpServe(a[1], a[2])
	case len(a) == 6 && a[0] == "http-run":
		err = httpRun(a[1], a[2], a[3], a[4], seconds(a[5]))
	default:
		fmt.Fprintln(os.Stderr, "usage: loadtest serve <node.json> | run <node.json> <peer> <multiaddr> one|many|data|steady|dial|again|first <seconds> | nodes <dir> | cert <cert> <key> | http-serve <cert> <key> | http-run <cert> <port> 1|2 <what> <seconds>")
		os.Exit(2)
	}
	if err != nil {
		fmt.Fprintln(os.Stderr, "loadtest:", err)
		os.Exit(1)
	}
}

func emit(v any) {
	b, _ := json.Marshal(v)
	fmt.Println(string(b))
}

func seconds(s string) time.Duration {
	f, _ := strconv.ParseFloat(s, 64)
	return time.Duration(f * float64(time.Second))
}

// small are the 16 bytes that echo returns.
func small() []byte { return slices.Repeat([]byte{7}, 16) }

// measure calls call again and again on so many tracks at once for this time and reports how long
// each took.
func measure(d time.Duration, tracks int, call func() error) error {
	var mu sync.Mutex
	var all []time.Duration
	var failed error
	start := clock()
	var wg sync.WaitGroup
	for range tracks {
		wg.Go(func() {
			var times []time.Duration
			var err error
			for from := clock(); from-start < d && err == nil; {
				err = call()
				now := clock()
				times = append(times, now-from)
				from = now
			}
			mu.Lock()
			defer mu.Unlock()
			all = append(all, times...)
			if err != nil {
				failed = err
			}
		})
	}
	wg.Wait()
	took := clock() - start
	if failed != nil {
		return failed
	}
	report(all, took)
	return nil
}

// report prints how many calls there were per second and how long half and 99 of 100 took at most.
func report(all []time.Duration, took time.Duration) {
	slices.Sort(all)
	at := func(part float64) float64 { return float64(all[int(float64(len(all))*part)]) / 1e6 }
	emit(map[string]any{"perSecond": float64(len(all)) / took.Seconds(), "p50": at(0.5), "p99": at(0.99)})
}

// measureSteady starts a call every 5 ms for this time and reports how long each took.
func measureSteady(d time.Duration, call func() error) error {
	var mu sync.Mutex
	var all []time.Duration
	var failed error
	var wg sync.WaitGroup
	next := time.NewTicker(5 * time.Millisecond)
	defer next.Stop()
	start := clock()
	for clock()-start < d {
		<-next.C
		wg.Go(func() {
			from := clock()
			err := call()
			mu.Lock()
			defer mu.Unlock()
			all = append(all, clock()-from)
			if err != nil {
				failed = err
			}
		})
	}
	wg.Wait()
	if failed != nil {
		return failed
	}
	report(all, clock()-start)
	return nil
}

// measureData reads one stream until the time is over; sizes yields the size of each piece.
func measureData(d time.Duration, sizes iter.Seq2[int, error]) error {
	sum := 0
	var start time.Time
	for n, err := range sizes {
		if err != nil {
			return err
		}
		if start.IsZero() {
			start = time.Now() // the first piece only starts the clock
			continue
		}
		sum += n
		if time.Since(start) >= d {
			break
		}
	}
	emit(map[string]any{"mbPerSecond": float64(sum) / 1e6 / time.Since(start).Seconds()})
	return nil
}

func number(v any) int {
	n, _ := v.(uint64)
	return int(n)
}

func serve(path string) error {
	n, err := alligator.RunNode(path, alligator.RunOptions{Methods: loadMethods(new(atomic.Value))})
	if err != nil {
		return err
	}
	emit(map[string]any{"peer": n.Peer, "addresses": n.Addresses, "quic": n.QUIC})
	io.Copy(io.Discard, os.Stdin)
	alligator.CloseNode(n)
	return nil
}

// dialRetry dials until it works, at most 10 s: behind a relay the peer needs a moment for its
// reservation.
func dialRetry(ctx context.Context, n *alligator.RunningNode, peer alligator.PeerID, ma []byte) (*alligator.RPCConn, error) {
	for i := 0; ; i++ {
		c, err := alligator.NodeDial(ctx, n, peer, [][]byte{ma})
		if err == nil || i == 50 {
			return c, err
		}
		time.Sleep(200 * time.Millisecond)
	}
}

func run(path, peerText, maText, what string, d time.Duration) error {
	ctx := context.Background()
	peer, err := alligator.ParsePeerIDText(peerText)
	if err != nil {
		return err
	}
	ma, err := alligator.ParseMultiaddr(maText)
	if err != nil {
		return err
	}
	n, err := alligator.RunNode(path, alligator.RunOptions{})
	if err != nil {
		return err
	}
	defer alligator.CloseNode(n)
	if what == "first" {
		time.Sleep(settled)
	}
	begin := clock()
	c, err := dialRetry(ctx, n, peer, ma)
	if err != nil {
		return err
	}
	arg := []any{small()}
	echo := func() error {
		_, err := alligator.InvokeName(ctx, c, "echo", arg)
		return err
	}
	if err := echo(); err != nil { // the peer fetches the token, both sides know the methods
		return err
	}
	first := clock() - begin
	switch what {
	case "first":
		report([]time.Duration{first}, first)
		return nil
	case "one":
		return measure(d, 1, echo)
	case "many":
		return measure(d, atOnce, echo)
	case "steady":
		return measureSteady(d, echo)
	case "data":
		s, err := alligator.Source(ctx, c, "data", uint64(block), uint64(1_000_000))
		if err != nil {
			return err
		}
		return measureData(d, func(yield func(int, error) bool) {
			for v, err := range alligator.Items(ctx, s) {
				b, _ := v.([]byte)
				if !yield(len(b), err) {
					return
				}
			}
		})
	case "dial":
		alligator.CloseRPCGracefully(c, 2*time.Second)
		return measure(d, 1, func() error {
			c, err := alligator.NodeDial(ctx, n, peer, [][]byte{ma})
			if err != nil {
				return err
			}
			_, err = alligator.InvokeName(ctx, c, "echo", arg)
			alligator.CloseRPCGracefully(c, 2*time.Second)
			return err
		})
	case "again":
		alligator.CloseRPCGracefully(c, 2*time.Second)
		var all []time.Duration
		start := clock()
		for from := start; from-start < d; from = clock() {
			c, err := alligator.NodeDial(ctx, n, peer, [][]byte{ma})
			if err != nil {
				return err
			}
			if _, err = alligator.InvokeName(ctx, c, "echo", arg); err != nil {
				return err
			}
			all = append(all, clock()-from)
			alligator.CloseRPCGracefully(c, 2*time.Second)
		}
		report(all, clock()-start)
		return nil
	}
	return fmt.Errorf("unknown measurement %s", what)
}
