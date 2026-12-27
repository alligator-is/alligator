package alligator

// Distributed calls (SPEC 12.5, PLANUNG 65 step 4e.3): the caller names a method instead of a
// peer, and a balancer picks one of the providers with the selection from balance.go.
//
//	b := NewBalancer(BalancerOptions{Conns: func() []*RPCConn { return conns }})
//	png, err := BalancedCall(ctx, b, "image.render", []any{scene}, BalanceOptions{Needs: &Needs{Important: []string{"gpu"}}})
//
// Direct calls stay the normal case (api.go). Providers: the connected peers whose manifest
// has the method with the right kind, plus a list of the application (dialed when needed);
// with Only just that list (PLANUNG L17). Per connection one $describe (its duration is the
// round trip) and node.load.watch, if offered; own open calls, the duration until DONE (kind 0),
// pauses after failures and retries at another provider as 12.5 allows (PLANUNG L18).
// Load values stay in memory only while they hold (30 s) and are never logged (13.2).
// Same in TS (distribute.ts) and Rust (distribute.rs).

import (
	"bytes"
	"context"
	"encoding/hex"
	"errors"
	"fmt"
	"iter"
	"math/rand/v2"
	"slices"
	"strings"
	"sync"
	"time"
)

// FirstReportWait: how long the first call waits for the first report of a new provider (PLANUNG L18).
const FirstReportWait = time.Second

// BalancerOptions configure a balancer.
type BalancerOptions struct {
	// Conns returns the open connections to consider (e.g. those of the node or a pool).
	Conns func() []*RPCConn
	// Providers configured by the application; dialed with Dial when not connected.
	Providers []PeerID
	Dial      func(ctx context.Context, peer PeerID) (*RPCConn, error)
	// Shared: the connections from Dial belong to somebody else, e.g. a running node, and
	// CloseBalancer leaves them open.
	Shared bool
	// Only the configured Providers, no other connected peers (PLANUNG L17).
	Only bool
	// NoWatch: do not follow node.load.watch of the providers.
	NoWatch bool
	// Must: default of the application (PLANUNG GZ10), e.g. Groups [["zone:ch", "zone:eu"]];
	// holds in addition to must of each call and cannot be replaced by Needs.
	Must *Requirement
	// TrustGroupsFrom: roots whose tokens may confirm groups of providers (PLANUNG GZ6); can
	// only narrow down trustGroupsFrom of the node (intersection). nil = all roots the node
	// allows; empty = no root confirms groups.
	TrustGroupsFrom [][]byte
	// For tests: clock in ms and random numbers in [0, 1).
	Now    func() float64
	Random func() float64
}

// BalanceOptions for one distributed call.
type BalanceOptions struct {
	// Needs overrides the method's needs from $describe key by key (Must, Should, Important).
	Needs *Needs
	// Mode: "cost" (default, two weighted draws), "roundRobin" or "key" (with Key).
	Mode string
	Key  string
	// Idempotent overrides idempotent from $describe: may a failed call run again elsewhere?
	Idempotent *bool
	// OnChoose is called with each chosen provider before the attempt; on success the last
	// one answered.
	OnChoose func(PeerID)
}

// providerInfo is what a connection tells about its provider: shared by all balancers
// (one watch per connection).
type providerInfo struct {
	mu          sync.Mutex
	load        *Load
	loadAt      float64
	hw          *Hw
	rttMs       float64
	description any
	watching    bool
	ready       chan struct{}
}

// Balancer distributes calls over providers.
type Balancer struct {
	o        BalancerOptions
	mu       sync.Mutex
	health   *Health
	measured map[string]*Measured // per provider and method: peer hex + "/" + method
	turns    map[string]int       // calls so far per method (roundRobin)
	dialed   map[string]*RPCConn  // connections dialed by the balancer (closed with it, unless Shared)
	dialing  map[string]*dialing  // those still being set up
	closed   bool
	done     chan struct{} // closed with it
}

