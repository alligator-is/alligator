package alligator

// Port mapping (SPEC 13.2, PLANUNG 67 step 4b.6, D7): with "portMapping": true the node asks
// the router per UPnP-IGD for a TCP forwarding of its own port (external port = own port,
// 1 h, renewed after 30 min, deleted at the end). The external address becomes a candidate
// for the reachability check (E2); it is published only after the dialbacks.

import (
	"context"
	"net/netip"
	"strconv"
	"sync"
	"time"

	"github.com/huin/goupnp/dcps/internetgateway2"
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

// igdClient is what the three WAN connection services of UPnP-IGD have in common.
type igdClient interface {
	AddPortMappingCtx(ctx context.Context, remoteHost string, extPort uint16, proto string, intPort uint16, intClient string, enabled bool, desc string, lease uint32) error
	DeletePortMappingCtx(ctx context.Context, remoteHost string, extPort uint16, proto string) error
	GetExternalIPAddressCtx(ctx context.Context) (string, error)
}

type igdGateway struct {
	c     igdClient
	local string // own IP towards the gateway
}

// findGateway searches a gateway per SSDP (D7).
func findGateway(ctx context.Context) (igdGateway, bool) {
	ctx, cancel := context.WithTimeout(ctx, PortMapTimeout)
	defer cancel()
	if cs, _, err := internetgateway2.NewWANIPConnection2ClientsCtx(ctx); err == nil && len(cs) > 0 {
		return igdGateway{cs[0], cs[0].LocalAddr().String()}, true
	}
	if cs, _, err := internetgateway2.NewWANIPConnection1ClientsCtx(ctx); err == nil && len(cs) > 0 {
		return igdGateway{cs[0], cs[0].LocalAddr().String()}, true
	}
	if cs, _, err := internetgateway2.NewWANPPPConnection1ClientsCtx(ctx); err == nil && len(cs) > 0 {
		return igdGateway{cs[0], cs[0].LocalAddr().String()}, true
	}
	return igdGateway{}, false
}

// portMapper holds the external addresses of the forwardings.
type portMapper struct {
	mu    sync.Mutex
	addrs [][]byte
	done  chan struct{} // closed when the loop has ended and deleted the forwardings
}

func (m *portMapper) mapped() [][]byte {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.addrs
}

// mapOnce asks for a forwarding of each port; it returns the external addresses.
func mapOnce(ctx context.Context, g igdGateway, ports []uint16) [][]byte {
	var out [][]byte
	rctx, cancel := context.WithTimeout(ctx, PortMapTimeout)
	defer cancel()
	ext, err := g.c.GetExternalIPAddressCtx(rctx)
	ip, perr := netip.ParseAddr(ext)
	for _, p := range ports {
		if g.c.AddPortMappingCtx(rctx, "", p, "TCP", p, g.local, true, "alligator", uint32(PortMapLease/time.Second)) != nil {
			continue
		}
		if err == nil && perr == nil {
			proto := "ip4"
			if ip.Unmap().Is6() {
				proto = "ip6"
			}
			if a, err := ParseMultiaddr("/" + proto + "/" + ip.Unmap().String() + "/tcp/" + strconv.Itoa(int(p))); err == nil {
				out = append(out, a)
			}
		}
	}
	return out
}

// portMapLoop keeps the forwardings until ctx ends, then deletes them.
func portMapLoop(ctx context.Context, m *portMapper, ports []uint16) {
	var g igdGateway
	found := false
	defer close(m.done)
	defer func() {
		if found {
			dctx, cancel := context.WithTimeout(context.Background(), PortMapTimeout)
			for _, p := range ports {
				g.c.DeletePortMappingCtx(dctx, "", p, "TCP")
			}
			cancel()
		}
	}()
	for ctx.Err() == nil {
		wait := PortMapRetry
		if !found {
			g, found = findGateway(ctx)
		}
		if found {
			addrs := mapOnce(ctx, g, ports)
			m.mu.Lock()
			m.addrs = addrs
			m.mu.Unlock()
			if len(addrs) > 0 {
				wait = PortMapRenew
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
