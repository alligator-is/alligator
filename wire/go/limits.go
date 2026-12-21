package wire

import (
	"context"
	"net"
	"sync"
	"time"
)

// Grenzen für Verbindungen (SPEC 9.2). Die Werte sind Empfehlungen und konfigurierbar.

// Limits beschreibt die Grenzen eines Knotens.
type Limits struct {
	Total         int // Verbindungen insgesamt
	PerPeer       int // Verbindungen pro Peer-ID
	PerIP         int // Verbindungen pro IPv4-Adresse bzw. IPv6-/64
	Handshakes    int // gleichzeitig laufende Handshakes
	HandshakeRate int // neue Handshakes pro IP und Sekunde
}

// DefaultLimits sind die Empfehlungen aus SPEC 9.2.
func DefaultLimits() Limits {
	return Limits{Total: 1024, PerPeer: 4, PerIP: 16, Handshakes: 64, HandshakeRate: 10}
}

type rateWindow struct {
	start time.Time
	n     int
}

// Gate zählt Verbindungen und Handshakes. Sicher für mehrere Goroutinen.
type Gate struct {
	mu         sync.Mutex
	limits     Limits
	total      int
	handshakes int
	perIP      map[string]int
	perPeer    map[PeerID]int
	rate       map[string]*rateWindow
	now        func() time.Time
}

// Admission ist eine zugelassene Verbindung; ReleaseConn gibt sie frei.
type Admission struct {
	ip        string
	peer      PeerID
	handshake bool
	released  bool
}

// NewGate legt einen Zähler für die Grenzen an.
func NewGate(l Limits) *Gate {
	return &Gate{limits: l, perIP: map[string]int{}, perPeer: map[PeerID]int{}, rate: map[string]*rateWindow{}, now: time.Now}
}

// ipKey: IPv4-Adresse bzw. das /64-Präfix einer IPv6-Adresse.
func ipKey(addr net.Addr) string {
	if isLocalAddr(addr) {
		return "" // lokaler Transport: keine Grenzen pro IP (AdmitConn)
	}
	var ip net.IP
	switch a := addr.(type) {
	case *net.TCPAddr:
		ip = a.IP
	case *net.UDPAddr:
		ip = a.IP
	default:
		host, _, err := net.SplitHostPort(addr.String())
		if err != nil {
			return addr.String()
		}
		ip = net.ParseIP(host)
	}
	if v4 := ip.To4(); v4 != nil {
		return string(v4)
	}
	if len(ip) == net.IPv6len {
		return string(ip[:8])
	}
	return addr.String()
}

// AdmitConn prüft eine neue Verbindung vor dem Handshake: insgesamt, pro IP, laufende
// Handshakes und Handshakes pro IP und Sekunde. false = sofort schließen. Für den lokalen
// Transport (11.1) gelten nur Total und Handshakes, nicht die Grenzen pro IP (9.2).
func AdmitConn(g *Gate, remote net.Addr) (*Admission, bool) {
	g.mu.Lock()
	defer g.mu.Unlock()
	ip := ipKey(remote)
	if ip == "" {
		if g.total >= g.limits.Total || g.handshakes >= g.limits.Handshakes {
			return nil, false
		}
		g.total++
		g.handshakes++
		return &Admission{ip: ip, handshake: true}, true
	}
	now := g.now()
	w := g.rate[ip]
	if w == nil || now.Sub(w.start) >= time.Second {
		if len(g.rate) > 10000 {
			for k, x := range g.rate {
				if now.Sub(x.start) >= time.Second {
					delete(g.rate, k)
				}
			}
		}
		w = &rateWindow{start: now}
		g.rate[ip] = w
	}
	l := g.limits
	if g.total >= l.Total || g.perIP[ip] >= l.PerIP || g.handshakes >= l.Handshakes || w.n >= l.HandshakeRate {
		return nil, false
	}
	w.n++
	g.total++
	g.perIP[ip]++
	g.handshakes++
	return &Admission{ip: ip, handshake: true}, true
}

