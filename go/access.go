package alligator

// Access (SPEC 8.7, 8.10; PLANUNG 3.4): token store on disk, admission of peers
// and the data the call layer (rpc.go) needs for that. Same behaviour as
// js/src/access.ts and rust/src/access.rs.
//
//   - The store keeps presented tokens under their token-ref (tokens/<ref>, CBOR
//     [token-bytes, ? seal, ? root-pq-key]), at most Max entries; the least recently
//     used ones are dropped. Without a directory only in memory.
//   - Access belongs to the node and applies to all connections: authorizer, mode,
//     store and the number of connections per peer (tokens apply per peer, 8.5).

import (
	"bytes"
	"container/list"
	"context"
	"encoding/hex"
	"net"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"sort"
	"strings"
	"sync"
	"time"
)

const (
	// DefaultTokenStoreSize is the upper limit of the token cache (SPEC 9.2).
	DefaultTokenStoreSize = 10_000
	// DefaultAdmission is the time until admission in closed mode (8.10, 9.2).
	DefaultAdmission = 10 * time.Second
)

// TokenStore keeps verified tokens under their token-ref.
type TokenStore struct {
	mu    sync.Mutex
	dir   string
	max   int
	order *list.List               // refs, oldest first
	index map[string]*list.Element // Ref → Element
	mem   map[string][]byte        // only without a directory
}

// BundleValue is [token-bytes, ? seal, ? root-pq-key, ? [mandates]] as with $token (7.1, 8.11, 8.13); the
// list is no bstr, so its place is clear.
func BundleValue(b TokenBundle) []any {
	v := []any{b.Token}
	if b.Seal != nil {
		v = append(v, b.Seal)
		if b.RootPQKey != nil {
			v = append(v, b.RootPQKey)
		}
	}
	if len(b.Mandates) > 0 {
		list := make([]any, len(b.Mandates))
		for i, m := range b.Mandates {
			if m.IssuerPQKey != nil {
				list[i] = []any{m.Mandate, m.IssuerPQKey}
			} else {
				list[i] = []any{m.Mandate}
			}
		}
		v = append(v, list)
	}
	return v
}

// bytesList reads byte strings, at least one and at most one for each of sizes: 0 is any size, others are
// fixed. The result has a place for each of sizes.
func bytesList(v any, sizes ...int) ([][]byte, bool) {
	a, ok := v.([]any)
	if !ok || len(a) < 1 || len(a) > len(sizes) {
		return nil, false
	}
	out := make([][]byte, len(sizes))
	for i, x := range a {
		if out[i], ok = x.([]byte); !ok || sizes[i] != 0 && len(out[i]) != sizes[i] {
			return nil, false
		}
	}
	return out, true
}

// BundleFromValue reads the answer of $token; false if it does not fit. A seal and a key have a fixed size,
// and a mandate a largest one: so nobody can hide a large file behind a token (PLANUNG DK37).
func BundleFromValue(v any) (TokenBundle, bool) {
	a, _ := v.([]any)
	var mandates []BundleMandate
	if len(a) > 0 {
		if list, ok := a[len(a)-1].([]any); ok {
			if len(list) < 1 || len(list) > MaxBundleMandates {
				return TokenBundle{}, false
			}
			for _, x := range list {
				m, ok := bytesList(x, 0, mldsaPubSize)
				if !ok || len(m[0]) > MaxMandateSize {
					return TokenBundle{}, false
				}
				mandates = append(mandates, BundleMandate{m[0], m[1]})
			}
			a = a[:len(a)-1]
		}
	}
	bs, ok := bytesList(a, 0, sealSize, mldsaPubSize)
	if !ok {
		return TokenBundle{}, false
	}
	return TokenBundle{Token: bs[0], Seal: bs[1], RootPQKey: bs[2], Mandates: mandates}, true
}

var refFile = regexp.MustCompile(`^[0-9a-f]{32}$`)

// NewTokenStore creates a store; with dir, existing files are read in by
// age. max <= 0: DefaultTokenStoreSize.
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

// StoreGet returns the token under ref and checks the hash (8.7); a broken entry
// is removed.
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

// StorePut stores a verified token (atomically via a temporary file).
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

