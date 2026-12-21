package wire

// Konfiguration eines Knotens (PLANUNG 3.2): node.json und access.datalog. Die Prüfung ist
// in TS, Go und Rust gleich (vectors/config.json): unbekannte Schlüssel sind Fehler,
// fehlende Werte bekommen die Empfehlungen aus SPEC 9.2, alle Fehler kommen auf einmal.

import (
	"bytes"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"math"
	"net"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"sort"
	"strings"
)

// NodeLimits sind die konfigurierbaren Grenzen (SPEC 9.2).
type NodeLimits struct {
	Connections        int64 `json:"connections"`
	ConnectionsPerPeer int64 `json:"connectionsPerPeer"`
	ConnectionsPerIP   int64 `json:"connectionsPerIp"`
	Handshakes         int64 `json:"handshakes"`
	HandshakeRate      int64 `json:"handshakeRate"`
	IdleTimeoutS       int64 `json:"idleTimeoutS"`
	InboundCalls       int64 `json:"inboundCalls"`
	BufferedBytes      int64 `json:"bufferedBytes"`
	TokensPerPeer      int64 `json:"tokensPerPeer"`
	TokenSize          int64 `json:"tokenSize"`
	TokenBlocks        int64 `json:"tokenBlocks"`
	DatalogFacts       int64 `json:"datalogFacts"`
	DatalogIterations  int64 `json:"datalogIterations"`
	DatalogTimeMs      int64 `json:"datalogTimeMs"`
	// AdmissionS ist die Frist bis zur Zulassung im geschlossenen Modus (8.10).
	AdmissionS int64 `json:"admissionS"`
}

// NodeConfigFile ist eine geprüfte node.json mit allen Standardwerten.
type NodeConfigFile struct {
	V       int      `json:"v"`
	Seed    string   `json:"seed"`
	AppKey  string   `json:"appKey"`
	Profile string   `json:"profile"`
	Listen  []string `json:"listen"`
	// Announce: Adressen des eigenen Records (SPEC 2, 11.4), höchstens 16; nil = die
	// öffentlichen Adressen aus listen.
	Announce []string   `json:"announce"`
	Roots    []string   `json:"roots"`
	Mode     string     `json:"mode"`
	Access   *string    `json:"access"`
	Limits   NodeLimits `json:"limits"`
	// Metadata: Metadaten-Stufe 0–2 (5.3), Bits 0–1 der Features im HELLO; Standard 1.
	Metadata int `json:"metadata"`
	// Local: lokaler Transport (11.4); nil = Standardadresse, false = abgeschaltet, sonst
	// der Pfad als string (relativ zu node.json; unter Windows eine Named Pipe).
	Local any `json:"local"`
	// AdminRemote: admin.roots.* und admin.config.set auch über das Netz (11.1).
	AdminRemote bool `json:"adminRemote"`
	// MDNS: im LAN auf Fragen nach der verdeckten ID antworten (SPEC 2), Standard true.
	MDNS bool `json:"mdns"`
	// Pkarr: pkarr-Relays (SPEC 2); leer = aus (Standard, 14.2).
	Pkarr []string `json:"pkarr"`
}

// ConfigIssue ist ein Befund der Prüfung. Code: missing, type, range, format, unknown,
// duplicate, profile, conflict.
type ConfigIssue struct {
	Path    string
	Code    string
	Message string
}

type limitRange struct {
	name          string
	def, min, max int64
	field         func(*NodeLimits) *int64
}

