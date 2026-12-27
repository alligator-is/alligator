package alligator

// Admin API, read part (SPEC 11.1, PLANUNG 3b.1): admin.status, admin.peers and
// admin.log. Ordinary application methods; who may call them is decided by the
// authorizer (e.g. right_prefix("admin.")).
//
//	admin := alligator.NewAdmin(peerID, profile, 1, audit, time.Now())
//	svc, _ := alligator.NewService(append(methods, alligator.AdminMethods(admin, alligator.AdminIDs)...))
//	alligator.ServeListener(ctx, ln, svc, alligator.NodeConfig{…, OnConn: func(c *alligator.RPCConn) { alligator.TrackConn(admin, c, "in") }})

import (
	"context"
	"iter"
	"net"
	"strings"
	"sync"
	"time"
)

// AdminVersion appears in admin.status.
const AdminVersion = "alligator/2"

// AdminLiveBacklog: a live stream may fall behind by at most this many items, otherwise
// it ends with 429.
const AdminLiveBacklog = 1024

// AdminMethodIDs are the IDs of the three reading methods.
type AdminMethodIDs struct{ Status, Peers, Log uint64 }

// AdminIDs are the IDs when the caller chooses no others (as in TS and Rust).
var AdminIDs = AdminMethodIDs{Status: 40, Peers: 41, Log: 42}

// PeerRecord is a connection in admin.peers.
type PeerRecord struct {
	Conn      *RPCConn
	Peer      PeerID
	Address   string
	Since     int64 // ms
	Direction string
	// Keep: the peer is in connect.keep (PLANUNG VM18)
	Keep bool
}

// AdminState holds what the admin API knows about the node.
type AdminState struct {
	PeerID  PeerID
	Profile Profile
	Level   int
	Started time.Time
	Audit   *AuditLog
	// Groups of the own tokens, valid against the own roots (PLANUNG 4e.6); in admin.status.
	Groups func() []string
	// TokensEnd: own tokens that end soon or have ended (PLANUNG SA2); in admin.status.
	TokensEnd func() []TokenEnd
	// Kept: is the peer in connect.keep (PLANUNG VM18, keep in admin.peers)? nil = no.
	Kept func(PeerID) bool
	// Keep: the kept peers and their state, only with connect.keep (VM18, in admin.status):
	// each {peer, state, retryInS?}.
	Keep func() []any

	mu       sync.Mutex
	dht      *NodeDHT      // the own DHT, only with "dht" on (PLANUNG DH19); see adminDHT
	weakKey  func() bool   // the appKey that applies is short enough to guess (IsWeakAppKey), in admin.status next to the DHT (PLANUNG AK8)
	mainline *nodeMainline // the Mainline DHT, only with "mainline" on (DH24); see adminMainline
	manager  *manager      // the connection manager of a running node, for admin.privacy.*; see adminManager
	reach    string        // reachability (12.2, E5); "" = unknown
	addrs    [][]byte      // addresses of the own record
	listen   [][]byte      // bound TCP addresses without 0.0.0.0 and ::, for invitations (BA8)
	relays   []relayEntry  // relays from "relay": {"use"} (PLANUNG U8)
	conns    []*PeerRecord // in the order in which they were added
	watchers map[int]func(*PeerRecord, int64)
	nextID   int
}

// OpenIncoming sums the open incoming calls of the application over all connections in
// admin.peers (for node.load.*, 12.5, PLANUNG BA7).
func (s *AdminState) OpenIncoming() uint64 {
	s.mu.Lock()
	conns := make([]*RPCConn, len(s.conns))
	for i, r := range s.conns {
		conns[i] = r.Conn
	}
	s.mu.Unlock()
	n := 0
	for _, c := range conns {
		n += LoadCalls(c)
	}
	return uint64(n)
}

// NewAdmin creates the state; uptime counts from now.
func NewAdmin(peerID PeerID, profile Profile, level int, audit *AuditLog, now time.Time) *AdminState {
	return &AdminState{PeerID: peerID, Profile: profile, Level: level, Started: now, Audit: audit, watchers: map[int]func(*PeerRecord, int64){}}
}