// Access is the access state of a node; the same value for all connections.
type Access struct {
	Authorizer *Authorizer
	// Open: open mode (8.10); otherwise closed (default).
	Open bool
	// Store for presented tokens; nil = only in memory.
	Store *TokenStore
	// Admission: deadline until admission; 0 = DefaultAdmission.
	Admission time.Duration
	// Look, Ask: how often a node looks whether the right of a running stream has changed, and when it asks
	// in any case (8.8); 0 = RightsLook, RightsAsk.
	Look, Ask time.Duration
	// TrustGroupsFrom: trustGroupsFrom of node.json (PLANUNG GZ6), roots whose tokens may
	// confirm groups of peers; nil = all trusted roots, empty = none. Change it with
	// SetTrustGroupsFrom while connections are open.
	TrustGroupsFrom [][]byte

	mu    sync.Mutex
	conns map[string]int
	// known: peers admitted without a token, as hex (own devices and inviting nodes,
	// PLANUNG IG9); they get no rights by this.
	known map[string]bool
	// changed: by peer (hex) tokens of the invitations here whose groups were changed; they count as shown
	// (PLANUNG GR1).
	changed map[string][]TokenBundle
}

// setKnownPeers replaces the peers admitted without a token (IG9).
func setKnownPeers(a *Access, peers map[string]bool) {
	a.mu.Lock()
	a.known = peers
	a.mu.Unlock()
}

// admissible: the peer has a token that has not ended, or is known (8.10, IG9).
func admissible(a *Access, peer []byte) bool {
	return tokenAdmits(a.Authorizer, peer, time.Now()) || isKnownPeer(a, peer)
}

// isKnownPeer: is the peer admitted without a token (IG9)?
func isKnownPeer(a *Access, peer []byte) bool {
	a.mu.Lock()
	defer a.mu.Unlock()
	return a.known[hex.EncodeToString(peer)]
}

// SetTrustGroupsFrom sets trustGroupsFrom anew (admin.config.set, PLANUNG GZ6); nil = all roots.
func SetTrustGroupsFrom(a *Access, roots [][]byte) {
	a.mu.Lock()
	a.TrustGroupsFrom = roots
	a.mu.Unlock()
	ClearGroupCache(a.Authorizer)
}

// TrustGroupsFromOf returns trustGroupsFrom (nil = all roots).
func TrustGroupsFromOf(a *Access) [][]byte {
	a.mu.Lock()
	defer a.mu.Unlock()
	return a.TrustGroupsFrom
}

// accessOpened counts an open connection of the peer.
func accessOpened(a *Access, peer []byte) {
	a.mu.Lock()
	defer a.mu.Unlock()
	if a.conns == nil {
		a.conns = map[string]int{}
	}
	a.conns[string(peer)]++
}

// accessClosed: with the last connection the peer's tokens are dropped (8.5).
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

// TokenRefsOf returns the token-refs of own tokens for the HELLO.
func TokenRefsOf(bundles []TokenBundle) [][]byte {
	out := make([][]byte, len(bundles))
	for i, b := range bundles {
		out[i] = TokenRef(b.Token)
	}
	return out
}

// ---- Call layer (SPEC 8.5, 8.7, 8.10) ----

// right of a peer to a method; rightBusy when the check ended for lack of time (8.5, PLANUNG HL1).
type right int

const (
	rightDeny right = iota
	rightAllow
	rightBusy
)

// busyText of 429 for rightBusy (8.5). Nothing has run, so the caller may always try again.
const busyText = "busy"

// rightTo: may the peer call this application method? Without access: yes.
func rightTo(c *RPCConn, m ServiceMethod, args []any) right {
	a := c.cfg.Access
	if a == nil {
		return rightAllow
	}
	switch d := Authorize(a.Authorizer, CallFacts{Peer: []byte(c.Peer), Method: m.Name, Kind: int(m.Kind), Args: args, Now: time.Now()}); {
	case d.Allow:
		return rightAllow
	case d.Busy:
		return rightBusy
	}
	return rightDeny
}

// auditRefused logs a method that was not allowed (9.3).
func auditRefused(c *RPCConn, r right, method string) {
	if r == rightBusy {
		auditConn(c, "busy", method)
		return
	}
	auditConn(c, "forbidden", method)
}