// dialing: a connection being set up, once for all calls that wait for it.
type dialing struct {
	since time.Time
	done  chan struct{}
}

var infos sync.Map // *RPCConn → *providerInfo

// NewBalancer creates a balancer.
func NewBalancer(o BalancerOptions) *Balancer {
	if o.Conns == nil {
		o.Conns = func() []*RPCConn { return nil }
	}
	if o.Now == nil {
		start := time.Now()
		o.Now = func() float64 { return float64(time.Since(start).Microseconds()) / 1000 }
	}
	if o.Random == nil {
		o.Random = rand.Float64
	}
	return &Balancer{o: o, health: NewHealth(), measured: map[string]*Measured{}, turns: map[string]int{}, dialed: map[string]*RPCConn{}, dialing: map[string]*dialing{}, done: make(chan struct{})}
}

// CloseBalancer closes the connections the balancer dialed itself, gently (PLANUNG VM13), and
// returns when they are closed; the others stay with the application.
func CloseBalancer(b *Balancer) {
	b.mu.Lock()
	if !b.closed {
		b.closed = true
		close(b.done)
	}
	ds := b.dialed
	b.dialed = map[string]*RPCConn{}
	b.mu.Unlock()
	if b.o.Shared {
		return
	}
	// gently (VM13): $goaway, at most 2 s for the open calls, then the graceful close
	for _, c := range ds {
		GoawayRPC(c, GoawayEnd, 0, CloseBalancerWait)
	}
	for _, c := range ds {
		<-RPCDone(c)
	}
}

// CloseBalancerWait: how long CloseBalancer waits for open calls on its own connections.
const CloseBalancerWait = 2 * time.Second

// ProviderState: the state of a provider in this balancer: ok, paused, probe or avoid (e.g. for tools).
func ProviderState(b *Balancer, peer PeerID) string {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.health.State([]byte(peer), b.o.Now())
}

// OutcomeOf: how a failed call ended, as far as the choice is concerned (12.5).
func OutcomeOf(err error) string {
	var ce *CallError
	if !errors.As(err, &ce) {
		return "conn"
	}
	switch ce.Code {
	case 421:
		return "421"
	case 429:
		return "429"
	case 404:
		return "404"
	case 500:
		return "500"
	case 502:
		return "conn"
	case 503:
		return "503"
	case 504:
		return "timeout"
	}
	return "other"
}

func usable(c *RPCConn) bool { return c != nil && !Closed(c) && !Draining(c) }

// infoOf starts what is learned once per connection: round trip, description, load reports.
func infoOf(b *Balancer, c *RPCConn, hasWatch bool) *providerInfo {
	if v, ok := infos.Load(c); ok {
		return v.(*providerInfo)
	}
	i := &providerInfo{ready: make(chan struct{})}
	if v, loaded := infos.LoadOrStore(c, i); loaded {
		return v.(*providerInfo)
	}
	now := b.o.Now
	first := make(chan struct{})
	var once sync.Once
	seen := func() { once.Do(func() { close(first) }) }
	if !b.o.NoWatch && hasWatch {
		go followLoad(c, i, now, seen)
	} else {
		seen()
	}
	go func() {
		started := now()
		d, err := Describe(context.Background(), c)
		i.mu.Lock()
		if err == nil {
			i.rttMs = now() - started
			i.description = d
		}
		i.mu.Unlock()
		<-first
		// The groups of the provider come from the tokens of its HELLO (PLANUNG GZ3).
		<-HelloTokens(c)
		close(i.ready)
	}()
	return i
}

