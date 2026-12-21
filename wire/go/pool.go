package wire

// Verbindungen pro Peer-ID (Phase 2, Schritt 2.6; SPEC 5.2 und 9.2).
//
// Ein Pool hält alle Verbindungen eines Knotens, eigene und angenommene. Pro Peer gilt
// genau eine als bevorzugt: die, deren Initiator die bytewise kleinere Peer-ID hat
// (SPEC 5.2). Beide Seiten rechnen das gleich aus, ohne sich abzusprechen. Neue Aufrufe
// gehen über die bevorzugte; jede andere wird abgebaut (DrainRPC) und schließt, sobald
// sie keine offenen Aufrufe mehr hat. Gleichzeitige PoolGet zum selben Peer wählen nur
// einmal.
//
//	pool := wire.NewPool(selfID, dialPeer, 0)
//	wire.ServeListener(ctx, ln, svc, wire.NodeConfig{…, OnConn: func(c *wire.RPCConn) { wire.PoolAdd(pool, c) }})
//	conn, err := wire.PoolGet(ctx, pool, peerID)

import (
	"context"
	"errors"
	"sync"
	"time"
)

// ErrPoolClosed: Der Pool nimmt keine Verbindungen mehr an.
var ErrPoolClosed = errors.New("wire: Pool geschlossen")

// DialFunc baut eine Verbindung zum Peer auf (Handshake und ServeRPC).
type DialFunc func(ctx context.Context, peer PeerID) (*RPCConn, error)

// Pool hält die Verbindungen eines Knotens, gruppiert nach Peer-ID.
type Pool struct {
	Self       PeerID
	Dial       DialFunc
	DrainGrace time.Duration // 0 = DefaultDrainGrace

	mu      sync.Mutex
	conns   map[string][]*RPCConn // in der Reihenfolge der Aufnahme
	dialing map[string]*poolDial
	closed  bool
}

type poolDial struct {
	done chan struct{}
	err  error
}

// NewPool legt einen leeren Pool an.
func NewPool(self PeerID, dial DialFunc, drainGrace time.Duration) *Pool {
	return &Pool{Self: self, Dial: dial, DrainGrace: drainGrace, conns: map[string][]*RPCConn{}, dialing: map[string]*poolDial{}}
}

// smallerInitiated: Hat bei dieser Verbindung die kleinere Peer-ID gewählt?
func smallerInitiated(p *Pool, c *RPCConn) bool {
	if c.SC.Initiator {
		return p.Self < c.Peer // Strings vergleicht Go byteweise
	}
	return c.Peer < p.Self
}

// preferred wählt unter den offenen, nicht abgebauten Verbindungen die nach SPEC 5.2;
// gibt es mehrere mit demselben Initiator (Neuaufbau), die jüngste.
func preferred(p *Pool, list []*RPCConn) *RPCConn {
	var best *RPCConn
	for _, c := range list {
		if Closed(c) || Draining(c) {
			continue
		}
		if best == nil || smallerInitiated(p, c) || !smallerInitiated(p, best) {
			best = c
		}
	}
	return best
}

// settle wendet SPEC 5.2 an (p.mu ist gesperrt): alles außer der bevorzugten wird abgebaut.
func settle(p *Pool, key string) {
	var list []*RPCConn
	for _, c := range p.conns[key] {
		if !Closed(c) {
			list = append(list, c)
		}
	}
	if len(list) == 0 {
		delete(p.conns, key)
		return
	}
	p.conns[key] = list
	best := preferred(p, list)
	if best == nil {
		return
	}
	for _, c := range list {
		if c != best {
			DrainRPC(c, p.DrainGrace)
		}
	}
}

// PoolAdd nimmt eine Verbindung auf (eigene oder angenommene).
func PoolAdd(p *Pool, c *RPCConn) {
	key := string(c.Peer)
	p.mu.Lock()
	if p.closed {
		p.mu.Unlock()
		CloseRPC(c)
		return
	}
	p.conns[key] = append(p.conns[key], c)
	settle(p, key)
	p.mu.Unlock()
	go func() {
		<-c.done
		p.mu.Lock()
		settle(p, key)
		p.mu.Unlock()
	}()
}

// PoolPeek liefert die bevorzugte offene Verbindung zum Peer, ohne zu wählen.
func PoolPeek(p *Pool, peer PeerID) *RPCConn {
	p.mu.Lock()
	defer p.mu.Unlock()
	return preferred(p, p.conns[string(peer)])
}

// PoolGet liefert die bevorzugte offene Verbindung zum Peer oder baut eine auf.
// Gleichzeitige Aufrufe zum selben Peer wählen nur einmal.
func PoolGet(ctx context.Context, p *Pool, peer PeerID) (*RPCConn, error) {
	key := string(peer)
	for {
		p.mu.Lock()
		if p.closed {
			p.mu.Unlock()
			return nil, ErrPoolClosed
		}
		if c := preferred(p, p.conns[key]); c != nil {
			p.mu.Unlock()
			return c, nil
		}
		d, waiting := p.dialing[key]
		if !waiting {
			d = &poolDial{done: make(chan struct{})}
			p.dialing[key] = d
		}
		p.mu.Unlock()
		if !waiting {
			c, err := p.Dial(ctx, peer)
			if err == nil {
				PoolAdd(p, c)
			}
			p.mu.Lock()
			delete(p.dialing, key)
			p.mu.Unlock()
			d.err = err
			close(d.done)
		}
		select {
		case <-d.done:
		case <-ctx.Done():
			return nil, ctx.Err()
		}
		if d.err != nil {
			return nil, d.err
		}
		// nächste Runde liefert die bevorzugte (evtl. eine inzwischen angenommene)
	}
}

// PoolConns liefert alle offenen Verbindungen zum Peer (für Tests und Werkzeuge).
func PoolConns(p *Pool, peer PeerID) []*RPCConn {
	p.mu.Lock()
	defer p.mu.Unlock()
	var out []*RPCConn
	for _, c := range p.conns[string(peer)] {
		if !Closed(c) {
			out = append(out, c)
		}
	}
	return out
}

// PoolClose schließt alle Verbindungen; spätere PoolAdd schließen sofort.
func PoolClose(p *Pool) {
	p.mu.Lock()
	p.closed = true
	var all []*RPCConn
	for _, l := range p.conns {
		all = append(all, l...)
	}
	p.conns = map[string][]*RPCConn{}
	p.mu.Unlock()
	for _, c := range all {
		CloseRPC(c)
	}
}
