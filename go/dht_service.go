package alligator

// UDP service of the own DHT (SPEC 2.3, PLANUNG DH2, DH3, DH5, DH6, DH10, DH11, DH16): sends
// requests of the node, matches their answers, keeps the routing table (dht_table.go) and, as
// server, answers the requests of others from the table and the store (dht_store.go).
//
//   - One request, one answer, no handshake; nothing is ever sent again. A packet that is not
//     exactly right is dropped without an answer.
//   - A server signs its answers, names itself in its requests and stores entries. A client only
//     asks: it answers nothing, names nothing and stores nothing.
//   - Whoever is named, by itself or by another, gets a ping first and comes into the table only
//     with its signed answer.
//
// Search, publishing and start contacts are not here (step 4d.4). Same behaviour as
// js/src/dht-service.ts and rust/src/dht_service.rs.

import (
	"context"
	"crypto/rand"
	"errors"
	"fmt"
	"net"
	"net/netip"
	"slices"
	"strconv"
	"sync"
	"time"
)

const (
	// DHTTimeout is how long a request waits for its answer.
	DHTTimeout = 2 * time.Second
	// DHTSweep is how often a server drops expired entries.
	DHTSweep = time.Minute
	// dhtPortTries: attempts to find one free port for all addresses.
	dhtPortTries = 10
	// dhtReadBuffer: larger than any packet of the DHT; what is longer is cut and dropped.
	dhtReadBuffer = 2048
	// dhtReadErrors: so many errors in a row are single packets; beyond, reading pauses a little.
	dhtReadErrors = 100
)

// Why a request got no answer.
var (
	// ErrDHTTimeout: no answer in time.
	ErrDHTTimeout = errors.New("alligator: DHT: no answer in time")
	// ErrDHTAnswer: the answer is not valid.
	ErrDHTAnswer = errors.New("alligator: DHT: the answer is not valid")
	// ErrDHTClosed: the node is closed.
	ErrDHTClosed = errors.New("alligator: DHT: the node is closed")
	// ErrDHTAddress: no socket for this address.
	ErrDHTAddress = errors.New("alligator: DHT: no socket for this address")
)

// DHTServiceOptions is what StartDHT needs.
type DHTServiceOptions struct {
	Identity Identity
	// KNet is the network key, NetKey(appKey).
	KNet []byte
	// IPs to listen on (DHTListenIPs); empty: every address, IPv6 only if there is any.
	IPs []string
	// Port is the UDP port, the same on every IP; 0: any.
	Port uint16
	// OrAnyPort: take any port if Port is not available ("port": null); otherwise that is an error.
	OrAnyPort bool
	// Server: whether the node is a server now (DH2); asked every time it matters.
	Server func() bool
	// TCPPort is the own TCP port for ping; 0: none.
	TCPPort uint16
	// LAN: take private addresses too ("scope": "lan").
	LAN bool
	// PerSubnet: public contacts per /24 or /48 and bucket; 0 = no limit.
	PerSubnet int
	// RequestsPerIP and second, StoresPerIP and minute; 0 = default.
	RequestsPerIP, StoresPerIP int
	// Entries for others in total; nil = default, 0 = none.
	Entries *int
	// Now is for tests; nil = time.Now.
	Now func() time.Time
	// Clock is for tests: ms of a clock that is never set back.
	Clock func() int64
	// Timeout is for tests; 0 = DHTTimeout.
	Timeout time.Duration
}

// DHTAddress is where a request goes. Without PeerID the first valid answer counts, whoever
// signed it.
type DHTAddress struct {
	IP     net.IP
	Port   uint16
	PeerID PeerID
}

// dhtOpen is an open request: where it went and what must come back.
type dhtOpen struct {
	ip     net.IP
	port   uint16
	kind   string
	peerID PeerID
	done   chan dhtOutcome // buffered; whoever takes it out of DHTService.open sends once
}

type dhtOutcome struct {
	answer DHTAnswer
	err    error
}

// dhtBound is a socket on one address.
type dhtBound struct {
	conn *net.UDPConn
	ip   net.IP
}

// DHTService is the running service of a node; CloseDHT stops it.
type DHTService struct {
	Options DHTServiceOptions
	// Port is the UDP port.
	Port uint16
	// PortTaken is the wanted port that was not available, if Port is another one; 0 = none.
	PortTaken uint16

	kDHT    []byte
	sockets []dhtBound
	stop    chan struct{}
	running sync.WaitGroup
	start   time.Time

	mu     sync.Mutex // for everything below
	table  *DHTTable
	store  *DHTStore // entries for others; empty as client
	guard  *DHTGuard
	open   map[string]*dhtOpen
	pings  map[string]struct{} // nodes with an open ping
	closed bool
}

