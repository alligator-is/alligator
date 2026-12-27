//go:build !windows

package alligator

import (
	"context"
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

// TestLocalLongPath: a path that is too long says so to a caller, too, and a second start over such
// a path leaves the socket of the running node alone (PLANUNG CI24).
func TestLocalLongPath(t *testing.T) {
	dir := t.TempDir()
	long := filepath.Join(dir, strings.Repeat("n", 110))
	if err := os.Mkdir(long, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(long, filepath.Join(dir, "s")); err != nil {
		t.Fatal(err)
	}
	short := filepath.Join(dir, "s", "node.sock")
	long = filepath.Join(long, "node.sock")
	ln, err := ListenLocal(short)
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()
	if _, err := ListenLocal(long); err == nil || !strings.Contains(err.Error(), "the path is too long") {
		t.Fatalf("listening: %v", err)
	}
	c, err := DialLocal(context.Background(), short)
	if err != nil {
		t.Fatalf("the socket is gone: %v", err)
	}
	c.Close()
	if _, err := DialLocal(context.Background(), long); err == nil || !strings.Contains(err.Error(), "the path is too long") {
		t.Fatalf("dialing: %v", err)
	}
}
