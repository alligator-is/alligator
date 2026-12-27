//go:build !windows

package alligator

import (
	"os"
	"syscall"
)

// readableByOthers is othersMayRead for a file; false when it is gone.
func readableByOthers(path string) bool {
	st, err := os.Stat(path)
	if err != nil {
		return false
	}
	sys, ok := st.Sys().(*syscall.Stat_t)
	return othersMayRead(st.Mode(), ok && int(sys.Uid) == os.Getuid())
}
