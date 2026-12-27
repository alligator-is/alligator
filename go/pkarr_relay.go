package alligator

// pkarr relays (SPEC 2, PLANUNG 4.7, GS16): a node hands its entry to its own relays over HTTP and
// finds that of others there. The entry is built like that in the Mainline DHT
// (mainline_entry.go): under a key that changes every day and that only who knows appKey and
// peer ID can compute, so nobody else sees that or when a node publishes.
//
// To the relay goes signature ‖ uint64be(µs) ‖ packet via PUT /<z32>, back via GET /<z32>. Same
// as js/src/pkarr-relay.ts and rust/src/pkarr_relay.rs, checked with vectors/pkarr.json.

import (
	"bytes"
	"context"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"sync"
	"time"
)

// PkarrDayKey is the key of a peer at the relays on this day, for whoever knows the network key.
func PkarrDayKey(kNet []byte, peer PeerID, day uint32) ([]byte, error) {
	return BlindPublicKey(PeerIDEd25519(peer), PkarrBlindFactor(kNet, peer, day))
}

// PkarrName is the name of a peer at the relays on this day: z-base32 of PkarrDayKey.
func PkarrName(kNet []byte, peer PeerID, day uint32) (string, error) {
	k, err := PkarrDayKey(kNet, peer, day)
	if err != nil {
		return "", err
	}
	return Z32Encode(k), nil
}

// PkarrDays are the days under which a peer may be found now: today, in the first hour also
// yesterday (as in 2.5).
func PkarrDays(nowMs uint64) []uint32 { return DHTSearchDays(nowMs) }

// CreatePkarr is what a node hands to its relays: the name of the day of timestampUs and the
// payload with the ticket from peer ID and addrs (the caller picks only public addresses, SPEC 2).
// ErrMainlineSize if they do not fit (MainlineFits).
func CreatePkarr(id *Identity, kNet []byte, addrs [][]byte, timestampUs uint64, nonce []byte) (name string, payload []byte, err error) {
	h := PkarrBlindFactor(kNet, id.PeerID, DHTDay(timestampUs/1000))
	e, err := createBlindedEntry(id, kNet, h, addrs, timestampUs, nonce)
	if err != nil {
		return "", nil, err
	}
	payload = binary.BigEndian.AppendUint64(bytes.Clone(e.Sig), e.Seq)
	return Z32Encode(e.K), append(payload, e.V...), nil
}

// VerifyPkarr checks size and signature ("size", "signature"; the relay does this too) and returns
// timestamp and packet.
func VerifyPkarr(payload []byte, edKey []byte) (uint64, []byte, string) {
	if len(payload) < 72+12 || len(payload) > 72+PkarrMaxPacket {
		return 0, nil, "size"
	}
	ts := binary.BigEndian.Uint64(payload[64:72])
	packet := payload[72:]
	if ts > maxSafeInt || !VerifyEd25519(payload[:64], PkarrSignable(ts, packet), edKey) {
		return 0, nil, "signature"
	}
	return ts, packet, ""
}

// OpenPkarr checks and opens what a relay returned for the name of peer on this day. Errors (same
// order in all languages): size, then as with an entry of the Mainline DHT (OpenMainlineEntry):
// signature, future, dns, txt, decrypt, ticket. The caller filters the addresses like foreign ones
// (SPEC 2).
func OpenPkarr(payload []byte, peer PeerID, kNet []byte, nowUs uint64, day uint32) ([][]byte, uint64, string) {
	k, err := PkarrDayKey(kNet, peer, day)
	if err != nil {
		return nil, 0, "signature"
	}
	ts, packet, e := VerifyPkarr(payload, k)
	if e != "" {
		return nil, 0, e
	}
	if ts > nowUs+PkarrMaxFutureUs {
		return nil, 0, "future"
	}
	addrs, e := openPkarrPacket(packet, Z32Encode(k), peer, kNet)
	if e != "" {
		return nil, 0, e
	}
	return addrs, ts, ""
}

// FindPkarr returns the addresses of a peer from a relay; of several days the latest entry counts.
// kNets are tried one after the other until one brings an entry. proxy as in node.json (3.1): nil =
// from the environment.
func FindPkarr(ctx context.Context, relay string, peer PeerID, kNets [][]byte, nowMs uint64, proxy any) ([][]byte, error) {
	for _, kNet := range kNets {
		addrs, found, err := findPkarrKey(ctx, relay, peer, kNet, nowMs, proxy)
		if err != nil || found {
			return addrs, err
		}
	}
	return nil, nil
}

// findPkarrKey is FindPkarr under one network key; the days are asked at the same time.
func findPkarrKey(ctx context.Context, relay string, peer PeerID, kNet []byte, nowMs uint64, proxy any) (addrs [][]byte, found bool, err error) {
	type answer struct {
		addrs [][]byte
		ts    uint64
		ok    bool
		err   error
	}
	days := PkarrDays(nowMs)
	got := make([]answer, len(days))
	var wg sync.WaitGroup
	for i, day := range days {
		wg.Go(func() {
			name, err := PkarrName(kNet, peer, day)
			if err != nil {
				got[i].err = err
				return
			}
			payload, err := FetchPkarr(ctx, relay, name, proxy)
			if err != nil || payload == nil {
				got[i].err = err
				return
			}
			addrs, ts, e := OpenPkarr(payload, peer, kNet, nowMs*1000, day)
			got[i] = answer{addrs, ts, e == "", nil}
		})
	}
	wg.Wait()
	var last uint64
	for _, a := range got {
		if a.err != nil {
			return nil, false, a.err
		}
		if a.ok && (!found || a.ts > last) {
			addrs, last, found = a.addrs, a.ts, true
		}
	}
	return addrs, found, nil
}