var limitRanges = []limitRange{
	{"connections", 1024, 1, 1_000_000, func(l *NodeLimits) *int64 { return &l.Connections }},
	{"connectionsPerPeer", 4, 1, 1024, func(l *NodeLimits) *int64 { return &l.ConnectionsPerPeer }},
	{"connectionsPerIp", 16, 1, 65_536, func(l *NodeLimits) *int64 { return &l.ConnectionsPerIP }},
	{"handshakes", 64, 1, 65_536, func(l *NodeLimits) *int64 { return &l.Handshakes }},
	{"handshakeRate", 10, 1, 10_000, func(l *NodeLimits) *int64 { return &l.HandshakeRate }},
	{"idleTimeoutS", 300, 0, 86_400, func(l *NodeLimits) *int64 { return &l.IdleTimeoutS }},
	{"inboundCalls", 64, 1, 4096, func(l *NodeLimits) *int64 { return &l.InboundCalls }},
	{"bufferedBytes", 8 << 20, 65_536, 1 << 30, func(l *NodeLimits) *int64 { return &l.BufferedBytes }},
	{"tokensPerPeer", 8, 1, 64, func(l *NodeLimits) *int64 { return &l.TokensPerPeer }},
	{"tokenSize", 4096, 256, 65_536, func(l *NodeLimits) *int64 { return &l.TokenSize }},
	{"tokenBlocks", 8, 1, 64, func(l *NodeLimits) *int64 { return &l.TokenBlocks }},
	{"datalogFacts", 1000, 1, 100_000, func(l *NodeLimits) *int64 { return &l.DatalogFacts }},
	{"datalogIterations", 100, 1, 10_000, func(l *NodeLimits) *int64 { return &l.DatalogIterations }},
	{"datalogTimeMs", 5, 1, 1000, func(l *NodeLimits) *int64 { return &l.DatalogTimeMs }},
	{"admissionS", 10, 1, 60, func(l *NodeLimits) *int64 { return &l.AdmissionS }},
}

// DefaultNodeLimits sind die Empfehlungen aus SPEC 9.2.
func DefaultNodeLimits() NodeLimits {
	var l NodeLimits
	for _, r := range limitRanges {
		*r.field(&l) = r.def
	}
	return l
}

// MaxPkarrRelays ist die größte Zahl pkarr-Relays.
const MaxPkarrRelays = 8

// IsRelayURL: http:// oder https://, danach ein Host, höchstens 256 Zeichen, nur sichtbares
// ASCII, ohne ? und # (gleich in js und rust).
func IsRelayURL(s string) bool {
	var rest string
	switch {
	case strings.HasPrefix(s, "https://"):
		rest = s[8:]
	case strings.HasPrefix(s, "http://"):
		rest = s[7:]
	default:
		return false
	}
	if len(s) > 256 || rest == "" || rest[0] == '/' {
		return false
	}
	for i := 0; i < len(s); i++ {
		if c := s[i]; c < 0x21 || c > 0x7e || c == '?' || c == '#' {
			return false
		}
	}
	return true
}

// MaxAnnounce ist die größte Zahl Adressen in announce (wie im Record, SPEC 2).
const MaxAnnounce = 16

var topKeys = []string{"v", "seed", "appKey", "profile", "listen", "announce", "mdns", "pkarr", "roots", "mode", "metadata", "local", "access", "limits", "adminRemote"}

// namePattern: Namen nach SPEC 8.3, nur ASCII-Buchstaben, Ziffern und _ . : / -.
var namePattern = regexp.MustCompile(`^[A-Za-z0-9_.:/-]{0,128}$`)

// IsListenAddr prüft Multiaddr-Text zum Lauschen: /ip4|ip6|dns|dns4|dns6/<host>/tcp/<port>
// (dieselben Regeln wie ParseMultiaddr, SPEC 2).
func IsListenAddr(s string) bool {
	b, err := ParseMultiaddr(s)
	if err != nil {
		return false
	}
	n, _, err := DialTarget(b)
	return err == nil && n != "unix"
}

// ListenHostPort macht aus einer Adresse aus listen "host:port" (IPv6 in Klammern).
func ListenHostPort(ma string) string {
	p := strings.Split(ma, "/")
	if len(p) != 5 {
		return ""
	}
	return net.JoinHostPort(p[2], p[4])
}

// ConfigSummary ist eine Zeile zum Bestätigen beim Start (gleich in TS, Go und Rust).
func ConfigSummary(n *LoadedNode) string {
	c := n.Config
	listen := strings.Join(c.Listen, ",")
	if listen == "" {
		listen = "-"
	}
	return fmt.Sprintf("config ok: profil=%s modus=%s roots=%d facts=%d listen=%s", c.Profile, c.Mode, len(c.Roots), len(n.Access), listen)
}

