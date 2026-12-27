package alligator

// Limits for the node's own dialing (SPEC 9.2, 12.1, PLANUNG VM8, VM17; step 4f.4): waiting
// time per peer after a failed setup, concurrent attempts (limits.dials) and attempts per
// target IP and minute (limits.dialsPerIp).
//
// Same in TS (dial-limits.ts) and Rust (dial_limits.rs).

import (
	"context"
	"errors"
	"fmt"
	"maps"
	"math"
	"net"
	"slices"
	"sync"
	"time"
)

const (
	// BackoffMin is the first waiting time after a failed setup (VM8).
	BackoffMin = time.Second
	// BackoffMax is the longest waiting time, before the random part (VM8).
	BackoffMax = 300 * time.Second
	// BackoffJitter is the random part of each waiting time: ±20 %, uniformly distributed
	// (12.1).
	BackoffJitter = 0.2
	// RepeatMin is the pause before the second repetition of a call after 421; the first one goes
	// out at once (12.1).
	RepeatMin = 250 * time.Millisecond
	// RepeatMax is the longest pause between two repetitions, before the random part.
	RepeatMax = 2 * time.Second
	// DialsPerIPWindow is the window of limits.dialsPerIp.
	DialsPerIPWindow = time.Minute
)

// ErrBackoff: the last setup to the peer failed and its waiting time runs (VM8); the error
// is a *BackoffError with the time left.
var ErrBackoff = errors.New("alligator: backoff")

// ErrLimit: a limit of the node does not allow the connection or the attempt (9.2, VM17).
var ErrLimit = errors.New("alligator: limit")

// BackoffError is the error backoff with the time left until the next attempt.
type BackoffError struct {
	RetryIn time.Duration
	// Reason: why a relay did not connect at the last attempt (12.3), e.g. ErrRelayAbsent; nil
	// if no relay was in the way.
	Reason error
}

// Error names ErrBackoff, the reason and the seconds until the next attempt.
func (e *BackoffError) Error() string {
	why := ""
	if e.Reason != nil {
		why = fmt.Sprintf(" (%v)", e.Reason)
	}
	return fmt.Sprintf("%v: the last setup failed%s; next attempt in %d s", ErrBackoff, why, int64(math.Ceil(e.RetryIn.Seconds())))
}

// Unwrap makes errors.Is find the reason of the relay.
func (e *BackoffError) Unwrap() error { return e.Reason }

// Is makes errors.Is(err, ErrBackoff) true.
func (e *BackoffError) Is(target error) bool { return target == ErrBackoff }

// RepeatPause is the pause before the n-th repetition of a call after 421 (n ≥ 1): 0, 0.25, 0.5,
// 1, 2, 2 … s, ±20 % (12.1).
func RepeatPause(n int, random func() float64) time.Duration {
	if n <= 1 {
		return 0
	}
	return WithJitter(min(RepeatMin<<min(n-2, 30), RepeatMax), random)
}

// WithJitter is base ±20 %, rounded to milliseconds; random returns values in [0, 1).
func WithJitter(base time.Duration, random func() float64) time.Duration {
	ms := float64(base.Milliseconds()) * (1 - BackoffJitter + 2*BackoffJitter*random())
	return time.Duration(math.Round(ms)) * time.Millisecond
}

// BackoffDelay is the waiting time after the n-th failed setup in a row (n ≥ 1): 1, 2, 4 …
// 300 s, ±20 %.
func BackoffDelay(failures int, random func() float64) time.Duration {
	n := min(max(failures, 1)-1, 30)
	return WithJitter(min(BackoffMin<<n, BackoffMax), random)
}

// DialLimits are the concurrent attempts and the attempts per target IP of a node (VM17).
// Safe for multiple goroutines.
type DialLimits struct {
	Dials      int
	DialsPerIP int
	Now        func() time.Time

	mu      sync.Mutex
	running int
	// waiting attempts in the order of their start
	waiting []chan struct{}
	// start times per IPv4 address, IPv6 /64 or DNS name, within the last minute
	perIP map[string][]time.Time
}

// NewDialLimits creates the limits; now nil = time.Now.
func NewDialLimits(dials, dialsPerIP int, now func() time.Time) *DialLimits {
	if now == nil {
		now = time.Now
	}
	return &DialLimits{Dials: dials, DialsPerIP: dialsPerIP, Now: now, perIP: map[string][]time.Time{}}
}

