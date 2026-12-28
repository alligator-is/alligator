package alligator

// "verify": true of the own DHT (SPEC 2.3, PLANUNG DH14): the node takes only contacts that have
// shown with node.dht.join, over a direct connection, that they hold a token with this right.
// Here: who is verified and until when, and the running checks. In what order they run is in
// dht_check.go, the call itself in dht_join.go. Same behaviour as js/src/dht-verify.ts and
// rust/src/dht_verify.rs.
//
//   - Verified is a peer ID, not an address: whoever names itself at an address has signed there.
//   - A contact is checked after its answer to ping, which gives its TCP port: so a connection
//     goes only to an IP that has answered the node itself.
//   - It ends with the token, after DHTVerified at the latest, and at once with a revocation.

import (
	"context"
	"fmt"
	"maps"
	"slices"
	"strings"
	"time"
)

const (
	// DHTVerified: a contact is verified at most this long, then it is checked again.
	DHTVerified = 24 * time.Hour
	// DHTCheckTime is the deadline of one check: connection, handshake and node.dht.join.
	DHTCheckTime = 10 * time.Second
	// DHTCheckGrace: the other side has answered without calling back: its own call may still be on
	// its way.
	DHTCheckGrace = time.Second
)

// DHTGrant is the right of a peer: until when, and whether it still holds after a change of the
// rules.
type DHTGrant struct {
	Until time.Time
	Holds func() bool
}

// DHTVerifyOptions is how a service with "verify" checks a contact.
type DHTVerifyOptions struct {
	// Join calls node.dht.join at a contact, IP and TCP port from its answer. The other side calls
	// back on the same connection, and dhtGrant hears of it. Returns true if the connection was
	// replaced by another one meanwhile (5.2), so that another try makes sense; an error if there
	// was no answer.
	Join func(ctx context.Context, node DHTNode) (bool, error)
	// Version counts the changes of the rules (AuthorizerVersion).
	Version func() uint64
}

// dhtVerifiedPeer is a verified peer; at: since when (clock); n tells two grants apart.
type dhtVerifiedPeer struct {
	DHTGrant
	peerID PeerID
	at     int64
	n      uint64
}

// dhtOpenCheck is a wanted check; done closes as soon as ok says how it ended.
type dhtOpenCheck struct {
	node DHTNode
	done chan struct{}
	over bool
	ok   bool
}

// dhtVerify is the state, under the mutex of the service.
type dhtVerify struct {
	options DHTVerifyOptions
	peers   map[PeerID]dhtVerifiedPeer
	version uint64 // changes of the rules when all of them were looked at last
	grants  uint64
	checks  *DHTChecks
	open    map[string]*dhtOpenCheck
	ended   map[PeerID]bool // peers that no longer have the right; dht.cache drops them too
	ctx     context.Context // ends with the service
	cancel  context.CancelFunc
}

func newDHTVerify(o DHTVerifyOptions) *dhtVerify {
	ctx, cancel := context.WithCancel(context.Background())
	return &dhtVerify{options: o, peers: map[PeerID]dhtVerifiedPeer{}, version: o.Version(), checks: NewDHTChecks(),
		open: map[string]*dhtOpenCheck{}, ended: map[PeerID]bool{}, ctx: ctx, cancel: cancel}
}

func dhtCheckKey(n DHTNode) string {
	return fmt.Sprintf("%x %x %d", []byte(n.PeerID), []byte(n.IP), n.Port)
}

func dhtCheckNode(s *DHTService, key string) *DHTNode {
	var peer, ip []byte
	var port uint16
	fmt.Sscanf(key, "%x %x %d", &peer, &ip, &port)
	n := dhtNodeOf(s, PeerID(peer), ip, port, 0)
	return &n
}

// dhtPrune takes out everyone whose time is over or whose right has ended. Call it without
// holding mu.
func dhtPrune(s *DHTService) {
	v := s.verify
	if v == nil {
		return
	}
	var next []*DHTNode
	s.mu.Lock()
	version := v.options.Version()
	changed := version != v.version
	v.version = version
	for peer, p := range v.peers {
		ended := !dhtNow(s).Before(p.Until) || changed && !p.Holds()
		if !ended && dhtClock(s)-p.at < DHTVerified.Milliseconds() {
			continue
		}
		delete(v.peers, peer)
		if ended { // after a day it may still be in dht.cache: it is asked again
			v.ended[peer] = true
		}
		next = append(next, DHTRemove(s.table, DHTNodeID(s.Options.KNet, peer)))
	}
	s.mu.Unlock()
	for _, n := range next {
		dhtPing(s, n)
	}
}

// dhtVerified: may this peer be a contact now? Without "verify" everyone. The caller holds mu and
// has called dhtPrune before.
func dhtVerified(s *DHTService, peer PeerID) bool {
	if s.verify == nil {
		return true
	}
	_, ok := s.verify.peers[peer]
	return ok
}