// AddressText: "ip:port" (IPv6 in brackets), IP in the form from 9.3.
func AddressText(a net.Addr) string {
	if a != nil && a.Network() == "relay" {
		return "relay" // relayed connection (12.3, PLANUNG U5): no IP address
	}
	if isLocalAddr(a) {
		return "local" // named pipe or Unix socket: no IP address
	}
	host, port, err := net.SplitHostPort(a.String())
	if err != nil {
		return a.String()
	}
	if c, ok := CanonicalIP(host); ok {
		host = c
	}
	if strings.Contains(host, ":") {
		return "[" + host + "]:" + port
	}
	return host + ":" + port
}

// TrackConn adds a finished connection to admin.peers; it drops out when
// closed.
func TrackConn(s *AdminState, c *RPCConn, direction string) {
	r := &PeerRecord{Conn: c, Peer: c.Peer, Address: AddressText(c.SC.Conn.RemoteAddr()), Since: time.Now().UnixMilli(), Direction: direction,
		Keep: s.Kept != nil && s.Kept(c.Peer)}
	s.mu.Lock()
	s.conns = append(s.conns, r)
	for _, f := range s.watchers {
		f(r, 0)
	}
	s.mu.Unlock()
	go func() {
		<-RPCDone(c)
		s.mu.Lock()
		defer s.mu.Unlock()
		for i, x := range s.conns {
			if x == r {
				s.conns = append(s.conns[:i:i], s.conns[i+1:]...)
				end := time.Now().UnixMilli()
				for _, f := range s.watchers {
					f(r, end)
				}
				return
			}
		}
	}()
}

// AdminWatchers: number of live streams of admin.peers (for tests).
func AdminWatchers(s *AdminState) int {
	s.mu.Lock()
	defer s.mu.Unlock()
	return len(s.watchers)
}

func profileText(p Profile) string {
	if p == ProfileClassic {
		return "classic"
	}
	return "pq"
}

// AdminStatus is the result of admin.status.
func AdminStatus(s *AdminState, now time.Time) map[string]any {
	s.mu.Lock()
	n := len(s.conns)
	reach, addrs := s.reach, s.addrs
	var relays []any
	for _, r := range s.relays {
		relays = append(relays, map[string]any{"address": r.address, "reserved": r.reserved})
	}
	s.mu.Unlock()
	if reach == "" {
		reach = ReachUnknown
	}
	st := map[string]any{
		"reach":          reach,
		"addresses":      multiaddrTexts(addrs),
		"version":        AdminVersion,
		"profile":        profileText(s.Profile),
		"metadata-level": uint64(s.Level),
		"peer-id":        []byte(s.PeerID),
		"uptime-s":       uint64(now.Sub(s.Started) / time.Second),
		"connections":    uint64(n),
	}
	if len(relays) > 0 {
		st["relays"] = relays
	}
	if s.Groups != nil {
		gs := []any{}
		for _, g := range s.Groups() {
			gs = append(gs, g)
		}
		st["groups"] = gs
	}
	if s.TokensEnd != nil {
		st["tokens-end"] = tokenEndValues(s.TokensEnd())
	}
	if s.Keep != nil {
		st["keep"] = s.Keep()
	}
	if dht := adminDHT(s); dht != nil {
		d := DHTRunStatusOf(ActiveDHT(dht))
		st["dht"] = map[string]any{
			"mode":      dhtRoleText(d.Server),
			"state":     d.State,
			"contacts":  uint64(d.Contacts),
			"stored":    uint64(d.Stored),
			"published": uint64(d.Published),
			"inbound":   uint64(d.Inbound),
			"verified":  nil,
			"weak-key":  adminWeakKey(s),
		}
		if d.Verified >= 0 {
			st["dht"].(map[string]any)["verified"] = uint64(d.Verified)
		}
	}
	if m := adminMainline(s); m != nil {
		x := mainlineStatusOf(m)
		st["mainline"] = map[string]any{"state": x.State, "contacts": uint64(x.Contacts), "published": uint64(x.Published), "weak-key": x.WeakKey, "too-large": x.TooLarge}
	}
	return st
}

