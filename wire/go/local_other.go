//go:build !windows

package wire

// Lokaler Transport außerhalb von Windows (SPEC 11.1, PLANUNG 3b.3): Unix-Socket mit den
// Rechten 0600. Nur übersetzt, noch nicht unter Linux geprüft.

import (
	"context"
	"net"
	"os"
	"path/filepath"
	"time"
)

// LocalPath ist die Standardadresse des lokalen Transports: unter Windows
// \\.\pipe\alligator-wire-<peer-id>, sonst node.sock im Ordner von node.json.
func LocalPath(peer PeerID, dir string) string {
	return filepath.Join(dir, "node.sock")
}

// ConfigLocalPath ist die Adresse nach `local` in node.json (11.4): nil = Standardadresse,
// false = abgeschaltet (""), sonst der Pfad, relativ zum Ordner von node.json.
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

// ListenLocal lauscht auf dem lokalen Transport. Eine Datei ohne lauschenden Knoten
// dahinter ist ein Rest und wird entfernt; lauscht schon einer, scheitert es.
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

// DialLocal verbindet sich mit dem lokalen Transport eines Knotens.
func DialLocal(ctx context.Context, path string) (net.Conn, error) {
	var d net.Dialer
	return d.DialContext(ctx, "unix", path)
}