// checkInt: ganze Zahl im Bereich; 1.0 und 1e3 gelten als ganze Zahlen.
func checkInt(v any, lo, hi int64) (int64, string) {
	var f float64
	switch x := v.(type) {
	case json.Number:
		var err error
		if f, err = x.Float64(); err != nil {
			return 0, "type"
		}
	case float64:
		f = x
	default:
		return 0, "type"
	}
	if math.IsInf(f, 0) || math.IsNaN(f) || f != math.Trunc(f) {
		return 0, "type"
	}
	if f < float64(lo) || f > float64(hi) {
		return 0, "range"
	}
	return int64(f), ""
}

// CheckNodeConfig prüft eine geparste node.json (json.Decoder mit UseNumber).
func CheckNodeConfig(raw any) (*NodeConfigFile, []ConfigIssue) {
	var issues []ConfigIssue
	add := func(path, code, msg string) { issues = append(issues, ConfigIssue{path, code, msg}) }
	obj, ok := raw.(map[string]any)
	if !ok {
		return nil, []ConfigIssue{{"", "type", "Konfiguration muss ein JSON-Objekt sein"}}
	}
	for k := range obj {
		if !slices.Contains(topKeys, k) {
			add(k, "unknown", fmt.Sprintf("unbekannter Schlüssel „%s“", k))
		}
	}
	str := func(key string, required bool) (string, bool) {
		v, present := obj[key]
		if !present {
			if required {
				add(key, "missing", fmt.Sprintf("„%s“ fehlt", key))
			}
			return "", false
		}
		s, ok := v.(string)
		if !ok {
			add(key, "type", fmt.Sprintf("„%s“ muss ein String sein", key))
			return "", false
		}
		return s, true
	}

	if v, present := obj["v"]; !present {
		add("v", "missing", "„v“ fehlt (Version der Datei, 1)")
	} else if _, c := checkInt(v, 1, 1); c != "" {
		add("v", c, "„v“ muss 1 sein")
	}
	seed, okSeed := str("seed", true)
	if okSeed && seed == "" {
		add("seed", "format", "Pfad der Seed-Datei ist leer")
	}
	appKey, okApp := str("appKey", true)
	if okApp && (len(appKey) == 0 || len(appKey) > 256) {
		add("appKey", "format", "appKey muss 1 bis 256 Byte lang sein")
	}
	profile := "pq"
	if p, ok := str("profile", false); ok {
		if p == "pq" || p == "classic" {
			profile = p
		} else {
			add("profile", "format", "Profil muss „pq“ oder „classic“ sein")
		}
	}
	mode := "closed"
	if m, ok := str("mode", false); ok {
		if m == "closed" || m == "open" {
			mode = m
		} else {
			add("mode", "format", "Modus muss „closed“ oder „open“ sein")
		}
	}
	metadata := 1
	if v, present := obj["metadata"]; present {
		n, c := checkInt(v, 0, MaxMetadataLevel)
		if c != "" {
			add("metadata", c, "„metadata“ muss eine ganze Zahl von 0 bis 2 sein (SPEC 5.3)")
		} else {
			metadata = int(n)
		}
	}
	var local any
	switch v := obj["local"].(type) {
	case nil:
	case bool:
		if v {
			add("local", "type", "„local“ muss ein Pfad, false oder null sein")
		} else {
			local = false
		}
	case string:
		if v == "" {
			add("local", "format", "Pfad des lokalen Transports ist leer")
		} else {
			local = v
		}
	default:
		add("local", "type", "„local“ muss ein Pfad, false oder null sein")
	}
	mdns := true
	if v, present := obj["mdns"]; present {
		if b, ok := v.(bool); ok {
			mdns = b
		} else {
			add("mdns", "type", "„mdns“ muss true oder false sein")
		}
	}
	adminRemote := false
	if v, present := obj["adminRemote"]; present {
		if b, ok := v.(bool); ok {
			adminRemote = b
		} else {
			add("adminRemote", "type", "„adminRemote“ muss true oder false sein")
		}
	}
	var access *string
	if v, present := obj["access"]; present && v != nil {
		if s, ok := v.(string); !ok {
			add("access", "type", "„access“ muss ein String oder null sein")
		} else if s == "" {
			add("access", "format", "Pfad von access.datalog ist leer")
		} else {
			access = &s
		}
	}
	list := func(key string, each func(s, path string) (string, bool)) []string {
		out := []string{}
		v, present := obj[key]
		if !present {
			return out
		}
		arr, ok := v.([]any)
		if !ok {
			add(key, "type", fmt.Sprintf("„%s“ muss eine Liste sein", key))
			return out
		}
		for i, x := range arr {
			path := fmt.Sprintf("%s[%d]", key, i)
			s, ok := x.(string)
			if !ok {
				add(path, "type", "Eintrag muss ein String sein")
				continue
			}
			if r, ok := each(s, path); ok {
				out = append(out, r)
			}
		}
		return out
	}
	listen := list("listen", func(s, path string) (string, bool) {
		if IsListenAddr(s) {
			return s, true
		}
		add(path, "format", "keine Adresse zum Lauschen: "+s+" (z. B. /ip4/0.0.0.0/tcp/4100)")
		return "", false
	})
	var announce []string
	if v, present := obj["announce"]; present && v != nil {
		seenMa := map[string]bool{}
		announce = list("announce", func(s, path string) (string, bool) {
			b, err := ParseMultiaddr(s)
			if err != nil {
				add(path, "format", "keine gültige Multiaddr: "+s)
				return "", false
			}
			if seenMa[string(b)] {
				add(path, "duplicate", "Adresse steht doppelt in der Liste")
				return "", false
			}
			seenMa[string(b)] = true
			return s, true
		})
		if arr, ok := v.([]any); ok && len(arr) > MaxAnnounce {
			add("announce", "range", fmt.Sprintf("höchstens %d Adressen (SPEC 2)", MaxAnnounce))
		}
	}
	seenRelay := map[string]bool{}
	pkarr := list("pkarr", func(s, path string) (string, bool) {
		if !IsRelayURL(s) {
			add(path, "format", "keine URL eines pkarr-Relays: "+s+" (http:// oder https://)")
			return "", false
		}
		if seenRelay[s] {
			add(path, "duplicate", "Relay steht doppelt in der Liste")
			return "", false
		}
		seenRelay[s] = true
		return s, true
	})
	if arr, ok := obj["pkarr"].([]any); ok {
		if len(arr) > MaxPkarrRelays {
			add("pkarr", "range", fmt.Sprintf("höchstens %d Relays", MaxPkarrRelays))
		}
		if metadata == 2 && len(arr) > 0 {
			add("pkarr", "conflict", "in Metadaten-Stufe 2 ist pkarr aus (SPEC 5.3)")
		}
	}
	seen := map[string]bool{}
	roots := list("roots", func(s, path string) (string, bool) {
		id, err := ParseRootIDText(s)
		if err != nil {
			add(path, "format", "keine gültige Root-ID")
			return "", false
		}
		text := RootIDText(id)
		if seen[text] {
			add(path, "duplicate", "Root steht doppelt in der Liste")
			return "", false
		}
		seen[text] = true
		if profile == "pq" && RootIDProfile(id) == "classic" {
			add(path, "profile", "Root im Profil classic hat kein PQ-Siegel und gewährt im Profil pq keine Rechte (SPEC 8.11)")
			return "", false
		}
		return text, true
	})
	limits := DefaultNodeLimits()
	if v, present := obj["limits"]; present {
		m, ok := v.(map[string]any)
		if !ok {
			add("limits", "type", "„limits“ muss ein Objekt sein")
		}
		for k, x := range m {
			i := slices.IndexFunc(limitRanges, func(r limitRange) bool { return r.name == k })
			if i < 0 {
				add("limits."+k, "unknown", fmt.Sprintf("unbekannte Grenze „%s“", k))
				continue
			}
			r := limitRanges[i]
			n, c := checkInt(x, r.min, r.max)
			if c != "" {
				add("limits."+k, c, fmt.Sprintf("%s muss eine ganze Zahl von %d bis %d sein", k, r.min, r.max))
				continue
			}
			*r.field(&limits) = n
		}
	}
	sort.SliceStable(issues, func(i, j int) bool { return issues[i].Path < issues[j].Path })
	if len(issues) > 0 {
		return nil, issues
	}
	return &NodeConfigFile{V: 1, Seed: seed, AppKey: appKey, Profile: profile, Listen: listen, Announce: announce, Roots: roots, Mode: mode, Access: access, Limits: limits, Metadata: metadata, Local: local, AdminRemote: adminRemote, MDNS: mdns, Pkarr: pkarr}, nil
}