// startAccess counts the peer, loads the tokens from the HELLO and starts the deadline.
func startAccess(c *RPCConn) {
	a := c.cfg.Access
	if a == nil {
		close(c.helloToks)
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
	// its groups were changed here: with the revoked token it could not come and fetch the new one (SPEC 2)
	for _, t := range changedTokens(a, peer) {
		AddToken(a.Authorizer, peer, t)
	}
	refs := c.SC.RemoteHello.TokenRefs
	d := admissionOf(a)
	c.mu.Lock()
	c.helloLoad = len(refs) > 0
	admittedNow := c.admitted
	c.mu.Unlock()
	if !admittedNow {
		c.mu.Lock()
		c.admitDeadline = time.Now().Add(d)
		c.mu.Unlock()
		c.admitTimer = time.AfterFunc(d, func() {
			c.mu.Lock()
			c.helloLoad = false
			admitted, refused := c.admitted, c.refused
			c.mu.Unlock()
			if admitted {
				flushPending(c)
				return
			}
			if admissible(a, peer) {
				admit(c)
			} else if c.SC.Initiator || refused {
				refuse(c) // own connection: stays open, CALLs get 403
			} else {
				auditConn(c, "rejected", "admission")
				shutdown(c)
			}
		})
	} else if len(refs) > 0 {
		// open mode: do not wait for the tokens longer than the deadline
		c.admitTimer = time.AfterFunc(d, func() {
			c.mu.Lock()
			c.helloLoad = false
			c.mu.Unlock()
			flushPending(c)
		})
	}
	done := admitting(c)
	go func() {
		defer done()
		loadTokens(context.Background(), c, refs)
		c.mu.Lock()
		c.helloLoad = false
		c.mu.Unlock()
		close(c.helloToks)
		c.mu.Lock()
		refused := c.refused
		c.mu.Unlock()
		if admissible(a, peer) {
			admit(c)
		} else if refused {
			refuse(c)
		}
		flushPending(c)
	}()
}

// admitting: something begins that may admit the peer. Until the function returned is called, the
// waiting calls of a peer that goes away stay.
func admitting(c *RPCConn) (done func()) {
	c.mu.Lock()
	c.admitting++
	c.mu.Unlock()
	return func() {
		c.mu.Lock()
		c.admitting--
		c.mu.Unlock()
		refuseHopeless(c)
	}
}

// refuse: own outgoing connection after the deadline without admission (8.10). It stays
// open; deferred and later CALLs of the peer get 403 until it presents a token.
func refuse(c *RPCConn) {
	c.mu.Lock()
	if c.admitted || Closed(c) {
		c.mu.Unlock()
		return
	}
	c.refused = true
	waiting := takeWaiting(c)
	c.mu.Unlock()
	refuseWaiting(c, waiting, CodeForbidden)
}

// admitIfTokens admits the peer of c if the authorizer has a token of it, e.g. one the node
// added itself (counter-token of an invitation, PLANUNG IC4); otherwise nothing changes.
func admitIfTokens(c *RPCConn) {
	if a := c.cfg.Access; a != nil && admissible(a, []byte(c.Peer)) {
		admit(c)
	}
}

// fetchTokens fetches the tokens from the HELLO of the peer that are still missing, e.g. after an
// invitation: until then the peer has shown none, and a human may take longer to confirm than this node
// waits (8.7, PLANUNG GZ14).
func fetchTokens(c *RPCConn) {
	if c.cfg.Access == nil || c.Peer == "" || Closed(c) {
		return
	}
	defer admitting(c)()
	loadTokens(context.Background(), c, c.SC.RemoteHello.TokenRefs)
	admitIfTokens(c)
}

// admit admits the peer and processes the deferred CALLs.
func admit(c *RPCConn) {
	c.mu.Lock()
	if c.admitted || Closed(c) {
		c.mu.Unlock()
		return
	}
	c.admitted = true
	auditOpen(c) // still locked: before the first call of this peer
	c.mu.Unlock()
	if c.admitTimer != nil && !c.helloLoadNow() {
		c.admitTimer.Stop()
	}
	flushPending(c)
	pollSoon(c)
}

func (c *RPCConn) helloLoadNow() bool {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.helloLoad
}

// flushPending processes deferred CALLs as soon as the peer is admitted and the
// tokens from the HELLO are loaded; those of runsUnadmitted also without admission. What arrived
// for them follows.
func flushPending(c *RPCConn) {
	for {
		c.mu.Lock()
		i := -1
		if !c.helloLoad && !Closed(c) {
			i = slices.IndexFunc(c.pending, func(w *waitingCall) bool { return c.admitted || runsUnadmitted(c, w.call.Method) })
		}
		if i < 0 {
			c.mu.Unlock()
			return
		}
		w := c.pending[i]
		dropWaiting(c, w)
		if !handleCall(c, w.lane, w.call, w.frames) {
			shutdown(c)
			return
		}
	}
}

func admissionOf(a *Access) time.Duration {
	if a.Admission <= 0 {
		return DefaultAdmission
	}
	return a.Admission
}

// maxRejectedTokens: so many tokens that do not count a node checks on one connection for a peer it may not
// admit (8.7, PLANUNG DK38): checking costs signatures, and a stranger can write as many as it likes.
const maxRejectedTokens = 16

// showedTooMany: has this peer, who may not be admitted, shown too many tokens that do not count?
func showedTooMany(c *RPCConn) bool {
	return c.rejected.Load() >= maxRejectedTokens && !admissible(c.cfg.Access, []byte(c.Peer))
}

// tryToken is AddToken with this limit, "limit" beyond it. It counts before it checks: tokens may come at the
// same time.
func tryToken(c *RPCConn, b TokenBundle) string {
	if c.rejected.Add(1) > maxRejectedTokens && !admissible(c.cfg.Access, []byte(c.Peer)) {
		c.rejected.Add(-1)
		return "limit"
	}
	res := AddToken(c.cfg.Access.Authorizer, []byte(c.Peer), b)
	if res == "ok" || res == "duplicate" {
		c.rejected.Add(-1)
	}
	return res
}

// loadTokens loads tokens for the refs: from the store or with $token from the peer (hash
// checked, 8.7), then AddToken. At most TokensPerPeer refs; errors of single tokens
// do not count.
func loadTokens(ctx context.Context, c *RPCConn, refs [][]byte) {
	a := c.cfg.Access
	if n := a.Authorizer.limits.TokensPerPeer; len(refs) > n {
		refs = refs[:n]
	}
	// a peer that never answers must not keep those waiting who need its tokens (IN15)
	ctx, cancel := context.WithTimeout(ctx, 3*admissionOf(a))
	defer cancel()
	var wg sync.WaitGroup
	for _, ref := range refs {
		if len(ref) != 16 {
			continue
		}
		wg.Add(1)
		go func() {
			defer wg.Done()
			b, stored := StoreGet(a.Store, ref)
			res := ""
			if stored {
				res = tryToken(c, b)
			}
			// Not there, or stored without a mandate that still counts: the peer may have a newer one (8.13).
			fetch := !stored || res == "mandate" || res == "root"
			if fetch {
				if showedTooMany(c) {
					return
				}
				v, err := Invoke(ctx, c, MethodToken, []any{ref})
				if err != nil {
					if stored {
						auditConn(c, "token", res)
					}
					return
				}
				var ok bool
				if b, ok = BundleFromValue(v); !ok || Closed(c) {
					return
				}
				if !bytes.Equal(TokenRef(b.Token), ref) {
					auditConn(c, "token", "hash")
					return
				}
				res = tryToken(c, b)
			}
			if res == "ok" && fetch {
				StorePut(a.Store, checkedBundle(a.Authorizer, []byte(c.Peer), b))
			} else if res != "ok" && res != "duplicate" {
				auditConn(c, "token", res)
			}
			if res != "ok" {
				return
			}
			if b.Mandates != nil {
				learnPartners(c)
			}
			if b.RootPQKey != nil || b.Mandates != nil {
				learnPQKeys(c)
			}
			pollSoon(c) // now it is asked, also in the open mode
		}()
	}
	wg.Wait()
}

// learnPQKeys: if the authorizer knows a new ML-DSA key, the revocation
// store checks its pending entries with it (11.4). A token that was already revoked
// there thus drops out again immediately, before admission.
func learnPQKeys(c *RPCConn) {
	s, a := c.cfg.Revocations, c.cfg.Access
	if s == nil || a == nil {
		return
	}
	if found := LearnRootPQKeys(s, func(id []byte) []byte { return RootPQKeyOf(a.Authorizer, id) }); len(found) > 0 {
		RevokeBy(a.Authorizer, revokedBy(found))
	}
}

// learnPartners keeps the revocations of the partners that have a mandate now (8.13, PLANUNG DK24). A
// token its partner has revoked before drops out at once, if this node has its list; otherwise it asks
// for it.
func learnPartners(c *RPCConn) {
	if s, a := c.cfg.Revocations, c.cfg.Access; s != nil && a != nil {
		syncPartners(s, a.Authorizer)
	}
}

// syncPartners: what the store keeps and what the authorizer has revoked fit together all the time. Two
// connections may do this at once, so both stay locked until the end, the store first, as in
// LearnRootPQKeys (PLANUNG DK42).
func syncPartners(s *RevocationStore, az *Authorizer) {
	s.mu.Lock()
	defer s.mu.Unlock()
	az.mu.Lock()
	defer az.mu.Unlock()
	now := time.Now()
	added, gone := s.setPartnerRoots(az.partnerRoots(now), now)
	az.forgetRevoked(revokedBy(gone))
	if len(added) > 0 {
		az.revokeBy(revokedBy(added))
	}
}

// showsTokens: does the peer get to see the tokens of this node (8.7, PLANUNG GZ14)? Only whom this
// node has dialed, and who may be admitted itself, also in the open mode: they say what the node may
// do, and in which groups it is. A single one it also shows to whom it has presented it with
// PresentTokens.
func showsTokens(c *RPCConn) bool {
	a := c.cfg.Access
	return c.SC.Initiator || a == nil || c.Peer == "" || admissible(a, []byte(c.Peer))
}

// mayFetch: may the peer fetch what these arguments of $token name? c.mu is locked.
func mayFetch(c *RPCConn, args []any) bool {
	ref, _ := oneRef(args)
	return c.shown[string(ref)] || showsTokens(c)
}

// tokenAnswer: $token(token-ref) hands out an own token (7.1).
func tokenAnswer(c *RPCConn, args []any) (any, error) {
	ref, ok := oneRef(args)
	if !ok {
		return nil, NewCallError(CodeBadRequest, "token-ref expected")
	}
	c.mu.Lock()
	may := mayFetch(c, args)
	b, ok := c.own[string(ref)]
	c.mu.Unlock()
	if !may {
		return nil, NewCallError(CodeForbidden, "")
	}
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

// presentAnswer: $present([* token-ref]) presents tokens later; answers once they are loaded.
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
		return nil, NewCallError(CodeBadRequest, "list of token-refs expected")
	}
	a := c.cfg.Access
	if a == nil {
		return nil, nil
	}
	if showedTooMany(c) {
		return nil, NewCallError(CodeTooMany, "")
	}
	defer admitting(c)()
	loadTokens(ctx, c, refs)
	if admissible(a, []byte(c.Peer)) {
		admit(c)
	}
	return nil, nil
}

