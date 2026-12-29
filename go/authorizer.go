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
	"github.com/eclipse-biscuit/biscuit-go/v2/parser"
	"golang.org/x/crypto/blake2s"
)

// Policies from SPEC 8.5 (normative).
const Policies = `allow if peer($p), holder($p), method($m), right($m);
allow if peer($p), holder($p), method($m), right_prefix($x), $m.starts_with($x);
allow if peer($p), holder($p), method($m), group($g), group_right($g, $m);
allow if peer($p), holder($p), method($m), group($g), group_prefix($g, $x), $m.starts_with($x);
deny if true;`

// StrictPolicies: takeover protection (11.1). For admin.roots.* and admin.config.set, over
// the network only a token that names the method individually with right("…") suffices.
const StrictPolicies = `allow if peer($p), holder($p), method($m), right($m);
deny if true;`

// GroupPolicy (PLANUNG GZ4): a token proves its groups when it belongs to the peer and its
// checks hold with the facts peer, node and time alone; no method, no access.datalog.
const GroupPolicy = "allow if peer($p), holder($p);"

var groupPolicy = func() biscuit.ParsedAuthorizer {
	p, err := parser.FromStringAuthorizer(GroupPolicy)
	if err != nil {
		panic(err)
	}
	return p
}()

// IsTakeoverMethod: methods under takeover protection (11.1).
func IsTakeoverMethod(method string) bool {
	return strings.HasPrefix(method, "admin.roots.") || method == "admin.config.set"
}

