//go:build !windows && !linux && !darwin && !freebsd && !netbsd && !openbsd && !dragonfly

package alligator

import "net"

// multicastFrom: here the system chooses the interface by the address the socket is bound to.
func multicastFrom(_ [4]byte) net.ListenConfig { return net.ListenConfig{} }