const (
	// PkarrPutTimeout is the deadline of a PUT to a relay.
	PkarrPutTimeout = 10 * time.Second
	// PkarrRetry is the first waiting time after a failure of publishing; it doubles each time.
	PkarrRetry = time.Minute
)

// pkarrClients has one client per proxy setting (node.json, 3.1).
var pkarrClients sync.Map

// pkarrClient goes through the same proxy as the other connections of the node: http:// with the
// whole URL, https:// through a tunnel (CONNECT). It follows to no other URL: a relay sends nobody
// elsewhere.
func pkarrClient(proxy any) *http.Client {
	if c, ok := pkarrClients.Load(proxy); ok {
		return c.(*http.Client)
	}
	t := http.DefaultTransport.(*http.Transport).Clone()
	t.Proxy = func(r *http.Request) (*url.URL, error) {
		plain := r.URL.Scheme == "http"
		port, err := strconv.Atoi(r.URL.Port())
		if err != nil {
			port = 443
			if plain {
				port = 80
			}
		}
		via := ProxyFor(proxy, r.URL.Hostname(), port, plain)
		if via == "" {
			return nil, nil
		}
		return &url.URL{Scheme: "http", Host: via}, nil
	}
	c, _ := pkarrClients.LoadOrStore(proxy, &http.Client{Transport: t, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }})
	return c.(*http.Client)
}

// unwrapURL takes the URL out of an error of net/http: it names the entry of the day.
func unwrapURL(err error) error {
	if u, ok := errors.AsType[*url.Error](err); ok {
		return u.Err
	}
	return err
}

func pkarrURL(relay, name string) string { return strings.TrimRight(relay, "/") + "/" + name }

// PublishPkarr sends the payload to a relay (PUT /<z32>); error on a response other than 2xx
// (409: older than known). proxy as in node.json (3.1): nil = from the environment.
func PublishPkarr(ctx context.Context, relay, name string, payload []byte, proxy any) error {
	ctx, cancel := context.WithTimeout(ctx, PkarrPutTimeout)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodPut, pkarrURL(relay, name), bytes.NewReader(payload))
	if err != nil {
		return err
	}
	r, err := pkarrClient(proxy).Do(req)
	if err != nil {
		return fmt.Errorf("alligator: pkarr relay %s: %w", relay, unwrapURL(err))
	}
	defer r.Body.Close()
	io.Copy(io.Discard, io.LimitReader(r.Body, 4096))
	if r.StatusCode < 200 || r.StatusCode > 299 {
		return fmt.Errorf("alligator: pkarr relay %s: %d", relay, r.StatusCode)
	}
	return nil
}

// pkarrEntry is the entry of a node under one key.
type pkarrEntry struct {
	name    string
	payload []byte
}

// handToRelays hands the entries to every relay, all at the same time: one that does not answer keeps
// nobody waiting. The error names each relay that did not take them.
func handToRelays(ctx context.Context, relays []string, entries []pkarrEntry, proxy any) error {
	errs := make([]error, len(relays))
	var wg sync.WaitGroup
	for i, r := range relays {
		wg.Go(func() {
			for _, e := range entries {
				if errs[i] = PublishPkarr(ctx, r, e.name, e.payload, proxy); errs[i] != nil {
					return
				}
			}
		})
	}
	wg.Wait()
	return errors.Join(errs...)
}

// startPkarrLoop runs publish now and then every PkarrRepublish, after a failure sooner: after retry,
// then twice as long each time. Returns what went wrong the first time.
func startPkarrLoop(ctx context.Context, publish func() error, retry time.Duration) error {
	first := publish()
	go func() {
		fails := 0
		if first != nil {
			fails = 1
		}
		for {
			wait := PkarrRepublish
			if fails > 0 {
				wait = min(retry<<min(fails-1, 10), PkarrRepublish)
			}
			select {
			case <-ctx.Done():
				return
			case <-time.After(wait):
			}
			if publish() == nil {
				fails = 0
			} else {
				fails++
			}
		}
	}()
	return first
}

// FetchPkarr fetches the payload from the relay (GET /<z32>); nil without error on 404. proxy as in
// node.json (3.1): nil = from the environment.
func FetchPkarr(ctx context.Context, relay, name string, proxy any) ([]byte, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, pkarrURL(relay, name), nil)
	if err != nil {
		return nil, err
	}
	r, err := pkarrClient(proxy).Do(req)
	if err != nil {
		return nil, err
	}
	defer r.Body.Close()
	b, err := io.ReadAll(io.LimitReader(r.Body, 72+PkarrMaxPacket+1))
	if err != nil {
		return nil, err
	}
	if len(b) > 72+PkarrMaxPacket {
		return nil, fmt.Errorf("alligator: pkarr relay %s: too long", relay)
	}
	if r.StatusCode == http.StatusNotFound {
		return nil, nil
	}
	if r.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("alligator: pkarr relay %s: %d", relay, r.StatusCode)
	}
	return b, nil
}
