package alligator

// Load balancing on the caller (SPEC 12.5, PLANUNG 65 step 4e.1): reading load, hw and needs,
// filtering by must, tiers by should and by the limit max, the expected waiting time cost,
// drawing two weighted by f, fixed by key (rendezvous), pauses after failures and whether a
// call may be repeated. Only data and functions; the same as balance.ts and balance.rs,
// checked with vectors/balance.json.

import (
	"bytes"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"regexp"
	"sort"

	"golang.org/x/crypto/blake2s"
)

// Constants of 12.5 and PLANUNG L6.
const (
	// LoadStaleMs: a load report older than this (in ms) counts as unknown (12.5).
	LoadStaleMs = 30_000
	// FailsToPause: this many failures in a row pause a provider (12.5).
	FailsToPause = 3
	// PauseMs is how long a provider stays paused, in ms; then one test call decides (12.5).
	PauseMs = 30_000
	// Avoid429Ms is how long a provider is avoided after 429, in ms (12.5).
	Avoid429Ms = 5_000
	// MeasuredFrom: from this many calls on, the measured duration replaces the estimate (12.5).
	MeasuredFrom = 5
	// EwmaWeight is the weight of a new duration in the moving average (12.5):
	// new = old + 0.2 × (measured − old).
	EwmaWeight = 0.2
	// MaxRetries: at most this many retries at another provider, within the call's deadline (12.5).
	MaxRetries = 2
)

// ErrBalanceFormat: load, hw or needs do not have the form of 12.5.
var ErrBalanceFormat = errors.New("alligator: balance-format")

// Resources that can decide the choice.
var Resources = []string{"cpu", "gpu", "ram", "net"}

// Gpu is one graphics card in Hw: VRAM in MB, score (100 = reference) and the APIs it supports,
// such as "cuda" or "vulkan".
type Gpu struct {
	Vram  uint64   `json:"vram"`
	Score uint64   `json:"score"`
	API   []string `json:"api"`
}

// HwCPU is the processor in Hw: number of cores and score per core (100 = reference).
type HwCPU struct {
	Cores *uint64 `json:"cores,omitempty"`
	Score *uint64 `json:"score,omitempty"`
}

// HwNet is the network link in Hw: upload and download in KB/s.
type HwNet struct {
	Up   uint64 `json:"up"`
	Down uint64 `json:"down"`
}

// Hw is the equipment of a provider.
type Hw struct {
	CPU *HwCPU  `json:"cpu,omitempty"`
	RAM *uint64 `json:"ram,omitempty"`
	GPU []Gpu   `json:"gpu,omitempty"`
	Net *HwNet  `json:"net,omitempty"`
}

// Load holds the free resources of a provider; what a node cannot measure it leaves out
// (CPU optional since 0.63, RAM and net since 0.64; PLANUNG L7, L11).
type Load struct {
	CPU  *uint64 `json:"cpu,omitempty"`
	RAM  *uint64 `json:"ram,omitempty"`
	Net  *uint64 `json:"net,omitempty"`
	Open uint64  `json:"open"`
	Max  uint64  `json:"max"`
	GPU  *uint64 `json:"gpu,omitempty"`
	Vram *uint64 `json:"vram,omitempty"`
}

// ReqCPU is the CPU part of a Requirement: at least Cores cores, Score points per core and Free
// percent free CPU; nil fields are not required.
type ReqCPU struct {
	Cores *uint64 `json:"cores,omitempty"`
	Score *uint64 `json:"score,omitempty"`
	Free  *uint64 `json:"free,omitempty"`
}

// ReqGPU is the GPU part of a Requirement: at least Vram MB, Score points, one of the APIs in API
// and Free percent free GPU; nil or empty fields are not required.
type ReqGPU struct {
	Vram  *uint64  `json:"vram,omitempty"`
	Score *uint64  `json:"score,omitempty"`
	API   []string `json:"api,omitempty"`
	Free  *uint64  `json:"free,omitempty"`
}

// ReqNet is the network part of a Requirement in KB/s: Up is compared with the free bandwidth of
// the load report, Down with the link (Hw.Net.Down).
type ReqNet struct {
	Up   *uint64 `json:"up,omitempty"`
	Down *uint64 `json:"down,omitempty"`
}

