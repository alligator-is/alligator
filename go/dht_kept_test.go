package alligator

// The own entry after it has gone out, and contacts that are all gone, on 127.0.0.1 (SPEC 2.4,
// PLANUNG KU1, KU2). Same cases as in js/src/dht-run.test.ts and rust/tests/dht_kept.rs.

import (
	"context"
	"fmt"
	"sync/atomic"
	"testing"
	"time"
)

// dhtOwner: C publishes at A and B, which ask nobody by themselves; with Random 0 it looks after
// 4 min. It starts at noon (DX3).
func dhtOwner(t *testing.T, ms *atomic.Int64, timeout time.Duration) (a, b *DHTService, c *DHTRun, bootstrap []string) {
	now := func(o *DHTServiceOptions) {
		o.Now = func() time.Time { return time.UnixMilli(dhtTestDay*86_400_000 + 12*dhtTestHour + ms.Load()) }
	}
	a, b = dhtStart(t, 1, now), dhtStart(t, 2, now)
	bootstrap = dhtStartsAt(a, b)
	c = dhtLoop(t, 3, DHTRunOptions{Bootstrap: bootstrap, Random: func() float64 { return 0 }}, func(o *DHTServiceOptions) {
		now(o)
		dhtClient(o)
		o.Clock, o.Timeout = ms.Load, timeout
	})
	dhtUntil(t, "published", func() bool { return dhtPublished(c) == 2 })
	return a, b, c, bootstrap
}

func dhtStartsAt(list ...*DHTService) (out []string) {
	for _, s := range list {
		out = append(out, fmt.Sprintf("/ip4/127.0.0.1/udp/%d", s.Port))
	}
	return out
}

// dhtEmpty loses all entries, as after a restart.
func dhtEmpty(list ...*DHTService) {
	for _, s := range list {
		s.mu.Lock()
		s.store = dhtEmptyStore(s.Options)
		s.mu.Unlock()
	}
}

func dhtStored(s *DHTService) int { return DHTStatusOf(s).Stored }

// dhtLooks: seq of today's entry as it went out, how often in a row it was gone, when the next look
// is due.
func dhtLooks(r *DHTRun) (seq uint64, losses int, look int64) {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.placed[dhtTestDay].seq, r.losses, r.look
}

// Servers that have lost its entry: the owner notices and publishes again (KU1).
func TestDHTEntryLost(t *testing.T) {
	var ms atomic.Int64
	a, b, c, _ := dhtOwner(t, &ms, 0)
	seq, _, _ := dhtLooks(c)
	dhtEmpty(a, b)
	ms.Store(239_999)
	time.Sleep(150 * time.Millisecond)
	wantEqual(t, "not before its time", dhtStored(a), 0)
	ms.Store(240_000)
	dhtUntil(t, "published again", func() bool { now, _, _ := dhtLooks(c); return now > seq })
	_, losses, look := dhtLooks(c)
	wantEqual(t, "both have it, it looks as soon again after the first loss", []any{dhtStored(a), dhtStored(b), losses, look}, []any{1, 1, 1, int64(240_000 + 240_000)})
	c.mu.Lock()
	first := c.placed[dhtTestDay].takers[0].PeerID
	c.mu.Unlock()
	empty, full := a, b
	if first != a.Options.Identity.PeerID {
		empty, full = b, a
	}
	dhtEmpty(empty)
	ms.Store(look)
	dhtUntil(t, "looked", func() bool { _, losses, _ := dhtLooks(c); return losses == 0 })
	wantEqual(t, "one of two is enough", []int{dhtStored(empty), dhtStored(full)}, []int{0, 1})
	for losses, want := range map[int]time.Duration{0: DHTLook, 1: DHTLook, 2: 2 * DHTLook, 9: DHTPublishEvery} {
		wantEqual(t, fmt.Sprintf("waiting time after %d losses", losses), DHTLookWait(losses, 0.5), want)
	}
}

// A server with its entry is to be forgotten (13.4).
func TestDHTForgetTaker(t *testing.T) {
	var ms atomic.Int64
	a, _, c, _ := dhtOwner(t, &ms, 0)
	peer := a.Options.Identity.PeerID
	DHTForget(c.Service, peer) // no contact any more, only a server with the entry
	known, ok := DHTKnownPeer(c, peer)
	wantEqual(t, "its address", []any{known.Port, ok}, []any{a.Port, true})
	wantEqual(t, "forgotten", DHTForgetPeer(c, peer), true)
	_, ok = DHTKnownPeer(c, peer)
	wantEqual(t, "nothing is left", []bool{ok, DHTForgetPeer(c, peer)}, []bool{false, false})
}

// A server with its entry that does not answer: the owner looks soon (KU1).
func TestDHTTakerSilent(t *testing.T) {
	var ms atomic.Int64
	a, b, c, _ := dhtOwner(t, &ms, 200*time.Millisecond)
	dhtEmpty(b)
	CloseDHT(a)
	if _, err := DHTAsk(context.Background(), c.Service, dhtAt(a), DHTQuery{Kind: DHTPing}); err != ErrDHTTimeout {
		t.Fatalf("closed server: %v", err)
	}
	dhtUntil(t, "noted", func() bool { _, _, look := dhtLooks(c); return look == 60_000 })
	wantEqual(t, "a minute after the entry went out at the earliest", dhtStored(b), 0)
	ms.Store(60_000)
	dhtUntil(t, "published again", func() bool { return dhtStored(b) == 1 })
}

// All contacts are gone, the name of the start contacts leads to others: the node begins anew (KU2).
func TestDHTContactsGone(t *testing.T) {
	var ms atomic.Int64
	a, b, c, bootstrap := dhtOwner(t, &ms, 200*time.Millisecond)
	CloseDHT(a)
	CloseDHT(b)
	wantEqual(t, "nobody answers", dhtFindText(t, c, 1), "none")
	dhtUntil(t, "tried", func() bool { return dhtFails(c) == 1 })
	wantEqual(t, "it may be the own network", []any{dhtState(c), DHTRunStatusOf(c).Contacts}, []any{DHTReady, 2})
	now := func(o *DHTServiceOptions) { o.Now = c.Service.Options.Now }
	a, b = dhtStart(t, 1, now), dhtStart(t, 4, now) // one with the same key as before
	copy(bootstrap, dhtStartsAt(a, b))              // the loop reads the names only when it asks them
	ms.Store(5_000)
	dhtUntil(t, "published there", func() bool { return dhtPublished(c) == 2 && dhtStored(a) == 1 && dhtStored(b) == 1 })
	wantEqual(t, "only they are contacts", []any{dhtState(c), DHTRunStatusOf(c).Contacts}, []any{DHTReady, 2})
}
