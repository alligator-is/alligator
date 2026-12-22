package alligator

// Authorizer (SPEC 8.3–8.5, 8.11, 9.2; PLANUNG 3.3): checks tokens when presented and every
// call against the policies from 8.5. Same behaviour as js/src/authorizer.ts and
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

// Policies from SPEC 8.5 (normative).
const Policies = `allow if peer($p), holder($p), method($m), right($m);
allow if peer($p), holder($p), method($m), right_prefix($x), $m.starts_with($x);
allow if peer($p), holder($p), method($m), group($g), group_right($g, $m);
allow if peer($p), holder($p), method($m), group($g), group_prefix($g, $x), $m.starts_with($x);
deny if true;`

// ScopedPolicies apply to tokens of a root with a scope (PLANUNG 68, EL3): only the two
// group policies, each with allowed_group($g); the authorizer adds one fact per group of the
// scope. right and right_prefix grant nothing, methods beginning with admin. never (checked
// before the evaluation).
const ScopedPolicies = `allow if peer($p), holder($p), method($m), group($g), allowed_group($g), group_right($g, $m);
allow if peer($p), holder($p), method($m), group($g), allowed_group($g), group_prefix($g, $x), $m.starts_with($x);
deny if true;`

// StrictPolicies: takeover protection (11.1). For admin.roots.* and admin.config.set, over
// the network only a token that names the method individually with right("…") suffices.
const StrictPolicies = `allow if peer($p), holder($p), method($m), right($m);
deny if true;`

// IsTakeoverMethod: methods under takeover protection (11.1).
func IsTakeoverMethod(method string) bool {
	return strings.HasPrefix(method, "admin.roots.") || method == "admin.config.set"
}

const (
	// DecisionCache: a decision is valid this long (SPEC 8.5).
	DecisionCache = 60 * time.Second
	// MaxDecisionCache: above this the cache is cleared.
	MaxDecisionCache = 10_000
	// MaxArgFacts: at most this many arguments become arg facts.
	MaxArgFacts = 16
	// MaxArgString: longest string that is taken over as an arg fact (bytes UTF-8).
	MaxArgString = 1024
	sealContext  = "alligator/2 seal"
	sealSize     = 3309
	mldsaPubSize = 1952
)

// AuthorizerLimits are the limits of evaluation and for tokens (SPEC 9.2).
type AuthorizerLimits struct {
	Facts, Iterations, TimeMs, TokenSize, TokenBlocks, TokensPerPeer int
}

// DefaultAuthorizerLimits are the recommendations from SPEC 9.2.
var DefaultAuthorizerLimits = AuthorizerLimits{Facts: 1000, Iterations: 100, TimeMs: 5, TokenSize: 4096, TokenBlocks: 8, TokensPerPeer: 8}

// TokenBundle is a presented token with seal and ML-DSA key of the root (8.11).
type TokenBundle struct {
	Token, Seal, RootPQKey []byte
}

