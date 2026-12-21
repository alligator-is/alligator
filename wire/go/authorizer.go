package wire

// Authorizer (SPEC 8.3–8.5, 8.11, 9.2; PLANUNG 3.3): prüft Tokens beim Vorlegen und jeden
// Aufruf gegen die Policies aus 8.5. Gleiches Verhalten wie js/src/authorizer.ts und
// rust/src/authorizer.rs (vectors/authorizer.json).

import (
	"bytes"
	"crypto/ed25519"
	"crypto/mldsa"
	"encoding/hex"
	"errors"
	"fmt"
	"math"
	"regexp"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/eclipse-biscuit/biscuit-go/v2"
	"github.com/eclipse-biscuit/biscuit-go/v2/datalog"
	"github.com/eclipse-biscuit/biscuit-go/v2/parser"
	"golang.org/x/crypto/blake2s"
)

// Policies aus SPEC 8.5 (normativ).
const Policies = `allow if peer($p), holder($p), method($m), right($m);
allow if peer($p), holder($p), method($m), right_prefix($x), $m.starts_with($x);
allow if peer($p), holder($p), method($m), group($g), group_right($g, $m);
allow if peer($p), holder($p), method($m), group($g), group_prefix($g, $x), $m.starts_with($x);
deny if true;`

// StrictPolicies: Übernahme-Schutz (11.1). Für admin.roots.* und admin.config.set genügt über
// das Netz nur ein Token, das die Methode mit right("…") einzeln nennt.
const StrictPolicies = `allow if peer($p), holder($p), method($m), right($m);
deny if true;`

// IsTakeoverMethod: Methoden unter dem Übernahme-Schutz (11.1).
func IsTakeoverMethod(method string) bool {
	return strings.HasPrefix(method, "admin.roots.") || method == "admin.config.set"
}

const (
	// DecisionCache: so lange gilt eine Entscheidung (SPEC 8.5).
	DecisionCache = 60 * time.Second
	// MaxDecisionCache: darüber wird der Cache geleert.
	MaxDecisionCache = 10_000
	// MaxArgFacts: höchstens so viele Argumente werden zu arg-Facts.
	MaxArgFacts = 16
	// MaxArgString: längster String, der als arg-Fact übernommen wird (Byte UTF-8).
	MaxArgString = 1024
	sealContext  = "alligator-wire/2 seal"
	sealSize     = 3309
	mldsaPubSize = 1952
)

// AuthorizerLimits sind die Grenzen der Auswertung und für Tokens (SPEC 9.2).
type AuthorizerLimits struct {
	Facts, Iterations, TimeMs, TokenSize, TokenBlocks, TokensPerPeer int
}

// DefaultAuthorizerLimits sind die Empfehlungen aus SPEC 9.2.
var DefaultAuthorizerLimits = AuthorizerLimits{Facts: 1000, Iterations: 100, TimeMs: 5, TokenSize: 4096, TokenBlocks: 8, TokensPerPeer: 8}

// TokenBundle ist ein vorgelegtes Token mit Siegel und ML-DSA-Schlüssel des Roots (8.11).
type TokenBundle struct {
	Token, Seal, RootPQKey []byte
}

type azRoot struct {
	id    []byte
	key   ed25519.PublicKey
	pqKey []byte
}

type storedToken struct {
	ref           string
	root          *azRoot
	biscuit       *biscuit.Biscuit
	revocationIDs []string
	usesArg       bool
}

type decisionEntry struct {
	allow bool
	until time.Time
}

// Authorizer hält Roots, lokale Facts, Tokens pro Peer, Widerrufe und den Cache.
type Authorizer struct {
	mu      sync.Mutex
	profile Profile
	node    []byte
	roots   []*azRoot
	local   biscuit.ParsedAuthorizer
	// strict: lokale Facts mit StrictPolicies (Übernahme-Schutz)
	strict biscuit.ParsedAuthorizer
	// adminRemote aus node.json: Methoden unter dem Übernahme-Schutz über das Netz (11.1)
	adminRemote bool
	// localFacts zählen nicht gegen limits.Facts (9.2).
	localFacts int
	limits     AuthorizerLimits
	revoked    map[string]bool
	peers      map[string][]*storedToken
	cache      map[string]decisionEntry
}

