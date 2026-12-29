//go:build !linux

package alligator

import "net"

// resetIfGone: only Linux tells here how often it has repeated something (reset_linux.go).
func resetIfGone(net.Conn) {}