// follow follows node.load.watch until the connection or the stream ends.
func followLoad(c *RPCConn, i *providerInfo, now func() float64, seen func()) {
	defer seen()
	ctx := context.Background()
	ms, err := RemoteManifest(ctx, c)
	if err != nil {
		return
	}
	m, ok := FindMethod(ms, "node.load.watch")
	if !ok || m.Kind != KindOutput {
		return
	}
	s, err := OpenStream(ctx, c, m.ID, KindOutput, nil)
	if err != nil {
		return
	}
	i.mu.Lock()
	i.watching = true
	i.mu.Unlock()
	defer func() {
		i.mu.Lock()
		i.watching, i.load = false, nil
		i.mu.Unlock()
	}()
	for {
		v, err := StreamRecv(ctx, s)
		if err != nil {
			return // end, no rights (403), a second watch (429) or the connection ended
		}
		if l, hw, err := ParseLoad(v); err == nil {
			i.mu.Lock()
			i.load, i.loadAt = l, now()
			if hw != nil {
				i.hw = hw
			}
			i.mu.Unlock()
		}
		seen()
	}
}

type provider struct {
	conn *RPCConn
	id   uint64
	info *providerInfo
}

func peerHex(p PeerID) string { return hex.EncodeToString([]byte(p)) }

// dialProvider sets up the connection to a configured provider, for at most ConnectTimeout; b.mu is
// locked. The call that started it may end before: others wait for it too.
func dialProvider(ctx context.Context, b *Balancer, peer PeerID, k string) *dialing {
	if d := b.dialing[k]; d != nil {
		return d
	}
	d := &dialing{since: time.Now(), done: make(chan struct{})}
	b.dialing[k] = d
	ctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), ConnectTimeout)
	go func() {
		defer cancel()
		go func() {
			select {
			case <-b.done:
				cancel()
			case <-ctx.Done():
			}
		}()
		c, err := b.o.Dial(ctx, peer)
		b.mu.Lock()
		defer b.mu.Unlock()
		delete(b.dialing, k)
		switch {
		case err != nil && !b.closed:
			b.health.NoteOutcome([]byte(peer), "conn", b.o.Now())
		case err == nil && !b.closed:
			b.dialed[k] = c
		case err == nil && !b.o.Shared:
			CloseRPC(c)
		}
		close(d.done)
	}()
	return d
}

// connections to consider: connected peers (unless Only) and the configured list. It waits until at
// least one is there; for the others at most FirstReportWait since they were dialed, so that an instance
// that is down does not hold up the calls (PLANUNG SA5). They join as soon as they are there.
func connections(ctx context.Context, b *Balancer) []*RPCConn {
	wanted := map[string]bool{}
	for _, p := range b.o.Providers {
		wanted[peerHex(p)] = true
	}
	byPeer := map[string]*RPCConn{}
	var order []string
	add := func(k string, c *RPCConn) {
		if _, ok := byPeer[k]; !ok {
			byPeer[k] = c
			order = append(order, k)
		}
	}
	for _, c := range b.o.Conns() {
		if !usable(c) {
			continue
		}
		k := peerHex(c.Peer)
		if b.o.Only && !wanted[k] {
			continue
		}
		add(k, c)
	}
	open := map[string]*dialing{}
	var since time.Time
	b.mu.Lock()
	for _, peer := range b.o.Providers {
		k := peerHex(peer)
		if _, have := byPeer[k]; have {
			continue
		}
		if own := b.dialed[k]; usable(own) {
			add(k, own)
			continue
		}
		st := b.health.State([]byte(peer), b.o.Now())
		if b.closed || b.o.Dial == nil || st == "paused" || st == "avoid" {
			continue
		}
		open[k] = dialProvider(ctx, b, peer, k)
		if since.IsZero() || open[k].since.Before(since) {
			since = open[k].since
		}
	}
	b.mu.Unlock()
	arrived := make(chan string, len(open))
	stop := make(chan struct{})
	defer close(stop)
	for k, d := range open {
		go func() {
			select {
			case <-d.done:
				arrived <- k
			case <-stop:
			}
		}()
	}
	for left := len(open); left > 0; left-- {
		// without any connection it waits for the first, however long that takes
		var enough <-chan time.Time
		if len(byPeer) > 0 {
			enough = time.After(time.Until(since.Add(FirstReportWait)))
		}
		select {
		case k := <-arrived:
			b.mu.Lock()
			c := b.dialed[k]
			b.mu.Unlock()
			if usable(c) {
				add(k, c)
			}
			continue
		case <-enough:
		case <-ctx.Done():
		}
		break
	}
	out := make([]*RPCConn, 0, len(order))
	for _, k := range order {
		out = append(out, byPeer[k])
	}
	return out
}