// AccessFact ist ein lokales Gruppenrecht (SPEC 8.4): group_right oder group_prefix.
type AccessFact struct {
	Kind, Group, Value string
}

// MaxAccessFacts ist die Höchstzahl der Facts in access.datalog.
const MaxAccessFacts = 10_000

// AccessError nennt die Zeile des ersten Fehlers in access.datalog.
type AccessError struct {
	Line int
	Msg  string
}

func (e *AccessError) Error() string {
	return fmt.Sprintf("access.datalog, Zeile %d: %s", e.Line, e.Msg)
}

// ParseAccess liest access.datalog: nur group_right("g", "m"); und group_prefix("g", "p");
// mit Namen nach SPEC 8.3 sowie Kommentare // ….
func ParseAccess(text string) ([]AccessFact, error) {
	facts := []AccessFact{}
	i, line := 0, 1
	fail := func(msg string) error { return &AccessError{line, msg} }
	skip := func() {
		for i < len(text) {
			switch c := text[i]; {
			case c == '\n':
				line++
				i++
			case c == ' ' || c == '\t' || c == '\r':
				i++
			case c == '/' && i+1 < len(text) && text[i+1] == '/':
				for i < len(text) && text[i] != '\n' {
					i++
				}
			default:
				return
			}
		}
	}
	expect := func(ch byte) error {
		skip()
		if i >= len(text) || text[i] != ch {
			return fail(fmt.Sprintf("„%c“ erwartet", ch))
		}
		i++
		return nil
	}
	str := func() (string, error) {
		skip()
		if i >= len(text) || text[i] != '"' {
			return "", fail("String erwartet")
		}
		end := strings.IndexByte(text[i+1:], '"')
		nl := strings.IndexByte(text[i+1:], '\n')
		if end < 0 || (nl >= 0 && nl < end) {
			return "", fail("String nicht abgeschlossen")
		}
		s := text[i+1 : i+1+end]
		if !namePattern.MatchString(s) {
			return "", fail(fmt.Sprintf("Name nicht erlaubt: %q (nur A–Z, a–z, 0–9 und _ . : / -, höchstens 128 Byte)", s))
		}
		i += end + 2
		return s, nil
	}
	for {
		skip()
		if i >= len(text) {
			return facts, nil
		}
		j := i
		for j < len(text) && j-i < 32 && (text[j] == '_' || (text[j] >= 'a' && text[j] <= 'z')) {
			j++
		}
		if j == i {
			return nil, fail("Fact erwartet (group_right oder group_prefix)")
		}
		kind := text[i:j]
		i = j
		if kind != "group_right" && kind != "group_prefix" {
			return nil, fail(fmt.Sprintf("unbekannter Fact „%s“; erlaubt sind group_right und group_prefix", kind))
		}
		if err := expect('('); err != nil {
			return nil, err
		}
		group, err := str()
		if err != nil {
			return nil, err
		}
		if group == "" {
			return nil, fail("Gruppenname ist leer")
		}
		if err := expect(','); err != nil {
			return nil, err
		}
		value, err := str()
		if err != nil {
			return nil, err
		}
		if value == "" && kind == "group_right" {
			return nil, fail("Methodenname ist leer")
		}
		if err := expect(')'); err != nil {
			return nil, err
		}
		if err := expect(';'); err != nil {
			return nil, err
		}
		if len(facts) >= MaxAccessFacts {
			return nil, fail(fmt.Sprintf("mehr als %d Facts", MaxAccessFacts))
		}
		facts = append(facts, AccessFact{kind, group, value})
	}
}