// Requirement is the must or should part of needs.
type Requirement struct {
	CPU *ReqCPU `json:"cpu,omitempty"`
	RAM *uint64 `json:"ram,omitempty"`
	GPU *ReqGPU `json:"gpu,omitempty"`
	Net *ReqNet `json:"net,omitempty"`
	// Groups the provider must prove (4e.6, PLANUNG GZ7), always as the AND form: each inner
	// list means "one of these", all inner lists must hold; ["a", "b"] is [["a", "b"]].
	Groups [][]string `json:"groups,omitempty"`
	// Unknown: keys this version does not know (e.g. from a later version): under must never
	// met, under should skipped (PLANUNG L8).
	Unknown []string `json:"unknown,omitempty"`
}

// Needs of a method ($describe, 12.5).
type Needs struct {
	Must      *Requirement `json:"must,omitempty"`
	Should    *Requirement `json:"should,omitempty"`
	Important []string     `json:"important,omitempty"`
}

// Measured is the moving average of the duration until DONE and the number of measurements.
type Measured struct {
	Ms    float64 `json:"ms"`
	Count int     `json:"count"`
}

// Candidate is what the caller knows about a provider; Hw holds while the connection does (PLANUNG L1).
type Candidate struct {
	ID        []byte
	RttMs     float64
	OwnOpen   uint64
	Load      *Load
	LoadAgeMs float64
	Hw        *Hw
	Measured  *Measured
	State     string // "", "ok", "paused", "probe", "avoid"
	// Groups the provider proves with tokens of a root the caller trusts (4e.6, PLANUNG
	// GZ3–GZ6), sorted; nil = cannot be checked. Never what it claims itself.
	Groups []string
}

// Excluded: a provider left out, with the reason groups, must, paused or avoid (groups before
// must, PLANUNG GZ9).
type Excluded struct {
	ID     []byte
	Reason string
}

// Ranked is a candidate with its tier (0 fits, 1 misses should, 2 at its limit max), f, d and cost.
type Ranked struct {
	Candidate *Candidate
	Tier      int
	F, D      float64
	Cost      float64
}

// ---------- reading ----------

func balBad(format string, a ...any) error {
	return fmt.Errorf("%w: %s", ErrBalanceFormat, fmt.Sprintf(format, a...))
}

func balMap(v any, what string, allowed ...string) (map[string]any, error) {
	out := map[string]any{}
	switch m := v.(type) {
	case map[string]any:
		for k, x := range m {
			out[k] = x
		}
	case map[any]any:
		for k, x := range m {
			s, ok := k.(string)
			if !ok {
				return nil, balBad("%s: text keys expected", what)
			}
			out[s] = x
		}
	default:
		return nil, balBad("%s: map expected", what)
	}
	return out, nil
}

// balUnknown lists the keys not in allowed, with a prefix (later versions may add keys, PLANUNG L8).
func balUnknown(m map[string]any, prefix string, allowed ...string) []string {
	var out []string
	for k := range m {
		ok := false
		for _, a := range allowed {
			ok = ok || k == a
		}
		if !ok {
			out = append(out, prefix+k)
		}
	}
	return out
}

func balUint(v any, what string, max uint64) (uint64, error) {
	var n uint64
	if j, ok := v.(json.Number); ok { // node.json is read with UseNumber
		f, err := j.Float64()
		if err != nil {
			return 0, balBad("%s: whole number 0–%d expected", what, max)
		}
		v = f
	}
	switch x := v.(type) {
	case uint64:
		n = x
	case int64:
		if x < 0 {
			return 0, balBad("%s: whole number 0–%d expected", what, max)
		}
		n = uint64(x)
	case int:
		if x < 0 {
			return 0, balBad("%s: whole number 0–%d expected", what, max)
		}
		n = uint64(x)
	case float64:
		// Signbit: also the float -0, which is no integer (SPEC 5.4)
		if math.Signbit(x) || x != math.Trunc(x) || x > 9007199254740991 {
			return 0, balBad("%s: whole number 0–%d expected", what, max)
		}
		n = uint64(x)
	default:
		return 0, balBad("%s: whole number 0–%d expected", what, max)
	}
	if n > max {
		return 0, balBad("%s: whole number 0–%d expected", what, max)
	}
	return n, nil
}

const balMaxInt = 9007199254740991

func balOpt(m map[string]any, k, what string, max uint64) (*uint64, error) {
	x, ok := m[k]
	if !ok {
		return nil, nil
	}
	n, err := balUint(x, what+"."+k, max)
	if err != nil {
		return nil, err
	}
	return &n, nil
}

func balStrings(v any, what string) ([]string, error) {
	list, ok := v.([]any)
	if !ok {
		return nil, balBad("%s: list of text expected", what)
	}
	out := make([]string, 0, len(list))
	for _, x := range list {
		s, ok := x.(string)
		if !ok {
			return nil, balBad("%s: list of text expected", what)
		}
		out = append(out, s)
	}
	return out, nil
}

