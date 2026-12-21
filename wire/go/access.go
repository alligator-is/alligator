package wire

// Zugang (SPEC 8.7, 8.10; PLANUNG 3.4): Token-Speicher auf der Platte, Zulassung von Peers
// und die Daten, die die Aufrufschicht (rpc.go) dafür braucht. Gleiches Verhalten wie
// js/src/access.ts und rust/src/access.rs.
//
//   - Der Speicher hält vorgelegte Tokens unter ihrer token-ref (tokens/<ref>, CBOR
//     [token-bytes, ? siegel, ? root-pq-key]), höchstens Max Einträge; die am längsten nicht
//     benutzten fallen weg. Ohne Ordner nur im Speicher.
//   - Der Zugang gehört zum Knoten und gilt für alle Verbindungen: Authorizer, Modus,
//     Speicher und die Zahl der Verbindungen pro Peer (Tokens gelten pro Peer, 8.5).

import (
	"bytes"
	"container/list"
	"context"
	"encoding/hex"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"sync"
	"time"
)

const (
	// DefaultTokenStoreSize ist die Obergrenze des Token-Caches (SPEC 9.2).
	DefaultTokenStoreSize = 10_000
	// DefaultAdmission ist die Zeit bis zur Zulassung im geschlossenen Modus (8.10, 9.2).
	DefaultAdmission = 10 * time.Second
)

// TokenStore hält geprüfte Tokens unter ihrer token-ref.
type TokenStore struct {
	mu    sync.Mutex
	dir   string
	max   int
	order *list.List               // Refs, älteste vorn
	index map[string]*list.Element // Ref → Element
	mem   map[string][]byte        // nur ohne Ordner
}

// BundleValue ist [token-bytes, ? siegel, ? root-pq-key] wie bei $token (7.1, 8.11).
func BundleValue(b TokenBundle) []any {
	v := []any{b.Token}
	if b.Seal != nil {
		v = append(v, b.Seal)
		if b.RootPQKey != nil {
			v = append(v, b.RootPQKey)
		}
	}
	return v
}

// BundleFromValue liest die Antwort von $token; false, wenn sie nicht passt.
func BundleFromValue(v any) (TokenBundle, bool) {
	a, ok := v.([]any)
	if !ok || len(a) < 1 || len(a) > 3 {
		return TokenBundle{}, false
	}
	bs := make([][]byte, 3)
	for i, x := range a {
		b, ok := x.([]byte)
		if !ok {
			return TokenBundle{}, false
		}
		bs[i] = b
	}
	return TokenBundle{Token: bs[0], Seal: bs[1], RootPQKey: bs[2]}, true
}

var refFile = regexp.MustCompile(`^[0-9a-f]{32}$`)

// NewTokenStore legt einen Speicher an; mit dir werden vorhandene Dateien nach Alter
// eingelesen. max <= 0: DefaultTokenStoreSize.
func NewTokenStore(dir string, max int) (*TokenStore, error) {
	if max <= 0 {
		max = DefaultTokenStoreSize
	}
	s := &TokenStore{dir: dir, max: max, order: list.New(), index: map[string]*list.Element{}, mem: map[string][]byte{}}
	if dir == "" {
		return s, nil
	}
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return nil, err
	}
	entries, err := os.ReadDir(dir)
	if err != nil {
		return nil, err
	}
	type file struct {
		name string
		t    time.Time
	}
	var files []file
	for _, e := range entries {
		if info, err := e.Info(); err == nil && refFile.MatchString(e.Name()) {
			files = append(files, file{e.Name(), info.ModTime()})
		}
	}
	sort.Slice(files, func(i, j int) bool { return files[i].t.Before(files[j].t) })
	for _, f := range files {
		s.index[f.name] = s.order.PushBack(f.name)
	}
	s.trim()
	return s, nil
}

func (s *TokenStore) trim() {
	for s.order.Len() > s.max {
		s.drop(s.order.Front().Value.(string))
	}
}

