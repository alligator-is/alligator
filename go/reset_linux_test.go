//go:build linux

package alligator

// The end of a connection whose other side is gone (PLANUNG CI32).

import (
	"context"
	"fmt"
	"io"
	"net"
	"os"
	"strings"
	"testing"
	"time"

	"golang.org/x/sys/unix"
)

// deafen drops everything that arrives at the socket, as if its computer had left the net: packets
// begin with a TTL of 64, and it takes only those with 255. A packet filter would need special rights
// on a new Linux.
func deafen(t *testing.T, c net.Conn) {
	t.Helper()
	raw, err := c.(*net.TCPConn).SyscallConn()
	if err != nil {
		t.Fatal(err)
	}
	var serr error
	err = raw.Control(func(fd uintptr) {
		serr = unix.SetsockoptInt(int(fd), unix.IPPROTO_IP, unix.IP_MINTTL, 255)
	})
	if err != nil || serr != nil {
		t.Fatal(err, serr)
	}
}

// socketState is the state of the socket from the port local to the port remote, as the system shows
// it; "" without one.
func socketState(t *testing.T, local, remote int) string {
	t.Helper()
	b, err := os.ReadFile("/proc/net/tcp")
	if err != nil {
		t.Fatal(err)
	}
	for _, l := range strings.Split(string(b), "\n") {
		f := strings.Fields(l)
		if len(f) > 3 && strings.HasSuffix(f[1], fmt.Sprintf(":%04X", local)) && strings.HasSuffix(f[2], fmt.Sprintf(":%04X", remote)) {
			return f[3]
		}
	}
	return ""
}

func TestConnectionEndsWithResetOnceTheOtherSideIsGone(t *testing.T) {
	for _, gone := range []bool{true, false} {
		t.Run(fmt.Sprintf("gone=%v", gone), func(t *testing.T) {
			t.Parallel()
			svc := goawayService(t, make(chan any, 1), make(chan struct{}))
			n := startNode(t, svc, RPCConfig{}, Limits{})
			hc, _ := cfgs(t)
			sc, err := dialTest(context.Background(), n, hc, Hello{ManifestHash: svc.ManifestHash})
			if err != nil {
				t.Fatal(err)
			}
			defer sc.Conn.Close()
			pad, _ := EncodeFrames(Frame{Type: FramePad})
			if err := Send(sc, pad); err != nil {
				t.Fatal(err)
			}
			s := <-n.conns
			if gone {
				deafen(t, sc.Conn)
			}
			// the newer connection of the same peer is preferred (5.2)
			GoawayRPC(s, GoawayDuplicate, 0, 0)
			select {
			case <-RPCDone(s):
			case <-time.After(15 * time.Second):
				t.Fatal("not closed")
			}
			port := func(a net.Addr) int { return a.(*net.TCPAddr).Port }
			if gone {
				if st := socketState(t, port(sc.Conn.RemoteAddr()), port(sc.Conn.LocalAddr())); st != "" {
					t.Fatal("the system still tries to reach the other side, state", st)
				}
				return
			}
			// one that is still there gets everything, and then the end
			sc.Conn.SetReadDeadline(time.Now().Add(3 * time.Second))
			if _, err := Recv(sc); err != nil {
				t.Fatal("no $goaway:", err)
			}
			if _, err := sc.Conn.Read(make([]byte, 1)); err != io.EOF {
				t.Fatal("no end:", err)
			}
		})
	}
}
