package wire

// Admin-API, lesender Teil (SPEC 11.1, PLANUNG 3b.1): admin.status, admin.peers und
// admin.log. Gewöhnliche Anwendungsmethoden; wer sie aufrufen darf, entscheidet der
// Authorizer (z. B. right_prefix("admin.")).
//
//	admin := wire.NewAdmin(peerID, profile, 1, audit, time.Now())
//	svc, _ := wire.NewService(append(methoden, wire.AdminMethods(admin, wire.AdminIDs)...))
//	wire.ServeListener(ctx, ln, svc, wire.NodeConfig{…, OnConn: func(c *wire.RPCConn) { wire.TrackConn(admin, c, "ein") }})

import (
	"context"
	"iter"
	"net"
	"strings"
	"sync"
	"time"
)

// AdminVersion steht in admin.status.
const AdminVersion = "alligator-wire/2"

// AdminLiveBacklog: So viele Items darf ein Live-Stream höchstens zurückliegen, sonst
// endet er mit 429.
const AdminLiveBacklog = 1024

// AdminMethodIDs sind die IDs der drei lesenden Methoden.
type AdminMethodIDs struct{ Status, Peers, Log uint64 }

// AdminIDs sind die IDs, wenn der Aufrufer keine anderen wählt (wie in TS und Rust).
var AdminIDs = AdminMethodIDs{Status: 40, Peers: 41, Log: 42}

// PeerRecord ist eine Verbindung in admin.peers.
type PeerRecord struct {
	Conn      *RPCConn
	Peer      PeerID
	Address   string
	Since     int64 // ms
	Direction string
}

// AdminState hält, was die Admin-API über den Knoten weiß.
type AdminState struct {
	PeerID  PeerID
	Profile Profile
	Level   int
	Started time.Time
	Audit   *AuditLog

	mu       sync.Mutex
	conns    []*PeerRecord // in der Reihenfolge, in der sie dazukamen
	watchers map[int]func(*PeerRecord, int64)
	nextID   int
}

// NewAdmin legt den Zustand an; Laufzeit zählt ab now.
func NewAdmin(peerID PeerID, profile Profile, level int, audit *AuditLog, now time.Time) *AdminState {
	return &AdminState{PeerID: peerID, Profile: profile, Level: level, Started: now, Audit: audit, watchers: map[int]func(*PeerRecord, int64){}}
}

// AddressText: "ip:port" (IPv6 in Klammern), IP in der Form aus 9.3.
func AddressText(a net.Addr) string {
	if isLocalAddr(a) {
		return "lokal" // Named Pipe oder Unix-Socket: keine IP-Adresse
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

// TrackConn nimmt eine fertige Verbindung in admin.peers auf; sie fällt beim Schließen
// heraus.
func TrackConn(s *AdminState, c *RPCConn, direction string) {
	r := &PeerRecord{Conn: c, Peer: c.Peer, Address: AddressText(c.SC.Conn.RemoteAddr()), Since: time.Now().UnixMilli(), Direction: direction}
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

// AdminWatchers: Zahl der Live-Streams von admin.peers (für Tests).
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

// AdminStatus ist das Ergebnis von admin.status.
func AdminStatus(s *AdminState, now time.Time) map[string]any {
	s.mu.Lock()
	n := len(s.conns)
	s.mu.Unlock()
	return map[string]any{
		"version":         AdminVersion,
		"profil":          profileText(s.Profile),
		"metadaten-stufe": uint64(s.Level),
		"peer-id":         []byte(s.PeerID),
		"laufzeit-s":      uint64(now.Sub(s.Started) / time.Second),
		"verbindungen":    uint64(n),
	}
}

// PeerValue ist ein Item von admin.peers; end > 0 nur im Live-Stream, wenn die
// Verbindung geschlossen ist.
func PeerValue(r *PeerRecord, end int64) map[string]any {
	open := uint64(0)
	if end == 0 {
		open = uint64(OpenCalls(r.Conn))
	}
	m := map[string]any{
		"peer-id":        []byte(r.Peer),
		"adresse":        r.Address,
		"seit":           uint64(r.Since),
		"richtung":       r.Direction,
		"offene-aufrufe": open,
	}
	if end > 0 {
		m["ende"] = uint64(end)
	}
	return m
}

// feed ist die Warteschlange eines Live-Streams: der Erzeuger hängt an, ohne zu
// blockieren, der Handler sendet mit Credit.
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

// follow sendet, was kommt, bis der Aufruf abgebrochen wird oder der Empfänger zu
// langsam ist.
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
			return nil, NewCallError(CodeTooMany, "Live-Stream zu langsam abgeholt")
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
		return false, NewCallError(CodeBadRequest, "live muss bool sein")
	}
	return b, nil
}

// AdminMethods sind die drei lesenden Methoden der Admin-API.
func AdminMethods(s *AdminState, ids AdminMethodIDs) []ServiceMethod {
	return []ServiceMethod{
		{Name: "admin.status", Describe: AdminDescribe["admin.status"], ID: ids.Status, Handler: func(_ context.Context, r Request) (any, error) {
			if len(r.Args) != 0 {
				return nil, NewCallError(CodeBadRequest, "keine Argumente")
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
				return nil, NewCallError(CodeBadRequest, "since muss uint sein")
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
			entries, stop := WatchAudit(s.Audit, int64(since), func(e AuditEntry) {
				if live {
					f.push(AuditEntryValue(e))
				}
			})
			defer stop()
			for _, e := range entries {
				if err := out(AuditEntryValue(e)); err != nil {
					return nil, err
				}
			}
			if !live {
				return uint64(len(entries)), nil
			}
			return follow(ctx, f, out)
		}},
	}
}