func (s *TokenStore) drop(key string) {
	if e, ok := s.index[key]; ok {
		s.order.Remove(e)
		delete(s.index, key)
	}
	delete(s.mem, key)
	if s.dir != "" {
		os.Remove(filepath.Join(s.dir, key))
	}
}

// StoreGet liefert das Token unter ref und prüft den Hash (8.7); ein kaputter Eintrag
// wird entfernt.
func StoreGet(s *TokenStore, ref []byte) (TokenBundle, bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	key := hex.EncodeToString(ref)
	e, ok := s.index[key]
	if !ok {
		return TokenBundle{}, false
	}
	raw := s.mem[key]
	if s.dir != "" {
		raw, _ = os.ReadFile(filepath.Join(s.dir, key))
	}
	if v, err := DecodeValue(raw); err == nil {
		if b, ok := BundleFromValue(v); ok && bytes.Equal(TokenRef(b.Token), ref) {
			s.order.MoveToBack(e)
			return b, true
		}
	}
	s.drop(key)
	return TokenBundle{}, false
}

// StorePut speichert ein geprüftes Token (atomar über eine temporäre Datei).
func StorePut(s *TokenStore, b TokenBundle) error {
	raw, err := EncodeValue(BundleValue(b))
	if err != nil {
		return err
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	key := hex.EncodeToString(TokenRef(b.Token))
	if s.dir != "" {
		tmp := filepath.Join(s.dir, key+".tmp")
		if err := os.WriteFile(tmp, raw, 0o600); err != nil {
			return err
		}
		if err := os.Rename(tmp, filepath.Join(s.dir, key)); err != nil {
			return err
		}
	} else {
		s.mem[key] = raw
	}
	if e, ok := s.index[key]; ok {
		s.order.MoveToBack(e)
	} else {
		s.index[key] = s.order.PushBack(key)
	}
	s.trim()
	return nil
}

// Access ist der Zugang eines Knotens; derselbe Wert für alle Verbindungen.
type Access struct {
	Authorizer *Authorizer
	// Open: offener Modus (8.10); sonst geschlossen (Standard).
	Open bool
	// Store für vorgelegte Tokens; nil = nur im Speicher.
	Store *TokenStore
	// Admission: Frist bis zur Zulassung; 0 = DefaultAdmission.
	Admission time.Duration

	mu    sync.Mutex
	conns map[string]int
}

// accessOpened zählt eine offene Verbindung des Peers.
func accessOpened(a *Access, peer []byte) {
	a.mu.Lock()
	defer a.mu.Unlock()
	if a.conns == nil {
		a.conns = map[string]int{}
	}
	a.conns[string(peer)]++
}

// accessClosed: mit der letzten Verbindung fallen die Tokens des Peers weg (8.5).
func accessClosed(a *Access, peer []byte) {
	a.mu.Lock()
	n := a.conns[string(peer)] - 1
	if n > 0 {
		a.conns[string(peer)] = n
	} else {
		delete(a.conns, string(peer))
	}
	a.mu.Unlock()
	if n <= 0 {
		RemovePeer(a.Authorizer, peer)
	}
}

// TokenRefsOf liefert die token-refs eigener Tokens für das HELLO.
func TokenRefsOf(bundles []TokenBundle) [][]byte {
	out := make([][]byte, len(bundles))
	for i, b := range bundles {
		out[i] = TokenRef(b.Token)
	}
	return out
}

// ---- Aufrufschicht (SPEC 8.5, 8.7, 8.10) ----

// allowed: Darf der Peer diese Anwendungsmethode aufrufen? Ohne Zugang: ja.
func allowed(c *RPCConn, m ServiceMethod, args []any) bool {
	a := c.cfg.Access
	if a == nil {
		return true
	}
	return Authorize(a.Authorizer, CallFacts{Peer: []byte(c.Peer), Method: m.Name, Kind: int(m.Kind), Args: args, Now: time.Now()}).Allow
}

// startAccess zählt den Peer, lädt die Tokens aus dem HELLO und startet die Frist.
func startAccess(c *RPCConn) {
	a := c.cfg.Access
	if a == nil {
		return
	}
	if a.Store == nil {
		a.mu.Lock()
		if a.Store == nil {
			a.Store, _ = NewTokenStore("", 0)
		}
		a.mu.Unlock()
	}
	accessOpened(a, []byte(c.Peer))
	c.counted = true
	peer := []byte(c.Peer)
	refs := c.SC.RemoteHello.TokenRefs
	d := a.Admission
	if d <= 0 {
		d = DefaultAdmission
	}
	c.mu.Lock()
	c.helloLoad = len(refs) > 0
	admittedNow := c.admitted
	c.mu.Unlock()
	if !admittedNow {
		c.admitTimer = time.AfterFunc(d, func() {
			c.mu.Lock()
			c.helloLoad = false
			admitted := c.admitted
			c.mu.Unlock()
			if admitted {
				flushPending(c) // ein später widerrufenes Token gibt 403 (8.10), kein Trennen
				return
			}
			if PeerTokenCount(a.Authorizer, peer) > 0 {
				admit(c)
			} else {
				auditConn(c, "rejected", "admission")
				shutdown(c)
			}
		})
	} else if len(refs) > 0 {
		// offener Modus: nicht länger als die Frist auf die Tokens warten
		c.admitTimer = time.AfterFunc(d, func() {
			c.mu.Lock()
			c.helloLoad = false
			c.mu.Unlock()
			flushPending(c)
		})
	}
	go func() {
		loadTokens(context.Background(), c, refs)
		c.mu.Lock()
		c.helloLoad = false
		c.mu.Unlock()
		if PeerTokenCount(a.Authorizer, peer) > 0 {
			admit(c)
		}
		flushPending(c)
	}()
}

// admit lässt den Peer zu und bearbeitet die zurückgestellten CALLs.
func admit(c *RPCConn) {
	c.mu.Lock()
	if c.admitted || Closed(c) {
		c.mu.Unlock()
		return
	}
	c.admitted = true
	c.mu.Unlock()
	if c.admitTimer != nil && !c.helloLoadNow() {
		c.admitTimer.Stop()
	}
	flushPending(c)
}

func (c *RPCConn) helloLoadNow() bool {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.helloLoad
}

// flushPending bearbeitet zurückgestellte CALLs, sobald der Peer zugelassen ist und die
// Tokens aus dem HELLO geladen sind.
func flushPending(c *RPCConn) {
	c.mu.Lock()
	if !c.admitted || c.helloLoad || Closed(c) {
		c.mu.Unlock()
		return
	}
	pending := c.pending
	c.pending = nil
	c.mu.Unlock()
	for _, f := range pending {
		if !handleCall(c, f) {
			shutdown(c)
			return
		}
	}
}

// loadTokens lädt Tokens zu den Refs: aus dem Speicher oder mit $token vom Peer (Hash
// geprüft, 8.7), dann AddToken. Höchstens TokensPerPeer Refs; Fehler einzelner Tokens
// zählen nicht.
func loadTokens(ctx context.Context, c *RPCConn, refs [][]byte) {
	a := c.cfg.Access
	if n := a.Authorizer.limits.TokensPerPeer; len(refs) > n {
		refs = refs[:n]
	}
	var wg sync.WaitGroup
	for _, ref := range refs {
		if len(ref) != 16 {
			continue
		}
		wg.Add(1)
		go func() {
			defer wg.Done()
			b, ok := StoreGet(a.Store, ref)
			fetched := false
			if !ok {
				v, err := Invoke(ctx, c, MethodToken, []any{ref})
				if err != nil {
					return
				}
				if b, ok = BundleFromValue(v); !ok {
					return
				}
				fetched = true
			}
			if Closed(c) {
				return
			}
			if !bytes.Equal(TokenRef(b.Token), ref) {
				auditConn(c, "token", "hash")
				return
			}
			res := AddToken(a.Authorizer, []byte(c.Peer), b)
			if res == "ok" && fetched {
				StorePut(a.Store, b)
			} else if res != "ok" && res != "duplicate" {
				auditConn(c, "token", res)
			}
			if res == "ok" && b.RootPQKey != nil {
				learnPQKeys(c)
			}
		}()
	}
	wg.Wait()
}

// learnPQKeys: Kennt der Authorizer einen neuen ML-DSA-Schlüssel, prüft der
// Widerrufs-Speicher damit seine wartenden Einträge (11.4). Ein Token, das dort schon
// widerrufen war, fällt so sofort wieder heraus, vor der Zulassung.
func learnPQKeys(c *RPCConn) {
	s, a := c.cfg.Revocations, c.cfg.Access
	if s == nil || a == nil {
		return
	}
	if ids := LearnRootPQKeys(s, func(id []byte) []byte { return RootPQKeyOf(a.Authorizer, id) }); len(ids) > 0 {
		Revoke(a.Authorizer, ids)
	}
}

// tokenAnswer: $token(token-ref) liefert ein eigenes Token aus (7.1).
func tokenAnswer(c *RPCConn, args []any) (any, error) {
	ref, ok := oneRef(args)
	if !ok {
		return nil, NewCallError(CodeBadRequest, "token-ref erwartet")
	}
	c.mu.Lock()
	b, ok := c.own[string(ref)]
	c.mu.Unlock()
	if !ok {
		return nil, NewCallError(CodeNotFound, "")
	}
	return BundleValue(b), nil
}

func oneRef(args []any) ([]byte, bool) {
	if len(args) != 1 {
		return nil, false
	}
	ref, ok := args[0].([]byte)
	return ref, ok && len(ref) == 16
}

// presentAnswer: $present([* token-ref]) reicht Tokens nach; antwortet, wenn sie geladen sind.
func presentAnswer(ctx context.Context, c *RPCConn, args []any) (any, error) {
	var refs [][]byte
	list, ok := []any(nil), len(args) == 1
	if ok {
		list, ok = args[0].([]any)
	}
	for _, x := range list {
		r, isBytes := x.([]byte)
		if !isBytes || len(r) != 16 {
			ok = false
			break
		}
		refs = append(refs, r)
	}
	if !ok {
		return nil, NewCallError(CodeBadRequest, "Liste von token-refs erwartet")
	}
	a := c.cfg.Access
	if a == nil {
		return nil, nil
	}
	loadTokens(ctx, c, refs)
	if PeerTokenCount(a.Authorizer, []byte(c.Peer)) > 0 {
		admit(c)
	}
	return nil, nil
}

// PresentTokens reicht eigene Tokens nach ($present); die Gegenseite holt sie mit $token.
func PresentTokens(ctx context.Context, c *RPCConn, bundles []TokenBundle) error {
	refs := make([]any, len(bundles))
	c.mu.Lock()
	for i, b := range bundles {
		ref := TokenRef(b.Token)
		c.own[string(ref)] = b
		refs[i] = ref
	}
	c.mu.Unlock()
	_, err := Invoke(ctx, c, MethodPresent, []any{refs})
	return err
}

// auditConn schreibt ins Audit-Log (9.3) mit der Peer-ID dieser Verbindung. Die
// IP-Adresse nur bei Ereignissen der Verbindung (conn, rejected), nicht bei Aufrufen und
// Tokens.
func auditConn(c *RPCConn, kind, detail string) {
	l := c.cfg.Audit
	if l == nil {
		return
	}
	var peer []byte
	if c.Peer != "" {
		peer = []byte(c.Peer)
	}
	ip := ""
	if kind == "conn" || kind == "rejected" {
		ip = hostOf(c.SC.Conn.RemoteAddr())
	}
	Audit(l, kind, peer, ip, detail, time.Now())
}
