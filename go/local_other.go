//go:build !windows

package alligator

// Local transport outside of Windows (SPEC 11.1, PLANUNG 3b.3): Unix socket with
// permissions 0600. Only compiled, not yet tested on Linux.

import (
	"context"
	"errors"
	"net"
	"os"
	"path/filepath"
	"syscall"
	"time"
)

// LocalPath is the default address of the local transport: on Windows
// \\.\pipe\alligator-<peer-id>, otherwise node.sock in the directory of node.json.
func LocalPath(peer PeerID, dir string) string {
	return filepath.Join(dir, "node.sock")
}

// ConfigLocalPath is the address according to `local` in node.json (11.4): nil = default address,
// false = disabled (""), otherwise the path, relative to the directory of node.json.
func ConfigLocalPath(local any, peer PeerID, dir string) (string, error) {
	switch v := local.(type) {
	case string:
		if filepath.IsAbs(v) {
			return v, nil
		}
		return filepath.Join(dir, v), nil
	case bool:
		return "", nil
	}
	return LocalPath(peer, dir), nil
}

// ListenLocal listens on the local transport. A file without a listening node
// behind it is a leftover and is removed; if one is already listening, it fails.
func ListenLocal(path string) (net.Listener, error) {
	if _, err := os.Stat(path); err == nil {
		if c, err := net.DialTimeout("unix", path, time.Second); err == nil {
			c.Close()
		} else {
			os.Remove(path)
		}
	}
	ln, err := net.Listen("unix", path)
	if err != nil {
		return nil, err
	}
	if err := os.Chmod(path, 0o600); err != nil {
		ln.Close()
		return nil, err
	}
	return ln, nil
}

// localTaken: another process already listens there.
func localTaken(err error) bool { return errors.Is(err, syscall.EADDRINUSE) }

// DialLocal connects to the local transport of a node.
func DialLocal(ctx context.Context, path string) (net.Conn, error) {
	var d net.Dialer
	return d.DialContext(ctx, "unix", path)
}