// GroupName: group names as in tokens (SPEC 8.3, PLANUNG GZ1).
var GroupName = regexp.MustCompile(`^[A-Za-z0-9_.:/-]{1,128}$`)

// Limits of groups in a requirement (PLANUNG GZ7).
const (
	MaxGroups = 16
	// MaxGroupLists: at most this many inner lists in groups; MaxGroups bounds all names (12.5).
	MaxGroupLists = 8
)

func balGroupList(v any, what string) ([]string, error) {
	list, ok := v.([]any)
	if !ok || len(list) == 0 || len(list) > MaxGroups {
		return nil, balBad("%s: 1–%d group names expected", what, MaxGroups)
	}
	out := []string{}
	for _, x := range list {
		s, ok := x.(string)
		if !ok || !GroupName.MatchString(s) {
			return nil, balBad("%s: group name expected (ASCII letters, digits, _ . : / -, 1–128 bytes)", what)
		}
		dup := false
		for _, o := range out {
			dup = dup || o == s
		}
		if !dup {
			out = append(out, s)
		}
	}
	return out, nil
}

// ParseGroups reads groups of a requirement (PLANUNG GZ7): a list of names ("one of") or a list
// of such lists (each "one of", all must hold); returned always as the list of lists.
func ParseGroups(v any, what string) ([][]string, error) {
	list, ok := v.([]any)
	if !ok || len(list) == 0 {
		return nil, balBad("%s: list of group names or of lists expected", what)
	}
	strs, lists := 0, 0
	for _, x := range list {
		switch x.(type) {
		case string:
			strs++
		case []any:
			lists++
		}
	}
	if strs == len(list) {
		one, err := balGroupList(list, what)
		if err != nil {
			return nil, err
		}
		return [][]string{one}, nil
	}
	if lists != len(list) {
		return nil, balBad("%s: names and lists mixed", what)
	}
	if len(list) > MaxGroupLists {
		return nil, balBad("%s: at most %d lists", what, MaxGroupLists)
	}
	out := make([][]string, 0, len(list))
	total := 0
	for _, x := range list {
		one, err := balGroupList(x, what)
		if err != nil {
			return nil, err
		}
		total += len(one)
		out = append(out, one)
	}
	if total > MaxGroups {
		return nil, balBad("%s: at most %d group names in all", what, MaxGroups)
	}
	return out, nil
}

func balScore(n uint64, what string) (uint64, error) {
	if n%25 != 0 || n == 0 {
		return 0, balBad("%s: power of two times 25 expected", what)
	}
	x := n / 25
	if x&(x-1) != 0 {
		return 0, balBad("%s: power of two times 25 expected", what)
	}
	return n, nil
}

// ParseHw reads hw (12.5); scores must be powers of two times 25.
func ParseHw(v any) (*Hw, error) {
	m, err := balMap(v, "hw", "cpu", "ram", "gpu", "net")
	if err != nil {
		return nil, err
	}
	out := &Hw{}
	if c, ok := m["cpu"]; ok {
		cm, err := balMap(c, "hw.cpu", "cores", "score")
		if err != nil {
			return nil, err
		}
		out.CPU = &HwCPU{}
		if out.CPU.Cores, err = balOpt(cm, "cores", "hw.cpu", balMaxInt); err != nil {
			return nil, err
		}
		if out.CPU.Score, err = balOpt(cm, "score", "hw.cpu", balMaxInt); err != nil {
			return nil, err
		}
		if out.CPU.Score != nil {
			if _, err := balScore(*out.CPU.Score, "hw.cpu.score"); err != nil {
				return nil, err
			}
		}
	}
	if out.RAM, err = balOpt(m, "ram", "hw", balMaxInt); err != nil {
		return nil, err
	}
	if g, ok := m["gpu"]; ok {
		list, ok := g.([]any)
		if !ok {
			return nil, balBad("hw.gpu: list expected")
		}
		out.GPU = []Gpu{}
		for i, x := range list {
			what := fmt.Sprintf("hw.gpu[%d]", i)
			gm, err := balMap(x, what, "vram", "score", "api")
			if err != nil {
				return nil, err
			}
			vram, err := balUint(gm["vram"], what+".vram", balMaxInt)
			if err != nil {
				return nil, err
			}
			score, err := balUint(gm["score"], what+".score", balMaxInt)
			if err != nil {
				return nil, err
			}
			if _, err := balScore(score, what+".score"); err != nil {
				return nil, err
			}
			api, err := balStrings(gm["api"], what+".api")
			if err != nil {
				return nil, err
			}
			out.GPU = append(out.GPU, Gpu{Vram: vram, Score: score, API: api})
		}
	}
	if n, ok := m["net"]; ok {
		nm, err := balMap(n, "hw.net", "up", "down")
		if err != nil {
			return nil, err
		}
		up, err := balUint(nm["up"], "hw.net.up", balMaxInt)
		if err != nil {
			return nil, err
		}
		down, err := balUint(nm["down"], "hw.net.down", balMaxInt)
		if err != nil {
			return nil, err
		}
		out.Net = &HwNet{Up: up, Down: down}
	}
	return out, nil
}