// dhtVerifiedNow is dhtVerified for a caller that does not hold mu.
func dhtVerifiedNow(s *DHTService, peer PeerID) bool {
	dhtPrune(s)
	s.mu.Lock()
	defer s.mu.Unlock()
	return dhtVerified(s, peer)
}

// dhtVerifiedCount is how many contacts in the table are verified; -1 without "verify". The caller
// holds mu and has called dhtPrune before.
func dhtVerifiedCount(s *DHTService) int {
	if s.verify == nil {
		return -1
	}
	n := 0
	for _, b := range s.table.Buckets {
		for _, c := range b.Contacts {
			if dhtVerified(s, c.Node.PeerID) {
				n++
			}
		}
	}
	return n
}

// dhtGrant: the peer has called node.dht.join here and may do so.
func dhtGrant(s *DHTService, peer PeerID, grant DHTGrant) {
	v := s.verify
	if v == nil {
		return
	}
	s.mu.Lock()
	// a revocation since the check of the right may have been looked at already, without this peer
	if s.closed || !grant.Holds() {
		s.mu.Unlock()
		return
	}
	v.grants++
	v.peers[peer] = dhtVerifiedPeer{grant, peer, dhtClock(s), v.grants}
	delete(v.ended, peer)
	// whoever waits for this peer has the answer; a check that has not begun is not needed any more
	var in []DHTNode
	var next []*DHTNode
	for key, c := range v.open {
		if c.node.PeerID != peer {
			continue
		}
		if !slices.ContainsFunc(v.checks.running, func(e *dhtCheckEntry) bool { return e.key == key }) {
			delete(v.open, key)
		}
		DHTCheckForget(v.checks, key)
		in = append(in, c.node)
		next = append(next, DHTAnswered(s.table, c.node, dhtNowMs(s)))
		dhtEndCheck(c, true)
	}
	// where a check has failed before, it is asked again now
	prefix := fmt.Sprintf("%x ", []byte(peer))
	for key := range v.checks.failed {
		if strings.HasPrefix(key, prefix) {
			DHTCheckForget(v.checks, key)
			next = append(next, dhtCheckNode(s, key))
		}
	}
	s.mu.Unlock()
	for _, n := range next {
		dhtPing(s, n)
	}
	if len(in) > 0 && s.Options.Server() { // so that it hears of this server
		for _, n := range in {
			dhtPing(s, &n)
		}
	}
}

// dhtVerifyKnown is what is kept of the checks of a peer (13.4): until when it is verified (Unix
// time in ms, nil if it is not), and where a check has failed. False if there is nothing. Call it
// without holding mu.
func dhtVerifyKnown(s *DHTService, peer PeerID) (until any, failed []DHTNode, ok bool) {
	if s.verify == nil {
		return nil, nil, false
	}
	dhtPrune(s)
	s.mu.Lock()
	defer s.mu.Unlock()
	if p, there := s.verify.peers[peer]; there {
		day := dhtNow(s).Add(DHTVerified - time.Duration(dhtClock(s)-p.at)*time.Millisecond)
		if p.Until.Before(day) {
			day = p.Until
		}
		until = uint64(day.UnixMilli())
	}
	prefix := fmt.Sprintf("%x ", []byte(peer))
	for key := range s.verify.checks.failed {
		if strings.HasPrefix(key, prefix) {
			failed = append(failed, *dhtCheckNode(s, key))
		}
	}
	return until, failed, until != nil || len(failed) > 0
}

// dhtVerifyForget forgets that a peer is verified, with its tokens, and its failed checks (13.4).
// True if there was any of it. The caller holds mu.
func dhtVerifyForget(s *DHTService, peer PeerID) bool {
	if s.verify == nil {
		return false
	}
	v := s.verify
	n := len(v.peers) + len(v.checks.failed)
	delete(v.peers, peer)
	prefix := fmt.Sprintf("%x ", []byte(peer))
	maps.DeleteFunc(v.checks.failed, func(key string, _ dhtCheckFails) bool { return strings.HasPrefix(key, prefix) })
	return len(v.peers)+len(v.checks.failed) < n
}

// dhtPaused: does this contact pause after a failed check? Then it gets no ping either. The caller
// holds mu.
func dhtPaused(s *DHTService, node DHTNode) bool {
	return s.verify != nil && !dhtVerified(s, node.PeerID) && DHTCheckPaused(s.verify.checks, dhtCheckKey(node), dhtClock(s))
}

