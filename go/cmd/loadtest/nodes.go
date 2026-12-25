package main

import (
	"bufio"
	"context"
	"errors"
	"fmt"
	"iter"
	"math"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	alligator "alligator.is/go"
)

// loadMethods is what the nodes of the measurements offer; peer holds the own peer ID.
func loadMethods(peer *atomic.Value) []alligator.ServiceMethod {
	return []alligator.ServiceMethod{
		{Name: "echo", ID: 8, Handler: func(_ context.Context, r alligator.Request) (any, error) { return r.Args[0], nil }},
		{Name: "data", ID: 9, Kind: alligator.KindOutput, Stream: func(_ context.Context, r alligator.Request, _ iter.Seq2[any, error], out func(any) error) (any, error) {
			b := make([]byte, number(r.Args[0]))
			for range number(r.Args[1]) {
				if err := out(b); err != nil {
					return nil, err
				}
			}
			return nil, nil
		}},
		{Name: "wait", ID: 10, Handler: func(ctx context.Context, r alligator.Request) (any, error) {
			select {
			case <-time.After(time.Duration(number(r.Args[0])) * time.Millisecond):
			case <-ctx.Done():
			}
			return nil, nil
		}},
		{Name: "who", ID: 11, Handler: func(context.Context, alligator.Request) (any, error) { return peer.Load(), nil }},
	}
}

// serveNodes runs many nodes in one process, for interop/load-nodes.ts (PLANUNG HL.3): the commands
// on stdin are described in js/src/bin/loadtest-nodes.ts.
func serveNodes(dir string) error {
	var paths []string
	for {
		p := filepath.Join(dir, strconv.Itoa(len(paths)), "node.json")
		if _, err := os.Stat(p); err != nil {
			break
		}
		paths = append(paths, p)
	}
	nodes, failed := make([]*alligator.RunningNode, len(paths)), make([]error, len(paths))
	var wg sync.WaitGroup
	for i, path := range paths {
		wg.Go(func() {
			peer := new(atomic.Value)
			nodes[i], failed[i] = alligator.RunNode(path, alligator.RunOptions{Methods: loadMethods(peer), DialLoopback: true})
			if failed[i] == nil {
				peer.Store(nodes[i].Peer)
			}
		})
	}
	wg.Wait()
	if err := errors.Join(failed...); err != nil {
		return err
	}
	var peers []string
	for _, n := range nodes {
		peers = append(peers, n.Peer)
	}
	var mu sync.Mutex
	print := func(v any) {
		mu.Lock()
		defer mu.Unlock()
		emit(v)
	}
	print(map[string]any{"peers": peers})
	in := bufio.NewScanner(os.Stdin)
	in.Buffer(nil, 1<<20)
	for in.Scan() {
		a := strings.Split(in.Text(), " ")
		go func() {
			switch {
			case a[0] == "find" && len(a) == 3:
				i, _ := strconv.Atoi(a[1])
				print(find(nodes[i], i, strings.Split(a[2], ",")))
			case a[0] == "spread" && len(a) == 5:
				i, _ := strconv.Atoi(a[1])
				calls, _ := strconv.Atoi(a[2])
				print(spread(nodes[i], i, calls, a[3], strings.Split(a[4], ",")))
			default:
				ready, least := 0, math.MaxInt
				for _, n := range nodes {
					s, _ := alligator.NodeDHTStatus(n)
					if s.State == alligator.DHTReady {
						ready++
					}
					least = min(least, s.Contacts)
				}
				print(map[string]any{"cmd": a[0], "ready": ready, "least": least})
			}
		}()
	}
	for _, n := range nodes {
		wg.Go(func() { alligator.CloseNode(n) })
	}
	wg.Wait()
	return nil
}

func find(n *alligator.RunningNode, i int, peers []string) any {
	ms, failed := []float64{}, []string{}
	for _, p := range peers {
		id, err := alligator.ParsePeerIDText(p)
		from := clock()
		if err == nil {
			var who any
			if who, err = alligator.NodeCall(context.Background(), n, id, "who", nil, alligator.ConnectOptions{}); err == nil && who != p {
				err = errors.New("another peer")
			}
		}
		if err != nil {
			failed = append(failed, err.Error())
			continue
		}
		ms = append(ms, float64(clock()-from)/1e6)
	}
	return map[string]any{"cmd": "find", "i": i, "found": len(ms), "ms": ms, "errors": failed}
}

func spread(n *alligator.RunningNode, i, calls int, mode string, peers []string) any {
	o := alligator.BalancerOptions{Only: true, Dial: func(ctx context.Context, peer alligator.PeerID) (*alligator.RPCConn, error) {
		return alligator.NodeConnect(ctx, n, peer, alligator.ConnectOptions{})
	}}
	for _, p := range peers {
		id, err := alligator.ParsePeerIDText(p)
		if err != nil {
			return map[string]any{"error": err.Error()}
		}
		o.Providers = append(o.Providers, id)
	}
	b := alligator.NewBalancer(o)
	defer alligator.CloseBalancer(b)
	var mu sync.Mutex
	counts, failed := map[string]int{}, []string{}
	var left atomic.Int64
	left.Store(int64(calls))
	var wg sync.WaitGroup
	for range 16 {
		wg.Go(func() {
			for left.Add(-1) >= 0 {
				who, err := alligator.BalancedCall(context.Background(), b, "who", nil, alligator.BalanceOptions{Mode: mode})
				mu.Lock()
				if err != nil {
					failed = append(failed, err.Error())
				} else {
					counts[fmt.Sprint(who)]++
				}
				mu.Unlock()
			}
		})
	}
	wg.Wait()
	return map[string]any{"cmd": "spread", "i": i, "counts": counts, "errors": failed[:min(len(failed), 5)]}
}
