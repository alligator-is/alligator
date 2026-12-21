package alligator

// Reachability of the own node (SPEC 13.2, PLANUNG 67 step 4b.2, E1–E6): helpers are
// connected peers that offer node.nat.dialback; three of them dial each candidate back,
// the majority decides; only addresses that work stay in the own record.

import (
	"bytes"
	"context"
	"net/netip"
	"slices"
	"strconv"
	"time"
)

const (
	// ReachHelpers answer per candidate; two equal answers decide (E3).
	ReachHelpers = 3
	// ReachCallTimeout is the deadline for one node.nat.dialback (E3).
	ReachCallTimeout = 10 * time.Second
	// ReachMaxCandidates: at most this many candidates (E2).
	ReachMaxCandidates = 8
	// ReachEvery: a new check after this long, after unknown already after ReachRetry (E1).
	ReachEvery = 30 * time.Minute
	ReachRetry = 5 * time.Minute
	// ReachTick: how often the node looks whether a check is due (no traffic, E1).
	ReachTick = 30 * time.Second

	ReachPublic  = "public"
	ReachPrivate = "private"
	ReachUnknown = "unknown"
)

// Reach is the result of a check (E3).
type Reach struct {
	State       string
	Reachable   [][]byte
	Unreachable [][]byte
}

// NatHelpers returns connected peers that offer node.nat.dialback, one per peer ID (E1).
func NatHelpers(ctx context.Context, conns []*RPCConn) []*RPCConn {
	var out []*RPCConn
	seen := map[PeerID]bool{}
	for _, c := range conns {
		if c.Peer == "" || seen[c.Peer] || Closed(c) {
			continue
		}
		cctx, cancel := context.WithTimeout(ctx, ReachCallTimeout)
		ms, err := RemoteManifest(cctx, c)
		cancel()
		if err != nil {
			continue
		}
		if _, ok := FindMethod(ms, "node.nat.dialback"); ok {
			seen[c.Peer] = true
			out = append(out, c)
		}
	}
	return out
}

func containsAddr(list [][]byte, a []byte) bool {
	return slices.ContainsFunc(list, func(x []byte) bool { return bytes.Equal(x, a) })
}

// ReachCandidates (E2): the public addresses of the record and every public IP the
// helpers observed, with every own TCP port; at most 8, without duplicates.
func ReachCandidates(record, observed [][]byte, ports []uint16) [][]byte {
	var out [][]byte
	add := func(a []byte) {
		if !containsAddr(out, a) && len(out) < ReachMaxCandidates {
			out = append(out, a)
		}
	}
	for _, a := range record {
		cs, err := MultiaddrComponents(a)
		if err == nil && AddrScope(a) == ScopePublic && len(cs) > 1 && cs[1].Code == MaTCP {
			add(a)
		}
	}
	for _, o := range observed {
		cs, err := MultiaddrComponents(o)
		if err != nil || AddrScope(o) != ScopePublic || cs[0].Code != MaIP4 && cs[0].Code != MaIP6 {
			continue
		}
		ip, _ := netip.AddrFromSlice(cs[0].Value)
		proto := "ip4"
		if cs[0].Code == MaIP6 {
			proto = "ip6"
		}
		for _, p := range ports {
			if a, err := ParseMultiaddr("/" + proto + "/" + ip.String() + "/tcp/" + strconv.Itoa(int(p))); err == nil {
				add(a)
			}
		}
	}
	return out
}

// ReachRecord: the addresses of the own record after a check (E4): without the unreachable
// ones, plus reachable candidates; at most 16 (limit of the record, 9.2).
func ReachRecord(record [][]byte, r Reach) [][]byte {
	out := [][]byte{}
	for _, a := range record {
		if !containsAddr(r.Unreachable, a) {
			out = append(out, a)
		}
	}
	for _, a := range r.Reachable {
		if !containsAddr(out, a) {
			out = append(out, a)
		}
	}
	if len(out) > 16 {
		out = out[:16]
	}
	return out
}

// ObservedAddrs asks the helpers for the addresses they see (node.nat.observed).
func ObservedAddrs(ctx context.Context, helpers []*RPCConn) [][]byte {
	var out [][]byte
	for _, h := range helpers {
		cctx, cancel := context.WithTimeout(ctx, ReachCallTimeout)
		v, err := InvokeName(cctx, h, "node.nat.observed", nil)
		cancel()
		if b, ok := v.([]byte); err == nil && ok {
			out = append(out, b)
		}
	}
	return out
}

// CheckReach checks the candidates with three helpers each (E3). With fewer than three
// helpers nothing is checked and the state is unknown.
func CheckReach(ctx context.Context, helpers []*RPCConn, candidates [][]byte) Reach {
	r := Reach{State: ReachUnknown}
	if len(helpers) < ReachHelpers {
		return r
	}
	for _, ma := range candidates {
		answers := make(chan any, ReachHelpers)
		for _, h := range helpers[:ReachHelpers] {
			go func() {
				cctx, cancel := context.WithTimeout(ctx, ReachCallTimeout)
				defer cancel()
				v, err := InvokeName(cctx, h, "node.nat.dialback", []any{ma})
				if err != nil {
					v = nil // errors do not count (E3)
				}
				answers <- v
			}()
		}
		yes, no := 0, 0
		for range ReachHelpers {
			switch <-answers {
			case true:
				yes++
			case false:
				no++
			}
		}
		if yes >= 2 {
			r.Reachable = append(r.Reachable, ma)
		} else if no >= 2 {
			r.Unreachable = append(r.Unreachable, ma)
		}
	}
	switch {
	case len(r.Reachable) > 0:
		r.State = ReachPublic
	case len(candidates) > 0 && len(r.Unreachable) == len(candidates):
		r.State = ReachPrivate
	}
	return r
}

// reachLoop checks the reachability when it is due (E1) and keeps the own record and
// admin.status up to date (E4, E5). With announce in node.json the record stays.
func reachLoop(ctx context.Context, rec *ownRecord, ports []uint16) {
	admin, base := rec.admin, rec.base
	var last time.Time
	state := ""
	t := time.NewTicker(ReachTick)
	defer t.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-t.C:
		}
		wait := ReachEvery
		if state == ReachUnknown {
			wait = ReachRetry
		}
		conns := admin.Conns()
		if state != "" && time.Since(last) < wait || len(conns) < ReachHelpers {
			continue
		}
		helpers := NatHelpers(ctx, conns)
		if len(helpers) < ReachHelpers {
			continue
		}
		observed := ObservedAddrs(ctx, helpers[:ReachHelpers])
		cands := base
		if rec.mapper != nil { // forwarded addresses are candidates too (D7)
			cands = append(slices.Clone(base), rec.mapper.mapped()...)
		}
		r := CheckReach(ctx, helpers, ReachCandidates(cands, observed, ports))
		rec.setDirect(r.State, ReachRecord(base, r))
		last, state = time.Now(), r.State
	}
}
