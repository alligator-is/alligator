//go:build linux || darwin || freebsd || netbsd || openbsd || dragonfly

package alligator

import "syscall"

// soReusePort is SO_REUSEPORT; syscall does not name it on every system.
const soReusePort = soReusePortValue

// reuseControl lets a dialing socket share the port of the listener (13.4, P5).
func reuseControl(_, _ string, c syscall.RawConn) error {
	var serr error
	err := c.Control(func(fd uintptr) {
		serr = syscall.SetsockoptInt(int(fd), syscall.SOL_SOCKET, syscall.SO_REUSEADDR, 1)
		if serr == nil {
			serr = syscall.SetsockoptInt(int(fd), syscall.SOL_SOCKET, soReusePort, 1)
		}
	})
	if err != nil {
		return err
	}
	return serr
}