// AccessCode ist der kanonische Datalog-Text für den Authorizer: ein Fact pro Zeile.
func AccessCode(facts []AccessFact) string {
	lines := make([]string, len(facts))
	for i, f := range facts {
		lines[i] = fmt.Sprintf("%s(%q, %q);", f.Kind, f.Group, f.Value)
	}
	return strings.Join(lines, "\n")
}

// LoadedNode ist eine geladene und geprüfte Konfiguration.
type LoadedNode struct {
	Path   string
	Config NodeConfigFile
	Seed   []byte
	Roots  [][]byte
	Access []AccessFact
}

// ConfigError enthält alle Befunde beim Laden.
type ConfigError struct {
	Path   string
	Issues []ConfigIssue
}

func (e *ConfigError) Error() string {
	var b strings.Builder
	fmt.Fprintf(&b, "%s ist ungültig:", e.Path)
	for _, x := range e.Issues {
		p := x.Path
		if p == "" {
			p = "(Datei)"
		}
		fmt.Fprintf(&b, "\n  %s: %s", p, x.Message)
	}
	return b.String()
}

// ParseSeedFile liest eine Seed-Datei: 64 Hex-Zeichen, Leerraum am Ende erlaubt.
func ParseSeedFile(text []byte) ([]byte, bool) {
	t := bytes.TrimSpace(text)
	if len(t) != 64 {
		return nil, false
	}
	b, err := hex.DecodeString(string(t))
	return b, err == nil
}