// DHTListenIPs returns the IPs for the DHT out of those the node listens on over TCP: each once
// (::ffff:a.b.c.d as IPv4), and without those that 0.0.0.0 or :: covers already.
func DHTListenIPs(ips []string) []string {
	var list []string
	for _, ip := range ips {
		if t := dhtCanonicalIP(net.ParseIP(ip)).String(); !slices.Contains(list, t) {
			list = append(list, t)
		}
	}
	out := []string{}
	for _, ip := range list {
		wildcard := "::"
		if net.ParseIP(ip).To4() != nil {
			wildcard = "0.0.0.0"
		}
		if ip == wildcard || !slices.Contains(list, wildcard) {
			out = append(out, ip)
		}
	}
	return out
}

func dhtBind(ip string, port uint16) (*net.UDPConn, error) {
	network := "udp6" // IPv6 only, also on ::
	if net.ParseIP(ip).To4() != nil {
		network = "udp4"
	}
	c, err := net.ListenPacket(network, net.JoinHostPort(ip, strconv.Itoa(int(port))))
	if err != nil {
		return nil, err
	}
	return c.(*net.UDPConn), nil
}

func dhtPortOf(c *net.UDPConn) uint16 { return uint16(c.LocalAddr().(*net.UDPAddr).Port) }

// dhtEveryIP: every address, IPv6 only if this machine has it.
func dhtEveryIP() []string {
	if c, err := dhtBind("::", 0); err == nil {
		c.Close()
		return []string{"0.0.0.0", "::"}
	}
	return []string{"0.0.0.0"}
}

// dhtBindAll opens one socket per IP, all with the same port; with 0 the first one gets any.
func dhtBindAll(ips []string, port uint16) ([]dhtBound, error) {
	var out []dhtBound
	for _, ip := range ips {
		at := port
		if port == 0 && len(out) > 0 {
			at = dhtPortOf(out[0].conn)
		}
		c, err := dhtBind(ip, at)
		if err != nil {
			for _, b := range out {
				b.conn.Close()
			}
			return nil, err
		}
		out = append(out, dhtBound{c, dhtCanonicalIP(net.ParseIP(ip))})
	}
	return out, nil
}

// StartDHT opens the sockets and starts the service.
func StartDHT(o DHTServiceOptions) (*DHTService, error) {
	ips := o.IPs
	if len(ips) == 0 {
		ips = dhtEveryIP()
	}
	var sockets []dhtBound
	for i := 0; sockets == nil; i++ {
		port := o.Port
		if i > 0 {
			port = 0
		}
		var err error
		if sockets, err = dhtBindAll(ips, port); err != nil && ((o.Port != 0 && !o.OrAnyPort) || i >= dhtPortTries) {
			return nil, fmt.Errorf("DHT: UDP port %d is not available: %w", o.Port, err)
		}
	}
	limits := DefaultDHTGuardLimits()
	if o.RequestsPerIP > 0 {
		limits.RequestsPerIP = o.RequestsPerIP
	}
	if o.StoresPerIP > 0 {
		limits.StoresPerIP = o.StoresPerIP
	}
	loopback := !slices.ContainsFunc(sockets, func(b dhtBound) bool { return ipScope(b.ip) != ScopeLoopback })
	s := &DHTService{
		Options: o,
		Port:    dhtPortOf(sockets[0].conn),
		kDHT:    DHTPacketKey(o.KNet),
		sockets: sockets,
		stop:    make(chan struct{}),
		start:   time.Now(),
		table:   NewDHTTable(DHTNodeID(o.KNet, o.Identity.PeerID), DHTTableOptions{PerSubnet: o.PerSubnet, LAN: o.LAN, Loopback: loopback}),
		store:   dhtEmptyStore(o),
		guard:   NewDHTGuard(limits),
		open:    map[string]*dhtOpen{},
		pings:   map[string]struct{}{},
	}
	if o.Port != 0 && s.Port != o.Port {
		s.PortTaken = o.Port
	}
	for _, b := range sockets {
		s.running.Add(1)
		go func() {
			defer s.running.Done()
			dhtRead(s, b)
		}()
	}
	s.running.Add(1)
	go func() {
		defer s.running.Done()
		t := time.NewTicker(DHTSweep)
		defer t.Stop()
		for {
			select {
			case <-s.stop:
				return
			case <-t.C:
				if dhtIsServer(s) {
					s.mu.Lock()
					DHTStoreSweep(s.store, dhtNowMs(s))
					s.mu.Unlock()
				}
			}
		}
	}()
	return s, nil
}

