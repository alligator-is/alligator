package alligator

// Local transport (SPEC 11.1, 8.10, PLANUNG 3b.3): named pipe on Windows
// (local_windows.go), Unix socket otherwise (local_other.go). The same handshake runs over it
// as over TCP; every connection counts as admitted and authorized without a token. Same as
// js/src/local.ts.

import (
	"context"
	"fmt"
	"net"
	"runtime"
)

// LocalPipePrefix is the beginning of the names of the named pipes on Windows.
const LocalPipePrefix = `\\.\pipe\alligator-`

// isLocalAddr: address of a connection over the local transport.
func isLocalAddr(a net.Addr) bool {
	// "relay": a relayed connection has no IP either (12.3, R8); trust comes only from ServeLocal
	return a != nil && (a.Network() == "pipe" || a.Network() == "unix" || a.Network() == "unixpacket" || a.Network() == "relay")
}

// ServeLocal is ServeListener on the local transport, without access control: every call is
// allowed (11.1). Who may access it is governed by the operating system.
func ServeLocal(ctx context.Context, ln net.Listener, svc *Service, cfg NodeConfig) error {
	cfg.RPC.Access = nil
	cfg.RPC.Invite = nil // no $invite over the local transport (PLANUNG EL11)
	if f := cfg.RPCFunc; f != nil {
		cfg.RPCFunc = func() RPCConfig {
			r := f()
			r.Access = nil
			r.Invite = nil
			return r
		}
	}
	return ServeListener(ctx, ln, svc, cfg)
}

// socketPathMax is how many bytes the path of a Unix socket may have; 0 = no limit (named pipes
// on Windows).
func socketPathMax(goos string) int {
	switch goos {
	case "windows":
		return 0
	case "linux":
		return 107
	}
	return 103 // macOS, BSD
}

// socketPathTooLong is the reason if path does not fit into the address of a Unix socket, otherwise
// "" (PLANUNG CI24).
func socketPathTooLong(path string) string {
	if max := socketPathMax(runtime.GOOS); max > 0 && len(path) > max {
		return fmt.Sprintf("the path is too long (%d characters, at most %d here). Set \"local\" in node.json to a shorter path", len(path), max)
	}
	return ""
}

// localFault says why listening on the local transport failed; a taken address and a path that
// is too long in plain words (11.1).
func localFault(path string, err error) error {
	if localTaken(err) {
		return fmt.Errorf("local transport %s: already in use. Is this node already running? A second process with the same key needs its own folder and \"local\": false", path)
	}
	if long := socketPathTooLong(path); long != "" {
		return fmt.Errorf("local transport %s: %s", path, long)
	}
	return fmt.Errorf("local transport %s: %w", path, err)
}