// AuthorizerOptions: Profil, eigene Peer-ID, vertrauenswürdige Roots (der eigene gehört
// dazu, 8.1), lokale Gruppenrechte, Grenzen, bekannte Widerrufe.
type AuthorizerOptions struct {
	Profile Profile
	Node    []byte
	Roots   [][]byte
	Access  []AccessFact
	Limits  *AuthorizerLimits
	Revoked [][]byte
	// AdminRemote: admin.roots.* und admin.config.set auch über das Netz (11.1).
	AdminRemote bool
}

func parseLocal(access []AccessFact) (local, strict biscuit.ParsedAuthorizer, err error) {
	code := AccessCode(access) + "\n"
	if local, err = parser.FromStringAuthorizer(code + Policies); err != nil {
		return local, strict, err
	}
	strict, err = parser.FromStringAuthorizer(code + StrictPolicies)
	return local, strict, err
}

// NewAuthorizer legt einen Authorizer an; Policies und lokale Facts werden einmal geparst.
func NewAuthorizer(o AuthorizerOptions) (*Authorizer, error) {
	local, strict, err := parseLocal(o.Access)
	if err != nil {
		return nil, err
	}
	az := &Authorizer{profile: o.Profile, node: bytes.Clone(o.Node), local: local, strict: strict, adminRemote: o.AdminRemote, localFacts: len(o.Access), limits: DefaultAuthorizerLimits,
		revoked: map[string]bool{}, peers: map[string][]*storedToken{}, cache: map[string]decisionEntry{}}
	if o.Limits != nil {
		az.limits = *o.Limits
	}
	for _, id := range o.Roots {
		if _, err := ParseRootID(id); err != nil {
			return nil, err
		}
		az.roots = append(az.roots, newAzRoot(id, nil))
	}
	for _, r := range o.Revoked {
		az.revoked[hex.EncodeToString(r)] = true
	}
	return az, nil
}

func newAzRoot(id, pqKey []byte) *azRoot {
	off := 2
	if RootIDProfile(id) == "pq" {
		off = 4
	}
	return &azRoot{id: bytes.Clone(id), key: ed25519.PublicKey(bytes.Clone(id[off : off+32])), pqKey: bytes.Clone(pqKey)}
}

// RootPQKeyOf liefert den ML-DSA-65-Schlüssel eines Roots, falls bekannt (eigener Root,
// konfiguriert oder aus dem ersten gültigen Token, 8.11).
func RootPQKeyOf(az *Authorizer, id []byte) []byte {
	az.mu.Lock()
	defer az.mu.Unlock()
	for _, r := range az.roots {
		if bytes.Equal(r.id, id) {
			return bytes.Clone(r.pqKey)
		}
	}
	return nil
}

// SetRootPQKey setzt den ML-DSA-65-Schlüssel eines bekannten Roots (etwa aus
// roots/<root-id>.pq); false, wenn der Root fehlt oder der Schlüssel nicht zum Hash passt.
func SetRootPQKey(az *Authorizer, id, key []byte) bool {
	if !RootPQKeyMatches(id, key) {
		return false
	}
	az.mu.Lock()
	defer az.mu.Unlock()
	for _, r := range az.roots {
		if bytes.Equal(r.id, id) {
			r.pqKey = bytes.Clone(key)
			return true
		}
	}
	return false
}

// RootPQKeyMatches prüft root-pq-key gegen den Hash in der hybriden Root-ID (8.11).
func RootPQKeyMatches(id, key []byte) bool {
	if RootIDProfile(id) != "pq" || len(id) != 68 || len(key) != mldsaPubSize {
		return false
	}
	h := blake2s.Sum256(key)
	return bytes.Equal(h[:], id[36:])
}