// CloseDHT closes the sockets; open requests end with ErrDHTClosed. Calling it more than once
// does nothing.
func CloseDHT(s *DHTService) {
	s.mu.Lock()
	if s.closed {
		s.mu.Unlock()
		return
	}
	s.closed = true
	for key, o := range s.open {
		delete(s.open, key)
		o.done <- dhtOutcome{err: ErrDHTClosed}
	}
	s.mu.Unlock()
	close(s.stop)
	for _, b := range s.sockets {
		b.conn.Close()
	}
	s.running.Wait()
}

func dhtEmptyStore(o DHTServiceOptions) *DHTStore {
	n := DHTMaxStored
	if o.Entries != nil {
		n = *o.Entries
	}
	return NewDHTStore(n, DHTMaxStoredPerIP)
}

func dhtNow(s *DHTService) time.Time {
	if s.Options.Now != nil {
		return s.Options.Now()
	}
	return time.Now()
}

func dhtNowMs(s *DHTService) uint64 { return uint64(dhtNow(s).UnixMilli()) }

func dhtClock(s *DHTService) int64 {
	if s.Options.Clock != nil {
		return s.Options.Clock()
	}
	return time.Since(s.start).Milliseconds()
}

// dhtIsServer is the role now. A client keeps nothing for others: what it had stored as server
// is gone. Call it without holding mu.
func dhtIsServer(s *DHTService) bool {
	on := s.Options.Server()
	if !on {
		s.mu.Lock()
		if len(s.store.Entries) > 0 {
			s.store = dhtEmptyStore(s.Options)
		}
		s.mu.Unlock()
	}
	return on
}

// DHTStatus is what the service is doing.
type DHTStatus struct {
	Server   bool
	Port     uint16 // UDP port
	Contacts int    // in the table
	Stored   int    // entries for others
}

// DHTStatusOf returns role, UDP port, contacts in the table and entries for others.
func DHTStatusOf(s *DHTService) DHTStatus {
	server := dhtIsServer(s)
	s.mu.Lock()
	defer s.mu.Unlock()
	st := DHTStatus{Server: server, Port: s.Port, Stored: len(s.store.Entries)}
	for _, b := range s.table.Buckets {
		st.Contacts += len(b.Contacts)
	}
	return st
}

// dhtSocketFor returns the socket that reaches ip: same family, and loopback only from loopback.
func dhtSocketFor(s *DHTService, ip net.IP) *net.UDPConn {
	if len(ip) != net.IPv4len && len(ip) != net.IPv6len {
		return nil
	}
	loopback := ipScope(ip) == ScopeLoopback
	for _, b := range s.sockets {
		if len(b.ip) == len(ip) && (b.ip.IsUnspecified() || (ipScope(b.ip) == ScopeLoopback) == loopback) {
			return b.conn
		}
	}
	return nil
}

func dhtNodeOf(s *DHTService, peer PeerID, ip net.IP, port, tcpPort uint16) DHTNode {
	return DHTNode{ID: DHTNodeID(s.Options.KNet, peer), PeerID: peer, IP: ip, Port: port, TCPPort: tcpPort}
}

func dhtRandom(n int) []byte {
	b := make([]byte, n)
	rand.Read(b)
	return b
}

// dhtSend sends a request and waits for its answer or the deadline; the table does not learn of it.
func dhtSend(ctx context.Context, s *DHTService, to DHTAddress, q DHTQuery) (DHTAnswer, error) {
	ip := dhtCanonicalIP(to.IP)
	conn := dhtSocketFor(s, ip)
	if conn == nil {
		return DHTAnswer{}, ErrDHTAddress
	}
	r := DHTRequest{TxID: dhtRandom(DHTTxIDLen), T: uint64(dhtNow(s).Unix()), Query: q}
	if dhtIsServer(s) {
		r.Sender = &DHTSender{PeerID: s.Options.Identity.PeerID, TCPPort: s.Options.TCPPort}
	}
	message, err := EncodeDHTRequest(r)
	if err != nil {
		return DHTAnswer{}, err
	}
	packet, err := SealDHTPacket(s.kDHT, message, dhtRandom(12))
	if err != nil {
		return DHTAnswer{}, err
	}
	key := string(r.TxID)
	o := &dhtOpen{ip: ip, port: to.Port, kind: q.Kind, peerID: to.PeerID, done: make(chan dhtOutcome, 1)}
	s.mu.Lock()
	if s.closed {
		s.mu.Unlock()
		return DHTAnswer{}, ErrDHTClosed
	}
	s.open[key] = o
	s.mu.Unlock()
	addr, _ := netip.AddrFromSlice(ip)
	conn.WriteToUDPAddrPort(packet, netip.AddrPortFrom(addr, to.Port)) // not sent counts like no answer
	timeout := s.Options.Timeout
	if timeout == 0 {
		timeout = DHTTimeout
	}
	t := time.NewTimer(timeout)
	defer t.Stop()
	select {
	case r := <-o.done:
		return r.answer, r.err
	case <-t.C:
		err = ErrDHTTimeout
	case <-ctx.Done():
		err = ctx.Err()
	}
	s.mu.Lock()
	delete(s.open, key)
	s.mu.Unlock()
	select {
	case r := <-o.done: // came in the same moment
		return r.answer, r.err
	default:
		return DHTAnswer{}, err
	}
}

