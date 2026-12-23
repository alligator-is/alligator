//go:build linux || darwin || freebsd || netbsd || openbsd || dragonfly

package alligator

import (
	"net"
	"syscall"
)

// multicastFrom lets a UDP socket send multicast over the interface with the address ip.
func multicastFrom(ip [4]byte) net.ListenConfig {
	return net.ListenConfig{Control: func(_, _ string, c syscall.RawConn) error {
		var serr error
		err := c.Control(func(fd uintptr) {
			serr = syscall.SetsockoptInet4Addr(int(fd), syscall.IPPROTO_IP, syscall.IP_MULTICAST_IF, ip)
		})
		if err != nil {
			return err
		}
		return serr
	}}
}
