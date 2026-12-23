package alligator

// What a node of the DHT accepts from the network (SPEC 2.3, PLANUNG DH5, DH16), as functions
// without network and clock: the time window of requests, the memory of nonces against
// repetition, and the limits per IP and for own ping.
//
// Same in js/src/dht-guard.ts and rust/src/dht_guard.rs, checked with vectors/dht-guard.json.

const (
	// DHTTimeWindowS: the time T of a request may differ from the own clock by this many seconds.
	DHTTimeWindowS = 60
	// DHTMaxNonces: at most this many nonces are remembered; beyond, new requests are dropped.
	DHTMaxNonces = 100_000
	// DHTRequestsPerIP: requests per IP (IPv6 /64) and second.
	DHTRequestsPerIP = 50
	// DHTStoresPerIP: store per IP (IPv6 /64) and minute.
	DHTStoresPerIP = 30
	// DHTPingsPerS: own ping to candidates and contacts per second, for the whole node.
	DHTPingsPerS = 20
)

// DHTVerdict says whether a request is answered (DHTOk) or why it is dropped.
type DHTVerdict string

const (
	DHTOk     DHTVerdict = "ok"
	DHTTime   DHTVerdict = "time"   // outside the time window
	DHTReplay DHTVerdict = "replay" // this packet was here before
	DHTRate   DHTVerdict = "rate"   // too many from this IP
	DHTFull   DHTVerdict = "full"   // no room for its nonce
)

// DHTGuardLimits are the limits of a DHTGuard.
type DHTGuardLimits struct {
	RequestsPerIP int
	StoresPerIP   int
	Nonces        int
	Pings         int
}

// DefaultDHTGuardLimits returns the limits of SPEC 2.3.
func DefaultDHTGuardLimits() DHTGuardLimits {
	return DHTGuardLimits{DHTRequestsPerIP, DHTStoresPerIP, DHTMaxNonces, DHTPingsPerS}
}

// dhtWindow counts per key in a fixed window, one for all keys, so that it needs no cleaning up.
type dhtWindow struct {
	start  int64
	counts map[string]int
}

// DHTGuard is what has come in lately. Not safe for concurrent use.
type DHTGuard struct {
	DHTGuardLimits
	// Remembered is the number of nonces kept.
	Remembered int

	seen     map[uint64]map[string]struct{} // nonces by the time T of their request: a repeated packet has the same T
	cleaned  uint64                         // second of the last cleaning of seen
	requests dhtWindow
	stores   dhtWindow
	pinged   dhtWindow
}

// NewDHTGuard creates the empty memory of a node.
func NewDHTGuard(limits DHTGuardLimits) *DHTGuard {
	empty := func() dhtWindow { return dhtWindow{counts: map[string]int{}} }
	return &DHTGuard{DHTGuardLimits: limits, seen: map[uint64]map[string]struct{}{}, requests: empty(), stores: empty(), pinged: empty()}
}

// dhtTake counts key in the window; false when it had its max already.
func dhtTake(w *dhtWindow, key string, max int, lengthMs, clockMs int64) bool {
	if clockMs-w.start >= lengthMs {
		w.start = clockMs
		clear(w.counts)
	}
	if w.counts[key] >= max {
		return false
	}
	w.counts[key]++
	return true
}

// dhtClean: nonces of requests that are outside the window by now cannot come back.
func dhtClean(g *DHTGuard, nowS uint64) {
	if nowS == g.cleaned {
		return
	}
	g.cleaned = nowS
	for t, nonces := range g.seen {
		if t < nowS && nowS-t > DHTTimeWindowS {
			g.Remembered -= len(nonces)
			delete(g.seen, t)
		}
	}
}

// DHTAdmit decides on a request that has been decrypted and read, before anything expensive.
// ip: key of the source (IPv4 address or IPv6 /64), nonce: that of its packet, t: its time.
// nowS is the Unix time, clockMs a clock that is never set back. Only an accepted request takes
// room for its nonce, so one IP cannot fill the memory beyond its limit.
func DHTAdmit(g *DHTGuard, ip, nonce string, t, nowS uint64, clockMs int64) DHTVerdict {
	if max(t, nowS)-min(t, nowS) > DHTTimeWindowS {
		return DHTTime
	}
	dhtClean(g, nowS)
	if _, ok := g.seen[t][nonce]; ok {
		return DHTReplay
	}
	if !dhtTake(&g.requests, ip, g.RequestsPerIP, 1000, clockMs) {
		return DHTRate
	}
	if g.Remembered >= g.Nonces {
		return DHTFull
	}
	if g.seen[t] == nil {
		g.seen[t] = map[string]struct{}{}
	}
	g.seen[t][nonce] = struct{}{}
	g.Remembered++
	return DHTOk
}

// DHTAdmitStore: may this IP store one more entry in this minute? Otherwise the answer is full.
func DHTAdmitStore(g *DHTGuard, ip string, clockMs int64) bool {
	return dhtTake(&g.stores, ip, g.StoresPerIP, 60_000, clockMs)
}

// DHTAdmitPing: may the node send one more ping in this second?
func DHTAdmitPing(g *DHTGuard, clockMs int64) bool {
	return dhtTake(&g.pinged, "", g.Pings, 1000, clockMs)
}