// RejectReason sagt, welche Grenze AdmitConn greifen ließ (für das Audit-Log, 9.3):
// total, handshakes, ip oder rate.
func RejectReason(g *Gate, remote net.Addr) string {
	g.mu.Lock()
	defer g.mu.Unlock()
	ip := ipKey(remote)
	l := g.limits
	switch {
	case g.total >= l.Total:
		return "total"
	case g.handshakes >= l.Handshakes:
		return "handshakes"
	case g.perIP[ip] >= l.PerIP:
		return "ip"
	}
	return "rate"
}

// AdmitPeer zählt die Peer-ID nach dem HELLO. false = Handshake still scheitern lassen.
func AdmitPeer(g *Gate, a *Admission, peer PeerID) bool {
	g.mu.Lock()
	defer g.mu.Unlock()
	if g.perPeer[peer] >= g.limits.PerPeer {
		return false
	}
	g.perPeer[peer]++
	a.peer = peer
	return true
}

// HandshakeDone beendet die Zählung als laufender Handshake.
func HandshakeDone(g *Gate, a *Admission) {
	g.mu.Lock()
	defer g.mu.Unlock()
	if a.handshake {
		a.handshake = false
		g.handshakes--
	}
}

// ReleaseConn gibt eine Verbindung frei (auch nach gescheitertem Handshake).
func ReleaseConn(g *Gate, a *Admission) {
	g.mu.Lock()
	defer g.mu.Unlock()
	if a.released {
		return
	}
	a.released = true
	if a.handshake {
		g.handshakes--
	}
	g.total--
	if a.ip != "" {
		if g.perIP[a.ip]--; g.perIP[a.ip] <= 0 {
			delete(g.perIP, a.ip)
		}
	}
	if a.peer != "" {
		if g.perPeer[a.peer]--; g.perPeer[a.peer] <= 0 {
			delete(g.perPeer, a.peer)
		}
	}
}

// NodeConfig beschreibt einen lauschenden Knoten.
type NodeConfig struct {
	Accept AcceptConfig
	Hello  Hello
	RPC    RPCConfig
	Limits Limits // leer = DefaultLimits()
	// OnConn wird für jede fertige Verbindung aufgerufen (optional).
	OnConn func(*RPCConn)
	// RPCFunc liefert, falls gesetzt, statt RPC die Einstellungen jeder neuen Verbindung
	// (z. B. NodeRPC: eigene Tokens, die sich zur Laufzeit ändern).
	RPCFunc func() RPCConfig
}

// ServeListener nimmt Verbindungen an, wendet die Grenzen aus 9.2 an, tauscht HELLOs aus
// und startet die Aufrufschicht. Endet, wenn ctx endet oder der Listener schließt.
func ServeListener(ctx context.Context, ln net.Listener, svc *Service, cfg NodeConfig) error {
	if cfg.Limits == (Limits{}) {
		cfg.Limits = DefaultLimits()
	}
	g := NewGate(cfg.Limits)
	go func() {
		<-ctx.Done()
		ln.Close()
	}()
	local := cfg.Hello
	local.ManifestHash = svc.ManifestHash
	for {
		conn, err := ln.Accept()
		if err != nil {
			if ctx.Err() != nil {
				return nil
			}
			return err
		}
		a, ok := AdmitConn(g, conn.RemoteAddr())
		rpc := cfg.RPC
		if cfg.RPCFunc != nil {
			rpc = cfg.RPCFunc()
		}
		log := rpc.Audit
		if !ok {
			if log != nil {
				Audit(log, "rejected", nil, hostOf(conn.RemoteAddr()), RejectReason(g, conn.RemoteAddr()), time.Now())
			}
			conn.Close()
			continue
		}
		go func() {
			sc, err := AcceptHello(conn, cfg.Accept, local, func(h Hello) error {
				if !AdmitPeer(g, a, h.PeerID) {
					if log != nil {
						Audit(log, "rejected", []byte(h.PeerID), hostOf(conn.RemoteAddr()), "peer", time.Now())
					}
					return ErrHello
				}
				return nil
			})
			HandshakeDone(g, a)
			if err != nil {
				ReleaseConn(g, a)
				return
			}
			c := ServeRPC(sc, svc, rpc)
			if cfg.OnConn != nil {
				cfg.OnConn(c)
			}
			<-RPCDone(c)
			ReleaseConn(g, a)
		}()
	}
}