// PresentTokens presents own tokens later ($present); the other side fetches them with $token, also if
// it is not admitted here.
func PresentTokens(ctx context.Context, c *RPCConn, bundles []TokenBundle) error {
	refs := make([]any, len(bundles))
	c.mu.Lock()
	for i, b := range bundles {
		ref := TokenRef(b.Token)
		c.own[string(ref)], c.shown[string(ref)] = b, true
		refs[i] = ref
	}
	c.mu.Unlock()
	_, err := Invoke(ctx, c, MethodPresent, []any{refs})
	return err
}

// auditConn writes to the audit log (9.3) with the peer ID of this connection. The
// IP address only for events of the connection (conn, rejected, open), not for calls and
// tokens.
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
	if kind == "conn" || kind == "rejected" || kind == "open" {
		ip = hostOf(c.SC.Conn.RemoteAddr())
	}
	Audit(l, kind, peer, ip, detail, time.Now())
}

// auditOpen: the peer is admitted (LF11): in = it connected, out = this node did, local = over the
// local transport.
func auditOpen(c *RPCConn) {
	how := "in"
	if c.cfg.Access == nil {
		how = "local"
	} else if c.SC.Initiator {
		how = "out"
	}
	auditConn(c, "open", how)
}

// auditCall: a CALL or NOTIFY is accepted (LF11): only its name; not the protocol methods and not
// node.*, except a port forwarding: it leads to a program behind the node (PW8).
func auditCall(c *RPCConn, name string) {
	if name == ForwardOpen || !strings.HasPrefix(name, "$") && !strings.HasPrefix(name, "node.") {
		auditConn(c, "call", name)
	}
}

