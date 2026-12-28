package alligator

import (
	"fmt"
	"math/rand/v2"
	"net"
	"sync/atomic"
	"testing"
)

// Below the ports that the system gives out by itself (Linux from 32768, Windows and macOS from 49152):
// between the look and the start of the node no other program gets the port by chance (PLANUNG MB25).
const (
	firstPort = 20_000
	testPorts = 12_000
	// portStep goes to every port once: a prime that does not divide testPorts.
	portStep = 7_919
)

var portsTaken atomic.Uint32

var portStart = rand.Uint32N(testPorts)

// freePort returns a port on 127.0.0.1 that is free for TCP and for UDP, for a node whose address is
// needed before it runs: Windows keeps different ranges of each for itself
// (netsh int ipv4 show excludedportrange udp).
func freePort(t *testing.T) int {
	t.Helper()
	for range testPorts {
		port := firstPort + int((portStart+portsTaken.Add(1)*portStep)%testPorts)
		at := fmt.Sprintf("127.0.0.1:%d", port)
		l, err := net.Listen("tcp4", at)
		if err != nil {
			continue
		}
		u, err := net.ListenPacket("udp4", at)
		l.Close()
		if err != nil {
			continue
		}
		u.Close()
		return port
	}
	t.Fatal("no free port")
	return 0
}
