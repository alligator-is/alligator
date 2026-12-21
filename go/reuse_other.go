//go:build !windows && !linux && !darwin && !freebsd && !netbsd && !openbsd && !dragonfly

package alligator

import (
	"errors"
	"syscall"
)

// reuseControl: without port sharing no hole punching (13.4); the relay stays.
func reuseControl(_, _ string, _ syscall.RawConn) error {
	return errors.New("alligator: port sharing not supported")
}