// dhtSettle tells the table how a request ended and asks whom it names next.
func dhtSettle(s *DHTService, to DHTAddress, a DHTAnswer, err error) {
	if err != nil {
		if to.PeerID != "" && (err == ErrDHTTimeout || err == ErrDHTAnswer) {
			s.mu.Lock()
			next := DHTFailed(s.table, dhtNodeOf(s, to.PeerID, to.IP, to.Port, 0))
			s.mu.Unlock()
			dhtPing(s, next)
		}
		return
	}
	// TCPPort is 0 except in the answer to ping, and 0 keeps the known one
	s.mu.Lock()
	next := DHTAnswered(s.table, dhtNodeOf(s, a.PeerID, to.IP, to.Port, a.Reply.TCPPort), dhtNowMs(s))
	s.mu.Unlock()
	dhtPing(s, next)
	for _, c := range a.Reply.Contacts {
		DHTHint(s, c)
	}
}

// dhtPing asks a node that the table wants to know about, if it has no open ping and the limit
// allows it. It does not wait for the answer.
func dhtPing(s *DHTService, node *DHTNode) {
	if node == nil || dhtSocketFor(s, node.IP) == nil {
		return
	}
	key := string(node.ID) + string(node.IP) + ":" + strconv.Itoa(int(node.Port))
	s.mu.Lock()
	defer s.mu.Unlock()
	if _, open := s.pings[key]; s.closed || open || !DHTAdmitPing(s.guard, dhtClock(s)) {
		return
	}
	s.pings[key] = struct{}{}
	s.running.Add(1)
	go func() {
		defer s.running.Done()
		to := DHTAddress{IP: node.IP, Port: node.Port, PeerID: node.PeerID}
		a, err := dhtSend(context.Background(), s, to, DHTQuery{Kind: DHTPing})
		s.mu.Lock()
		delete(s.pings, key) // before the table, which may ask the same node again
		s.mu.Unlock()
		dhtSettle(s, to, a, err)
	}()
}

// DHTHint: someone has named a server. That is only a hint: it gets a ping if the table has use
// for it, and only its signed answer brings it into the table.
func DHTHint(s *DHTService, c DHTContact) {
	s.mu.Lock()
	next := DHTCandidate(s.table, dhtNodeOf(s, c.PeerID, c.IP, c.Port, 0))
	s.mu.Unlock()
	dhtPing(s, next)
}

// DHTAsk asks the node at an address and returns its signed answer. The table learns from it:
// who answers comes in, who does not counts as failed, whom the answer names gets a ping. Fails
// with ErrDHTTimeout, ErrDHTAnswer, ErrDHTClosed, ErrDHTAddress or the error of ctx.
func DHTAsk(ctx context.Context, s *DHTService, to DHTAddress, q DHTQuery) (DHTAnswer, error) {
	a, err := dhtSend(ctx, s, to, q)
	dhtSettle(s, to, a, err)
	return a, err
}

// dhtRead reads until the socket is closed. Errors belong to single packets: Windows reports
// that an earlier packet found a closed port or that one was longer than the buffer.
func dhtRead(s *DHTService, at dhtBound) {
	b := make([]byte, dhtReadBuffer)
	for errs := 0; ; {
		n, from, err := at.conn.ReadFromUDPAddrPort(b)
		if err == nil {
			errs = 0
			dhtReceive(s, at, b[:n], from)
			continue
		}
		if errors.Is(err, net.ErrClosed) {
			return
		}
		if errs++; errs > dhtReadErrors {
			select {
			case <-s.stop:
				return
			case <-time.After(10 * time.Millisecond):
			}
		}
	}
}

