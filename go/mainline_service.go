package alligator

// UDP side of the Mainline DHT (SPEC 2.5, PLANUNG DH23, DH24): sends the requests of the node,
// matches the answers and keeps a table of its own (dht_table.go with IDs of 20 bytes). The node is
// only a client: it answers nothing and stores nothing for others.
//
//   - An answer counts only from the address that was asked, with the ID of the request. Everything
//     else is dropped. A node comes into the table only with its answer.
//   - IPv4 only. All requests together: at most MainlineRate per second, more wait.
//   - Every search shows another random ID, so that nobody follows the node by its ID.
//
// Searches are in mainline_lookup.go, publishing and start contacts in mainline_run.go. Same
// behaviour as js/src/mainline-service.ts and rust/src/mainline_service.rs.

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"net"
	"net/netip"
	"slices"
	"strings"
	"sync"
	"time"
)

const (
	// MainlineTimeout is how long a request waits for its answer.
	MainlineTimeout = 1500 * time.Millisecond
	// MainlineRate: requests per second at most, all searches together.
	MainlineRate = 20
)

// MainlineServiceOptions is what StartMainline needs.
type MainlineServiceOptions struct {
	// IPs the node listens on over TCP and WebSocket; they decide where the socket is (MainlineIP).
	IPs []string
	// Port: UDP port; 0 = any.
	Port uint16
	// Now is for tests; nil = time.Now.
	Now func() time.Time
	// Clock is for tests: ms, never set back; nil = the time since the start.
	Clock func() int64
	// Timeout is for tests; 0 = MainlineTimeout.
	Timeout time.Duration
}

// MainlineAddress is where a request goes; with ID only an answer with this ID counts.
type MainlineAddress struct {
	IP   net.IP
	Port uint16
	ID   []byte
}

// mainlineOpen is an open request: where it went and who waits; a closed channel = no answer.
type mainlineOpen struct {
	to   netip.AddrPort
	done chan MainlineAnswer
}

// MainlineService is the running client of a node; CloseMainline stops it.
type MainlineService struct {
	Options MainlineServiceOptions
	Port    uint16 // UDP port
	// Loopback: the socket is on 127.0.0.1. No packet leaves the machine, and no name is looked up.
	Loopback bool

	conn     *net.UDPConn
	start    time.Time
	stop     chan struct{}
	running  sync.WaitGroup
	searches chan struct{}

	mu       sync.Mutex // for everything below
	table    *DHTTable
	open     map[string]*mainlineOpen
	sent     []int64 // times of the last requests (clock)
	searched int64   // when a search last began (clock); -1 = never
	silent   bool    // the last search has reached nobody: the contacts are worth nothing
	closed   bool
}

// MainlineRandomID is a random ID to show to others, or a random target.
func MainlineRandomID() []byte { return dhtRandom(MainlineIDLength) }

// MainlineIP is where the socket is, from the IPs the node listens on: its first IPv4 address, first
// those that are not loopback. Without one 0.0.0.0, but a node that listens on nothing but loopback
// stays there.
func MainlineIP(ips []string) string {
	list := DHTListenIPs(ips)
	loopback := func(ip string) bool { return ipScope(dhtCanonicalIP(net.ParseIP(ip))) == ScopeLoopback }
	v4 := func(ip string) bool { return !strings.Contains(ip, ":") }
	if len(list) > 0 && !slices.ContainsFunc(list, func(ip string) bool { return !loopback(ip) }) {
		if i := slices.IndexFunc(list, v4); i >= 0 {
			return list[i]
		}
		return "127.0.0.1"
	}
	if i := slices.IndexFunc(list, func(ip string) bool { return v4(ip) && !loopback(ip) }); i >= 0 {
		return list[i]
	}
	return "0.0.0.0"
}