// ParseLoad reads load with an optional hw (12.5).
func ParseLoad(v any) (*Load, *Hw, error) {
	m, err := balMap(v, "load", "cpu", "ram", "net", "open", "max", "gpu", "vram", "hw")
	if err != nil {
		return nil, nil, err
	}
	l := &Load{}
	for _, f := range []struct {
		k string
		p *uint64
	}{{"open", &l.Open}, {"max", &l.Max}} {
		n, err := balUint(m[f.k], "load."+f.k, balMaxInt)
		if err != nil {
			return nil, nil, err
		}
		*f.p = n
	}
	if l.RAM, err = balOpt(m, "ram", "load", balMaxInt); err != nil {
		return nil, nil, err
	}
	if l.Net, err = balOpt(m, "net", "load", balMaxInt); err != nil {
		return nil, nil, err
	}
	if l.CPU, err = balOpt(m, "cpu", "load", 100); err != nil {
		return nil, nil, err
	}
	if l.GPU, err = balOpt(m, "gpu", "load", 100); err != nil {
		return nil, nil, err
	}
	if l.Vram, err = balOpt(m, "vram", "load", balMaxInt); err != nil {
		return nil, nil, err
	}
	var hw *Hw
	if h, ok := m["hw"]; ok {
		if hw, err = ParseHw(h); err != nil {
			return nil, nil, err
		}
	}
	return l, hw, nil
}

// ParseRequirement reads a requirement (must or should of needs, or the default of a balancer, GZ10).
func ParseRequirement(v any, what string) (*Requirement, error) {
	return parseRequirement(v, what)
}

func parseRequirement(v any, what string) (*Requirement, error) {
	m, err := balMap(v, what, "cpu", "ram", "gpu", "net", "groups")
	if err != nil {
		return nil, err
	}
	out := &Requirement{}
	unknown := balUnknown(m, "", "cpu", "ram", "gpu", "net", "groups")
	if c, ok := m["cpu"]; ok {
		cm, err := balMap(c, what+".cpu", "cores", "score", "free")
		if err != nil {
			return nil, err
		}
		unknown = append(unknown, balUnknown(cm, "cpu.", "cores", "score", "free")...)
		out.CPU = &ReqCPU{}
		if out.CPU.Cores, err = balOpt(cm, "cores", what+".cpu", balMaxInt); err != nil {
			return nil, err
		}
		if out.CPU.Score, err = balOpt(cm, "score", what+".cpu", balMaxInt); err != nil {
			return nil, err
		}
		if out.CPU.Free, err = balOpt(cm, "free", what+".cpu", 100); err != nil {
			return nil, err
		}
	}
	if out.RAM, err = balOpt(m, "ram", what, balMaxInt); err != nil {
		return nil, err
	}
	if g, ok := m["gpu"]; ok {
		gm, err := balMap(g, what+".gpu", "vram", "score", "api", "free")
		if err != nil {
			return nil, err
		}
		unknown = append(unknown, balUnknown(gm, "gpu.", "vram", "score", "api", "free")...)
		out.GPU = &ReqGPU{}
		if out.GPU.Vram, err = balOpt(gm, "vram", what+".gpu", balMaxInt); err != nil {
			return nil, err
		}
		if out.GPU.Score, err = balOpt(gm, "score", what+".gpu", balMaxInt); err != nil {
			return nil, err
		}
		if out.GPU.Free, err = balOpt(gm, "free", what+".gpu", 100); err != nil {
			return nil, err
		}
		if a, ok := gm["api"]; ok {
			if out.GPU.API, err = balStrings(a, what+".gpu.api"); err != nil {
				return nil, err
			}
		}
	}
	if n, ok := m["net"]; ok {
		nm, err := balMap(n, what+".net", "up", "down")
		if err != nil {
			return nil, err
		}
		unknown = append(unknown, balUnknown(nm, "net.", "up", "down")...)
		out.Net = &ReqNet{}
		if out.Net.Up, err = balOpt(nm, "up", what+".net", balMaxInt); err != nil {
			return nil, err
		}
		if out.Net.Down, err = balOpt(nm, "down", what+".net", balMaxInt); err != nil {
			return nil, err
		}
	}
	if g, ok := m["groups"]; ok {
		if out.Groups, err = ParseGroups(g, what+".groups"); err != nil {
			return nil, err
		}
	}
	if len(unknown) > 0 {
		sort.Strings(unknown)
		out.Unknown = unknown
	}
	return out, nil
}

