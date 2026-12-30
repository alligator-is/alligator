package alligator

// Guests at a relay (SPEC 12.3, PLANUNG 68.9, RF1–RF8): with "relay": {"serve": true, "guests":
// true} also peers without a right may call node.relay.connect for a short time, so that who has
// nothing but an invitation reaches the inviting node. The relay says so in its HELLO; then the
// caller uses the fixed IDs and needs no manifest, which a node in closed mode shows only to
// admitted peers (8.10).
//
// Here: what a caller does with it, the reason why a relay did not connect, and the limits the
// relay counts for guests.

import (
	"context"
	"errors"
	"sync"
	"time"
)

// TakesGuests: does the other side say that it is a relay with guests (FeatureGuests)?
func TakesGuests(c *RPCConn) bool {
	return c.SC.RemoteHello.Features&FeatureGuests != 0
}

// openRelayed opens node.relay.connect; at a relay with guests by its fixed ID (RF2).
func openRelayed(ctx context.Context, relay *RPCConn, target PeerID) (*Stream, error) {
	args := []any{[]byte(target)}
	if TakesGuests(relay) {
		return OpenStream(ctx, relay, RelayIDs.Connect, KindDuplex, args)
	}
	return OpenStreamName(ctx, relay, "node.relay.connect", args)
}

// AskObserved asks node.nat.observed; at a relay with guests by its fixed ID, so also as a guest
// (RF2).
func AskObserved(ctx context.Context, c *RPCConn) (any, error) {
	if TakesGuests(c) {
		return Invoke(ctx, c, NatIDs.Observed, nil)
	}
	return InvokeName(ctx, c, "node.nat.observed", nil)
}

// Why a relay did not connect (RF6), the same texts in TS, Go and Rust.
var (
	// ErrRelayGuests: no right there, and it lets no guests through.
	ErrRelayGuests = errors.New("relay lets no guests through")
	// ErrRelayBusy: one of its limits is reached (429).
	ErrRelayBusy = errors.New("relay busy")
	// ErrRelayAbsent: the peer holds no reservation there, or did not take the wish.
	ErrRelayAbsent = errors.New("peer not at the relay")
)

// relayReason is the reason in err if a relay did not connect, otherwise nil; also in a
// *BackoffError, which repeats that of the last attempt (RF17).
func relayReason(err error) error {
	for _, e := range []error{ErrRelayGuests, ErrRelayBusy, ErrRelayAbsent} {
		if errors.Is(err, e) {
			return e
		}
	}
	return nil
}

// relayRefusal is the reason a relay gave for not connecting (RF6), nil if it is not to blame:
// err is what node.relay.connect ended with. In closed mode a relay without guests says nothing:
// it holds the calls back and closes after the admission deadline (8.10).
func relayRefusal(relay *RPCConn, err error) error {
	if errors.Is(err, context.DeadlineExceeded) && !TakesGuests(relay) {
		return ErrRelayGuests
	}
	var ce *CallError
	if !errors.As(err, &ce) {
		return nil
	}
	switch ce.Code {
	case CodeTooMany:
		return ErrRelayBusy
	case CodeForbidden:
		return ErrRelayGuests
	case CodeUnreachable:
		if ce.Message == relayNoReservation || ce.Message == relayNotAccepted {
			return ErrRelayAbsent
		}
	case CodeConnectionLost:
		if !TakesGuests(relay) {
			return ErrRelayGuests
		}
	}
	return nil
}

// relayReasonWait: how long a caller whose handshake failed waits for the end of its
// node.relay.connect, which says why (RF6). The relay gives the target as long as a handshake may
// take, so "not accepted" comes just after the own deadline. Not once something came from the
// target: then the relay did connect.
const relayReasonWait = 500 * time.Millisecond

// lateError is streamError after at most relayReasonWait for the end of the call; if it does not
// come, the call is cancelled.
func lateError(ctx context.Context, s *Stream) error {
	ctx, cancel := context.WithTimeout(ctx, relayReasonWait)
	defer cancel()
	streamFinal(ctx, s)
	return streamError(s)
}

// streamError is what an own call has ended with so far; nil while it runs or if it ended well.
func streamError(s *Stream) error {
	s.c.mu.Lock()
	defer s.c.mu.Unlock()
	if s.e.final == nil {
		return nil
	}
	return s.e.final.err
}

// tellingError gives of two failed attempts the error that explains more: a wrong peer ID, then
// what a relay said (RF6), then an address that did not answer; of equal ones the later.
func tellingError(before, err error) error {
	says := func(e error) int {
		switch {
		case errors.Is(e, ErrStaticKeyHash):
			return 2
		case relayReason(e) != nil:
			return 1
		}
		return 0
	}
	if says(err) >= says(before) {
		return err
	}
	return before
}

