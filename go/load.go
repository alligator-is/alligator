package alligator

// Load reports of a provider (SPEC 12.5, PLANUNG 65 step 4e.2): node.load.get and node.load.watch, only
// with "load": true in node.json (13.2), otherwise they are not in the manifest (404).
// Measures the free CPU and RAM of the system and the free bandwidth from hw.net.up minus what
// this process sent (PLANUNG L12); what cannot be measured is left out (L11). Same as
// js/src/load.ts and rust/src/load.rs.

import (
	"context"
	"iter"
	"math"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

// LoadIDs are the default IDs (PLANUNG L9); the caller takes them from the manifest.
var LoadIDs = struct{ Get, Watch uint64 }{57, 58}

const (
	// WatchCheck: node.load.watch checks this often …
	WatchCheck = time.Second
	// WatchGap: … and sends at most this often (12.5).
	WatchGap = 5 * time.Second
)

var bytesSent atomic.Uint64

// BytesSent: bytes this process has sent over all connections (for node.load.*, PLANUNG L12).
func BytesSent() uint64 { return bytesSent.Load() }

var loadDescribe = map[string]map[string]any{
	"node.load.get":   {"desc": "free resources and equipment (12.5)", "args": tupleS(), "result": sm{"t": "map"}},
	"node.load.watch": {"desc": "free resources whenever they change noticeably, at most every 5 s (12.5)", "args": tupleS(), "item": sm{"t": "map"}, "result": nullS},
}

// CountsAsLoad says whether an incoming call counts as open in a load report (12.5, PLANUNG
// BA7): only calls of the application, not the protocol methods ($…) and not the node's own
// (admin.…, node.…, among them node.load.watch itself).
func CountsAsLoad(name string) bool {
	return !(strings.HasPrefix(name, "$") || strings.HasPrefix(name, "admin.") || strings.HasPrefix(name, "node."))
}

// IsLoadMethod: the load methods have their own right rule (PLANUNG L10).
func IsLoadMethod(name string) bool { return name == "node.load.get" || name == "node.load.watch" }

type loadSnap struct {
	at          time.Time
	idle, total uint64
	cpuOK       bool
	sent        uint64
	limits      []cgroupCPU // CPU limits of the container (KP2)
	ram         *uint64     // RAM its limits leave
}

// LoadMeter measures the load of the node.
type LoadMeter struct {
	Hw   *Hw
	Max  uint64
	Open func() uint64
	Now  func() time.Time

	mu       sync.Mutex
	base     loadSnap
	cpu      *uint64
	watching map[*RPCConn]bool
}

func takeSnap(now time.Time) loadSnap {
	idle, total, ok := systemCPUTimes()
	limits, ram := cgroupNow()
	return loadSnap{at: now, idle: idle, total: total, cpuOK: ok, sent: BytesSent(), limits: limits, ram: ram}
}

// NewLoadMeter starts measuring now.
func NewLoadMeter(hw *Hw, max uint64, open func() uint64) *LoadMeter {
	m := &LoadMeter{Hw: hw, Max: max, Open: open, Now: time.Now, watching: map[*RPCConn]bool{}}
	m.base = takeSnap(m.Now())
	return m
}

// MeasureLoad measures now (PLANUNG L12): CPU and bandwidth since the last base, which moves on
// at least 1 s apart.
func MeasureLoad(m *LoadMeter) *Load {
	m.mu.Lock()
	defer m.mu.Unlock()
	s := takeSnap(m.Now())
	if s.cpuOK && m.base.cpuOK && s.total > m.base.total {
		idle := (float64(s.idle) - float64(m.base.idle)) / float64(s.total-m.base.total)
		v := freeCPUShare(idle, machineCores(), m.base.limits, s.limits, s.at.Sub(m.base.at).Seconds())
		m.cpu = &v
	}
	l := &Load{Open: m.Open(), Max: m.Max}
	if m.cpu != nil {
		v := *m.cpu
		l.CPU = &v
	}
	free, ok := systemFreeRAM()
	if s.ram != nil && (!ok || *s.ram < free) {
		free, ok = *s.ram, true
	}
	if ok {
		v := free / (1 << 20) / 64 * 64
		l.RAM = &v
	}
	if m.Hw != nil && m.Hw.Net != nil {
		up := float64(m.Hw.Net.Up)
		secs := s.at.Sub(m.base.at).Seconds()
		rate := 0.0
		if secs > 0 {
			rate = float64(s.sent-m.base.sent) / 1024 / secs
		}
		step := math.Max(1, math.Floor(up/10))
		v := uint64(math.Max(0, math.Floor(math.Max(0, up-rate)/step)*step))
		l.Net = &v
	}
	if s.at.Sub(m.base.at) >= WatchCheck {
		m.base = s
	}
	return l
}

// LoadChanged: has the report changed enough for a new item of node.load.watch (PLANUNG L13)?
func LoadChanged(a, b *Load) bool {
	rel := func(x, y *uint64) bool {
		if (x == nil) != (y == nil) {
			return true
		}
		return x != nil && math.Abs(float64(*x)-float64(*y)) >= math.Max(1, float64(*x)*0.1)
	}
	pts := func(x, y *uint64) bool {
		if (x == nil) != (y == nil) {
			return true
		}
		return x != nil && math.Abs(float64(*x)-float64(*y)) >= 10
	}
	return pts(a.CPU, b.CPU) || pts(a.GPU, b.GPU) || rel(a.RAM, b.RAM) || rel(a.Net, b.Net) || rel(a.Vram, b.Vram) ||
		a.Max != b.Max || math.Abs(float64(a.Open)-float64(b.Open)) >= math.Max(1, math.Ceil(float64(a.Max)*0.1))
}

// LoadMethods: node.load.get and node.load.watch (12.5) for a node with "load": true.
func LoadMethods(m *LoadMeter) []ServiceMethod {
	return []ServiceMethod{
		{Name: "node.load.get", ID: LoadIDs.Get, Describe: loadDescribe["node.load.get"], Handler: func(_ context.Context, r Request) (any, error) {
			if len(r.Args) != 0 {
				return nil, NewCallError(CodeBadRequest, "no arguments")
			}
			return LoadValue(MeasureLoad(m), m.Hw), nil
		}},
		{Name: "node.load.watch", ID: LoadIDs.Watch, Kind: KindOutput, Describe: loadDescribe["node.load.watch"], Stream: func(ctx context.Context, r Request, _ iter.Seq2[any, error], out func(any) error) (any, error) {
			if len(r.Args) != 0 {
				return nil, NewCallError(CodeBadRequest, "no arguments")
			}
			m.mu.Lock()
			if m.watching[r.Conn] {
				m.mu.Unlock()
				return nil, NewCallError(CodeTooMany, "one node.load.watch per connection")
			}
			m.watching[r.Conn] = true
			m.mu.Unlock()
			defer func() {
				m.mu.Lock()
				delete(m.watching, r.Conn)
				m.mu.Unlock()
			}()
			last := MeasureLoad(m)
			lastAt := m.Now()
			if err := out(LoadValue(last, m.Hw)); err != nil {
				return nil, err
			}
			t := time.NewTicker(WatchCheck)
			defer t.Stop()
			for {
				select {
				case <-ctx.Done():
					return nil, NewCallError(CodeCanceled, "")
				case <-t.C:
				}
				l := MeasureLoad(m)
				if m.Now().Sub(lastAt) >= WatchGap && LoadChanged(last, l) {
					if err := out(LoadValue(l, nil)); err != nil {
						return nil, err
					}
					last, lastAt = l, m.Now()
				}
			}
		}},
	}
}

// rightToLoad: may the peer call node.load.* (12.5, PLANUNG L10)? With its own right, or when it may
// call at least one application method of the node (not admin.*, not node.*), checked with
// empty arguments.
func rightToLoad(c *RPCConn, m ServiceMethod) right {
	r := rightTo(c, m, []any{})
	for _, h := range c.svc.handlers {
		if r == rightAllow {
			break
		}
		if h.ID < FirstAppMethodID || strings.HasPrefix(h.Name, "admin.") || strings.HasPrefix(h.Name, "node.") {
			continue
		}
		if x := rightTo(c, h, []any{}); x != rightDeny {
			r = x
		}
	}
	return r
}

// permitted: the right rule of a method (8.5); load methods have their own (PLANUNG L10),
// node.nat.* is open to every admitted peer (12.2).
func permitted(c *RPCConn, m ServiceMethod, args []any) right {
	switch {
	case IsLoadMethod(m.Name):
		return rightToLoad(c, m)
	case IsFreeMethod(m.Name):
		return rightAllow
	}
	return rightTo(c, m, args)
}