func balIsNumber(v any) bool {
	switch v.(type) {
	case uint64, int64, int, float64:
		return true
	}
	return false
}

// ParseNeeds reads needs from $describe (12.5). The form of 0.8, {cpu, ram, net} with
// numbers, means {"should": {"cpu": {"free": …}, "ram": …, "net": {"up": …}}}.
func ParseNeeds(v any) (*Needs, error) {
	if m, err := balMap(v, "needs", "cpu", "ram", "net"); err == nil && len(m) > 0 {
		old := true
		for k, x := range m {
			old = old && balIsNumber(x) && (k == "cpu" || k == "ram" || k == "net")
		}
		if old {
			should := &Requirement{}
			cpu, err := balOpt(m, "cpu", "needs", 100)
			if err != nil {
				return nil, err
			}
			if cpu != nil {
				should.CPU = &ReqCPU{Free: cpu}
			}
			if should.RAM, err = balOpt(m, "ram", "needs", balMaxInt); err != nil {
				return nil, err
			}
			net, err := balOpt(m, "net", "needs", balMaxInt)
			if err != nil {
				return nil, err
			}
			if net != nil {
				should.Net = &ReqNet{Up: net}
			}
			return &Needs{Should: should}, nil
		}
	}
	m, err := balMap(v, "needs")
	if err != nil {
		return nil, err
	}
	out := &Needs{}
	if x, ok := m["must"]; ok {
		if out.Must, err = parseRequirement(x, "needs.must"); err != nil {
			return nil, err
		}
	}
	if x, ok := m["should"]; ok {
		if out.Should, err = parseRequirement(x, "needs.should"); err != nil {
			return nil, err
		}
	}
	if x, ok := m["important"]; ok {
		list, err := balStrings(x, "needs.important")
		if err != nil {
			return nil, err
		}
		// resources of later versions are skipped (PLANUNG L8)
		for _, r := range list {
			for _, k := range Resources {
				if r == k {
					out.Important = append(out.Important, r)
				}
			}
		}
	}
	return out, nil
}

// ---------- writing ----------

// HwValue is hw as a value for node.load.* and admin.config.get (only the fields that are given).
func HwValue(h *Hw) map[string]any {
	m := map[string]any{}
	if h.CPU != nil {
		c := map[string]any{}
		if h.CPU.Cores != nil {
			c["cores"] = *h.CPU.Cores
		}
		if h.CPU.Score != nil {
			c["score"] = *h.CPU.Score
		}
		m["cpu"] = c
	}
	if h.RAM != nil {
		m["ram"] = *h.RAM
	}
	if h.GPU != nil {
		list := make([]any, len(h.GPU))
		for i, g := range h.GPU {
			api := make([]any, len(g.API))
			for j, a := range g.API {
				api[j] = a
			}
			list[i] = map[string]any{"vram": g.Vram, "score": g.Score, "api": api}
		}
		m["gpu"] = list
	}
	if h.Net != nil {
		m["net"] = map[string]any{"up": h.Net.Up, "down": h.Net.Down}
	}
	return m
}

// LoadValue is load as a value, with hw if given (12.5).
func LoadValue(l *Load, hw *Hw) map[string]any {
	m := map[string]any{"open": l.Open, "max": l.Max}
	for k, v := range map[string]*uint64{"cpu": l.CPU, "ram": l.RAM, "net": l.Net, "gpu": l.GPU, "vram": l.Vram} {
		if v != nil {
			m[k] = *v
		}
	}
	if hw != nil {
		m["hw"] = HwValue(hw)
	}
	return m
}

// ---------- choosing ----------

func fresh(c *Candidate) *Load {
	if c.Load != nil && c.LoadAgeMs <= LoadStaleMs {
		return c.Load
	}
	return nil
}

func hasGpu(c *Candidate) bool {
	if c.Hw != nil && len(c.Hw.GPU) > 0 {
		return true
	}
	l := fresh(c)
	return l != nil && l.GPU != nil
}