// dhtWantCheck asks for the check of a contact that has answered ping. nil: there is none, and ok
// says whether it is verified already (but renew checks it again). urgent: a search or the start
// waits for the result.
func dhtWantCheck(s *DHTService, contact DHTNode, urgent, renew bool) (check *dhtOpenCheck, ok bool) {
	v := s.verify
	if v == nil {
		return nil, true
	}
	dhtPrune(s)
	s.mu.Lock()
	if dhtVerified(s, contact.PeerID) && !renew {
		s.mu.Unlock()
		return nil, true
	}
	node, usable := dhtUsable(s.table, contact)
	source, known := ipKeyOf(node.IP)
	if !usable || !known || node.TCPPort == 0 || s.closed {
		s.mu.Unlock()
		return nil, false
	}
	key := dhtCheckKey(node)
	wanted, dropped := DHTCheckWant(v.checks, key, source, urgent, dhtClock(s))
	if c := v.open[dropped]; c != nil {
		delete(v.open, dropped)
		dhtEndCheck(c, false)
	}
	if wanted {
		if check = v.open[key]; check == nil {
			check = &dhtOpenCheck{node: node, done: make(chan struct{})}
			v.open[key] = check
		}
	}
	s.mu.Unlock()
	dhtRunChecks(s)
	return check, false
}

// dhtCheck is dhtWantCheck and waits for the result.
func dhtCheck(ctx context.Context, s *DHTService, contact DHTNode, renew bool) bool {
	c, ok := dhtWantCheck(s, contact, true, renew)
	if c == nil {
		return ok
	}
	select {
	case <-c.done:
		return c.ok
	case <-ctx.Done():
		return false
	}
}

// dhtEndCheck tells those who wait. The caller holds mu.
func dhtEndCheck(c *dhtOpenCheck, ok bool) {
	if !c.over {
		c.over, c.ok = true, ok
		close(c.done)
	}
}

// dhtRunChecks starts the checks whose turn it is. Call it without holding mu.
func dhtRunChecks(s *DHTService) {
	v := s.verify
	type run struct {
		key   string
		check *dhtOpenCheck
	}
	var runs []run
	s.mu.Lock()
	if !s.closed {
		for _, key := range DHTCheckNext(v.checks, dhtClock(s)) {
			runs = append(runs, run{key, v.open[key]})
		}
	}
	s.mu.Unlock()
	for _, r := range runs {
		dhtGo(s, func() { dhtRunCheck(s, v, r.key, r.check) })
	}
}

func dhtRunCheck(s *DHTService, v *dhtVerify, key string, c *dhtOpenCheck) {
	peer := c.node.PeerID
	s.mu.Lock()
	before := v.peers[peer].n
	s.mu.Unlock()
	granted := func() bool {
		s.mu.Lock()
		defer s.mu.Unlock()
		p, ok := v.peers[peer]
		return ok && p.n != before
	}
	ctx, cancel := context.WithTimeout(v.ctx, DHTCheckTime)
	defer cancel()
	again, err := v.options.Join(ctx, c.node)
	if err == nil && again && !granted() {
		again, err = v.options.Join(ctx, c.node)
	}
	if err == nil && !granted() {
		t := time.NewTimer(DHTCheckGrace)
		select {
		case <-c.done: // dhtGrant has said so
		case <-t.C:
		case <-v.ctx.Done():
		}
		t.Stop()
	}
	ok := granted()
	s.mu.Lock()
	// it has answered but not shown the right: not even a start contact any more. Without an answer,
	// or without a right of this node there: perhaps later
	if err == nil && !ok && !again && !dhtVerified(s, peer) {
		v.ended[peer] = true
	}
	DHTCheckDone(v.checks, key, ok, dhtClock(s))
	delete(v.open, key)
	dhtEndCheck(c, ok)
	s.mu.Unlock()
	dhtRunChecks(s)
}

// dhtRenew, from the loop, checks one contact again whose time is running out (one at a time), and
// forgets sources whose failed checks count no more.
func dhtRenew(s *DHTService) {
	v := s.verify
	if v == nil {
		return
	}
	dhtPrune(s)
	s.mu.Lock()
	DHTCheckSweep(v.checks, dhtClock(s))
	s.mu.Unlock()
	if node := dhtRenewNext(s, v); node != nil {
		dhtWantCheck(s, *node, true, true)
	}
}

func dhtRenewNext(s *DHTService, v *dhtVerify) *DHTNode {
	s.mu.Lock()
	defer s.mu.Unlock()
	for _, b := range s.table.Buckets {
		for _, c := range b.Contacts {
			p, ok := v.peers[c.Node.PeerID]
			if !ok || c.Node.TCPPort == 0 || DHTCheckPaused(v.checks, dhtCheckKey(c.Node), dhtClock(s)) {
				continue
			}
			// until its token ends or the day is over, whichever comes first
			passed := dhtClock(s) - p.at
			length := min(p.Until.Sub(dhtNow(s)).Milliseconds()+passed, DHTVerified.Milliseconds())
			if DHTRenewDue(0, length, passed) {
				return &c.Node
			}
		}
	}
	return nil
}

// closeDHTVerify ends all checks. The caller holds mu, and the service is closed.
func closeDHTVerify(v *dhtVerify) {
	v.cancel()
	for key, c := range v.open {
		delete(v.open, key)
		dhtEndCheck(c, false)
	}
}