// AddRoot nimmt einen Root auf (admin.roots.add); false, wenn die ID ungültig ist oder
// nicht zum Profil passt.
func AddRoot(az *Authorizer, id, pqKey []byte) bool {
	if _, err := ParseRootID(id); err != nil {
		return false
	}
	az.mu.Lock()
	defer az.mu.Unlock()
	if az.profile == ProfilePQ && RootIDProfile(id) != "pq" {
		return false
	}
	for _, r := range az.roots {
		if bytes.Equal(r.id, id) {
			return true
		}
	}
	az.roots = append(az.roots, newAzRoot(id, pqKey))
	clear(az.cache)
	return true
}

// RemoveRoot entfernt einen Root samt den Tokens, die er signiert hat (admin.roots.remove).
func RemoveRoot(az *Authorizer, id []byte) {
	az.mu.Lock()
	defer az.mu.Unlock()
	az.roots = slices.DeleteFunc(az.roots, func(r *azRoot) bool { return bytes.Equal(r.id, id) })
	for p, list := range az.peers {
		keep := slices.DeleteFunc(list, func(x *storedToken) bool { return bytes.Equal(x.root.id, id) })
		if len(keep) == 0 {
			delete(az.peers, p)
		} else {
			az.peers[p] = keep
		}
	}
	clear(az.cache)
}

// SetAccess ersetzt die lokalen Gruppenrechte (admin.groups.*).
func SetAccess(az *Authorizer, facts []AccessFact) error {
	local, strict, err := parseLocal(facts)
	if err != nil {
		return err
	}
	az.mu.Lock()
	defer az.mu.Unlock()
	az.local, az.strict, az.localFacts = local, strict, len(facts)
	clear(az.cache)
	return nil
}

// OwnRootID leitet aus dem Seed des Knotens die eigene Root-ID ab (8.1), im Profil pq mit
// dem ML-DSA-65-Schlüssel aus ξ = HKDF(seed, "alligator-wire/2 mldsa"). Gibt auch diesen
// Schlüssel zurück (nil in classic).
func OwnRootID(seed []byte, profile Profile) (id, pqKey []byte, err error) {
	if len(seed) != 32 {
		return nil, nil, errors.New("seed-length")
	}
	ed := ed25519.NewKeyFromSeed(seed).Public().(ed25519.PublicKey)
	if profile != ProfilePQ {
		return append([]byte{0xed, 0x01}, ed...), nil, nil
	}
	xi := NoiseHKDF(seed, []byte("alligator-wire/2 mldsa"), 1)[0]
	sk, err := mldsa.NewPrivateKey(mldsa.MLDSA65(), xi)
	if err != nil {
		return nil, nil, err
	}
	pqKey = sk.PublicKey().Bytes()
	h := blake2s.Sum256(pqKey)
	return append(append(append([]byte(nil), prefixRootPQ...), ed...), h[:]...), pqKey, nil
}

// AddOwnRoot nimmt den eigenen Schlüssel als Root auf (8.1, PLANUNG K8). Eigene Tokens
// brauchen darum im Profil pq keinen RootPQKey. Gibt die Root-ID zurück.
func AddOwnRoot(az *Authorizer, seed []byte) ([]byte, error) {
	az.mu.Lock()
	defer az.mu.Unlock()
	id, pqKey, err := OwnRootID(seed, az.profile)
	if err != nil {
		return nil, err
	}
	for _, r := range az.roots {
		if bytes.Equal(r.id, id) {
			return id, nil
		}
	}
	az.roots = append(az.roots, &azRoot{id: id, key: ed25519.NewKeyFromSeed(seed).Public().(ed25519.PublicKey), pqKey: pqKey})
	return id, nil
}

// TokenRef = BLAKE2s-256(token-bytes)[0..16] (8.7).
func TokenRef(token []byte) []byte {
	h := blake2s.Sum256(token)
	return h[:16]
}