// mainlineTable: contacts per /24 as in the own DHT; loopback only for a socket on loopback.
func mainlineTable(loopback bool) *DHTTable {
	return NewDHTTable(MainlineRandomID(), DHTTableOptions{PerSubnet: DHTPerSubnet, Loopback: loopback})
}

// ErrMainlinePort: the UDP port from node.json is not available.
var ErrMainlinePort = errors.New("Mainline DHT: UDP port is not available")

// StartMainline opens the socket. ErrMainlinePort if Port is not available.
func StartMainline(o MainlineServiceOptions) (*MainlineService, error) {
	ip := MainlineIP(o.IPs)
	c, err := dhtBind(ip, o.Port)
	if err != nil {
		return nil, fmt.Errorf("%w: %d: %v", ErrMainlinePort, o.Port, err)
	}
	loopback := ipScope(dhtCanonicalIP(net.ParseIP(ip))) == ScopeLoopback
	s := &MainlineService{Options: o, Port: dhtPortOf(c), Loopback: loopback, conn: c, start: time.Now(), stop: make(chan struct{}),
		searches: make(chan struct{}, MainlineSearches), table: mainlineTable(loopback), open: map[string]*mainlineOpen{}, searched: -1}
	s.running.Add(1)
	go func() {
		defer s.running.Done()
		mainlineRead(s)
	}()
	return s, nil
}

// CloseMainline closes the socket; open requests end without an answer. Calling it more than once
// does nothing.
func CloseMainline(s *MainlineService) {
	s.mu.Lock()
	if s.closed {
		s.mu.Unlock()
		return
	}
	s.closed = true
	for key, o := range s.open {
		delete(s.open, key)
		close(o.done)
	}
	s.mu.Unlock()
	close(s.stop)
	s.conn.Close()
	s.running.Wait()
}

func mainlineNowMs(s *MainlineService) uint64 {
	if s.Options.Now != nil {
		return uint64(s.Options.Now().UnixMilli())
	}
	return uint64(time.Now().UnixMilli())
}

func mainlineClock(s *MainlineService) int64 {
	if s.Options.Clock != nil {
		return s.Options.Clock()
	}
	return time.Since(s.start).Milliseconds()
}

// mainlineRead reads until the socket is closed. Errors belong to single packets, as in dhtRead.
func mainlineRead(s *MainlineService) {
	b := make([]byte, BencodeMax+1) // a longer packet does not count
	for {
		n, from, err := s.conn.ReadFromUDPAddrPort(b)
		switch {
		case err == nil:
			mainlineReceive(s, b[:n], netip.AddrPortFrom(from.Addr().Unmap(), from.Port()))
		case errors.Is(err, net.ErrClosed):
			return
		default:
			select {
			case <-s.stop:
				return
			case <-time.After(time.Millisecond):
			}
		}
	}
}