// InviteQuery is one $invite (PLANUNG EL9): Peer is the caller, From the key of the brake
// (EL11: IPv4 address, IPv6 /64 or "relay:<peer-id hex>"), Args the arguments.
type InviteQuery struct {
	Peer PeerID
	From string
	Args []any
}

// InviteHook redeems: the result for the caller and the token it now holds, which counts
// as presented (EL12).
type InviteHook func(ctx context.Context, q InviteQuery) (any, TokenBundle, error)

// InviteRestMax is the longest rest of the admission deadline during $invite (EL12,
// confirmation by a human).
const InviteRestMax = 120 * time.Second

// inviteFrom is the key of the brake for $invite (EL11); "" over the local transport.
func inviteFrom(c *RPCConn) string {
	if rc, ok := c.SC.Conn.(*relayConn); ok {
		if rc.s != nil && rc.s.c != nil {
			return "relay:" + hex.EncodeToString([]byte(rc.s.c.Peer))
		}
		return "relay:"
	}
	host := hostOf(c.SC.Conn.RemoteAddr())
	if host == "" {
		return ""
	}
	ip := net.ParseIP(host)
	if ip == nil {
		return host
	}
	if v4 := ip.To4(); v4 != nil {
		return v4.String()
	}
	return ip.Mask(net.CIDRMask(64, 128)).String() + "/64"
}