// providersOf: providers of name with the kind, prepared (first report waited for at most 1 s).
func providersOf(ctx context.Context, b *Balancer, name string, kind uint8) ([]provider, error) {
	b.mu.Lock()
	closed := b.closed
	b.mu.Unlock()
	if closed {
		return nil, ErrClosed
	}
	conns := connections(ctx, b)
	found := make([]*provider, len(conns))
	var wg sync.WaitGroup
	for n, c := range conns {
		wg.Add(1)
		go func() {
			defer wg.Done()
			ms, err := RemoteManifest(ctx, c)
			if err != nil {
				return
			}
			m, ok := FindMethod(ms, name)
			if !ok || m.Kind != kind {
				return
			}
			w, hasW := FindMethod(ms, "node.load.watch")
			i := infoOf(b, c, hasW && w.Kind == KindOutput)
			select {
			case <-i.ready:
			case <-time.After(FirstReportWait):
			case <-ctx.Done():
				return
			}
			found[n] = &provider{conn: c, id: m.ID, info: i}
		}()
	}
	wg.Wait()
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	var ps []provider
	for _, p := range found {
		if p != nil {
			ps = append(ps, *p)
		}
	}
	slices.SortFunc(ps, func(x, y provider) int { return compareBytes([]byte(x.conn.Peer), []byte(y.conn.Peer)) })
	return ps, nil
}

func compareBytes(a, b []byte) int {
	for i := 0; i < len(a) && i < len(b); i++ {
		if a[i] != b[i] {
			return int(a[i]) - int(b[i])
		}
	}
	return len(a) - len(b)
}

// descOf: the description of the method name at the provider, nil without one.
func descOf(p provider, name string) map[string]any {
	p.info.mu.Lock()
	d := p.info.description
	p.info.mu.Unlock()
	all, ok := d.(map[string]any)
	if !ok {
		return nil
	}
	m, _ := all[name].(map[string]any)
	return m
}

// NeedsFor: needs from $describe, overridden key by key.
func NeedsFor(described any, override *Needs) *Needs {
	n := &Needs{}
	if described != nil {
		if p, err := ParseNeeds(described); err == nil {
			n = p
		}
	}
	if override != nil {
		if override.Must != nil {
			n.Must = override.Must
		}
		if override.Should != nil {
			n.Should = override.Should
		}
		if len(override.Important) > 0 {
			n.Important = override.Important
		}
	}
	return n
}

func candidateOf(b *Balancer, p provider, name string, now float64) *Candidate {
	i := p.info
	i.mu.Lock()
	defer i.mu.Unlock()
	open := uint64(OpenOutgoing(p.conn))
	if i.watching && open > 0 {
		open--
	}
	c := &Candidate{ID: []byte(p.conn.Peer), RttMs: i.rttMs, OwnOpen: open, State: b.health.State([]byte(p.conn.Peer), now), Hw: i.hw}
	if i.load != nil {
		if age := now - i.loadAt; age <= LoadStaleMs {
			c.Load, c.LoadAgeMs = i.load, age
		} else {
			i.load = nil // older than 30 s: not kept (13.2)
		}
	}
	if m := b.measured[peerHex(p.conn.Peer)+"/"+name]; m != nil {
		c.Measured = m
	}
	// Groups only from tokens of trusted roots (PLANUNG GZ3, GZ6); without access unknown (GZ12).
	if a := p.conn.cfg.Access; a != nil {
		c.Groups = PeerGroups(a.Authorizer, []byte(p.conn.Peer), time.Now(), GroupRoots(TrustGroupsFromOf(a), b.o.TrustGroupsFrom)).Groups
	}
	return c
}