// adminWeakKey: can the appKey that applies be guessed (PLANUNG AK8)?
func adminWeakKey(s *AdminState) bool {
	s.mu.Lock()
	weak := s.weakKey
	s.mu.Unlock()
	return weak != nil && weak()
}

// adminDHT is the own DHT of the node; nil = off or not started yet.
func adminDHT(s *AdminState) *NodeDHT {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.dht
}

// adminMainline is the Mainline DHT of the node; nil = off or not started yet.
func adminMainline(s *AdminState) *nodeMainline {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.mainline
}

// adminManager is the connection manager of the node; nil = none.
func adminManager(s *AdminState) *manager {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.manager
}

func dhtRoleText(server bool) string {
	if server {
		return "server"
	}
	return "client"
}

// PeerValue is an item of admin.peers; end > 0 only in the live stream when the
// connection is closed.
func PeerValue(r *PeerRecord, end int64) map[string]any {
	open := uint64(0)
	if end == 0 {
		open = uint64(OpenCalls(r.Conn))
	}
	via := "direct"
	if r.Address == "relay" {
		via = "relay"
	}
	m := map[string]any{
		"peer-id":    []byte(r.Peer),
		"address":    r.Address,
		"since":      uint64(r.Since),
		"direction":  r.Direction,
		"open-calls": open,
		// over a relay or direct (local transport counts as direct); kept peer (VM18)
		"via":       via,
		"transport": TransportOf(r.Conn),
		"keep":      r.Keep,
	}
	if end > 0 {
		m["end"] = uint64(end)
	}
	return m
}

// feed is the queue of a live stream: the producer appends without
// blocking, the handler sends with credit.
type feed struct {
	mu    sync.Mutex
	items []any
	over  bool
	wake  chan struct{}
}

func newFeed() *feed { return &feed{wake: make(chan struct{}, 1)} }

func (f *feed) push(v any) {
	f.mu.Lock()
	if len(f.items) >= AdminLiveBacklog {
		f.over = true
	} else {
		f.items = append(f.items, v)
	}
	f.mu.Unlock()
	select {
	case f.wake <- struct{}{}:
	default:
	}
}

// follow sends what comes until the call is aborted or the receiver is too
// slow.
func follow(ctx context.Context, f *feed, out func(any) error) (any, error) {
	for {
		f.mu.Lock()
		items, over := f.items, f.over
		f.items = nil
		f.mu.Unlock()
		for _, v := range items {
			if err := out(v); err != nil {
				return nil, err
			}
		}
		if len(items) > 0 {
			continue
		}
		if over {
			return nil, NewCallError(CodeTooMany, "live stream consumed too slowly")
		}
		select {
		case <-ctx.Done():
			return nil, NewCallError(CodeCanceled, "")
		case <-f.wake:
		}
	}
}

func liveArg(v any) (bool, error) {
	b, ok := v.(bool)
	if !ok {
		return false, NewCallError(CodeBadRequest, "live must be bool")
	}
	return b, nil
}

