package wire

// Lokaler Transport (SPEC 11.1, 8.10, PLANUNG 3b.3): Named Pipe unter Windows
// (local_windows.go), Unix-Socket sonst (local_other.go). Darüber läuft derselbe Handshake
// wie über TCP; jede Verbindung gilt als zugelassen und ohne Token berechtigt. Gleich wie
// js/src/local.ts.

import (
	"context"
	"net"
)

// LocalPipePrefix ist der Anfang der Namen der Named Pipes unter Windows.
const LocalPipePrefix = `\\.\pipe\alligator-wire-`

// isLocalAddr: Adresse einer Verbindung über den lokalen Transport.
func isLocalAddr(a net.Addr) bool {
	return a != nil && (a.Network() == "pipe" || a.Network() == "unix" || a.Network() == "unixpacket")
}

// ServeLocal ist ServeListener auf dem lokalen Transport, ohne Zugang: jeder Aufruf ist
// erlaubt (11.1). Wer zugreifen darf, regelt das Betriebssystem.
func ServeLocal(ctx context.Context, ln net.Listener, svc *Service, cfg NodeConfig) error {
	cfg.RPC.Access = nil
	if f := cfg.RPCFunc; f != nil {
		cfg.RPCFunc = func() RPCConfig {
			r := f()
			r.Access = nil
			return r
		}
	}
	return ServeListener(ctx, ln, svc, cfg)
}
