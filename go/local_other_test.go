//go:build !windows

package alligator

import (
	"net"
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
)

// Only a socket nobody listens on is removed, never a file (PLANUNG RA13).
func TestLocalKeepsFiles(t *testing.T) {
	dir := t.TempDir()
	file := filepath.Join(dir, "notes.txt")
	if err := os.WriteFile(file, []byte("mine"), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := ListenLocal(file); err == nil || !strings.Contains(err.Error(), "not a socket") {
		t.Fatalf("a file: %v", err)
	}
	if b, err := os.ReadFile(file); err != nil || string(b) != "mine" {
		t.Fatalf("the file is gone: %q %v", b, err)
	}
	left := filepath.Join(dir, "node.sock")
	old, err := net.Listen("unix", left)
	if err != nil {
		t.Fatal(err)
	}
	old.(*net.UnixListener).SetUnlinkOnClose(false)
	old.Close()
	before := syscall.Umask(0o022)
	defer syscall.Umask(before)
	ln, err := ListenLocal(left)
	if err != nil {
		t.Fatalf("a leftover: %v", err)
	}
	defer ln.Close()
	if st, err := os.Stat(left); err != nil || st.Mode().Perm() != 0o600 {
		t.Fatalf("permissions: %v %v", st, err)
	}
	if u := syscall.Umask(0o022); u != 0o022 {
		t.Fatalf("umask afterwards: %o", u)
	}
}