func fittingGpus(c *Candidate, req *ReqGPU) []Gpu {
	known := c.Hw != nil && len(c.Hw.GPU) > 0
	var list []Gpu
	if known {
		list = c.Hw.GPU
	} else if l := fresh(c); l != nil && l.GPU != nil {
		list = []Gpu{{Score: 100}}
	}
	var out []Gpu
	for _, g := range list {
		if req != nil {
			if req.Vram != nil && !(known && g.Vram >= *req.Vram) {
				continue
			}
			if req.Score != nil && !(known && g.Score >= *req.Score) {
				continue
			}
			if req.API != nil {
				ok := false
				for _, a := range req.API {
					for _, b := range g.API {
						ok = ok || a == b
					}
				}
				if !(known && ok) {
					continue
				}
			}
		}
		out = append(out, g)
	}
	return out
}

// Meets: does the provider meet a requirement? Unknown equipment counts as not met, unknown
// free values as met (12.5, PLANUNG L3). Keys of a later version count as not met when strict
// (under must), else they are skipped (should, L8).
func Meets(c *Candidate, req *Requirement, strict bool) bool {
	if req == nil {
		return true
	}
	if strict && len(req.Unknown) > 0 {
		return false
	}
	if !HasGroups(c, req) {
		return false
	}
	l := fresh(c)
	if req.CPU != nil {
		if req.CPU.Cores != nil && !(c.Hw != nil && c.Hw.CPU != nil && c.Hw.CPU.Cores != nil && *c.Hw.CPU.Cores >= *req.CPU.Cores) {
			return false
		}
		if req.CPU.Score != nil && !(c.Hw != nil && c.Hw.CPU != nil && c.Hw.CPU.Score != nil && *c.Hw.CPU.Score >= *req.CPU.Score) {
			return false
		}
		if req.CPU.Free != nil && l != nil && l.CPU != nil && *l.CPU < *req.CPU.Free {
			return false
		}
	}
	if req.RAM != nil && l != nil && l.RAM != nil && *l.RAM < *req.RAM {
		return false
	}
	if req.GPU != nil {
		if !hasGpu(c) || len(fittingGpus(c, req.GPU)) == 0 {
			return false
		}
		if req.GPU.Free != nil && l != nil && l.GPU != nil && *l.GPU < *req.GPU.Free {
			return false
		}
	}
	if req.Net != nil {
		if req.Net.Up != nil && l != nil && l.Net != nil && *l.Net < *req.Net.Up {
			return false
		}
		if req.Net.Down != nil && !(c.Hw != nil && c.Hw.Net != nil && c.Hw.Net.Down >= *req.Net.Down) {
			return false
		}
	}
	return true
}

// HasGroups: does the provider prove the groups of a requirement (PLANUNG GZ7)? Each inner list
// needs one group; without proof (Groups nil) never, unlike free values.
func HasGroups(c *Candidate, req *Requirement) bool {
	if req == nil {
		return true
	}
	for _, one := range req.Groups {
		found := false
		for _, g := range one {
			for _, h := range c.Groups {
				found = found || g == h
			}
		}
		if !found {
			return false
		}
	}
	return true
}

func asked(n *Needs, pick func(*Requirement) *uint64) (float64, bool) {
	best, ok := 0.0, false
	for _, r := range []*Requirement{n.Must, n.Should} {
		if r == nil {
			continue
		}
		if x := pick(r); x != nil && *x > 0 && (!ok || float64(*x) > best) {
			best, ok = float64(*x), true
		}
	}
	return best, ok
}

// Power is power(r) of 12.5; unknown values count as 50 % (CPU, GPU) or 0.5 (RAM, net; PLANUNG L2).
func Power(r string, c *Candidate, n *Needs) float64 {
	l := fresh(c)
	switch r {
	case "cpu":
		free, score := 50.0, 100.0
		if l != nil && l.CPU != nil {
			free = float64(*l.CPU)
		}
		if c.Hw != nil && c.Hw.CPU != nil && c.Hw.CPU.Score != nil {
			score = float64(*c.Hw.CPU.Score)
		}
		return free / 100 * (score / 100)
	case "gpu":
		if !hasGpu(c) {
			return 0
		}
		var req *ReqGPU
		if n.Must != nil {
			req = n.Must.GPU
		}
		gpus := fittingGpus(c, req)
		if len(gpus) == 0 {
			return 0
		}
		score := 0.0
		for _, g := range gpus {
			score = math.Max(score, float64(g.Score))
		}
		free := 50.0
		if l != nil && l.GPU != nil {
			free = float64(*l.GPU)
		}
		return free / 100 * (score / 100)
	case "ram":
		if l == nil || l.RAM == nil {
			return 0.5
		}
		if want, ok := asked(n, func(q *Requirement) *uint64 { return q.RAM }); ok {
			return math.Min(1, float64(*l.RAM)/want)
		}
		return float64(*l.RAM) / 8192
	case "net":
		if l == nil || l.Net == nil {
			return 0.5
		}
		if want, ok := asked(n, func(q *Requirement) *uint64 {
			if q.Net == nil {
				return nil
			}
			return q.Net.Up
		}); ok {
			return math.Min(1, float64(*l.Net)/want)
		}
		return float64(*l.Net) / 10240
	}
	return 0
}