// GroupRoots: roots that confirm groups, those of the node narrowed by the balancer (PLANUNG
// GZ6); nil = all.
func GroupRoots(node, balancer [][]byte) [][]byte {
	if node == nil {
		return balancer
	}
	if balancer == nil {
		return node
	}
	out := [][]byte{}
	for _, r := range node {
		if slices.ContainsFunc(balancer, func(x []byte) bool { return bytes.Equal(x, r) }) {
			out = append(out, r)
		}
	}
	return out
}

// groupsText: the groups as text for a message, inner lists with "or", between them "and".
func groupsText(groups [][]string) string {
	parts := make([]string, len(groups))
	for i, one := range groups {
		parts[i] = strings.Join(one, " or ")
	}
	return strings.Join(parts, " and ")
}

func neededOf(ps []provider, name string, override *Needs) (*Needs, bool) {
	var described any
	idem := false
	idemSet := false
	for _, p := range ps {
		d := descOf(p, name)
		if d == nil {
			continue
		}
		if n, ok := d["needs"]; ok && described == nil {
			described = n
		}
		if v, ok := d["idempotent"].(bool); ok && !idemSet {
			idem, idemSet = v, true
		}
	}
	return NeedsFor(described, override), idem
}

// BalancerCandidates ranks the providers of a method, e.g. for a tool that shows the candidates (4e.4, 4e.5).
func BalancerCandidates(ctx context.Context, b *Balancer, name string, kind uint8, override *Needs) ([]Ranked, []Excluded, *Needs, error) {
	ps, err := providersOf(ctx, b, name, kind)
	if err != nil {
		return nil, nil, nil, err
	}
	needs, _ := neededOf(ps, name, override)
	b.mu.Lock()
	now := b.o.Now()
	cs := make([]*Candidate, len(ps))
	for n, p := range ps {
		cs[n] = candidateOf(b, p, name, now)
	}
	b.mu.Unlock()
	ranked, excluded := RankBaseline(cs, needs, b.o.Must)
	return ranked, excluded, needs, nil
}

// choose picks a provider for one attempt; tried are left out (retry elsewhere).
func choose(ctx context.Context, b *Balancer, name string, kind uint8, o BalanceOptions, tried map[string]bool) (provider, bool, error) {
	all, err := providersOf(ctx, b, name, kind)
	if err != nil {
		return provider{}, false, err
	}
	var ps []provider
	for _, p := range all {
		if !tried[peerHex(p.conn.Peer)] {
			ps = append(ps, p)
		}
	}
	if len(ps) == 0 {
		return provider{}, false, NewCallError(CodeUnreachable, "no provider for "+name)
	}
	needs, idem := neededOf(ps, name, o.Needs)
	if o.Idempotent != nil {
		idem = *o.Idempotent
	}
	b.mu.Lock()
	defer b.mu.Unlock()
	now := b.o.Now()
	cs := make([]*Candidate, len(ps))
	for n, p := range ps {
		cs[n] = candidateOf(b, p, name, now)
	}
	ranked, excluded := RankBaseline(cs, needs, b.o.Must)
	var r *Ranked
	switch o.Mode {
	case "key":
		r = ByKey(ranked, o.Key)
	case "roundRobin":
		turn := b.turns[name]
		b.turns[name] = turn + 1
		r = RoundRobin(ranked, turn)
	case "", "cost":
		r = PickTwo(ranked, b.o.Random(), b.o.Random())
	default:
		return provider{}, false, fmt.Errorf("%w: mode %q", ErrInvalid, o.Mode)
	}
	if r == nil {
		// 503 names the groups when they left the providers out (PLANUNG GZ9).
		var groups [][]string
		if needs.Must != nil {
			groups = append(groups, needs.Must.Groups...)
		}
		if b.o.Must != nil {
			groups = append(groups, b.o.Must.Groups...)
		}
		if len(ranked) == 0 && len(groups) > 0 && slices.ContainsFunc(excluded, func(x Excluded) bool { return x.Reason == "groups" }) {
			return provider{}, false, NewCallError(CodeUnreachable, "no provider for "+name+" proves the groups "+groupsText(groups))
		}
		return provider{}, false, NewCallError(CodeUnreachable, "no provider for "+name+" fits")
	}
	for _, p := range ps {
		if compareBytes([]byte(p.conn.Peer), r.Candidate.ID) == 0 {
			if r.Candidate.State == "probe" {
				b.health.StartProbe([]byte(p.conn.Peer))
			}
			b.mu.Unlock()
			if o.OnChoose != nil {
				o.OnChoose(p.conn.Peer)
			}
			b.mu.Lock()
			return p, idem, nil
		}
	}
	return provider{}, false, NewCallError(CodeUnreachable, name)
}

