// Beispiel: alle Aufrufarten zwischen zwei Knoten im selben Prozess.
//
//	go run ./examples/streams
//
// Die Schlüssel sind feste Testwerte; echte Knoten erzeugen ihren Seed einmal und
// speichern ihn außerhalb des Repos (*.seed steht in .gitignore).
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

	wire "alligator-wire"
)

func seed(b byte) []byte { return bytes.Repeat([]byte{b}, 32) }

// service bietet eine Methode pro kind an.
func service() *wire.Service {
	svc, err := wire.NewService([]wire.ServiceMethod{
		{Name: "add", ID: 8, Handler: func(_ context.Context, r wire.Request) (any, error) {
			return r.Args[0].(uint64) + r.Args[1].(uint64), nil
		}},
		{Name: "log", ID: 9, Kind: wire.KindNotify, Handler: func(_ context.Context, r wire.Request) (any, error) {
			fmt.Println("  log:", r.Args[0])
			return nil, nil
		}},
		{Name: "count", ID: 10, Kind: wire.KindOutput, Stream: func(_ context.Context, r wire.Request, _ iter.Seq2[any, error], out func(any) error) (any, error) {
			n := r.Args[0].(uint64)
			for i := uint64(1); i <= n; i++ {
				if err := out(i); err != nil {
					return nil, err
				}
			}
			return fmt.Sprintf("%d gezählt", n), nil
		}},
		{Name: "sum", ID: 11, Kind: wire.KindInput, Stream: func(_ context.Context, _ wire.Request, in iter.Seq2[any, error], _ func(any) error) (any, error) {
			var sum uint64
			for v, err := range in {
				if err != nil {
					return nil, err
				}
				sum += v.(uint64)
			}
			return sum, nil
		}},
		{Name: "upper", ID: 12, Kind: wire.KindDuplex, Stream: func(_ context.Context, _ wire.Request, in iter.Seq2[any, error], out func(any) error) (any, error) {
			n := uint64(0)
			for v, err := range in {
				if err != nil {
					return nil, err
				}
				s, ok := v.(string)
				if !ok {
					return nil, wire.NewCallError(1000, "nur Text")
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

	// Anbieter
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		log.Fatal(err)
	}
	server := wire.HandshakeConfig{Profile: wire.ProfilePQ, AppKey: "beispiel", Seed: seed(2)}
	go wire.ServeListener(ctx, ln, service(), wire.NodeConfig{
		Accept: wire.AcceptConfig{Handshake: server},
		RPC:    wire.RPCConfig{OnHandlerError: func(m string, err error) { log.Printf("Handler %s: %v", m, err) }},
	})

	// Aufrufer: kennt die Peer-ID des Anbieters.
	id, err := wire.NewIdentity(seed(2), wire.ProfilePQ)
	if err != nil {
		log.Fatal(err)
	}
	cfg := wire.HandshakeConfig{Profile: wire.ProfilePQ, AppKey: "beispiel", Seed: seed(1), Remote: id.PeerID}
	// Ohne ManifestHash: Hash des leeren Manifests, der Aufrufer bietet nichts an (SPEC 7).
	sc, err := wire.DialHello(ctx, "tcp", ln.Addr().String(), cfg, wire.Hello{})
	if err != nil {
		log.Fatal(err)
	}
	conn := wire.ServeRPC(sc, nil, wire.RPCConfig{})
	defer wire.CloseRPC(conn)

	r, err := wire.Call(ctx, conn, "add", 2, 3)
	fmt.Println("call add(2, 3) =", r, err)

	if err := wire.Notify(ctx, conn, "log", "Hallo ohne Antwort"); err != nil {
		log.Fatal(err)
	}

	s, err := wire.Source(ctx, conn, "count", 5)
	if err != nil {
		log.Fatal(err)
	}
	var seen []any
	for v, err := range wire.Items(ctx, s) {
		if err != nil {
			log.Fatal(err)
		}
		seen = append(seen, v)
	}
	res, err := wire.StreamResult(ctx, s)
	fmt.Println("source count(5):", seen, "→", res, err)

	var xs []any
	for i := uint64(1); i <= 100; i++ {
		xs = append(xs, i)
	}
	sum, err := wire.Sink(ctx, conn, "sum", nil, slices.Values(xs))
	fmt.Println("sink sum(1..100) =", sum, err)

	d, err := wire.Duplex(ctx, conn, "upper")
	if err != nil {
		log.Fatal(err)
	}
	go func() {
		for _, w := range []string{"alligator", "wire", "v2"} {
			wire.StreamSend(ctx, d, w)
		}
		wire.StreamCloseSend(d)
	}()
	for v, err := range wire.Items(ctx, d) {
		if err != nil {
			log.Fatal(err)
		}
		fmt.Println("duplex upper:", v)
	}
	res, err = wire.StreamResult(ctx, d)
	fmt.Println("duplex Ergebnis:", res, err)

	// Abbruch: break in der Schleife sendet ERROR 499; die Verbindung bleibt nutzbar.
	big, _ := wire.Source(ctx, conn, "count", 1_000_000)
	for v := range wire.Items(ctx, big) {
		if v == uint64(3) {
			break
		}
	}
	r, err = wire.Call(ctx, conn, "add", 1, 1)
	fmt.Println("nach Abbruch: add(1, 1) =", r, err)

	// Falsches kind über den Namen: lokal abgelehnt, nichts gesendet.
	_, err = wire.Call(ctx, conn, "count", 1)
	fmt.Println("falsches kind:", err)
}