// Bottleneck is f over the resources that decide (default ["cpu"]).
func Bottleneck(c *Candidate, n *Needs) float64 {
	important := n.Important
	if len(important) == 0 {
		important = []string{"cpu"}
	}
	f := math.Inf(1)
	for _, r := range important {
		f = math.Min(f, Power(r, c, n))
	}
	return f
}

// Rank leaves out providers by pause or 429, by groups and by must and ranks the rest by tier,
// cost and peer ID.
func Rank(cands []*Candidate, n *Needs) ([]Ranked, []Excluded) {
	return RankBaseline(cands, n, nil)
}

// RankBaseline is Rank with the default of the balancer (PLANUNG GZ10): it holds in addition to
// n.Must and no needs can replace it.
func RankBaseline(cands []*Candidate, n *Needs, baseline *Requirement) ([]Ranked, []Excluded) {
	if n == nil {
		n = &Needs{}
	}
	var ranked []Ranked
	var excluded []Excluded
	for _, c := range cands {
		if c.State == "paused" || c.State == "avoid" {
			excluded = append(excluded, Excluded{ID: c.ID, Reason: c.State})
			continue
		}
		if !HasGroups(c, n.Must) || !HasGroups(c, baseline) {
			excluded = append(excluded, Excluded{ID: c.ID, Reason: "groups"})
			continue
		}
		if !Meets(c, n.Must, true) || !Meets(c, baseline, true) {
			excluded = append(excluded, Excluded{ID: c.ID, Reason: "must"})
			continue
		}
		l := fresh(c)
		tier := 0
		if l != nil && l.Open >= l.Max {
			tier = 2
		} else if !Meets(c, n.Should, false) {
			tier = 1
		}
		f := Bottleneck(c, n)
		d := 50 / math.Min(8, math.Max(0.05, f))
		if c.Measured != nil && c.Measured.Count >= MeasuredFrom {
			d = c.Measured.Ms
		}
		open := c.OwnOpen
		if l != nil && l.Open > open {
			open = l.Open
		}
		ranked = append(ranked, Ranked{Candidate: c, Tier: tier, F: f, D: d, Cost: c.RttMs + d*float64(open+1)})
	}
	sort.SliceStable(ranked, func(i, j int) bool {
		a, b := ranked[i], ranked[j]
		if a.Tier != b.Tier {
			return a.Tier < b.Tier
		}
		if a.Cost != b.Cost {
			return a.Cost < b.Cost
		}
		return bytes.Compare(a.Candidate.ID, b.Candidate.ID) < 0
	})
	sort.SliceStable(excluded, func(i, j int) bool { return bytes.Compare(excluded[i].ID, excluded[j].ID) < 0 })
	return ranked, excluded
}

func bestTier(ranked []Ranked) []Ranked {
	var best []Ranked
	for _, r := range ranked {
		if r.Tier == ranked[0].Tier {
			best = append(best, r)
		}
	}
	sort.SliceStable(best, func(i, j int) bool { return bytes.Compare(best[i].Candidate.ID, best[j].Candidate.ID) < 0 })
	return best
}

// PickTwo is the default choice of 12.5: among the best tier draw two, weighted by
// max(0.05, f), with the random numbers u1 and u2 in [0, 1), and take the one with the
// smaller cost (PLANUNG L5). Nil when there is nobody.
func PickTwo(ranked []Ranked, u1, u2 float64) *Ranked {
	if len(ranked) == 0 {
		return nil
	}
	best := bestTier(ranked)
	if len(best) == 1 {
		return &best[0]
	}
	draw := func(list []Ranked, u float64) int {
		sum := 0.0
		for _, r := range list {
			sum += math.Max(0.05, r.F)
		}
		at := u * sum
		for i, r := range list {
			at -= math.Max(0.05, r.F)
			if at < 0 {
				return i
			}
		}
		return len(list) - 1
	}
	i := draw(best, u1)
	first := best[i]
	rest := append(append([]Ranked{}, best[:i]...), best[i+1:]...)
	second := rest[draw(rest, u2)]
	if second.Cost < first.Cost {
		return &second
	}
	return &first
}