// AdminMethods are the three reading methods of the admin API.
func AdminMethods(s *AdminState, ids AdminMethodIDs) []ServiceMethod {
	return []ServiceMethod{
		{Name: "admin.status", Describe: AdminDescribe["admin.status"], ID: ids.Status, Handler: func(_ context.Context, r Request) (any, error) {
			if len(r.Args) != 0 {
				return nil, NewCallError(CodeBadRequest, "no arguments")
			}
			return AdminStatus(s, time.Now()), nil
		}},
		{Name: "admin.peers", Describe: AdminDescribe["admin.peers"], ID: ids.Peers, Kind: KindOutput, Stream: func(ctx context.Context, r Request, _ iter.Seq2[any, error], out func(any) error) (any, error) {
			if len(r.Args) != 1 {
				return nil, NewCallError(CodeBadRequest, "[live]")
			}
			live, err := liveArg(r.Args[0])
			if err != nil {
				return nil, err
			}
			f := newFeed()
			s.mu.Lock()
			now := append([]*PeerRecord(nil), s.conns...)
			id := s.nextID
			if live {
				s.nextID++
				s.watchers[id] = func(r *PeerRecord, end int64) { f.push(PeerValue(r, end)) }
			}
			s.mu.Unlock()
			defer func() {
				s.mu.Lock()
				delete(s.watchers, id)
				s.mu.Unlock()
			}()
			for _, r := range now {
				if err := out(PeerValue(r, 0)); err != nil {
					return nil, err
				}
			}
			if !live {
				return uint64(len(now)), nil
			}
			return follow(ctx, f, out)
		}},
		{Name: "admin.log", Describe: AdminDescribe["admin.log"], ID: ids.Log, Kind: KindOutput, Stream: func(ctx context.Context, r Request, _ iter.Seq2[any, error], out func(any) error) (any, error) {
			if len(r.Args) != 2 {
				return nil, NewCallError(CodeBadRequest, "[since, live]")
			}
			since, ok := r.Args[0].(uint64)
			if !ok || since > 1<<53-1 {
				return nil, NewCallError(CodeBadRequest, "since must be uint")
			}
			live, err := liveArg(r.Args[1])
			if err != nil {
				return nil, err
			}
			f := newFeed()
			if s.Audit == nil {
				if !live {
					return uint64(0), nil
				}
				return follow(ctx, f, out)
			}
			days, last, stop := WatchAudit(s.Audit, int64(since), func(e AuditEntry) {
				if live {
					f.push(AuditEntryValue(e))
				}
			})
			defer stop()
			// day by day, a long retention period does not fit into memory (PLANUNG LF6)
			sent := uint64(0)
			for _, day := range days {
				if err := sendEntries(ReadAuditDay(s.Audit, day, int64(since)), out, &sent); err != nil {
					return nil, err
				}
			}
			if err := sendEntries(last, out, &sent); err != nil {
				return nil, err
			}
			if !live {
				return sent, nil
			}
			return follow(ctx, f, out)
		}},
	}
}

// sendEntries sends entries of the audit log as items of a stream and counts them.
func sendEntries(entries []AuditEntry, out func(any) error, sent *uint64) error {
	for _, e := range entries {
		if err := out(AuditEntryValue(e)); err != nil {
			return err
		}
		*sent++
	}
	return nil
}

type relayEntry struct {
	address  string
	reserved bool
}

// SetRelays lists the relays from "relay": {"use"}, none reserved yet (U8).
func (s *AdminState) SetRelays(texts []string) {
	s.mu.Lock()
	s.relays = nil
	for _, t := range texts {
		s.relays = append(s.relays, relayEntry{address: t})
	}
	s.mu.Unlock()
}

// SetReserved records whether the reservation at relay i holds; reports a change.
func (s *AdminState) SetReserved(i int, on bool) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	changed := s.relays[i].reserved != on
	s.relays[i].reserved = on
	return changed
}

// Reserved reports for each relay whether its reservation holds.
func (s *AdminState) Reserved() []bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	out := make([]bool, len(s.relays))
	for i, r := range s.relays {
		out[i] = r.reserved
	}
	return out
}

// Reach returns the reachability state (E5).
func (s *AdminState) Reach() string {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.reach
}

// SetListen records the bound TCP and QUIC addresses without 0.0.0.0 and :: for invitations
// (PLANUNG BA8).
func (s *AdminState) SetListen(addrs [][]byte) {
	s.mu.Lock()
	s.listen = addrs
	s.mu.Unlock()
}

// SetReach records the reachability and the addresses of the own record (E5).
func (s *AdminState) SetReach(state string, addrs [][]byte) {
	s.mu.Lock()
	s.reach, s.addrs = state, addrs
	s.mu.Unlock()
}

// Conns returns the open connections in admin.peers.
func (s *AdminState) Conns() []*RPCConn {
	s.mu.Lock()
	defer s.mu.Unlock()
	out := make([]*RPCConn, len(s.conns))
	for i, r := range s.conns {
		out[i] = r.Conn
	}
	return out
}

// multiaddrTexts are the addresses in text form for an answer of the admin API.
func multiaddrTexts(addrs [][]byte) []any {
	texts := []any{}
	for _, a := range addrs {
		if t, err := MultiaddrText(a); err == nil {
			texts = append(texts, t)
		}
	}
	return texts
}