// LoadNodeConfig lädt node.json samt Seed und access.datalog; Pfade relativ zur Datei.
func LoadNodeConfig(path string) (*LoadedNode, error) {
	abs, err := filepath.Abs(path)
	if err != nil {
		return nil, err
	}
	rel := func(p string) string {
		if filepath.IsAbs(p) {
			return p
		}
		return filepath.Join(filepath.Dir(abs), p)
	}
	data, err := os.ReadFile(abs)
	if err != nil {
		return nil, &ConfigError{path, []ConfigIssue{{"", "missing", "Datei nicht lesbar"}}}
	}
	dec := json.NewDecoder(bytes.NewReader(data))
	dec.UseNumber()
	var raw any
	if err := dec.Decode(&raw); err != nil || dec.More() {
		return nil, &ConfigError{path, []ConfigIssue{{"", "format", "kein gültiges JSON"}}}
	}
	cfg, issues := CheckNodeConfig(raw)
	if cfg == nil {
		return nil, &ConfigError{path, issues}
	}
	var more []ConfigIssue
	var seed []byte
	if b, err := os.ReadFile(rel(cfg.Seed)); err != nil {
		more = append(more, ConfigIssue{"seed", "missing", "Seed-Datei nicht lesbar: " + rel(cfg.Seed)})
	} else if s, ok := ParseSeedFile(b); !ok {
		more = append(more, ConfigIssue{"seed", "format", "Seed-Datei muss genau 64 Hex-Zeichen enthalten"})
	} else {
		seed = s
	}
	access := []AccessFact{}
	if cfg.Access != nil {
		if b, err := os.ReadFile(rel(*cfg.Access)); err != nil {
			more = append(more, ConfigIssue{"access", "missing", "access.datalog nicht lesbar: " + rel(*cfg.Access)})
		} else if facts, err := ParseAccess(string(b)); err != nil {
			more = append(more, ConfigIssue{"access", "format", err.Error()})
		} else {
			access = facts
		}
	}
	if len(more) > 0 {
		return nil, &ConfigError{path, more}
	}
	roots := make([][]byte, len(cfg.Roots))
	for i, r := range cfg.Roots {
		roots[i], _ = ParseRootIDText(r)
	}
	return &LoadedNode{Path: abs, Config: *cfg, Seed: seed, Roots: roots, Access: access}, nil
}
