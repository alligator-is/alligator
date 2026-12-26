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
	// DHTNoncesPerNet: once half of the nonces are taken, a network (IPv4 address or IPv6 /48) keeps
	// at most this many.
	DHTNoncesPerNet = 100
	// DHTRequestsPerIP: requests per IP (IPv6 /64) and second.
	DHTRequestsPerIP = 50
	// DHTStoresPerIP: store per IP (IPv6 /64) and minute.
	DHTStoresPerIP = 30
	// DHTPingsPerS: own ping to candidates and contacts per second, for the whole node.
	DHTPingsPerS = 20

	// windows of the requests and store per IP
	dhtRequestsMs = 1000
	dhtStoresMs   = 60_000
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
	NoncesPerNet  int
	Pings         int
}

// DefaultDHTGuardLimits returns the limits of SPEC 2.3.
func DefaultDHTGuardLimits() DHTGuardLimits {
	return DHTGuardLimits{DHTRequestsPerIP, DHTStoresPerIP, DHTMaxNonces, DHTNoncesPerNet, DHTPingsPerS}
}

// dhtWindow counts per key in a fixed window, one for all keys.
type dhtWindow struct {
	start  int64
	counts map[string]int
}

// DHTGuard is what has come in lately. Not safe for concurrent use.
type DHTGuard struct {
	DHTGuardLimits
	// Remembered is the number of nonces kept.
	Remembered int

	seen     map[uint64]map[string]string // nonces by the time T of their request, each with the network it came from: a repeated packet has the same T
	nets     map[string]int               // how many of them are from each network
	cleaned  uint64                       // second of the last cleaning of seen
	requests dhtWindow
	stores   dhtWindow
	pinged   dhtWindow
}

// NewDHTGuard creates the empty memory of a node.
func NewDHTGuard(limits DHTGuardLimits) *DHTGuard {
	empty := func() dhtWindow { return dhtWindow{counts: map[string]int{}} }
	return &DHTGuard{DHTGuardLimits: limits, seen: map[uint64]map[string]string{}, nets: map[string]int{}, requests: empty(), stores: empty(), pinged: empty()}
}

func dhtOver(w *dhtWindow, lengthMs, clockMs int64) bool { return clockMs-w.start >= lengthMs }

// dhtTake counts key in the window; false when it had its max already.
func dhtTake(w *dhtWindow, key string, max int, lengthMs, clockMs int64) bool {
	if dhtOver(w, lengthMs, clockMs) {
		w.start = clockMs
		clear(w.counts)
	}
	if w.counts[key] >= max {
		return false
	}
	w.counts[key]++
	return true
}

// DHTGuardSweep removes the counters per IP that limit nothing any more, because their window is
// over (13.3). Whoever is limited now stays limited.
func DHTGuardSweep(g *DHTGuard, clockMs int64) {
	if dhtOver(&g.requests, dhtRequestsMs, clockMs) {
		clear(g.requests.counts)
	}
	if dhtOver(&g.stores, dhtStoresMs, clockMs) {
		clear(g.stores.counts)
	}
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
			for _, network := range nonces {
				if g.nets[network]--; g.nets[network] <= 0 {
					delete(g.nets, network)
				}
			}
			delete(g.seen, t)
		}
	}
}

// DHTAdmit decides on a request that has been decrypted and read, before anything expensive.
// ip: key of the source (IPv4 address or IPv6 /64), network: that of its network (dhtNetOf), nonce:
// that of its packet, t: its time. nowS is the Unix time, clockMs a clock that is never set back.
// Only an accepted request takes room for its nonce. The second half of the room is for networks
// that ask little: so a few that ask much do not silence the server for everybody.
func DHTAdmit(g *DHTGuard, ip, network, nonce string, t, nowS uint64, clockMs int64) DHTVerdict {
	if max(t, nowS)-min(t, nowS) > DHTTimeWindowS {
		return DHTTime
	}
	dhtClean(g, nowS)
	if _, ok := g.seen[t][nonce]; ok {
		return DHTReplay
	}
	if !dhtTake(&g.requests, ip, g.RequestsPerIP, dhtRequestsMs, clockMs) {
		return DHTRate
	}
	if g.Remembered >= g.Nonces || g.Remembered*2 >= g.Nonces && g.nets[network] >= g.NoncesPerNet {
		return DHTFull
	}
	if g.seen[t] == nil {
		g.seen[t] = map[string]string{}
	}
	g.seen[t][nonce] = network
	g.nets[network]++
	g.Remembered++
	return DHTOk
}

// DHTAdmitStore: may this IP store one more entry in this minute? Otherwise the answer is full.
func DHTAdmitStore(g *DHTGuard, ip string, clockMs int64) bool {
	return dhtTake(&g.stores, ip, g.StoresPerIP, dhtStoresMs, clockMs)
}

// DHTAdmitPing: may the node send one more ping in this second?
func DHTAdmitPing(g *DHTGuard, clockMs int64) bool {
	return dhtTake(&g.pinged, "", g.Pings, 1000, clockMs)
}
