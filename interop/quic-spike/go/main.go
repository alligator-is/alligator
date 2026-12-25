// quic-spike is the trial for QUIC as a second transport (PLANUNG QU4), the counterpart of the
// program in ../rust. interop/quic-spike/run.ts builds and runs both.
//
//	quic-spike serve  -listen <ip:port> [-profile pq|classic]
//	quic-spike client -connect <ip:port> -transport tcp|quic|quic2 [-profile …] [-groups x25519]
//	    -bench connect|echo|rate|down|items|move|dht [-n …] [-parallel …] [-seconds …] [-size …]
//	    [-window <MiB>] [-fast]
//	quic-spike mitm   -listen <ip:port> -connect <ip:port>     somebody in the middle with an own certificate
//
// serve takes TCP and QUIC on the same port. The client prints one line of JSON.
package main

import (
	"context"
	"encoding/binary"
	"encoding/json"
	"flag"
	"fmt"
	"io"
	"net"
	"os"
	"time"

	alligator "alligator.is/go"
	"github.com/quic-go/quic-go"
)

func check(err error) {
	if err != nil {
		fmt.Fprintln(os.Stderr, "quic-spike:", err)
		os.Exit(1)
	}
}

func main() {
	if len(os.Args) < 2 {
		check(fmt.Errorf("serve, client or mitm"))
	}
	f := flag.NewFlagSet(os.Args[1], flag.ExitOnError)
	listen := f.String("listen", "127.0.0.1:0", "address to listen on")
	connect := f.String("connect", "", "address to connect to")
	profile := f.String("profile", "pq", "pq or classic")
	var o options
	f.StringVar(&o.transport, "transport", "quic", "tcp, quic or quic2 (Noise inside as well)")
	f.StringVar(&o.groups, "groups", "", "x25519: offer only this group, also in pq")
	f.StringVar(&o.bench, "bench", "echo", "connect, echo, rate, down, items, move, dht")
	f.IntVar(&o.n, "n", 20, "connections, items or calls per second")
	f.IntVar(&o.parallel, "parallel", 1, "calls at the same time")
	f.Float64Var(&o.seconds, "seconds", 5, "duration")
	f.IntVar(&o.size, "size", 200, "bytes of an echo")
	f.IntVar(&o.window, "window", 1, "MiB that may be on their way in one stream")
	f.BoolVar(&o.fast, "fast", false, "items as datagrams")
	f.Parse(os.Args[2:])
	o.addr, o.profile = *connect, alligator.ProfilePQ
	if *profile == "classic" {
		o.profile = alligator.ProfileClassic
	}
	switch os.Args[1] {
	case "serve":
		serve(*listen, o.profile)
	case "mitm":
		mitm(*listen, *connect, o.profile)
	case "client":
		r, err := bench(o)
		check(err)
		b, _ := json.Marshal(r)
		fmt.Println(string(b))
	}
}

func serve(addr string, p alligator.Profile) {
	ctx := context.Background()
	t := newTransport(addr)
	ln, err := t.Listen(tlsConfig(p, []string{alpnOnce, alpnTwice}, ""), quicConfig(1))
	check(err)
	tcp, err := net.Listen("tcp4", t.Conn.LocalAddr().String())
	check(err)
	// packets of the DHT at the same port: here they are only sent back
	go func() {
		b := make([]byte, 2048)
		for {
			n, from, err := t.ReadNonQUICPacket(ctx, b)
			if err != nil {
				return
			}
			t.WriteTo(b[:n], from)
		}
	}()
	go func() {
		for {
			c, err := tcp.Accept()
			if err != nil {
				return
			}
			go func() {
				if sc, err := respond(c, p, nil); err == nil {
					serveLink(tcpLink(sc))
				}
			}()
		}
	}()
	fmt.Println("listening", tcp.Addr())
	for {
		c, err := ln.Accept(ctx)
		check(err)
		go func() {
			hs, cancel := context.WithTimeout(ctx, 10*time.Second)
			defer cancel()
			l, err := quicLink(hs, c, p, false)
			if err != nil {
				c.CloseWithError(1, "")
				return
			}
			serveLink(l)
		}()
	}
}

func serveLink(l *link) {
	defer l.close()
	for {
		c, err := l.accept(context.Background())
		if err != nil {
			return
		}
		go serveCall(l, c)
	}
}

// serveCall: E = echo, D = data for some milliseconds, I = items at a fixed interval.
func serveCall(l *link, c *call) {
	m, err := c.recv()
	if err != nil || len(m) == 0 {
		return
	}
	// a stream counts as open until its end is read, and only a limited number may be open
	defer func() {
		for err == nil {
			_, err = c.recv()
		}
	}()
	if m[0] == 'E' {
		c.last(m)
		return
	}
	defer c.closeSend()
	switch {
	case m[0] == 'D' && len(m) == 5:
		end := time.Now().Add(time.Duration(binary.BigEndian.Uint32(m[1:])) * time.Millisecond)
		chunk := make([]byte, 32<<10)
		for time.Now().Before(end) && c.send(chunk) == nil {
		}
	case m[0] == 'I' && len(m) == 10:
		n, every := binary.BigEndian.Uint32(m[1:]), time.Duration(binary.BigEndian.Uint32(m[5:]))*time.Millisecond
		t := time.NewTicker(every)
		defer t.Stop()
		for i := range n {
			<-t.C
			item := binary.BigEndian.AppendUint32(make([]byte, 0, 200), i)
			item = binary.BigEndian.AppendUint64(item, uint64(time.Now().UnixNano()))[:200]
			if m[9] == 1 && l.quic != nil {
				l.quic.SendDatagram(item)
			} else if c.send(item) != nil {
				return
			}
		}
		if m[9] == 1 {
			time.Sleep(500 * time.Millisecond) // the last datagrams are still on their way
		}
	}
}

// mitm ends TLS with an own certificate and passes every stream on.
func mitm(listen, connect string, p alligator.Profile) {
	ctx := context.Background()
	ln, err := newTransport(listen).Listen(tlsConfig(p, []string{alpnOnce}, ""), quicConfig(1))
	check(err)
	fmt.Println("listening", ln.Addr())
	for {
		a, err := ln.Accept(ctx)
		check(err)
		go func() {
			to, err := net.ResolveUDPAddr("udp4", connect)
			check(err)
			b, err := newTransport("127.0.0.1:0").Dial(ctx, to, tlsConfig(p, []string{alpnOnce}, ""), quicConfig(1))
			check(err)
			for {
				s, err := a.AcceptStream(ctx)
				if err != nil {
					b.CloseWithError(1, "")
					return
				}
				d, err := b.OpenStreamSync(ctx)
				if err != nil {
					return
				}
				pass := func(to, from *quic.Stream) { io.Copy(to, from); to.Close() }
				go pass(d, s)
				go pass(s, d)
			}
		}()
	}
}
