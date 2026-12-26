package alligator

// Port mapping (SPEC 12.2, PLANUNG 67 step 4b.6, D7): with "portMapping": true the node asks
// the router per UPnP-IGD for a TCP forwarding of its own port (external port = own port,
// 1 h, renewed after 30 min, deleted at the end), with QUIC or the own DHT also for one of the UDP port
// (PLANUNG QU4i, DU11). The external addresses for TCP and QUIC become candidates for the reachability
// check (E2); they are published only after the dialbacks.

import (
	"context"
	"errors"
	"net/netip"
	"slices"
	"sync"
	"time"
)

const (
	// PortMapLease: lifetime of a forwarding (D7).
	PortMapLease = time.Hour
	// PortMapRenew: renew after this long.
	PortMapRenew = 30 * time.Minute
	// PortMapRetry: after a failure (no gateway, refused) try again after this long.
	PortMapRetry = 5 * time.Minute
	// PortMapTimeout: deadline for discovery and one request.
	PortMapTimeout = 5 * time.Second
)

// portMapTest: testing only, another place to search and shorter times.
type portMapTest struct {
	search                 igdSearch
	renew, retry, deadline time.Duration
}

// portMapper holds the external addresses of the forwardings for TCP and QUIC.
type portMapper struct {
	mu    sync.Mutex
	addrs [][]byte
	done  chan struct{} // closed when the loop has ended and deleted the forwardings
	test  portMapTest
}

func (m *portMapper) mapped() [][]byte {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.addrs
}

func (m *portMapper) set(addrs [][]byte) {
	m.mu.Lock()
	m.addrs = addrs
	m.mu.Unlock()
}

// portMapHeld are the forwardings to delete at the end: the last gateway asked and the ports it
// may forward.
type portMapHeld struct {
	g     igdGateway
	ports []igdPort
}

// mapOnce asks for a forwarding of each port; it returns the external addresses (of UDP ports only
// those in quic) and whether any port was forwarded. A port stays in h unless the gateway refused it:
// without an answer it may still have made the forwarding.
func mapOnce(ctx context.Context, h *portMapHeld, ports []igdPort, quic []uint16, deadline time.Duration) (addrs [][]byte, forwarded bool) {
	rctx, cancel := context.WithTimeout(ctx, deadline)
	ip, err := igdExternalIP(rctx, h.g)
	cancel()
	for _, p := range ports {
		if ctx.Err() != nil {
			break
		}
		if !slices.Contains(h.ports, p) {
			h.ports = append(h.ports, p)
		}
		rctx, cancel := context.WithTimeout(ctx, deadline)
		added := igdAddPort(rctx, h.g, p, PortMapLease, "alligator")
		cancel()
		if errors.Is(added, errIGDRefused) {
			h.ports = slices.DeleteFunc(h.ports, func(q igdPort) bool { return q == p })
		}
		if added != nil || err != nil {
			continue
		}
		forwarded = true
		if p.protocol == "TCP" {
			addrs = append(addrs, IPTCPMultiaddr(ip.AsSlice(), p.port))
		} else if slices.Contains(quic, p.port) {
			addrs = append(addrs, quicMultiaddr(netip.AddrPortFrom(ip, p.port)))
		}
	}
	return addrs, forwarded
}

// portMapLoop keeps the forwardings of the ports for TCP, for QUIC and for the DHT until ctx ends, then
// deletes them. QUIC and the DHT may share a port.
func portMapLoop(ctx context.Context, m *portMapper, tcp, quic, dht []uint16) {
	var ports []igdPort
	for _, p := range tcp {
		ports = append(ports, igdPort{"TCP", p})
	}
	for _, p := range slices.Concat(quic, dht) {
		if x := (igdPort{"UDP", p}); !slices.Contains(ports, x) {
			ports = append(ports, x)
		}
	}
	or := func(d, standard time.Duration) time.Duration {
		if d == 0 {
			return standard
		}
		return d
	}
	deadline := or(m.test.deadline, PortMapTimeout)
	var h portMapHeld
	found := false
	defer close(m.done)
	defer func() {
		m.set(nil)
		dctx, cancel := context.WithTimeout(context.Background(), deadline)
		defer cancel()
		for _, p := range h.ports {
			igdDeletePort(dctx, h.g, p)
		}
	}()
	for ctx.Err() == nil {
		wait := or(m.test.retry, PortMapRetry)
		if !found {
			sctx, cancel := context.WithTimeout(ctx, deadline)
			var g igdGateway
			g, found = findIGD(sctx, m.test.search)
			cancel()
			if found {
				// found again: what it forwards stays; another gateway: the old one lets it run out
				if h.g.control == nil || h.g.control.String() != g.control.String() {
					h.ports = nil
				}
				h.g = g
			}
		}
		if found {
			addrs, forwarded := mapOnce(ctx, &h, ports, quic, deadline)
			m.set(addrs)
			if forwarded {
				wait = or(m.test.renew, PortMapRenew)
			} else {
				found = false // look again next time
			}
		}
		select {
		case <-ctx.Done():
		case <-time.After(wait):
		}
	}
}
