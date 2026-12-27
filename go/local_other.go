//go:build !windows

package alligator

// Local transport outside of Windows (SPEC 11.1, PLANUNG 3b.3): Unix socket with
// permissions 0600. Only compiled, not yet tested on Linux.

import (
	"context"
	"errors"
	"fmt"
	"io/fs"
	"net"
	"os"
	"path/filepath"
	"sync"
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

// umaskMu: the umask belongs to the whole process.
var umaskMu sync.Mutex

// listenPrivate binds with a umask that gives others nothing: between the bind and the chmod nobody
// else can connect.
func listenPrivate(path string) (net.Listener, error) {
	umaskMu.Lock()
	defer umaskMu.Unlock()
	old := syscall.Umask(0o077)
	defer syscall.Umask(old)
	return net.Listen("unix", path)
}

// ListenLocal listens on the local transport. A socket without a listening node
// behind it is a leftover and is removed; if one is already listening, it fails. Anything else at
// this path stays (11.1): a mistyped `local` in node.json must not cost a file.
func ListenLocal(path string) (net.Listener, error) {
	// nobody can connect to such a path, so the socket of a running node would look like a leftover
	// below (PLANUNG CI24)
	if long := socketPathTooLong(path); long != "" {
		return nil, errors.New(long)
	}
	if st, err := os.Lstat(path); err == nil {
		if st.Mode()&fs.ModeSocket == 0 {
			return nil, fmt.Errorf(`there is a file that is not a socket. Set "local" in node.json to another path`)
		}
		if c, err := net.DialTimeout("unix", path, time.Second); err == nil {
			c.Close()
		} else {
			os.Remove(path)
		}
	}
	ln, err := listenPrivate(path)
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
	if long := socketPathTooLong(path); long != "" {
		return nil, fmt.Errorf("local transport %s: %s", path, long)
	}
	var d net.Dialer
	return d.DialContext(ctx, "unix", path)
}