// GuestLimits are the limits for the guests of a relay (SPEC 9.2, RF3, RF4). Fixed; tests set
// lower ones.
type GuestLimits struct {
	// Bytes of a connection, both directions together.
	Bytes int
	// Time: how long a connection lasts from the moment the target took it.
	Time time.Duration
	// PerMinute: attempts per minute and source (IPv4 address, IPv6 /64).
	PerMinute int
	// PerSource, PerTarget and Total: connections at the same time per source, per target and at
	// the relay.
	PerSource, PerTarget, Total int
	// PerPair: connections at the same time of one source to one target; with 0 only PerSource counts.
	PerPair int
}

// DefaultGuestLimits are the GuestLimits of a relay.
var DefaultGuestLimits = GuestLimits{Bytes: 256 * 1024, Time: 180 * time.Second, PerMinute: 10, PerSource: 4, PerTarget: 8, Total: 32}

// relayPeerLimits is what one peer with the right may do at a relay (SPEC 9.2, PLANUNG RL3): far more than a
// guest, but not take all places of the relay or of one target. PerTarget with that of the guests is
// RelayAccepts.
var relayPeerLimits = GuestLimits{PerMinute: 120, PerSource: 32, PerPair: 4, PerTarget: 48, Total: RelayMaxConnections}

// guestBook is what a relay counts for its guests, and in a second one for the peers with the right; nothing
// of it is stored (13.3).
type guestBook struct {
	limits GuestLimits
	mu     sync.Mutex
	start  time.Time      // of the minute
	tries  map[string]int // per source in this minute
	open   map[string]int
	total  int
	left   chan struct{} // closed, and a new one, when a place becomes free
}

func newGuestBook(l GuestLimits) *guestBook {
	return &guestBook{limits: l, tries: map[string]int{}, open: map[string]int{}, left: make(chan struct{})}
}

// attempt counts an attempt of source, also one that fails (RF8); false: too many in this minute.
func (b *guestBook) attempt(source string, now time.Time) bool {
	b.mu.Lock()
	defer b.mu.Unlock()
	if now.Sub(b.start) >= time.Minute {
		b.start = now
		clear(b.tries)
	}
	if b.tries[source] >= b.limits.PerMinute {
		return false
	}
	b.tries[source]++
	return true
}

// sweepGuests removes the attempts of the guests once their minute is over (13.3). Whoever is
// limited now stays limited.
func sweepGuests(b *guestBook, now time.Time) {
	b.mu.Lock()
	defer b.mu.Unlock()
	if now.Sub(b.start) >= time.Minute {
		clear(b.tries)
	}
}

// enter takes a place for a connection of source to target; gives how to leave it, nil without a
// free one.
func (b *guestBook) enter(source string, target PeerID) func() {
	from, to, pair := "from "+source, "to "+string(target), "pair "+source+" "+string(target)
	b.mu.Lock()
	defer b.mu.Unlock()
	l := b.limits
	if b.total >= l.Total || b.open[from] >= l.PerSource || b.open[to] >= l.PerTarget || l.PerPair > 0 && b.open[pair] >= l.PerPair {
		return nil
	}
	b.total++
	keys := []string{from, to, pair}
	for _, k := range keys {
		b.open[k]++
	}
	return func() {
		b.mu.Lock()
		defer b.mu.Unlock()
		b.total--
		for _, k := range keys {
			if b.open[k]--; b.open[k] == 0 {
				delete(b.open, k)
			}
		}
		close(b.left)
		b.left = make(chan struct{})
	}
}

// guestPlaceWait: how long a relay waits for a free place before it refuses (SPEC 9.2, PLANUNG CI40). In
// profile pq a caller connects twice in a row, first only for the static key (4.1): the end of the first
// connection and the call for the second one arrive together, and the call may be the faster one.
const guestPlaceWait = 500 * time.Millisecond

// enterSoon is enter, but waits up to guestPlaceWait for a place.
func (b *guestBook) enterSoon(ctx context.Context, source string, target PeerID) func() {
	late := time.NewTimer(guestPlaceWait)
	defer late.Stop()
	for {
		b.mu.Lock()
		left := b.left
		b.mu.Unlock()
		if leave := b.enter(source, target); leave != nil {
			return leave
		}
		select {
		case <-left:
		case <-late.C:
			return nil
		case <-ctx.Done():
			return nil
		}
	}
}