func dhtReceive(s *DHTService, at dhtBound, packet []byte, from netip.AddrPort) {
	server := dhtIsServer(s)
	if !server { // a client without a question: nothing to read
		s.mu.Lock()
		waiting := len(s.open) > 0
		s.mu.Unlock()
		if !waiting {
			return
		}
	}
	if from.Port() == 0 {
		return
	}
	ip := net.IP(from.Addr().WithZone("").Unmap().AsSlice())
	message, err := OpenDHTPacket(s.kDHT, packet)
	if err != nil {
		return
	}
	m, err := DecodeDHTMessage(message)
	if err != nil {
		return
	}
	if m.Answer != nil {
		dhtReceiveAnswer(s, *m.Answer, ip, from.Port())
		return
	}
	source, ok := ipKeyOf(ip)
	if !server || !ok {
		return
	}
	r := *m.Request
	s.mu.Lock()
	if DHTAdmit(s.guard, source, string(packet[:12]), r.T, uint64(dhtNow(s).Unix()), dhtClock(s)) != DHTOk {
		s.mu.Unlock()
		return
	}
	reply, ok := dhtReplyTo(s, r, ip, from.Port(), source)
	s.mu.Unlock()
	if !ok {
		return
	}
	if answer, err := CreateDHTAnswer(s.Options.Identity, r.TxID, reply); err == nil {
		if b, err := EncodeDHTAnswer(answer); err == nil {
			if p, err := SealDHTPacket(s.kDHT, b, dhtRandom(12)); err == nil {
				at.conn.WriteToUDPAddrPort(p, from)
			}
		}
	}
	if r.Sender != nil {
		s.mu.Lock()
		next := DHTCandidate(s.table, dhtNodeOf(s, r.Sender.PeerID, ip, from.Port(), r.Sender.TCPPort))
		s.mu.Unlock()
		dhtPing(s, next)
	}
}

// dhtReceiveAnswer: an answer counts only for an own open request, from the address that was
// asked. The first one decides, so that each request costs at most one check of a signature.
func dhtReceiveAnswer(s *DHTService, a DHTAnswer, ip net.IP, port uint16) {
	key := string(a.TxID)
	s.mu.Lock()
	o := s.open[key]
	if o == nil || o.port != port || !o.ip.Equal(ip) {
		s.mu.Unlock()
		return
	}
	delete(s.open, key)
	s.mu.Unlock()
	if a.Reply.Kind != o.kind || (o.peerID != "" && o.peerID != a.PeerID) || !VerifyDHTAnswer(a) {
		o.done <- dhtOutcome{err: ErrDHTAnswer}
		return
	}
	o.done <- dhtOutcome{answer: a}
}

// dhtReplyTo is what a server says to an accepted request; false: nothing. The caller holds mu.
func dhtReplyTo(s *DHTService, r DHTRequest, ip net.IP, port uint16, source string) (DHTReply, bool) {
	q, now := r.Query, dhtNowMs(s)
	switch q.Kind {
	case DHTPing:
		return DHTReply{Kind: q.Kind, ObservedIP: ip, ObservedPort: port, TCPPort: s.Options.TCPPort}, true
	case DHTStoreCall:
		if !DHTAdmitStore(s.guard, source, dhtClock(s)) {
			return DHTReply{Kind: q.Kind, Result: DHTStoreFull}, true
		}
		target := DHTTarget(q.Entry.BlindKey)
		entry, err := EncodeDHTEntry(*q.Entry)
		if err != nil {
			return DHTReply{}, false
		}
		put := DHTPut{Target: target, Seq: q.Entry.Seq, Exp: q.Entry.Exp, Entry: entry, IP: ip, Closer: DHTCloserCount(s.table, target)}
		return DHTReply{Kind: q.Kind, Result: DHTStorePut(s.store, put, func() bool { return VerifyDHTEntry(*q.Entry) }, now)}, true
	case DHTFindValue:
		if b, ok := DHTStoreGet(s.store, q.Target, now); ok {
			e, err := DecodeDHTEntry(b)
			return DHTReply{Kind: q.Kind, Entry: &e}, err == nil
		}
	}
	contacts := []DHTContact{}
	for _, n := range DHTNearest(s.table, q.Target, DHTMaxContacts) {
		contacts = append(contacts, DHTContact{PeerID: n.PeerID, IP: n.IP, Port: n.Port})
	}
	return DHTReply{Kind: q.Kind, Contacts: contacts}, true
}
