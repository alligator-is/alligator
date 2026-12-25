// go-udx-raw sends bytes through go-udx and back (PLANUNG QU4, "UDX: Versuch"): does this package
// understand libudx and udx-native? The counterpart of raw and raw-serve in ../rust and ../node.
//
//	go-udx-raw raw-serve -listen <ip:port> [-connect <ip:port>]
//	go-udx-raw raw       -connect <ip:port> -size <bytes> [-listen <ip:port>]
package main

import (
	"bytes"
	"context"
	"crypto/rand"
	"flag"
	"fmt"
	"io"
	"net"
	"os"
	"time"

	udx "github.com/stephanfeb/go-udx"
)

func check(err error) {
	if err != nil {
		fmt.Fprintln(os.Stderr, "go-udx:", err)
		os.Exit(1)
	}
}

func main() {
	f := flag.NewFlagSet(os.Args[1], flag.ExitOnError)
	listen, connect := f.String("listen", "", "own address"), f.String("connect", "", "other side")
	size := f.Int("size", 1000000, "bytes")
	f.Parse(os.Args[2:])
	m, err := udx.Listen(*listen)
	check(err)
	if os.Args[1] == "raw-serve" {
		fmt.Println("listening", *listen)
		c, err := m.Accept(context.Background())
		check(err)
		s, err := c.AcceptStream(context.Background())
		check(err)
		_, err = io.Copy(s, s)
		check(err)
		check(s.CloseWrite())
		time.Sleep(time.Minute) // the runner ends it
	}
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	time.AfterFunc(20*time.Second, func() { check(fmt.Errorf("no answer within 20 s")) })
	to, err := net.ResolveUDPAddr("udp4", *connect)
	check(err)
	c, err := m.Dial(ctx, to)
	check(err)
	s, err := c.OpenStream(ctx)
	check(err)
	data := make([]byte, *size)
	rand.Read(data)
	go func() {
		_, err := s.Write(data)
		check(err)
		check(s.CloseWrite())
	}()
	back, err := io.ReadAll(s)
	check(err)
	if !bytes.Equal(back, data) {
		check(fmt.Errorf("%d of %d bytes came back, or wrong ones", len(back), len(data)))
	}
	fmt.Printf("{\"bytes\":%d}\n", len(back))
}
