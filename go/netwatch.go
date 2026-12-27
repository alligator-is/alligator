package alligator

// Noticing a network change (PLANUNG VM14, step 4f.7): every 5 s the node reads the addresses
// of its interfaces, without network traffic. A change is a different set of addresses (their
// order does not count) that is still there at the next read, so a short flap causes nothing;
// or that all direct connections over the network were lost within 5 s (at least two, without
// $goaway), which counts at once. The node acts at most once per hold-off: 60 s after a
// change, doubled with each further change up to 30 min; once the hold-off has passed without
// a change for another 30 min, back to 60 s. What the node does on a change is in
// netchange.go.
//
// Same in TS (netwatch.ts) and Rust (netwatch.rs).

import (
	"errors"
	"net"
	"slices"
	"syscall"
	"time"
)

const (
	// NetTick: how often the node reads its interfaces (VM14); a change counts at the second read,
	// so after 5 to 10 s (NW1).
	NetTick = 5 * time.Second
	// NetLostWindow: all direct connections lost within this time count as a network change
	// (VM14).
	NetLostWindow = 5 * time.Second
	// NetLostMin: at least this many lost connections for that (one alone says nothing about
	// the own network).
	NetLostMin = 2
	// NetHoldMin: shortest time between two network changes the node acts on.
	NetHoldMin = 60 * time.Second
	// NetHoldMax: longest time between two network changes the node acts on; this long quiet
	// after the hold-off resets it to NetHoldMin.
	NetHoldMax = 30 * time.Minute
)

// NetWatch is the state of the watch: the addresses at the last change acted on (or at the
// start), a new set read once and waiting for the next read (Seen; nil = none, an empty set
// read is an empty, non-nil list), when the node last acted (zero = never), the current
// hold-off, whether lost connections are waiting to count, and the times of lost connections
// within the window.
type NetWatch struct {
	Last        []string
	Seen        []string
	At          time.Time
	Hold        time.Duration
	LostPending bool
	Lost        []time.Time
}

// InterfaceAddrs returns the addresses of the own interfaces, without loopback, sorted and
// without duplicates.
func InterfaceAddrs() ([]string, error) {
	addrs, err := net.InterfaceAddrs()
	if err != nil {
		return nil, err
	}
	var out []string
	for _, a := range addrs {
		var ip net.IP
		switch v := a.(type) {
		case *net.IPNet:
			ip = v.IP
		case *net.IPAddr:
			ip = v.IP
		default:
			continue
		}
		if ip != nil && !ip.IsLoopback() {
			out = append(out, ip.String())
		}
	}
	return NormAddrs(out), nil
}

// OwnAddr: does the machine still have this address? A socket can only be bound to one it has; nothing
// is sent. True when that cannot be told, as for a link-local one without its zone.
func OwnAddr(ip net.IP, zone string) bool {
	if ip == nil || ip.IsUnspecified() || ip.IsLoopback() || ip.To4() == nil && ip.IsLinkLocalUnicast() && zone == "" {
		return true
	}
	s, err := net.ListenUDP("udp", &net.UDPAddr{IP: ip, Zone: zone})
	if err == nil {
		s.Close()
		return true
	}
	var e syscall.Errno
	const wsaAddrNotAvail = 10049 // Windows; Go names it differently there
	return !errors.As(err, &e) || e != syscall.EADDRNOTAVAIL && e != wsaAddrNotAvail
}

// NormAddrs: sorted and without duplicates, the order of the interfaces does not count.
// Never nil.
func NormAddrs(list []string) []string {
	out := append([]string{}, list...)
	slices.Sort(out)
	return slices.Compact(out)
}

// SameAddrs: the same set of addresses?
func SameAddrs(a, b []string) bool {
	return slices.Equal(NormAddrs(a), NormAddrs(b))
}

// NewNetWatch returns a watch that starts with the given addresses (no change at the start).
func NewNetWatch(list []string) *NetWatch {
	return &NetWatch{Last: NormAddrs(list), Hold: NetHoldMin}
}

// NetSettled: is this set of addresses, different from the one last acted on, read a second time? Then
// addresses that are gone are gone, also while the hold-off runs (NW2). Asked before NetCheck.
func NetSettled(w *NetWatch, list []string) bool {
	return w.Seen != nil && SameAddrs(list, w.Seen)
}

// NetCheck is called after reading the interfaces: true when the node acts on a network
// change now. A new set counts once it is read a second time; within the hold-off it waits
// for a later read; if the addresses are back by then, nothing. Lost connections (NetLost)
// count without a second read.
func NetCheck(w *NetWatch, list []string, now time.Time) bool {
	l := NormAddrs(list)
	if !w.LostPending {
		if SameAddrs(l, w.Last) {
			w.Seen = nil
			return false
		}
		if w.Seen == nil || !SameAddrs(l, w.Seen) {
			w.Seen = l // first read of a new set: still there at the next one?
			return false
		}
	}
	acted := !w.At.IsZero()
	since := now.Sub(w.At)
	if acted && since < w.Hold {
		return false
	}
	// changes in a row: doubled hold-off; 30 min quiet after it: back to the shortest
	if acted && since < w.Hold+NetHoldMax {
		w.Hold = min(w.Hold*2, NetHoldMax)
	} else {
		w.Hold = NetHoldMin
	}
	w.At = now
	w.Last = l
	w.Seen = nil
	w.LostPending = false
	return true
}

// NetLost: a direct connection over the network was lost (no $goaway); open is the number
// still open. True when that makes all of them lost within 5 s, at least two: then NetCheck
// counts it as a change.
func NetLost(w *NetWatch, now time.Time, open int) bool {
	var lost []time.Time
	for _, t := range w.Lost {
		if now.Sub(t) < NetLostWindow {
			lost = append(lost, t)
		}
	}
	w.Lost = append(lost, now)
	if open > 0 || len(w.Lost) < NetLostMin {
		return false
	}
	w.Lost = nil
	w.LostPending = true
	return true
}