// ByKey: fixed by key (rendezvous hashing), the provider with the largest BLAKE2s-256(key ‖ peer ID).
func ByKey(ranked []Ranked, key string) *Ranked {
	var best *Ranked
	var bestScore []byte
	for i := range ranked {
		h := blake2s.Sum256(append([]byte(key), ranked[i].Candidate.ID...))
		if best == nil || bytes.Compare(h[:], bestScore) > 0 {
			best, bestScore = &ranked[i], h[:]
		}
	}
	return best
}

// RoundRobin over the best tier, sorted by peer ID; turn counts the calls so far.
func RoundRobin(ranked []Ranked, turn int) *Ranked {
	if len(ranked) == 0 {
		return nil
	}
	best := bestTier(ranked)
	return &best[turn%len(best)]
}

// ---------- failures ----------

type healthEntry struct {
	fails       int
	pausedUntil *float64
	probing     bool
	avoidUntil  *float64
}

// Health notes per provider how its calls ended (outcomes: ok, conn, timeout, 429, 404, 500, 502, 503, other).
type Health struct{ m map[string]*healthEntry }

// NewHealth returns an empty Health: no provider has failures yet.
func NewHealth() *Health { return &Health{m: map[string]*healthEntry{}} }

func (h *Health) entry(id []byte) *healthEntry {
	k := hex.EncodeToString(id)
	e := h.m[k]
	if e == nil {
		e = &healthEntry{}
		h.m[k] = e
	}
	return e
}

func countsAsFailure(o string) bool {
	return o == "conn" || o == "timeout" || o == "500" || o == "502" || o == "503"
}

// NoteOutcome: 3 failures in a row pause for 30 s, a failed test call again; 429 avoids for 5 s.
func (h *Health) NoteOutcome(id []byte, outcome string, nowMs float64) {
	if outcome == "421" {
		h.EndProbe(id)
		return // not run, the connection goes away: says nothing about the provider (VM11)
	}
	e := h.entry(id)
	switch {
	case outcome == "429":
		t := nowMs + Avoid429Ms
		e.avoidUntil = &t
	case countsAsFailure(outcome):
		e.fails++
		if e.probing || e.fails >= FailsToPause {
			t := nowMs + PauseMs
			e.pausedUntil = &t
		}
	default:
		e.fails = 0
		e.pausedUntil = nil
	}
	e.probing = false
}

// State is ok, paused, probe (a single test call once the pause is over) or avoid.
func (h *Health) State(id []byte, nowMs float64) string {
	e := h.m[hex.EncodeToString(id)]
	if e == nil {
		return "ok"
	}
	if e.pausedUntil != nil {
		if nowMs < *e.pausedUntil || e.probing {
			return "paused"
		}
		return "probe"
	}
	if e.avoidUntil != nil && nowMs < *e.avoidUntil {
		return "avoid"
	}
	return "ok"
}

// StartProbe marks that the test call of a provider is on its way.
func (h *Health) StartProbe(id []byte) {
	if e := h.m[hex.EncodeToString(id)]; e != nil {
		e.probing = true
	}
}

// EndProbe says that the test call ended without telling anything about the provider (421,
// canceled, or a NOTIFY, which has no answer): the next call is the test call. Without a
// running one nothing changes.
func (h *Health) EndProbe(id []byte) {
	if e := h.m[hex.EncodeToString(id)]; e != nil {
		e.probing = false
	}
}

// MayRetry: may a call that ended like this be repeated at another provider (12.5)? Surely not
// executed (conn, 429, 404): yes; otherwise only when idempotent. Streams only before the first ITEM.
func MayRetry(outcome string, idempotent, itemSeen bool) bool {
	if outcome == "ok" || itemSeen {
		return false
	}
	if outcome == "conn" || outcome == "421" || outcome == "429" || outcome == "404" {
		return true
	}
	return idempotent
}

// NoteDuration updates the moving average (weight 0.2 for the new value, PLANUNG L6).
func NoteDuration(m *Measured, ms float64) *Measured {
	if m == nil {
		return &Measured{Ms: ms, Count: 1}
	}
	return &Measured{Ms: m.Ms + EwmaWeight*(ms-m.Ms), Count: m.Count + 1}
}