func mainlineReceive(s *MainlineService, packet []byte, from netip.AddrPort) {
	a, ok := DecodeMainlineAnswer(packet)
	if !ok {
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	o := s.open[string(a.TxID)]
	if o == nil || o.to != from {
		return
	}
	delete(s.open, string(a.TxID))
	if !a.Refused {
		o.done <- a // has room for one
	}
	close(o.done)
}

// MainlineContactCount returns the number of contacts in the table.
func MainlineContactCount(s *MainlineService) int {
	s.mu.Lock()
	defer s.mu.Unlock()
	return dhtContactCount(s.table)
}

// mainlineWait says how many ms the next request has to wait at at (clock) so that no second has
// more than MainlineRate; 0: it goes out now and is in sent from here on.
func mainlineWait(sent *[]int64, at int64) int64 {
	*sent = slices.DeleteFunc(*sent, func(t int64) bool { return at-t >= 1000 })
	if len(*sent) >= MainlineRate {
		return (*sent)[0] + 1000 - at
	}
	*sent = append(*sent, at)
	return 0
}

// mainlineTurn waits until a request may go out. False: ctx or the end came first.
func mainlineTurn(ctx context.Context, s *MainlineService) bool {
	for {
		s.mu.Lock()
		if s.closed || ctx.Err() != nil {
			s.mu.Unlock()
			return false
		}
		wait := mainlineWait(&s.sent, mainlineClock(s))
		s.mu.Unlock()
		if wait == 0 {
			return true
		}
		select {
		case <-ctx.Done():
		case <-s.stop:
		case <-time.After(time.Duration(wait) * time.Millisecond):
		}
	}
}

// mainlineMayAsk: may a request go to this address? The last check before the socket, wherever the
// address comes from: a node on loopback asks only loopback, every other one only public addresses.
func mainlineMayAsk(loopback bool, ip net.IP) bool {
	if loopback {
		return ipScope(ip) == ScopeLoopback
	}
	return ipScope(ip) == ScopePublic
}

// MainlineAsk sends a request showing the ID id and waits for the answer. False: none in time, an
// error, or not from the node that was meant. ctx ends only the waiting for a turn; the table
// learns how a request ended.
func MainlineAsk(ctx context.Context, s *MainlineService, to MainlineAddress, id []byte, q MainlineQuery) (MainlineAnswer, bool) {
	ip, ok := netip.AddrFromSlice(dhtCanonicalIP(to.IP))
	if !ok || !mainlineMayAsk(s.Loopback, dhtCanonicalIP(to.IP)) || !mainlineTurn(ctx, s) {
		return MainlineAnswer{}, false
	}
	txid := dhtRandom(4)
	o := &mainlineOpen{to: netip.AddrPortFrom(ip, to.Port), done: make(chan MainlineAnswer, 1)}
	s.mu.Lock()
	if s.closed {
		s.mu.Unlock()
		return MainlineAnswer{}, false
	}
	s.open[string(txid)] = o
	s.mu.Unlock()
	s.conn.WriteToUDPAddrPort(EncodeMainlineQuery(txid, id, q), o.to) // not sent counts like no answer
	timeout := s.Options.Timeout
	if timeout == 0 {
		timeout = MainlineTimeout
	}
	t := time.NewTimer(timeout)
	defer t.Stop()
	var a MainlineAnswer
	select {
	case a, ok = <-o.done:
	case <-t.C:
		ok = false
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	delete(s.open, string(txid))
	if s.closed {
		return MainlineAnswer{}, false
	}
	if ok && (to.ID == nil || bytes.Equal(a.ID, to.ID)) {
		mainlinePingLocked(s, DHTAnswered(s.table, mainlineNode(a.ID, to.IP, to.Port), mainlineNowMs(s)))
		return a, true
	}
	if to.ID != nil {
		mainlinePingLocked(s, DHTFailed(s.table, mainlineNode(to.ID, to.IP, to.Port)))
	}
	return MainlineAnswer{}, false
}

// mainlineNode is a node that an answer names, or the table has, in the form of dht_table.go.
func mainlineNode(id []byte, ip net.IP, port uint16) DHTNode {
	return DHTNode{ID: id, IP: ip, Port: port}
}

func mainlineAddressOf(n DHTNode) MainlineAddress {
	return MainlineAddress{IP: n.IP, Port: n.Port, ID: n.ID}
}

// mainlinePingLocked asks a contact that the table wants to know about. The caller holds s.mu.
func mainlinePingLocked(s *MainlineService, n *DHTNode) {
	if n == nil || s.closed {
		return
	}
	to := mainlineAddressOf(*n)
	s.running.Add(1)
	go func() {
		defer s.running.Done()
		MainlineAsk(context.Background(), s, to, MainlineRandomID(), MainlineQuery{Kind: MainlinePing})
	}()
}

// mainlineGo runs f in the background; CloseMainline waits for it. False: the client is closed.
func mainlineGo(s *MainlineService, f func()) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed {
		return false
	}
	s.running.Add(1)
	go func() {
		defer s.running.Done()
		f()
	}()
	return true
}
