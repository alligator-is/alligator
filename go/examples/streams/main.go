// Example: all call kinds between two nodes in the same process.
//
//	go run ./examples/streams
//
// The keys are fixed test values; real nodes generate their seed once and
// store it outside the repo (*.seed is in .gitignore).
package main

import (
	"bytes"
	"context"
	"fmt"
	"iter"
	"log"
	"net"
	"slices"
	"strings"

	alligator "alligator.is/go"
)

func seed(b byte) []byte { return bytes.Repeat([]byte{b}, 32) }

// service offers one method per kind.
func service() *alligator.Service {
	svc, err := alligator.NewService([]alligator.ServiceMethod{
		{Name: "add", ID: 8, Handler: func(_ context.Context, r alligator.Request) (any, error) {
			return r.Args[0].(uint64) + r.Args[1].(uint64), nil
		}},
		{Name: "log", ID: 9, Kind: alligator.KindNotify, Handler: func(_ context.Context, r alligator.Request) (any, error) {
			fmt.Println("  log:", r.Args[0])
			return nil, nil
		}},
		{Name: "count", ID: 10, Kind: alligator.KindOutput, Stream: func(_ context.Context, r alligator.Request, _ iter.Seq2[any, error], out func(any) error) (any, error) {
			n := r.Args[0].(uint64)
			for i := uint64(1); i <= n; i++ {
				if err := out(i); err != nil {
					return nil, err
				}
			}
			return fmt.Sprintf("%d counted", n), nil
		}},
		{Name: "sum", ID: 11, Kind: alligator.KindInput, Stream: func(_ context.Context, _ alligator.Request, in iter.Seq2[any, error], _ func(any) error) (any, error) {
			var sum uint64
			for v, err := range in {
				if err != nil {
					return nil, err
				}
				sum += v.(uint64)
			}
			return sum, nil
		}},
		{Name: "upper", ID: 12, Kind: alligator.KindDuplex, Stream: func(_ context.Context, _ alligator.Request, in iter.Seq2[any, error], out func(any) error) (any, error) {
			n := uint64(0)
			for v, err := range in {
				if err != nil {
					return nil, err
				}
				s, ok := v.(string)
				if !ok {
					return nil, alligator.NewCallError(1000, "text only")
				}
				if err := out(strings.ToUpper(s)); err != nil {
					return nil, err
				}
				n++
			}
			return n, nil
		}},
	})
	if err != nil {
		log.Fatal(err)
	}
	return svc
}

func main() {
	ctx, stop := context.WithCancel(context.Background())
	defer stop()

	// Provider
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		log.Fatal(err)
	}
	server := alligator.HandshakeConfig{Profile: alligator.ProfilePQ, AppKey: "beispiel", Seed: seed(2)}
	go alligator.ServeListener(ctx, ln, service(), alligator.NodeConfig{
		Accept: alligator.AcceptConfig{Handshake: server},
		RPC:    alligator.RPCConfig{OnHandlerError: func(m string, err error) { log.Printf("handler %s: %v", m, err) }},
	})

	// Caller: knows the peer ID of the provider.
	id, err := alligator.NewIdentity(seed(2), alligator.ProfilePQ)
	if err != nil {
		log.Fatal(err)
	}
	cfg := alligator.HandshakeConfig{Profile: alligator.ProfilePQ, AppKey: "beispiel", Seed: seed(1), Remote: id.PeerID}
	// Without ManifestHash: hash of the empty manifest, the caller offers nothing (SPEC 7).
	sc, err := alligator.DialHello(ctx, "tcp", ln.Addr().String(), cfg, alligator.Hello{})
	if err != nil {
		log.Fatal(err)
	}
	conn := alligator.ServeRPC(sc, nil, alligator.RPCConfig{})
	defer alligator.CloseRPC(conn)

	r, err := alligator.Call(ctx, conn, "add", 2, 3)
	fmt.Println("call add(2, 3) =", r, err)

	if err := alligator.Notify(ctx, conn, "log", "hello without reply"); err != nil {
		log.Fatal(err)
	}

	s, err := alligator.Source(ctx, conn, "count", 5)
	if err != nil {
		log.Fatal(err)
	}
	var seen []any
	for v, err := range alligator.Items(ctx, s) {
		if err != nil {
			log.Fatal(err)
		}
		seen = append(seen, v)
	}
	res, err := alligator.StreamResult(ctx, s)
	fmt.Println("source count(5):", seen, "→", res, err)

	var xs []any
	for i := uint64(1); i <= 100; i++ {
		xs = append(xs, i)
	}
	sum, err := alligator.Sink(ctx, conn, "sum", nil, slices.Values(xs))
	fmt.Println("sink sum(1..100) =", sum, err)

	d, err := alligator.Duplex(ctx, conn, "upper")
	if err != nil {
		log.Fatal(err)
	}
	go func() {
		for _, w := range []string{"alligator", "core", "v2"} {
			alligator.StreamSend(ctx, d, w)
		}
		alligator.StreamCloseSend(d)
	}()
	for v, err := range alligator.Items(ctx, d) {
		if err != nil {
			log.Fatal(err)
		}
		fmt.Println("duplex upper:", v)
	}
	res, err = alligator.StreamResult(ctx, d)
	fmt.Println("duplex result:", res, err)

	// Cancellation: break in the loop sends ERROR 499; the connection stays usable.
	big, _ := alligator.Source(ctx, conn, "count", 1_000_000)
	for v := range alligator.Items(ctx, big) {
		if v == uint64(3) {
			break
		}
	}
	r, err = alligator.Call(ctx, conn, "add", 1, 1)
	fmt.Println("after cancellation: add(1, 1) =", r, err)

	// Wrong kind via the name: rejected locally, nothing sent.
	_, err = alligator.Call(ctx, conn, "count", 1)
	fmt.Println("wrong kind:", err)
}