type azRoot struct {
	id    []byte
	key   ed25519.PublicKey
	pqKey []byte
	// groups: scope of the root (EL3); nil = all rights. scoped: local facts,
	// allowed_group facts and ScopedPolicies.
	groups []string
	scoped biscuit.ParsedAuthorizer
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

// Authorizer holds roots, local facts, tokens per peer, revocations and the cache.
type Authorizer struct {
	mu      sync.Mutex
	profile Profile
	node    []byte
	roots   []*azRoot
	local   biscuit.ParsedAuthorizer
	// strict: local facts with StrictPolicies (takeover protection)
	strict biscuit.ParsedAuthorizer
	// adminRemote from node.json: methods under takeover protection over the network (11.1)
	adminRemote bool
	// localFacts do not count against limits.Facts (9.2).
	localFacts int
	// accessCode: access.datalog as Datalog text, for the scoped roots (EL3)
	accessCode string
	limits     AuthorizerLimits
	revoked    map[string]bool
	peers      map[string][]*storedToken
	cache      map[string]decisionEntry
}

// AuthorizerOptions: profile, own peer ID, trusted roots (the own one is
// among them, 8.1), local group rights, limits, known revocations.
type AuthorizerOptions struct {
	Profile Profile
	Node    []byte
	Roots   [][]byte
	// RootGroups: scope of roots that have one, by root ID in hex (EL3).
	RootGroups map[string][]string
	Access     []AccessFact
	Limits     *AuthorizerLimits
	Revoked    [][]byte
	// AdminRemote: admin.roots.* and admin.config.set also over the network (11.1).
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

// NewAuthorizer creates an authorizer; policies and local facts are parsed once.
func NewAuthorizer(o AuthorizerOptions) (*Authorizer, error) {
	local, strict, err := parseLocal(o.Access)
	if err != nil {
		return nil, err
	}
	az := &Authorizer{profile: o.Profile, node: bytes.Clone(o.Node), local: local, strict: strict, adminRemote: o.AdminRemote, localFacts: len(o.Access), accessCode: AccessCode(o.Access), limits: DefaultAuthorizerLimits,
		revoked: map[string]bool{}, peers: map[string][]*storedToken{}, cache: map[string]decisionEntry{}}
	if o.Limits != nil {
		az.limits = *o.Limits
	}
	for _, id := range o.Roots {
		if _, err := ParseRootID(id); err != nil {
			return nil, err
		}
		r := newAzRoot(id, nil)
		if g, ok := o.RootGroups[hex.EncodeToString(id)]; ok {
			if err := az.setScope(r, g); err != nil {
				return nil, err
			}
		}
		az.roots = append(az.roots, r)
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

// setScope gives a root the scope groups (EL3) and parses its policies.
func (az *Authorizer) setScope(r *azRoot, groups []string) error {
	code := az.accessCode + "\n"
	for _, g := range groups {
		if g == "" || !namePattern.MatchString(g) {
			return fmt.Errorf("not a valid group name: %q", g)
		}
		code += "allowed_group(\"" + g + "\");\n"
	}
	scoped, err := parser.FromStringAuthorizer(code + ScopedPolicies)
	if err != nil {
		return err
	}
	r.groups, r.scoped = slices.Clone(groups), scoped
	return nil
}

// RootGroupsOf returns the scope of a root (EL3); nil for a root with all rights or an unknown one.
func RootGroupsOf(az *Authorizer, id []byte) []string {
	az.mu.Lock()
	defer az.mu.Unlock()
	for _, r := range az.roots {
		if bytes.Equal(r.id, id) {
			return slices.Clone(r.groups)
		}
	}
	return nil
}

// RootPQKeyOf returns the ML-DSA-65 key of a root, if known (own root,
// configured or from the first valid token, 8.11).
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

// SetRootPQKey sets the ML-DSA-65 key of a known root (e.g. from
// roots/<root-id>.pq); false if the root is missing or the key does not match the hash.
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

// RootPQKeyMatches checks root-pq-key against the hash in the hybrid root ID (8.11).
func RootPQKeyMatches(id, key []byte) bool {
	if RootIDProfile(id) != "pq" || len(id) != 68 || len(key) != mldsaPubSize {
		return false
	}
	h := blake2s.Sum256(key)
	return bytes.Equal(h[:], id[36:])
}

// AddRoot adds a root (admin.roots.add); false if the ID is invalid or
// does not match the profile. With groups the root gets this scope (EL3), also if it
// is already there; without, a known root keeps its scope and a new one has all rights.
func AddRoot(az *Authorizer, id, pqKey []byte, groups []string) bool {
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
			if groups == nil {
				return true
			}
			clear(az.cache)
			return az.setScope(r, groups) == nil
		}
	}
	r := newAzRoot(id, pqKey)
	if groups != nil && az.setScope(r, groups) != nil {
		return false
	}
	az.roots = append(az.roots, r)
	clear(az.cache)
	return true
}

// RemoveRoot removes a root together with the tokens it signed (admin.roots.remove).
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

// SetAccess replaces the local group rights (admin.groups.*).
func SetAccess(az *Authorizer, facts []AccessFact) error {
	local, strict, err := parseLocal(facts)
	if err != nil {
		return err
	}
	az.mu.Lock()
	defer az.mu.Unlock()
	az.local, az.strict, az.localFacts, az.accessCode = local, strict, len(facts), AccessCode(facts)
	for _, r := range az.roots {
		if r.groups != nil {
			if err := az.setScope(r, r.groups); err != nil {
				return err
			}
		}
	}
	clear(az.cache)
	return nil
}

// OwnRootID derives the own root ID from the node's seed (8.1), in profile pq with
// the ML-DSA-65 key from ξ = HKDF(seed, "alligator/2 mldsa"). Also returns this
// key (nil in classic).
func OwnRootID(seed []byte, profile Profile) (id, pqKey []byte, err error) {
	if len(seed) != 32 {
		return nil, nil, errors.New("seed-length")
	}
	ed := ed25519.NewKeyFromSeed(seed).Public().(ed25519.PublicKey)
	if profile != ProfilePQ {
		return append([]byte{0xed, 0x01}, ed...), nil, nil
	}
	xi := NoiseHKDF(seed, []byte("alligator/2 mldsa"), 1)[0]
	sk, err := mldsa.NewPrivateKey(mldsa.MLDSA65(), xi)
	if err != nil {
		return nil, nil, err
	}
	pqKey = sk.PublicKey().Bytes()
	h := blake2s.Sum256(pqKey)
	return append(append(append([]byte(nil), prefixRootPQ...), ed...), h[:]...), pqKey, nil
}

// AddOwnRoot adds the own key as a root (8.1, PLANUNG K8). Own tokens
// therefore need no RootPQKey in profile pq. Returns the root ID.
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

// VerifySeal checks the PQ seal and the key against the root ID (8.11).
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

// AddToken checks a presented token and stores it for the peer (8.2, 8.7, 8.8, 8.11).
// Result: ok, duplicate, precheck:size|blocks|version|format, root, seal, revoked, holder, limit.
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

// CheckToken checks a token like AddToken without storing it (admin.tokens.put with the
// own peer ID).
func CheckToken(az *Authorizer, peer []byte, t TokenBundle) string {
	az.mu.Lock()
	defer az.mu.Unlock()
	if st, r := az.verifyToken(peer, t, nil); st == nil {
		return r
	}
	return "ok"
}

// CheckForeignToken checks an own token of a root this node does not trust (PLANUNG EL16):
// precheck, Ed25519 signature with the key from rootID, in profile pq the root's ML-DSA key
// from the bundle against the hash in the root ID and the seal, holder = peer. The authorizer
// learns no root.
func CheckForeignToken(az *Authorizer, rootID, peer []byte, t TokenBundle) string {
	if _, err := TokenPrecheck(t.Token, TokenLimits{MaxSize: az.limits.TokenSize, MaxBlocks: az.limits.TokenBlocks}); err != nil {
		for code, e := range map[string]error{"size": ErrTokenSize, "blocks": ErrTokenBlocks, "version": ErrTokenVersion} {
			if errors.Is(err, e) {
				return "precheck:" + code
			}
		}
		return "precheck:format"
	}
	if _, err := ParseRootID(rootID); err != nil || (az.profile == ProfilePQ && RootIDProfile(rootID) != "pq") {
		return "root"
	}
	tok, err := biscuit.Unmarshal(t.Token)
	if err != nil {
		return "root"
	}
	if _, err := tok.Authorizer(newAzRoot(rootID, nil).key); err != nil {
		return "root"
	}
	if az.profile == ProfilePQ {
		ids := tok.RevocationIds()
		if t.Seal == nil || t.RootPQKey == nil || len(ids) == 0 || !VerifySeal(rootID, t.RootPQKey, ids[0], t.Seal) {
			return "seal"
		}
	}
	holders, err := TokenHolders(t.Token)
	if err != nil {
		return "precheck:format"
	}
	if !slices.ContainsFunc(holders, func(h []byte) bool { return bytes.Equal(h, peer) }) {
		return "holder"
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
	// Only tokens of this peer take a slot and admit it (8.10).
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

// RemovePeer removes all tokens of a peer (connection closed).
func RemovePeer(az *Authorizer, peer []byte) {
	az.mu.Lock()
	defer az.mu.Unlock()
	p := hex.EncodeToString(peer)
	delete(az.peers, p)
	az.clearPeerCache(p)
}

// Revoke takes in revocations: affected tokens are dropped, the cache is cleared (8.5, 8.8).
// ForgetRevoked forgets revoked IDs whose entry was deleted after until (8.8): the
// token has expired anyway then, and the list does not grow forever.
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

// PeerTokenRoot is the root of a stored token of the peer by its ref (own devices, EL24).
func PeerTokenRoot(az *Authorizer, peer, ref []byte) ([]byte, bool) {
	az.mu.Lock()
	defer az.mu.Unlock()
	r := hex.EncodeToString(ref)
	for _, x := range az.peers[hex.EncodeToString(peer)] {
		if x.ref == r {
			return bytes.Clone(x.root.id), true
		}
	}
	return nil, false
}

// PeerTokenCount is the number of tokens a peer has presented.
func PeerTokenCount(az *Authorizer, peer []byte) int {
	az.mu.Lock()
	defer az.mu.Unlock()
	return len(az.peers[hex.EncodeToString(peer)])
}

// CallFacts describes a call (8.3).
type CallFacts struct {
	Peer   []byte
	Method string
	Kind   int
	Args   []any
	Now    time.Time
}

// Decision: allowed, and whether the decision came from the cache.
type Decision struct {
	Allow  bool
	Cached bool
}

var argBad = regexp.MustCompile("[\"\\\\\x00-\x1f\x7f]")

// ArgLiteral is the Datalog literal for an argument; false if it does not become an arg fact.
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

// CallFactsText are the facts of a call as Datalog text (8.3); false if the
// method name is not allowed.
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

// callFactsMax: maximum facts of a call (peer, node, method, kind, time, arg).
const callFactsMax = 5 + MaxArgFacts

// run returns allow, deny or limit. limit (a run limit reached) is never
// cached: whether facts, iterations or time take effect first depends on library and load.
// If the evaluation ends because of time, it is repeated once (9.2: wall-clock time under load).
// extra: local facts besides access.datalog (allowed_group, EL3).
func (az *Authorizer) run(t *storedToken, facts biscuit.ParsedBlock, local biscuit.ParsedAuthorizer, extra int) string {
	o := az.runOnce(t, facts, local, extra)
	if o != "time" {
		return o
	}
	if o = az.runOnce(t, facts, local, extra); o == "time" {
		return "limit"
	}
	return o
}

func (az *Authorizer) runOnce(t *storedToken, facts biscuit.ParsedBlock, local biscuit.ParsedAuthorizer, extra int) string {
	// MaxFacts counts all facts of the world; but the limit applies to those from the token (9.2).
	a, err := t.biscuit.Authorizer(t.root.key, biscuit.WithWorldOptions(
		datalog.WithMaxFacts(az.limits.Facts+az.localFacts+extra+callFactsMax),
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

// Authorize decides a call (8.5). Without a token nothing is allowed.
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
				var o string
				switch {
				// A root with a scope never grants admin.* (EL3), so not the takeover methods either.
				case t.root.groups != nil && strings.HasPrefix(c.Method, "admin."):
					continue
				case t.root.groups != nil:
					o = az.run(t, facts, t.root.scoped, len(t.root.groups))
				default:
					o = az.run(t, facts, local, 0)
				}
				if o == "allow" {
					allow = true
					break
				}
				limited = limited || o == "limit"
			}
		}
	}
	// Do not cache: tokens with arg (8.5) and rejections due to a run limit.
	if !slices.ContainsFunc(list, func(t *storedToken) bool { return t.usesArg }) && (allow || !limited) {
		if len(az.cache) >= MaxDecisionCache {
			clear(az.cache)
		}
		az.cache[key] = decisionEntry{allow, c.Now.Add(DecisionCache)}
	}
	return Decision{Allow: allow}
}