// VerifySeal prüft das PQ-Siegel und den Schlüssel gegen die Root-ID (8.11).
func VerifySeal(rootID, rootPQKey, revocationID0, seal []byte) bool {
	if RootIDProfile(rootID) != "pq" || len(rootPQKey) != mldsaPubSize || len(seal) != sealSize {
		return false
	}
	if h := blake2s.Sum256(rootPQKey); !bytes.Equal(h[:], rootID[36:]) {
		return false
	}
	pk, err := mldsa.NewPublicKey(mldsa.MLDSA65(), rootPQKey)
	if err != nil {
		return false
	}
	msg := append(bytes.Clone(rootID), revocationID0...)
	return mldsa.Verify(pk, msg, seal, &mldsa.Options{Context: sealContext}) == nil
}

// AddToken prüft ein vorgelegtes Token und legt es für den Peer ab (8.2, 8.7, 8.8, 8.11).
// Ergebnis: ok, duplicate, precheck:size|blocks|version|format, root, seal, revoked, holder, limit.
func AddToken(az *Authorizer, peer []byte, t TokenBundle) string {
	az.mu.Lock()
	defer az.mu.Unlock()
	p := hex.EncodeToString(peer)
	st, r := az.verifyToken(peer, t, az.peers[p])
	if st == nil {
		return r
	}
	az.peers[p] = append(az.peers[p], st)
	az.clearPeerCache(p)
	return "ok"
}

// CheckToken prüft ein Token wie AddToken, ohne es abzulegen (admin.tokens.put mit der
// eigenen Peer-ID).
func CheckToken(az *Authorizer, peer []byte, t TokenBundle) string {
	az.mu.Lock()
	defer az.mu.Unlock()
	if st, r := az.verifyToken(peer, t, nil); st == nil {
		return r
	}
	return "ok"
}

func (az *Authorizer) verifyToken(peer []byte, t TokenBundle, list []*storedToken) (*storedToken, string) {
	if _, err := TokenPrecheck(t.Token, TokenLimits{MaxSize: az.limits.TokenSize, MaxBlocks: az.limits.TokenBlocks}); err != nil {
		for code, e := range map[string]error{"size": ErrTokenSize, "blocks": ErrTokenBlocks, "version": ErrTokenVersion} {
			if errors.Is(err, e) {
				return nil, "precheck:" + code
			}
		}
		return nil, "precheck:format"
	}
	ref := hex.EncodeToString(TokenRef(t.Token))
	if slices.ContainsFunc(list, func(x *storedToken) bool { return x.ref == ref }) {
		return nil, "duplicate"
	}
	if len(list) >= az.limits.TokensPerPeer {
		return nil, "limit"
	}
	tok, err := biscuit.Unmarshal(t.Token)
	if err != nil {
		return nil, "root"
	}
	var root *azRoot
	for _, r := range az.roots {
		if _, err := tok.Authorizer(r.key); err == nil {
			root = r
			break
		}
	}
	if root == nil {
		return nil, "root"
	}
	var ids []string
	for _, id := range tok.RevocationIds() {
		ids = append(ids, hex.EncodeToString(id))
	}
	if slices.ContainsFunc(ids, func(id string) bool { return az.revoked[id] }) {
		return nil, "revoked"
	}
	if az.profile == ProfilePQ {
		key := t.RootPQKey
		if key == nil {
			key = root.pqKey
		}
		rev0, _ := hex.DecodeString(ids[0])
		if RootIDProfile(root.id) != "pq" || t.Seal == nil || key == nil || !VerifySeal(root.id, key, rev0, t.Seal) {
			return nil, "seal"
		}
		if root.pqKey == nil {
			root.pqKey = bytes.Clone(key)
		}
	}
	// Nur Tokens dieses Peers belegen einen Platz und lassen ihn zu (8.10).
	holders, err := TokenHolders(t.Token)
	if err != nil {
		return nil, "precheck:format"
	}
	if !slices.ContainsFunc(holders, func(h []byte) bool { return bytes.Equal(h, peer) }) {
		return nil, "holder"
	}
	syms, err := TokenSymbols(t.Token)
	if err != nil {
		return nil, "precheck:format"
	}
	return &storedToken{ref: ref, root: root, biscuit: tok, revocationIDs: ids, usesArg: slices.Contains(syms, "arg")}, "ok"
}