const (
	// DecisionCache: a decision is valid this long at most (SPEC 8.5, cacheUntil).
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

// MaxBundleMandates: at most this many mandates come along with a token.
const MaxBundleMandates = 4

// BundleMandate is a mandate as it comes along with a token of the partner (8.13), in profile pq with the
// ML-DSA key of its issuer.
type BundleMandate struct {
	Mandate, IssuerPQKey []byte
}

// TokenBundle is a presented token with seal and ML-DSA key of the root (8.11); one of a partner with its
// mandates (8.13).
type TokenBundle struct {
	Token, Seal, RootPQKey []byte
	Mandates               []BundleMandate
}

type azRoot struct {
	id    []byte
	key   ed25519.PublicKey
	pqKey []byte
	// scope of a restricted root (PLANUNG BR1–BR5, ZB1), nil = unrestricted.
	scope *RootScope
	// issuer of a partner: who has signed its mandate (8.13), nil for a root in roots.
	issuer []byte
}

type storedToken struct {
	ref           string
	root          *azRoot
	biscuit       *biscuit.Biscuit
	revocationIDs []string
	usesArg       bool
	// groups: group facts of the authority block (PLANUNG GZ3); valid only after evaluation.
	groups []string
	// end: Unix second from which on it holds no more, if ends (TokenEndOf).
	end  int64
	ends bool
	// rootEnd: what its root has signed about that, if rootEnds (tokenExpiry); no other block counts for
	// MaxDays (8.12).
	rootEnd  int64
	rootEnds bool
	// mandateFrom: it counts only under a mandate of one of these (tokenMandateFrom); nil = not bound.
	mandateFrom [][]byte
}

// groupEntry: groups of a token that passed evaluation, with its root (PLANUNG GZ5).
type groupEntry struct {
	root   string
	groups []string
}

type groupCacheEntry struct {
	entries []groupEntry
	until   time.Time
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
	// rights: the local facts by group, for roots with a scope (8.12, PLANUNG TK1).
	rights map[string]GroupRights
	// scoped: parsed policies for roots with a scope, by their text (scopedPolicies).
	scoped map[string][]biscuit.Policy
	// localFacts do not count against limits.Facts (9.2).
	localFacts int
	limits     AuthorizerLimits
	// revoked IDs (hex), each with the roots (hex) that have revoked it (PLANUNG DK23).
	revoked map[string]map[string]bool
	// mandates that came along with tokens (8.13).
	mandates []heldMandate
	peers    map[string][]*storedToken
	cache    map[string]decisionEntry
	// groupCache: groups per peer, 60 s like decisions (PLANUNG GZ5).
	groupCache map[string]groupCacheEntry
	// busy: checks per peer that ended because of time or cost much, in a window of BusyWindow (9.2,
	// PLANUNG HL2, TK4).
	busy map[string]busyChecks
	// slow: how many checks ended because of time so far, of all peers.
	slow int
	// version counts the changes of roots, scopes, group rights and revocations: a TokenGrant from
	// before is to be looked at again.
	version uint64
}

// AuthorizerOptions: profile, own peer ID, trusted roots (the own one is
// among them, 8.1), local group rights, limits, known revocations.
type AuthorizerOptions struct {
	Profile Profile
	Node    []byte
	Roots   [][]byte
	Access  []AccessFact
	Limits  *AuthorizerLimits
	Revoked [][]byte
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
	az := &Authorizer{profile: o.Profile, node: bytes.Clone(o.Node), local: local, strict: strict, adminRemote: o.AdminRemote, rights: groupRights(o.Access), scoped: map[string][]biscuit.Policy{}, localFacts: len(o.Access), limits: DefaultAuthorizerLimits,
		revoked: map[string]map[string]bool{}, peers: map[string][]*storedToken{}, cache: map[string]decisionEntry{}, groupCache: map[string]groupCacheEntry{}, busy: map[string]busyChecks{}}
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
		az.noteRevoked(hex.EncodeToString(r), everybody)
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

// RootPQKeyOf returns the ML-DSA-65 key of a root or partner, if known (own root,
// configured or from the first valid token, 8.11).
func RootPQKeyOf(az *Authorizer, id []byte) []byte {
	az.mu.Lock()
	defer az.mu.Unlock()
	return az.rootPQKey(id)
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

// AddRoot adds a root (admin.roots.add); false if the ID is invalid or does not match the
// profile, or the key does not match the ID. A new root has no scope; SetRootScope gives it one
// (PLANUNG BR1). A known root stays as it is.
func AddRoot(az *Authorizer, id, pqKey []byte) bool {
	if _, err := ParseRootID(id); err != nil || pqKey != nil && !RootPQKeyMatches(id, pqKey) {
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
	az.dropRevoked() // those of a partner may count for more now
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
	az.clearCaches()
}

// SetAccess replaces the local group rights (admin.groups.*).
func SetAccess(az *Authorizer, facts []AccessFact) error {
	local, strict, err := parseLocal(facts)
	if err != nil {
		return err
	}
	az.mu.Lock()
	defer az.mu.Unlock()
	az.local, az.strict, az.localFacts, az.rights = local, strict, len(facts), groupRights(facts)
	az.clearCaches()
	return nil
}

// SetRootScope sets the scope of a known root (PLANUNG BR1–BR8); nil = unrestricted. Clears the
// decision and group caches; loaded tokens stay. false if the root is unknown.
func SetRootScope(az *Authorizer, id []byte, scope *RootScope) bool {
	az.mu.Lock()
	defer az.mu.Unlock()
	for _, r := range az.roots {
		if !bytes.Equal(r.id, id) {
			continue
		}
		if scope == nil {
			r.scope = nil
		} else {
			s := RootScope{Prefixes: slices.Clone(scope.Prefixes), Groups: slices.Clone(scope.Groups), MaxDays: scope.MaxDays}
			if _, err := az.scopedPolicies(true, s.Groups); err != nil {
				return false // a group that no policy can name
			}
			r.scope = &s
		}
		az.dropRevoked() // its revocations may count for more now
		return true
	}
	return false
}

// RootScopeOf returns the scope of a root; nil = unrestricted or unknown.
func RootScopeOf(az *Authorizer, id []byte) *RootScope {
	az.mu.Lock()
	defer az.mu.Unlock()
	for _, r := range az.roots {
		if bytes.Equal(r.id, id) && r.scope != nil {
			return &RootScope{Prefixes: slices.Clone(r.scope.Prefixes), Groups: slices.Clone(r.scope.Groups), MaxDays: r.scope.MaxDays}
		}
	}
	return nil
}

// scopedGroups returns the groups of a token that count (PLANUNG BR9): with a restricted root or a
// partner only those in its scope.
func scopedGroups(t *storedToken, root *azRoot) []string {
	if root.scope == nil {
		return t.groups
	}
	var out []string
	for _, g := range t.groups {
		if slices.Contains(root.scope.Groups, g) {
			out = append(out, g)
		}
	}
	return out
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
	if !RootPQKeyMatches(rootID, rootPQKey) || len(seal) != sealSize {
		return false
	}
	pk, err := mldsa.NewPublicKey(mldsa.MLDSA65(), rootPQKey)
	if err != nil {
		return false
	}
	msg := append(bytes.Clone(rootID), revocationID0...)
	return mldsa.Verify(pk, msg, seal, &mldsa.Options{Context: sealContext}) == nil
}

// AddToken checks a presented token and stores it for the peer (8.2, 8.7, 8.8, 8.11), with the mandates
// it brings (8.13). Result: ok, duplicate, precheck:size|blocks|version|format, root, mandate, seal,
// revoked, holder, limit.
func AddToken(az *Authorizer, peer []byte, t TokenBundle) string {
	return addTokenAt(az, peer, t, time.Now())
}

func addTokenAt(az *Authorizer, peer []byte, t TokenBundle, now time.Time) string {
	az.mu.Lock()
	defer az.mu.Unlock()
	p := hex.EncodeToString(peer)
	// One whose mandates are over takes no slot, and it may come again with a new one (8.13).
	list := slices.DeleteFunc(slices.Clone(az.peers[p]), func(x *storedToken) bool {
		return !slices.ContainsFunc(az.entriesFor(x.root.id, now), x.countsUnder)
	})
	st, fresh, r := az.verifyToken(peer, t, list, now)
	if st == nil {
		return r
	}
	// Bound to a mandate, and there is none for it here: no slot (8.13, PLANUNG DK33).
	entries := az.entriesFor(st.root.id, now)
	for _, h := range fresh {
		entries = append(entries, h.root)
	}
	if !slices.ContainsFunc(entries, st.countsUnder) {
		return "mandate"
	}
	if az.takeMandates(fresh, now) {
		az.clearCaches()
	}
	az.peers[p] = append(list, st)
	az.clearPeerCache(p)
	return "ok"
}

// CheckToken checks a token like AddToken without storing it (admin.tokens.put with the
// own peer ID).
func CheckToken(az *Authorizer, peer []byte, t TokenBundle) string {
	az.mu.Lock()
	defer az.mu.Unlock()
	if st, _, r := az.verifyToken(peer, t, nil, time.Now()); st == nil {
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
	tok, root := signedBy(t.Token, []*azRoot{newAzRoot(rootID, nil)})
	if root == nil {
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

// verifyToken gives the token that passed every check, and the mandates that came along and are new.
func (az *Authorizer) verifyToken(peer []byte, t TokenBundle, list []*storedToken, now time.Time) (*storedToken, []heldMandate, string) {
	if _, err := TokenPrecheck(t.Token, TokenLimits{MaxSize: az.limits.TokenSize, MaxBlocks: az.limits.TokenBlocks}); err != nil {
		for code, e := range map[string]error{"size": ErrTokenSize, "blocks": ErrTokenBlocks, "version": ErrTokenVersion} {
			if errors.Is(err, e) {
				return nil, nil, "precheck:" + code
			}
		}
		return nil, nil, "precheck:format"
	}
	ref := hex.EncodeToString(TokenRef(t.Token))
	if slices.ContainsFunc(list, func(x *storedToken) bool { return x.ref == ref }) {
		return nil, nil, "duplicate"
	}
	if len(list) >= az.limits.TokensPerPeer {
		return nil, nil, "limit"
	}
	tok, root := signedBy(t.Token, az.roots)
	var fresh []heldMandate
	if tok != nil && root == nil {
		root, fresh = az.findPartner(tok, t, now)
	}
	if root == nil {
		if t.Mandates != nil {
			return nil, nil, "mandate"
		}
		return nil, nil, "root"
	}
	var ids []string
	for _, id := range tok.RevocationIds() {
		ids = append(ids, hex.EncodeToString(id))
	}
	// The same blocks can be written with other bytes, and so with another ref (8.7, PLANUNG TK6).
	if slices.ContainsFunc(list, func(x *storedToken) bool { return slices.Equal(x.revocationIDs, ids) }) {
		return nil, nil, "duplicate"
	}
	if slices.ContainsFunc(ids, func(id string) bool { return az.isRevoked(id, root.id) }) {
		return nil, nil, "revoked"
	}
	if az.profile == ProfilePQ {
		key := t.RootPQKey
		if key == nil {
			key = az.rootPQKey(root.id)
		}
		rev0, _ := hex.DecodeString(ids[0])
		if RootIDProfile(root.id) != "pq" || t.Seal == nil || key == nil || !VerifySeal(root.id, key, rev0, t.Seal) {
			return nil, nil, "seal"
		}
		if root.pqKey == nil {
			root.pqKey = bytes.Clone(key)
		}
	} else if root.pqKey == nil && RootPQKeyMatches(root.id, t.RootPQKey) {
		// Not needed for the token here, but for what a hybrid root revokes (8.8, PLANUNG DK40).
		root.pqKey = bytes.Clone(t.RootPQKey)
	}
	// Only tokens of this peer take a slot and admit it (8.10).
	holders, err := TokenHolders(t.Token)
	if err != nil {
		return nil, nil, "precheck:format"
	}
	if !slices.ContainsFunc(holders, func(h []byte) bool { return bytes.Equal(h, peer) }) {
		return nil, nil, "holder"
	}
	syms, err := TokenSymbols(t.Token)
	if err != nil {
		return nil, nil, "precheck:format"
	}
	groups, err := TokenGroups(t.Token)
	if err != nil {
		return nil, nil, "precheck:format"
	}
	end, ends := TokenEndOf(t.Token)
	rootEnd, rootEnds := tokenExpiry(t.Token)
	return &storedToken{ref: ref, root: root, biscuit: tok, revocationIDs: ids, usesArg: slices.Contains(syms, "arg"), groups: groups, end: end, ends: ends, rootEnd: rootEnd.Unix(), rootEnds: rootEnds, mandateFrom: tokenMandateFrom(t.Token)}, fresh, "ok"
}

func (az *Authorizer) clearPeerCache(p string) {
	for k := range az.cache {
		if strings.HasPrefix(k, p+"/") {
			delete(az.cache, k)
		}
	}
	delete(az.groupCache, p)
}

func (az *Authorizer) clearCaches() {
	az.version++
	clear(az.cache)
	clear(az.groupCache)
}

// RemovePeer removes all tokens of a peer (connection closed).
func RemovePeer(az *Authorizer, peer []byte) {
	az.mu.Lock()
	defer az.mu.Unlock()
	p := hex.EncodeToString(peer)
	delete(az.peers, p)
	az.clearPeerCache(p)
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
	// Busy: not allowed only because a check ended for lack of time: 429 busy instead of 403
	// (8.5, PLANUNG HL1).
	Busy bool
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
		// Empty bytes are left out: not every Datalog parser reads hex: without digits (PLANUNG TK2).
		if len(x) > 0 {
			return "hex:" + hex.EncodeToString(x), true
		}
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
	if c.Method == "" || !isRightName(c.Method) {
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

// callFactsMax: maximum facts of a call (peer, node, method, kind, time, mandate, arg).
const callFactsMax = 6 + MaxArgFacts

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
	allow, limited, busy := false, false, false
	full := az.isFull(c.Peer)
	allow = counted(az, c.Peer, func() bool {
		return slices.ContainsFunc(list, func(t *storedToken) bool {
			o := az.evaluate(t, c, full)
			limited = limited || o == "limit" || o == "busy"
			busy = busy || o == "busy"
			return o == "allow"
		})
	})
	// Do not cache: tokens with arg (8.5) and rejections due to a run limit.
	if !slices.ContainsFunc(list, func(t *storedToken) bool { return t.usesArg }) && (allow || !limited) {
		if len(az.cache) >= MaxDecisionCache {
			clear(az.cache)
		}
		az.cache[key] = decisionEntry{allow, az.cacheUntil(list, c.Now)}
	}
	return Decision{Allow: allow, Busy: busy && !allow}
}

// PeerGroupsResult: groups a peer proves, and whether they came from the cache (PLANUNG GZ3–GZ5).
type PeerGroupsResult struct {
	Groups []string `json:"groups"`
	Cached bool     `json:"cached"`
}

// PeerGroups returns the groups a peer proves with its tokens (PLANUNG GZ3–GZ6): only group
// facts of the authority block, only from tokens that belong to the peer and whose checks hold
// with peer, node and time. roots narrows down to tokens of these roots (trustGroupsFrom); nil
// = all trusted roots. Cached for 60 s per peer; a token that reaches a run limit gives no
// groups, and then nothing is cached.
func PeerGroups(az *Authorizer, peer []byte, now time.Time, roots [][]byte) PeerGroupsResult {
	az.mu.Lock()
	defer az.mu.Unlock()
	p := hex.EncodeToString(peer)
	var entries []groupEntry
	cached := false
	if e, ok := az.groupCache[p]; ok && now.Before(e.until) {
		entries, cached = e.entries, true
	} else {
		limited := false
		full, facts := az.isFull(peer), az.groupFacts(peer, now)
		limited = counted(az, peer, func() bool {
			limited := false
			for _, t := range az.peers[p] {
				for _, root := range az.rulesFor(t, now) {
					groups := scopedGroups(t, root)
					if len(groups) == 0 {
						continue
					}
					switch az.runGroups(t, root, facts, full) {
					case "allow":
						entries = append(entries, groupEntry{root: hex.EncodeToString(t.root.id), groups: groups})
					case "limit", "busy":
						limited = true
					}
				}
			}
			return limited
		})
		if !limited {
			if len(az.groupCache) >= MaxDecisionCache {
				clear(az.groupCache)
			}
			az.groupCache[p] = groupCacheEntry{entries, az.cacheUntil(az.peers[p], now)}
		}
	}
	out := []string{}
	for _, e := range entries {
		if roots != nil && !slices.ContainsFunc(roots, func(r []byte) bool { return hex.EncodeToString(r) == e.root }) {
			continue
		}
		for _, g := range e.groups {
			if !slices.Contains(out, g) {
				out = append(out, g)
			}
		}
	}
	slices.Sort(out)
	return PeerGroupsResult{Groups: out, Cached: cached}
}

// HeldGroups returns the groups of the own tokens (held/) for admin.status (PLANUNG 4e.6): each
// token must be valid for peer against the roots of this authorizer and pass the group policy
// with node = own node. Only a hint for the operator: whether a caller accepts them depends on
// its roots.
func HeldGroups(az *Authorizer, peer []byte, bundles []TokenBundle, now time.Time) []string {
	az.mu.Lock()
	defer az.mu.Unlock()
	out, facts := []string{}, az.groupFacts(peer, now)
	for _, b := range bundles {
		st, _, r := az.verifyToken(peer, b, nil, now)
		if r != "ok" {
			continue
		}
		for _, root := range az.rulesFor(st, now) {
			groups := scopedGroups(st, root)
			if len(groups) == 0 || counted(az, peer, func() string { return az.runGroups(st, root, facts, az.isFull(peer)) }) != "allow" {
				continue
			}
			for _, g := range groups {
				if !slices.Contains(out, g) {
					out = append(out, g)
				}
			}
		}
	}
	slices.Sort(out)
	return out
}

// ClearGroupCache clears the groups cached per peer (trustGroupsFrom changed, PLANUNG GZ6).
func ClearGroupCache(az *Authorizer) {
	az.mu.Lock()
	clear(az.groupCache)
	az.mu.Unlock()
}