// guestFrom is the source whose limits a guest of this relay counts for (12.3, RF2), if the
// method is open to guests; same key as for the brake of $invite, "" over the local transport. Who
// still comes with a replaced appKey is no guest (2.6).
func guestFrom(c *RPCConn, method uint64) string {
	if c.cfg.Access == nil || c.Peer == "" || c.svc == nil || !c.svc.handlers[method].Guests || ComesWithOldKey(c.SC) {
		return ""
	}
	return inviteFrom(c)
}

// runsUnadmitted: does this call run without the admission of the peer: from a guest of this relay,
// or a method for peers this node has dialed itself (2.6)? A server has nothing to show the client
// that calls it.
func runsUnadmitted(c *RPCConn, method uint64) bool {
	return guestFrom(c, method) != "" || (c.SC.Initiator && c.svc != nil && c.svc.handlers[method].Dialed)
}

// restAdmission: the admission deadline rests while $invite or the connection of a guest runs
// (EL12, RF2), at most limit; of several the longest counts.
func restAdmission(c *RPCConn, limit time.Duration) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.restCalls++
	until := time.Now().Add(limit)
	if c.resting {
		if until.After(c.restUntil) && c.restTimer.Stop() {
			c.restUntil = until
			c.restTimer.Reset(limit)
		}
		return
	}
	if c.admitted || c.refused || c.admitTimer == nil || !c.admitTimer.Stop() {
		return
	}
	c.resting = true
	c.admitRest = max(0, time.Until(c.admitDeadline))
	c.restUntil = until
	c.restTimer = time.AfterFunc(limit, func() { resumeAdmission(c) })
}

// restDone: the call is over; after the last one the deadline runs on.
func restDone(c *RPCConn) {
	c.mu.Lock()
	c.restCalls--
	last := c.restCalls == 0
	c.mu.Unlock()
	if last {
		resumeAdmission(c)
	}
}

// resumeAdmission: the deadline runs on with what was left.
func resumeAdmission(c *RPCConn) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if !c.resting {
		return
	}
	c.resting = false
	c.restTimer.Stop()
	if c.admitted || Closed(c) {
		return
	}
	c.admitDeadline = time.Now().Add(c.admitRest)
	c.admitTimer.Reset(c.admitRest)
}

// inviteAnswer is $invite (ID 7, PLANUNG EL9–EL12): redeem; the token counts as presented.
func inviteAnswer(ctx context.Context, c *RPCConn, args []any) (any, error) {
	restAdmission(c, InviteRestMax)
	defer restDone(c)
	defer admitting(c)()
	v, b, err := c.cfg.Invite(ctx, InviteQuery{Peer: c.Peer, From: inviteFrom(c), Args: args})
	if err != nil {
		return nil, err
	}
	if a := c.cfg.Access; a != nil && !Closed(c) {
		if AddToken(a.Authorizer, []byte(c.Peer), b) == "ok" && a.Store != nil {
			StorePut(a.Store, b)
		}
		if admissible(a, []byte(c.Peer)) {
			admit(c)
		}
	}
	return v, nil
}