// note records how an attempt ended; a cancellation by the caller counts for nobody.
// started < 0: no duration (streams, PLANUNG L18).
func note(ctx context.Context, b *Balancer, p provider, name string, started float64, err error) string {
	var ce *CallError
	if ctx.Err() != nil || errors.Is(err, context.Canceled) || errors.As(err, &ce) && ce.Code == CodeCanceled {
		endProbe(b, p)
		return ""
	}
	outcome := "ok"
	if err != nil {
		outcome = OutcomeOf(err)
	}
	b.mu.Lock()
	defer b.mu.Unlock()
	b.health.NoteOutcome([]byte(p.conn.Peer), outcome, b.o.Now())
	if outcome == "ok" && started >= 0 {
		k := peerHex(p.conn.Peer) + "/" + name
		b.measured[k] = NoteDuration(b.measured[k], b.o.Now()-started)
	}
	return outcome
}

// withRetries runs attempt at a chosen provider and retries elsewhere as 12.5 allows: at most
// twice, only before the first item flowed (attempt reports it with flowed).
func withRetries[T any](ctx context.Context, b *Balancer, name string, kind uint8, o BalanceOptions, attempt func(p provider, flowed func()) (T, error)) (T, error) {
	tried := map[string]bool{}
	for round := 0; ; round++ {
		p, idem, err := choose(ctx, b, name, kind, o, tried)
		if err != nil {
			var zero T
			return zero, err
		}
		tried[peerHex(p.conn.Peer)] = true
		started := -1.0
		if kind == KindCall {
			b.mu.Lock()
			started = b.o.Now()
			b.mu.Unlock()
		}
		itemSeen := false
		v, err := attempt(p, func() { itemSeen = true })
		outcome := note(ctx, b, p, name, started, err)
		if err == nil {
			return v, nil
		}
		if outcome == "" || round >= MaxRetries || !MayRetry(outcome, idem, itemSeen) {
			return v, err
		}
	}
}

// BalancedCall: simple call (kind 0) at a chosen provider.
func BalancedCall(ctx context.Context, b *Balancer, name string, args []any, o BalanceOptions) (any, error) {
	return withRetries(ctx, b, name, KindCall, o, func(p provider, _ func()) (any, error) {
		return Invoke(ctx, p.conn, p.id, args)
	})
}

// BalancedNotify: NOTIFY (kind 4) to a chosen provider; there is no answer, so nothing is retried.
func BalancedNotify(ctx context.Context, b *Balancer, name string, args []any, o BalanceOptions) error {
	p, _, err := choose(ctx, b, name, KindNotify, o, map[string]bool{})
	if err != nil {
		return err
	}
	if err := notifyID(ctx, p.conn, p.id, args); err != nil {
		note(ctx, b, p, name, -1, err)
		return err
	}
	endProbe(b, p) // sent, but without an answer nothing is known
	return nil
}