func (az *Authorizer) clearPeerCache(p string) {
	for k := range az.cache {
		if strings.HasPrefix(k, p+"/") {
			delete(az.cache, k)
		}
	}
}

// RemovePeer entfernt alle Tokens eines Peers (Verbindung zu).
func RemovePeer(az *Authorizer, peer []byte) {
	az.mu.Lock()
	defer az.mu.Unlock()
	p := hex.EncodeToString(peer)
	delete(az.peers, p)
	az.clearPeerCache(p)
}

// Revoke nimmt Widerrufe auf: betroffene Tokens fallen weg, der Cache wird geleert (8.5, 8.8).
// ForgetRevoked vergisst widerrufene IDs, deren Eintrag nach bis gelöscht wurde (8.8): das
// Token ist dann ohnehin abgelaufen, und die Liste wächst nicht für immer.
func ForgetRevoked(az *Authorizer, ids [][]byte) {
	if len(ids) == 0 {
		return
	}
	az.mu.Lock()
	defer az.mu.Unlock()
	for _, id := range ids {
		delete(az.revoked, hex.EncodeToString(id))
	}
	clear(az.cache)
}

func Revoke(az *Authorizer, ids [][]byte) {
	az.mu.Lock()
	defer az.mu.Unlock()
	for _, id := range ids {
		az.revoked[hex.EncodeToString(id)] = true
	}
	for p, list := range az.peers {
		keep := slices.DeleteFunc(list, func(x *storedToken) bool {
			return slices.ContainsFunc(x.revocationIDs, func(id string) bool { return az.revoked[id] })
		})
		if len(keep) == 0 {
			delete(az.peers, p)
		} else {
			az.peers[p] = keep
		}
	}
	clear(az.cache)
}

// PeerTokenCount ist die Zahl der Tokens, die ein Peer vorgelegt hat.
func PeerTokenCount(az *Authorizer, peer []byte) int {
	az.mu.Lock()
	defer az.mu.Unlock()
	return len(az.peers[hex.EncodeToString(peer)])
}

// CallFacts beschreibt einen Aufruf (8.3).
type CallFacts struct {
	Peer   []byte
	Method string
	Kind   int
	Args   []any
	Now    time.Time
}

// Decision: erlaubt, und ob die Entscheidung aus dem Cache kam.
type Decision struct {
	Allow  bool
	Cached bool
}

var argBad = regexp.MustCompile("[\"\\\\\x00-\x1f\x7f]")

// ArgLiteral ist das Datalog-Literal für ein Argument; false, wenn es kein arg-Fact wird.
func ArgLiteral(v any) (string, bool) {
	switch x := v.(type) {
	case bool:
		return fmt.Sprint(x), true
	case uint64:
		if x <= math.MaxInt64 {
			return fmt.Sprint(x), true
		}
	case int64:
		if x > math.MinInt64 {
			return fmt.Sprint(x), true
		}
	case []byte:
		return "hex:" + hex.EncodeToString(x), true
	case string:
		if len(x) <= MaxArgString && !argBad.MatchString(x) {
			return `"` + x + `"`, true
		}
	}
	return "", false
}

