package alligator

// Confirmation of redemptions by a human (EL14, step 4c.5): waiting, pending list,
// ConfirmInvite and WatchInvites. Part of invites.go.

import (
	"context"
	"encoding/hex"
	"slices"
	"sync"
	"time"
)

// ---------------------------------------------------------------------------
// Confirmation (EL14, step 4c.5)

// InviteConfirmWait is how long $invite waits for a human (PLANUNG IC2): it ends before the
// rest of 120 s.
const InviteConfirmWait = 110 * time.Second

// InvitePending is a redemption waiting for confirmation (admin.invites.pending, OnInvite).
type InvitePending struct {
	ID     string
	Peer   PeerID
	Label  *string
	Groups []string
	SAS    uint32
	Since  time.Time
}

// InvitePendingValue is the item of admin.invites.pending; end (ms) only in the live stream,
// when it is decided or over.
func InvitePendingValue(p InvitePending, end int64) map[string]any {
	groups := make([]any, len(p.Groups))
	for i, g := range p.Groups {
		groups[i] = g
	}
	m := map[string]any{"id": p.ID, "peer": []byte(p.Peer), "label": textOrNil(p.Label), "groups": groups, "sas": InviteSASText(p.SAS), "since": uint64(p.Since.UnixMilli())}
	if end > 0 {
		m["end"] = uint64(end)
	}
	return m
}

type inviteWait struct {
	p  InvitePending
	ch chan bool // exactly one decision
}

// inviteWaiting holds the waiting redemptions of a node and who watches them.
type inviteWaiting struct {
	mu       sync.Mutex
	waiting  map[string]*inviteWait
	watchers map[uint64]func(InvitePending, int64)
	next     uint64
}

func newInviteWaiting() *inviteWaiting {
	return &inviteWaiting{waiting: map[string]*inviteWait{}, watchers: map[uint64]func(InvitePending, int64){}}
}

func pendingKey(id string, peer []byte) string { return id + "/" + hex.EncodeToString(peer) }

func (w *inviteWaiting) watch(f func(InvitePending, int64)) (now []InvitePending, stop func()) {
	w.mu.Lock()
	defer w.mu.Unlock()
	id := w.next
	w.next++
	w.watchers[id] = f
	return w.listLocked(), func() {
		w.mu.Lock()
		delete(w.watchers, id)
		w.mu.Unlock()
	}
}

func (w *inviteWaiting) list() []InvitePending {
	w.mu.Lock()
	defer w.mu.Unlock()
	return w.listLocked()
}

func (w *inviteWaiting) listLocked() []InvitePending {
	out := make([]InvitePending, 0, len(w.waiting))
	for _, e := range w.waiting {
		out = append(out, e.p)
	}
	slices.SortFunc(out, func(a, b InvitePending) int { return a.Since.Compare(b.Since) })
	return out
}

func (w *inviteWaiting) notify(p InvitePending, end int64) {
	w.mu.Lock()
	fs := make([]func(InvitePending, int64), 0, len(w.watchers))
	for _, f := range w.watchers {
		fs = append(fs, f)
	}
	w.mu.Unlock()
	for _, f := range fs {
		f(p, end)
	}
}

// decide ends the wait of e, if it still waits.
func (w *inviteWaiting) decide(key string, e *inviteWait, ok bool) bool {
	w.mu.Lock()
	if w.waiting[key] != e {
		w.mu.Unlock()
		return false
	}
	delete(w.waiting, key)
	w.mu.Unlock()
	e.ch <- ok
	w.notify(e.p, time.Now().UnixMilli())
	return true
}

// wait waits for a decision on p, at most d; without one it is a refusal.
func (w *inviteWaiting) wait(ctx context.Context, p InvitePending, d time.Duration) bool {
	key := pendingKey(p.ID, []byte(p.Peer))
	e := &inviteWait{p: p, ch: make(chan bool, 1)}
	w.mu.Lock()
	old := w.waiting[key]
	w.mu.Unlock()
	if old != nil { // a second redemption of the same peer replaces the first
		w.decide(key, old, false)
	}
	w.mu.Lock()
	w.waiting[key] = e
	w.mu.Unlock()
	w.notify(p, 0)
	t := time.NewTimer(d)
	defer t.Stop()
	select {
	case ok := <-e.ch:
		return ok
	case <-t.C:
	case <-ctx.Done():
	}
	w.decide(key, e, false)
	return <-e.ch
}

// ConfirmInvite decides a waiting redemption (admin.invites.confirm, OnInvite); false if none
// waits.
func ConfirmInvite(n *NodeSetup, id string, peer []byte, ok bool) bool {
	key := pendingKey(id, peer)
	n.waiting.mu.Lock()
	e := n.waiting.waiting[key]
	n.waiting.mu.Unlock()
	return e != nil && n.waiting.decide(key, e, ok)
}

// WatchInvites calls f for every redemption that starts waiting (end 0) and when it is
// decided or over (end = time in ms); stop ends it.
func WatchInvites(n *NodeSetup, f func(p InvitePending, end int64)) (stop func()) {
	_, stop = n.waiting.watch(f)
	return stop
}
