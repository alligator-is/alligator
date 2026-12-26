package main

import (
	"bytes"
	"context"
	"fmt"
	"io"
	"net"
	"sync"
	"sync/atomic"
	"time"

	"alligator.is/go"
)

// Drivers for interop/quic.ts, the same flow as rust/src/bin/peer/quic.rs: calls over QUIC, and QUIC
// without RPC.

// overQUIC: -listen and -connect take QUIC instead of TCP.
var overQUIC bool

func serveQUIC(at string, id alligator.Identity, nc alligator.NodeConfig) {
	e := openQUIC(at, true)
	fmt.Printf("listening %s %s\n", e.Addr, alligator.PeerIDText(id.PeerID))
	fail(fmt.Sprint(alligator.ServeQUIC(context.Background(), e, service(), nc)))
}

// dial sets up the connection for the calls of the client.
func dial(ctx context.Context, to string, cfg alligator.HandshakeConfig, local alligator.Hello) (*alligator.SecureConn, error) {
	if !overQUIC {
		return alligator.DialHello(ctx, "tcp", to, cfg, local)
	}
	addr, err := net.ResolveUDPAddr("udp", to)
	if err != nil {
		return nil, err
	}
	c, err := alligator.DialQUIC(ctx, openQUIC("127.0.0.1:0", false), addr, cfg, local)
	if err != nil {
		return nil, err
	}
	return c.Control, nil
}

func openQUIC(at string, listen bool) *alligator.QUICEndpoint {
	e, err := alligator.OpenQUIC(alligator.QUICOptions{Addr: at, Listen: listen})
	if err != nil {
		fail(err.Error())
	}
	return e
}

// quicServer sends back every message, on the first stream and on the others, and opens a stream itself.
// It prints "listening <address> <peer ID>", then "conn <address>" and "served <address>" for each
// connection.
func quicServer(at string, cfg alligator.HandshakeConfig, local alligator.Hello) {
	id, err := alligator.NewIdentity(cfg.Seed, cfg.Profile)
	if err != nil {
		fail(err.Error())
	}
	e := openQUIC(at, true)
	fmt.Printf("listening %s %s\n", e.Addr, alligator.PeerIDText(id.PeerID))
	for {
		i, err := alligator.AcceptQUIC(context.Background(), e)
		if err != nil {
			fail(err.Error())
		}
		go func() {
			accept := alligator.AcceptConfig{Handshake: cfg, FailureDelay: -1}
			c, err := alligator.AcceptQUICHello(i, accept, local, nil, nil)
			if err != nil {
				return
			}
			from := c.Control.Conn.RemoteAddr()
			fmt.Printf("conn %s\n", from)
			go func() {
				for m, err := alligator.Recv(c.Control); err == nil; m, err = alligator.Recv(c.Control) {
					alligator.Send(c.Control, m)
				}
			}()
			go func() {
				if err := quicCall(c, [][]byte{[]byte("from the server")}); err != nil {
					fmt.Printf("failed %s %v\n", from, err)
				} else {
					fmt.Printf("served %s\n", from)
				}
			}()
			echoQUICStreams(c)
		}()
	}
}

func echoQUICStreams(c *alligator.QUICConn) {
	for {
		s, err := alligator.AcceptQUICStream(context.Background(), c)
		if err != nil {
			return
		}
		go func() {
			for {
				m, err := alligator.RecvQUIC(s)
				if err == io.EOF {
					alligator.FinishQUIC(s)
				}
				if err != nil || alligator.SendQUIC(s, m) != nil {
					return
				}
			}
		}()
	}
}

// quicSteps is what the client got back so far.
var quicSteps atomic.Int64

// watchQUICProgress ends the client when nothing comes back for 10 s. A slow computer may take its
// time, though.
func watchQUICProgress() {
	for {
		before := quicSteps.Load()
		time.Sleep(10 * time.Second)
		if quicSteps.Load() == before {
			fail(fmt.Sprintf("no progress for 10 s, after %d messages", before))
		}
	}
}

// quicCall sends the messages on a new stream and expects them back.
func quicCall(c *alligator.QUICConn, msgs [][]byte) error {
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	s, err := alligator.OpenQUICStream(ctx, c)
	if err != nil {
		return err
	}
	go func() {
		for _, m := range msgs {
			alligator.SendQUIC(s, m)
		}
		alligator.FinishQUIC(s)
	}()
	for i, m := range msgs {
		if got, err := alligator.RecvQUIC(s); err != nil || !bytes.Equal(got, m) {
			return fmt.Errorf("stream %d, message %d: %d of %d bytes, %v", s.ID, i, len(got), len(m), err)
		}
		quicSteps.Add(1)
	}
	if _, err := alligator.RecvQUIC(s); err != io.EOF {
		return fmt.Errorf("stream %d does not end: %v", s.ID, err)
	}
	return nil
}

// quicClient dials from a port it also listens at and prints "ok <own address> …".
func quicClient(to string, cfg alligator.HandshakeConfig, local alligator.Hello) {
	addr, err := net.ResolveUDPAddr("udp", to)
	if err != nil {
		fail(err.Error())
	}
	e := openQUIC("127.0.0.1:0", true)
	c, err := alligator.DialQUIC(context.Background(), e, addr, cfg, local)
	if err != nil {
		fail("handshake: " + err.Error())
	}
	go watchQUICProgress()
	go echoQUICStreams(c)
	for _, n := range []int{0, 1, alligator.MaxPlaintext} {
		m := bytes.Repeat([]byte{5}, n)
		if err := alligator.Send(c.Control, m); err != nil {
			fail(err.Error())
		}
		if got, err := alligator.Recv(c.Control); err != nil || !bytes.Equal(got, m) {
			fail(fmt.Sprintf("first stream: %d of %d bytes, %v", len(got), n, err))
		}
		quicSteps.Add(1)
	}
	var wg sync.WaitGroup
	for i := range 64 {
		wg.Go(func() {
			msgs := [][]byte{{byte(i)}, {}, bytes.Repeat([]byte{byte(i)}, 1000*(i+1))}
			if err := quicCall(c, msgs); err != nil {
				fail(err.Error())
			}
		})
	}
	wg.Wait()
	start := time.Now()
	data := make([][]byte, 320) // 20 MB
	for i := range data {
		data[i] = bytes.Repeat([]byte{byte(i)}, alligator.MaxPlaintext)
	}
	if err := quicCall(c, data); err != nil {
		fail(err.Error())
	}
	fmt.Printf("ok %s 64 streams, 20 MB there and back in %d ms\n", e.Addr, time.Since(start).Milliseconds())
	alligator.CloseQUIC(c)
	time.Sleep(50 * time.Millisecond) // the other side learns of the end
}

// quicHalfOpen dials n times, each from a port of its own, and waits.
func quicHalfOpen(to string, n int, cfg alligator.HandshakeConfig, local alligator.Hello) {
	addr, err := net.ResolveUDPAddr("udp", to)
	if err != nil {
		fail(err.Error())
	}
	var wg sync.WaitGroup
	for range n {
		e := openQUIC("127.0.0.1:0", false)
		wg.Go(func() { alligator.DialQUIC(context.Background(), e, addr, cfg, local) })
	}
	fmt.Println("dialing")
	wg.Wait()
}