// endProbe: a test call at p told nothing, the next call is the test call.
func endProbe(b *Balancer, p provider) {
	b.mu.Lock()
	defer b.mu.Unlock()
	b.health.EndProbe([]byte(p.conn.Peer))
}

// watchEnd notes an error of a stream that ends after its start (it still counts for the provider).
func watchEnd(b *Balancer, p provider, name string, s *Stream) {
	go func() {
		_, err := streamFinal(context.Background(), s)
		var ce *CallError
		if errors.As(err, &ce) && ce.Code != CodeCanceled {
			note(context.Background(), b, p, name, -1, err)
		}
	}()
}

// streamWaitFirst waits until an item is there or the call has ended; it returns the call's
// error if it ended with one before any item (so that a refusal can be retried elsewhere).
func streamWaitFirst(ctx context.Context, s *Stream) error {
	for {
		if ctx.Err() != nil {
			return abort(ctx, s)
		}
		s.c.mu.Lock()
		if len(s.e.items) > 0 {
			s.c.mu.Unlock()
			return nil
		}
		if s.e.final != nil {
			err := s.e.final.err
			s.c.mu.Unlock()
			return err
		}
		if !CallActive(s.e.st) {
			err := endErr(s)
			s.c.mu.Unlock()
			return err
		}
		wait := s.e.changed
		s.c.mu.Unlock()
		select {
		case <-wait:
		case <-ctx.Done():
			return abort(ctx, s)
		}
	}
}

// BalancedSource: call with output (kind 2) at a chosen provider. The stream stays with it
// (12.5); it is retried elsewhere only if it ends with an error before the first item.
func BalancedSource(ctx context.Context, b *Balancer, name string, args []any, o BalanceOptions) (*Stream, error) {
	return withRetries(ctx, b, name, KindOutput, o, func(p provider, _ func()) (*Stream, error) {
		s, err := OpenStream(ctx, p.conn, p.id, KindOutput, args)
		if err != nil {
			return nil, err
		}
		if err := streamWaitFirst(ctx, s); err != nil {
			return nil, err
		}
		watchEnd(b, p, name, s)
		return s, nil
	})
}

// BalancedDuplex: call in both directions (kind 3) at a chosen provider; retried elsewhere
// only if opening fails (PLANUNG L18).
func BalancedDuplex(ctx context.Context, b *Balancer, name string, args []any, o BalanceOptions) (*Stream, error) {
	return withRetries(ctx, b, name, KindDuplex, o, func(p provider, _ func()) (*Stream, error) {
		s, err := OpenStream(ctx, p.conn, p.id, KindDuplex, args)
		if err != nil {
			return nil, err
		}
		watchEnd(b, p, name, s)
		return s, nil
	})
}

// BalancedSink: call with input (kind 1) at a chosen provider. Retried elsewhere only while no
// item has been sent; the first item is held back until then.
func BalancedSink(ctx context.Context, b *Balancer, name string, args []any, input iter.Seq[any], o BalanceOptions) (any, error) {
	next, stop := iter.Pull(input)
	defer stop()
	var first any
	var haveFirst, firstDone, pulled bool
	return withRetries(ctx, b, name, KindInput, o, func(p provider, flowed func()) (any, error) {
		s, err := OpenStream(ctx, p.conn, p.id, KindInput, args)
		if err != nil {
			return nil, err
		}
		if !pulled {
			first, haveFirst = next()
			firstDone, pulled = !haveFirst, true
		}
		v, ok := first, !firstDone
		for ok {
			if streamEnded(s) {
				break
			}
			if err := StreamSend(ctx, s, v); err != nil {
				if streamEnded(s) && ctx.Err() == nil {
					break // the callee has already answered
				}
				StreamCancel(s)
				return nil, err
			}
			flowed()
			v, ok = next()
		}
		if !streamEnded(s) {
			if err := StreamCloseSend(s); err != nil && !streamEnded(s) {
				return nil, err
			}
		}
		return StreamResult(ctx, s)
	})
}