// CallFactsText sind die Facts eines Aufrufs als Datalog-Text (8.3); false, wenn der
// Methodenname nicht erlaubt ist.
func CallFactsText(az *Authorizer, c CallFacts) (string, bool) {
	if c.Method == "" || !namePattern.MatchString(c.Method) {
		return "", false
	}
	lines := []string{
		fmt.Sprintf("peer(hex:%x);", c.Peer),
		fmt.Sprintf("node(hex:%x);", az.node),
		fmt.Sprintf("method(\"%s\");", c.Method),
		fmt.Sprintf("kind(%d);", c.Kind),
		fmt.Sprintf("time(%s);", c.Now.UTC().Truncate(time.Second).Format(time.RFC3339)),
	}
	for i, v := range c.Args {
		if i >= MaxArgFacts {
			break
		}
		if lit, ok := ArgLiteral(v); ok {
			lines = append(lines, fmt.Sprintf("arg(%d, %s);", i, lit))
		}
	}
	return strings.Join(lines, "\n"), true
}

// callFactsMax: Facts eines Aufrufs höchstens (peer, node, method, kind, time, arg).
const callFactsMax = 5 + MaxArgFacts

// run gibt allow, deny oder limit zurück. limit (eine Laufgrenze erreicht) wird nie
// gespeichert: ob Facts, Iterationen oder Zeit zuerst greifen, hängt von Bibliothek und Last ab.
// Endet die Auswertung wegen der Zeit, wird sie einmal wiederholt (9.2: Wanduhr-Zeit unter Last).
func (az *Authorizer) run(t *storedToken, facts biscuit.ParsedBlock, local biscuit.ParsedAuthorizer) string {
	o := az.runOnce(t, facts, local)
	if o != "time" {
		return o
	}
	if o = az.runOnce(t, facts, local); o == "time" {
		return "limit"
	}
	return o
}

func (az *Authorizer) runOnce(t *storedToken, facts biscuit.ParsedBlock, local biscuit.ParsedAuthorizer) string {
	// MaxFacts zählt alle Facts der Welt; die Grenze gilt aber für die aus dem Token (9.2).
	a, err := t.biscuit.Authorizer(t.root.key, biscuit.WithWorldOptions(
		datalog.WithMaxFacts(az.limits.Facts+az.localFacts+callFactsMax),
		datalog.WithMaxIterations(az.limits.Iterations),
		datalog.WithMaxDuration(time.Duration(az.limits.TimeMs)*time.Millisecond)))
	if err != nil {
		return "deny"
	}
	a.AddBlock(facts)
	a.AddAuthorizer(local)
	switch err := a.Authorize(); {
	case err == nil:
		return "allow"
	case errors.Is(err, datalog.ErrWorldRunLimitTimeout):
		return "time"
	case errors.Is(err, datalog.ErrWorldRunLimitMaxFacts), errors.Is(err, datalog.ErrWorldRunLimitMaxIterations):
		return "limit"
	default:
		return "deny"
	}
}

// Authorize entscheidet einen Aufruf (8.5). Ohne Token ist nichts erlaubt.
func Authorize(az *Authorizer, c CallFacts) Decision {
	az.mu.Lock()
	defer az.mu.Unlock()
	p := hex.EncodeToString(c.Peer)
	key := p + "/" + c.Method
	if e, ok := az.cache[key]; ok && c.Now.Before(e.until) {
		return Decision{Allow: e.allow, Cached: true}
	}
	list := az.peers[p]
	allow, limited := false, false
	local, takeover := az.local, IsTakeoverMethod(c.Method)
	if takeover {
		local = az.strict
	}
	if text, ok := CallFactsText(az, c); ok && (!takeover || az.adminRemote) {
		if facts, err := parser.FromStringBlock(text); err == nil {
			for _, t := range list {
				o := az.run(t, facts, local)
				if o == "allow" {
					allow = true
					break
				}
				limited = limited || o == "limit"
			}
		}
	}
	// Nicht speichern: Tokens mit arg (8.5) und Ablehnungen wegen einer Laufgrenze.
	if !slices.ContainsFunc(list, func(t *storedToken) bool { return t.usesArg }) && (allow || !limited) {
		if len(az.cache) >= MaxDecisionCache {
			clear(az.cache)
		}
		az.cache[key] = decisionEntry{allow, c.Now.Add(DecisionCache)}
	}
	return Decision{Allow: allow}
}