// AcquireDial waits for a free place among the concurrent attempts (limits.dials, in the
// order of the calls) and returns the function that frees it again; ctx cancels the waiting.
func AcquireDial(ctx context.Context, d *DialLimits) (func(), error) {
	return acquireDialUnless(ctx, d, nil)
}

// acquireDialUnless is AcquireDial, but once waive is closed no place is needed (any more).
func acquireDialUnless(ctx context.Context, d *DialLimits, waive <-chan struct{}) (func(), error) {
	select {
	case <-waive:
		return func() {}, nil
	default:
	}
	d.mu.Lock()
	if d.running < d.Dials && len(d.waiting) == 0 {
		d.running++
		d.mu.Unlock()
		return dialRelease(d), nil
	}
	ch := make(chan struct{})
	d.waiting = append(d.waiting, ch)
	d.mu.Unlock()
	select {
	case <-ch:
		return dialRelease(d), nil
	case <-waive:
		leaveDials(d, ch)
		return func() {}, nil
	case <-ctx.Done():
		leaveDials(d, ch)
		return nil, ctx.Err()
	}
}

// leaveDials takes a waiting attempt out of the queue; a place that came meanwhile it passes on.
func leaveDials(d *DialLimits, ch chan struct{}) {
	d.mu.Lock()
	i := slices.Index(d.waiting, ch)
	if i >= 0 {
		d.waiting = slices.Delete(d.waiting, i, i+1)
	}
	d.mu.Unlock()
	if i < 0 {
		dialRelease(d)()
	}
}

// dialRelease frees a place once: it goes to the first waiting attempt, if any.
func dialRelease(d *DialLimits) func() {
	var once sync.Once
	return func() {
		once.Do(func() {
			d.mu.Lock()
			defer d.mu.Unlock()
			if len(d.waiting) > 0 {
				next := d.waiting[0]
				d.waiting = d.waiting[1:]
				close(next) // the place goes over, running stays
				return
			}
			d.running--
		})
	}
}

// ipKeyOf: IPv4 address or the /64 prefix of an IPv6 address (the key of the limits per
// IP, 9.2).
func ipKeyOf(ip net.IP) (string, bool) {
	if v4 := ip.To4(); v4 != nil {
		return string(v4), true
	}
	if len(ip) == net.IPv6len {
		return string(ip[:8]), true
	}
	return "", false
}

// DialIPKey is the key of limits.dialsPerIp for an address: IPv4, IPv6 /64 or DNS name of
// its first part (also before /ws); false for local paths.
func DialIPKey(addr []byte) (string, bool) {
	cs, err := MultiaddrComponents(addr)
	if err != nil || len(cs) == 0 {
		return "", false
	}
	switch c := cs[0]; c.Code {
	case MaIP4, MaIP6:
		return ipKeyOf(net.IP(c.Value))
	case MaDNS, MaDNS4, MaDNS6:
		return "dns/" + string(c.Value), true
	}
	return "", false
}

// SweepDialLimits removes the counters per target IP that limit nothing any more, because their
// last attempt is over a minute old (13.3). Whoever is limited now stays limited.
func SweepDialLimits(d *DialLimits) {
	d.mu.Lock()
	defer d.mu.Unlock()
	sweepDialLimits(d, d.Now())
}

// sweepDialLimits is SweepDialLimits under d.mu.
func sweepDialLimits(d *DialLimits, now time.Time) {
	maps.DeleteFunc(d.perIP, func(_ string, ts []time.Time) bool { return allOlder(ts, now, DialsPerIPWindow) })
}

// TakeDialIP counts an attempt at the target IP of addr; false when there were already
// limits.dialsPerIp in the last minute (the address is skipped, VM17).
func TakeDialIP(d *DialLimits, addr []byte) bool {
	k, ok := DialIPKey(addr)
	if !ok {
		return true
	}
	d.mu.Lock()
	defer d.mu.Unlock()
	now := d.Now()
	recent := slices.DeleteFunc(d.perIP[k], func(t time.Time) bool { return now.Sub(t) >= DialsPerIPWindow })
	if len(recent) >= d.DialsPerIP {
		d.perIP[k] = recent
		return false
	}
	d.perIP[k] = append(recent, now)
	if len(d.perIP) > 10_000 {
		sweepDialLimits(d, now)
	}
	return true
}
