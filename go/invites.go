package alligator

// Invitations at the inviting node A (PLANUNG 68, step 4c.3): the invitation root in
// invites/root.seed (EL2), records in invites/<id> (EL5), tokens of the invitation root
// (EL13), revocations signed by a root (EL18) and admin.invites.ls/create/remove/root
// (EL21). Same formats as js/src/invites.ts and rust/src/invites.rs (vectors/invite.json).

import (
	"bytes"
	"context"
	"crypto/ed25519"
	"crypto/mldsa"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"sort"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/eclipse-biscuit/biscuit-go/v2"
	"github.com/eclipse-biscuit/biscuit-go/v2/parser"
)

const (
	// InviteDir is the folder of the invitation root and the records next to node.json.
	InviteDir = "invites"
	// InviteRootFile is the seed of the invitation root in InviteDir (EL2).
	InviteRootFile = "root.seed"
	// MaxInviteGroups: groups of one invitation (EL5).
	MaxInviteGroups = 4
	// MaxInviteUses: redemptions of one invitation (EL5).
	MaxInviteUses = 100
	// MaxInviteLabel: bytes of the local note (EL19).
	MaxInviteLabel = 64
	// Defaults and ranges of an invitation and its tokens in seconds (EL5).
	DefaultInviteExpiresS = 86_400
	MinInviteExpiresS     = 60
	MaxInviteExpiresS     = 30 * 86_400
	DefaultInviteValidS   = 90 * 86_400
	MinInviteValidS       = 3_600
	MaxInviteValidS       = 90 * 86_400
)

// RootKey is a root with its private keys, as the node holds its invitation root (EL2):
// Ed25519 from the seed and in profile pq ML-DSA-65 from ξ = HKDF(seed, "alligator/2 mldsa").
type RootKey struct {
	Seed  []byte
	ID    []byte
	PQKey []byte // nil in profile classic
	sk    *mldsa.PrivateKey
}

// NewRootKey derives a root from a seed of 32 bytes (8.1, 8.11).
func NewRootKey(seed []byte, profile Profile) (*RootKey, error) {
	id, pqKey, err := OwnRootID(seed, profile)
	if err != nil {
		return nil, err
	}
	r := &RootKey{Seed: bytes.Clone(seed), ID: id, PQKey: pqKey}
	if profile == ProfilePQ {
		xi := NoiseHKDF(seed, []byte("alligator/2 mldsa"), 1)[0]
		if r.sk, err = mldsa.NewPrivateKey(mldsa.MLDSA65(), xi); err != nil {
			return nil, err
		}
	}
	return r, nil
}

// LoadInviteRoot reads invites/root.seed in dir (the folder of node.json) or creates it
// once with a random seed (64 hex characters, 0600, never overwritten; EL2).
func LoadInviteRoot(dir string, profile Profile) (*RootKey, error) {
	path := filepath.Join(dir, InviteDir, InviteRootFile)
	text, err := os.ReadFile(path)
	if errors.Is(err, os.ErrNotExist) {
		seed := make([]byte, 32)
		if _, err := rand.Read(seed); err != nil {
			return nil, err
		}
		if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
			return nil, err
		}
		f, err := os.OpenFile(path, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
		if err != nil {
			return nil, err
		}
		_, werr := f.WriteString(hex.EncodeToString(seed) + "\n")
		if cerr := f.Close(); werr != nil || cerr != nil {
			return nil, errors.Join(werr, cerr)
		}
		return NewRootKey(seed, profile)
	}
	if err != nil {
		return nil, err
	}
	seed, ok := ParseSeedFile(text)
	if !ok {
		return nil, fmt.Errorf("%s must contain exactly 64 hex characters", path)
	}
	return NewRootKey(seed, profile)
}

// SealToken signs the seal of a token (8.11): ML-DSA-65 over root-id ‖ revocation-id-0
// with ctx "alligator/2 seal", hedged.
func SealToken(r *RootKey, revocationID0 []byte) ([]byte, error) {
	if r.sk == nil {
		return nil, errors.New("seals exist only in profile pq")
	}
	msg := append(bytes.Clone(r.ID), revocationID0...)
	return r.sk.Sign(rand.Reader, msg, &mldsa.Options{Context: sealContext})
}

// IssueTokenCode issues a token with the authority block code (8.3), checks it with the
// precheck (8.2) and seals it in profile pq (8.11).
func IssueTokenCode(r *RootKey, code string) (TokenBundle, error) {
	b := biscuit.NewBuilder(ed25519.NewKeyFromSeed(r.Seed))
	blk, err := parser.FromStringBlock(code)
	if err != nil {
		return TokenBundle{}, err
	}
	if err := b.AddBlock(blk); err != nil {
		return TokenBundle{}, err
	}
	tok, err := b.Build()
	if err != nil {
		return TokenBundle{}, err
	}
	data, err := tok.Serialize()
	if err != nil {
		return TokenBundle{}, err
	}
	if _, err := TokenPrecheck(data, DefaultTokenLimits); err != nil {
		return TokenBundle{}, err
	}
	if r.sk == nil {
		return TokenBundle{Token: data}, nil
	}
	seal, err := SealToken(r, tok.RevocationIds()[0])
	if err != nil {
		return TokenBundle{}, err
	}
	return TokenBundle{Token: data, Seal: seal, RootPQKey: bytes.Clone(r.PQKey)}, nil
}

// InviteGrant is the content of a token of the invitation root (EL13).
type InviteGrant struct {
	Holder []byte
	Groups []string
	// Node: peer ID of A for check if node(…); nil = anywhere (EL13).
	Node   []byte
	ValidS uint64
}

// InviteTokenCode is the authority block of an invitation token (EL13): holder, one
// group fact per group, the expiry and (without anywhere) the node check, in this order.
func InviteTokenCode(g InviteGrant, now time.Time) (string, error) {
	if _, err := ParsePeerID(g.Holder); err != nil {
		return "", err
	}
	if len(g.Groups) == 0 || g.ValidS == 0 || g.ValidS > MaxInviteValidS {
		return "", errors.New("invite token needs groups and a validity of at most 90 days")
	}
	lines := []string{fmt.Sprintf("holder(hex:%x);", g.Holder)}
	for _, x := range g.Groups {
		if x == "" || !namePattern.MatchString(x) {
			return "", fmt.Errorf("name not allowed: %q", x)
		}
		lines = append(lines, `group("`+x+`");`)
	}
	until := time.Unix(now.Unix()+int64(g.ValidS), 0).UTC()
	lines = append(lines, "check if time($t), $t < "+until.Format(time.RFC3339)+";")
	if g.Node != nil {
		if _, err := ParsePeerID(g.Node); err != nil {
			return "", err
		}
		lines = append(lines, fmt.Sprintf("check if node(hex:%x);", g.Node))
	}
	return strings.Join(lines, "\n"), nil
}

// IssueInviteToken issues a token of the invitation root (EL13).
func IssueInviteToken(r *RootKey, g InviteGrant, now time.Time) (TokenBundle, error) {
	code, err := InviteTokenCode(g, now)
	if err != nil {
		return TokenBundle{}, err
	}
	return IssueTokenCode(r, code)
}

// SignRevocation signs a revocation with a root (8.8): profile classic as COSE_Sign1 with
// Ed25519, profile pq as COSE_Sign with Ed25519 and then ML-DSA-65 without context, hedged;
// external_aad "alligator/2 revoke". until 0: the token has no expiry.
func SignRevocation(r *RootKey, seq uint64, revocationID []byte, until uint64) ([]byte, error) {
	if len(revocationID) != 64 {
		return nil, errors.New("revocation ID must be 64 bytes long")
	}
	if seq > maxInviteInt || until > maxInviteInt {
		return nil, errors.New("seq and until must be at most 2^53 - 1")
	}
	payload, err := EncodeValue([]any{r.ID, seq, revocationID, until})
	if err != nil {
		return nil, err
	}
	key := ed25519.NewKeyFromSeed(r.Seed)
	if r.sk == nil {
		tbs, err := EncodeValue([]any{"Signature1", hdrEdDSA, revokeAAD, payload})
		if err != nil {
			return nil, err
		}
		return EncodeValue([]any{hdrEdDSA, map[any]any{}, payload, ed25519.Sign(key, tbs)})
	}
	tbs := func(prot []byte) ([]byte, error) {
		return EncodeValue([]any{"Signature", []byte{}, prot, revokeAAD, payload})
	}
	tbsEd, err := tbs(hdrEdDSA)
	if err != nil {
		return nil, err
	}
	tbsPq, err := tbs(hdrMLDSA)
	if err != nil {
		return nil, err
	}
	sigPq, err := r.sk.Sign(rand.Reader, tbsPq, &mldsa.Options{})
	if err != nil {
		return nil, err
	}
	return EncodeValue([]any{[]byte{}, map[any]any{}, payload, []any{
		[]any{hdrEdDSA, map[any]any{}, ed25519.Sign(key, tbsEd)},
		[]any{hdrMLDSA, map[any]any{}, sigPq},
	}})
}

// ---------------------------------------------------------------------------
// Records (EL5, EL18)

// InviteRedemption is one redemption of an invitation (filled from step 4c.4): peer ID of
// B, time and expiry of its tokens in seconds, comparison number (EL14) and the tokens
// issued for it ([token, ? seal] as in tokens/).
type InviteRedemption struct {
	Peer   []byte
	Time   uint64
	SAS    uint64
	Until  uint64
	Tokens []TokenBundle
}

// InviteRecord is the record of an invitation in invites/<id> (PLANUNG IA2). Never the code,
// only its hash (EL5).
type InviteRecord struct {
	CodeHash []byte
	Groups   []string
	Uses     uint64 // redemptions left
	Expires  uint64 // Unix time in seconds
	ValidS   uint64
	Flags    uint64
	Anywhere bool
	Created  uint64
	Label    *string
	Net      *string
	Redeemed []InviteRedemption
}

// ID of the record: the first 8 bytes of the code hash as 16 hex characters (EL5).
func (r InviteRecord) ID() string { return hex.EncodeToString(r.CodeHash[:8]) }

func textOrNil(s *string) any {
	if s == nil {
		return nil
	}
	return *s
}

// EncodeInviteRecord: CBOR [code-hash, groups, uses, expires, valid-s, flags, anywhere,
// created, label / null, net / null, [* [peer, time, sas, until, [* [token, ? seal]]]]].
func EncodeInviteRecord(r InviteRecord) ([]byte, error) {
	groups := make([]any, len(r.Groups))
	for i, g := range r.Groups {
		groups[i] = g
	}
	red := []any{}
	for _, x := range r.Redeemed {
		toks := []any{}
		for _, t := range x.Tokens {
			e := []any{t.Token}
			if t.Seal != nil {
				e = append(e, t.Seal)
			}
			toks = append(toks, e)
		}
		red = append(red, []any{x.Peer, x.Time, x.SAS, x.Until, toks})
	}
	return EncodeValue([]any{r.CodeHash, groups, r.Uses, r.Expires, r.ValidS, r.Flags, r.Anywhere, r.Created, textOrNil(r.Label), textOrNil(r.Net), red})
}

// ErrInviteRecord reports an invalid record file.
var ErrInviteRecord = errors.New("alligator: invalid invite record")

// DecodeInviteRecord reads a record strictly: deterministic CBOR, types and lengths as in
// EncodeInviteRecord.
func DecodeInviteRecord(b []byte) (InviteRecord, error) {
	v, err := DecodeValue(b)
	if err != nil {
		return InviteRecord{}, ErrInviteRecord
	}
	if again, err := EncodeValue(v); err != nil || !bytes.Equal(again, b) {
		return InviteRecord{}, ErrInviteRecord
	}
	a, ok := v.([]any)
	if !ok || len(a) != 11 {
		return InviteRecord{}, ErrInviteRecord
	}
	r := InviteRecord{}
	var ok1, ok2, ok3, ok4, ok5, ok6, ok7 bool
	r.CodeHash, ok1 = a[0].([]byte)
	groups, ok2 := a[1].([]any)
	r.Uses, ok3 = a[2].(uint64)
	r.Expires, ok4 = a[3].(uint64)
	r.ValidS, ok5 = a[4].(uint64)
	r.Flags, ok6 = a[5].(uint64)
	r.Anywhere, ok7 = a[6].(bool)
	created, ok8 := a[7].(uint64)
	red, ok9 := a[10].([]any)
	if !ok1 || !ok2 || !ok3 || !ok4 || !ok5 || !ok6 || !ok7 || !ok8 || !ok9 || len(r.CodeHash) != 32 || len(groups) == 0 || len(groups) > MaxInviteGroups {
		return InviteRecord{}, ErrInviteRecord
	}
	r.Created = created
	for _, g := range groups {
		s, ok := g.(string)
		if !ok || s == "" || !namePattern.MatchString(s) {
			return InviteRecord{}, ErrInviteRecord
		}
		r.Groups = append(r.Groups, s)
	}
	opt := func(x any) (*string, bool) {
		if x == nil {
			return nil, true
		}
		s, ok := x.(string)
		return &s, ok
	}
	if r.Label, ok = opt(a[8]); !ok {
		return InviteRecord{}, ErrInviteRecord
	}
	if r.Net, ok = opt(a[9]); !ok {
		return InviteRecord{}, ErrInviteRecord
	}
	for _, x := range red {
		e, ok := x.([]any)
		if !ok || len(e) != 5 {
			return InviteRecord{}, ErrInviteRecord
		}
		peer, ok1 := e[0].([]byte)
		tm, ok2 := e[1].(uint64)
		sas, ok3 := e[2].(uint64)
		until, ok4 := e[3].(uint64)
		toks, ok5 := e[4].([]any)
		if !ok1 || !ok2 || !ok3 || !ok4 || !ok5 {
			return InviteRecord{}, ErrInviteRecord
		}
		if _, err := ParsePeerID(peer); err != nil {
			return InviteRecord{}, ErrInviteRecord
		}
		rd := InviteRedemption{Peer: peer, Time: tm, SAS: sas, Until: until}
		for _, t := range toks {
			te, ok := t.([]any)
			if !ok || len(te) < 1 || len(te) > 2 {
				return InviteRecord{}, ErrInviteRecord
			}
			tb := TokenBundle{}
			if tb.Token, ok = te[0].([]byte); !ok {
				return InviteRecord{}, ErrInviteRecord
			}
			if len(te) == 2 {
				if tb.Seal, ok = te[1].([]byte); !ok {
					return InviteRecord{}, ErrInviteRecord
				}
			}
			rd.Tokens = append(rd.Tokens, tb)
		}
		r.Redeemed = append(r.Redeemed, rd)
	}
	return r, nil
}

var inviteIDPattern = regexp.MustCompile(`^[0-9a-f]{16}$`)

// SaveInviteRecord writes invites/<id> via a temporary file and renaming (11.4).
func SaveInviteRecord(dir string, r InviteRecord) error {
	b, err := EncodeInviteRecord(r)
	if err != nil {
		return err
	}
	if err := os.MkdirAll(filepath.Join(dir, InviteDir), 0o700); err != nil {
		return err
	}
	return writeAtomic(filepath.Join(dir, InviteDir, r.ID()), b)
}

// LoadInviteRecords reads all records in invites/ (sorted by ID). Files with another name
// are no records (root.seed, devices); an unreadable or invalid record, or one whose name
// does not match its code hash, is skipped.
func LoadInviteRecords(dir string) []InviteRecord {
	entries, _ := os.ReadDir(filepath.Join(dir, InviteDir))
	var out []InviteRecord
	for _, e := range entries {
		if e.IsDir() || !inviteIDPattern.MatchString(e.Name()) {
			continue
		}
		b, err := os.ReadFile(filepath.Join(dir, InviteDir, e.Name()))
		if err != nil {
			continue
		}
		if r, err := DecodeInviteRecord(b); err == nil && r.ID() == e.Name() {
			out = append(out, r)
		}
	}
	sort.Slice(out, func(i, j int) bool { return out[i].ID() < out[j].ID() })
	return out
}

// InviteRecordDone: the invitation can no longer be redeemed (expired or used up) and
// none of its tokens is valid any more; then the record is deleted (EL19).
func InviteRecordDone(r InviteRecord, now time.Time) bool {
	t := uint64(now.Unix())
	if r.Expires > t && r.Uses > 0 {
		return false
	}
	return !slices.ContainsFunc(r.Redeemed, func(x InviteRedemption) bool { return x.Until > t })
}

// ---------------------------------------------------------------------------
// Creating (EL5–EL7)

// InviteCreate are the inputs of admin.invites.create (EL5); zero means default.
type InviteCreate struct {
	Groups                                 []string
	Uses, ExpiresS, ValidS                 uint64
	Confirm, Mutual, Device, Net, Anywhere bool
	// ConfirmSet: Confirm was given (otherwise invite.confirm applies).
	ConfirmSet bool
	Label      string
}

// CreateInvite checks the inputs, draws the code, writes the record and returns it with
// the invite text (at most 300 characters from candidates, EL7). The code exists only in
// the text. rnd nil = crypto/rand.
func CreateInvite(dir string, cfg *InviteConfig, peerID PeerID, appKey string, candidates [][]byte, c InviteCreate, now time.Time, rnd io.Reader) (InviteRecord, string, error) {
	if cfg == nil {
		return InviteRecord{}, "", badRequest("invitations are off (no invite in node.json)")
	}
	if len(c.Groups) == 0 || len(c.Groups) > MaxInviteGroups {
		return InviteRecord{}, "", badRequest("args[0].groups: 1 to %d groups", MaxInviteGroups)
	}
	for i, g := range c.Groups {
		if slices.Index(c.Groups, g) < i {
			return InviteRecord{}, "", badRequest("args[0].groups[%d]: duplicate", i)
		}
		if !slices.Contains(cfg.Groups, g) {
			return InviteRecord{}, "", badRequest("args[0].groups[%d]: scope", i)
		}
	}
	def := func(v, d, lo, hi uint64, name string) (uint64, error) {
		if v == 0 {
			v = d
		}
		if v < lo || v > hi {
			return 0, badRequest("args[0].%s: %d to %d", name, lo, hi)
		}
		return v, nil
	}
	uses, err := def(c.Uses, 1, 1, MaxInviteUses, "uses")
	if err != nil {
		return InviteRecord{}, "", err
	}
	expiresS, err := def(c.ExpiresS, DefaultInviteExpiresS, MinInviteExpiresS, MaxInviteExpiresS, "expiresS")
	if err != nil {
		return InviteRecord{}, "", err
	}
	validS, err := def(c.ValidS, DefaultInviteValidS, MinInviteValidS, MaxInviteValidS, "validS")
	if err != nil {
		return InviteRecord{}, "", err
	}
	if len(c.Label) > MaxInviteLabel || !utf8.ValidString(c.Label) {
		return InviteRecord{}, "", badRequest("args[0].label: at most %d bytes", MaxInviteLabel)
	}
	confirm := cfg.Confirm
	if c.ConfirmSet {
		confirm = c.Confirm
	}
	var flags uint64
	if confirm {
		flags |= InviteConfirm
	}
	if c.Mutual || c.Device {
		flags |= InviteMutual
	}
	if c.Device {
		flags |= InviteDevice
	}
	if rnd == nil {
		rnd = rand.Reader
	}
	code := make([]byte, InviteCodeLen)
	if _, err := io.ReadFull(rnd, code); err != nil {
		return InviteRecord{}, "", err
	}
	r := InviteRecord{CodeHash: InviteCodeHash(code), Groups: slices.Clone(c.Groups), Uses: uses, Expires: uint64(now.Unix()) + expiresS,
		ValidS: validS, Flags: flags, Anywhere: c.Anywhere, Created: uint64(now.Unix()), Redeemed: nil}
	if c.Label != "" {
		r.Label = &c.Label
	}
	inv := Invite{PeerID: peerID, Code: code, Expires: r.Expires, Flags: flags}
	if c.Net || c.Device {
		inv.Net = appKey
		r.Net = &appKey
	}
	text, _, err := FitInvite(inv, candidates)
	if err != nil {
		return InviteRecord{}, "", badRequest("invite longer than %d characters", MaxInviteChars)
	}
	if err := SaveInviteRecord(dir, r); err != nil {
		return InviteRecord{}, "", err
	}
	return r, text, nil
}

// InviteInfo is an invitation in admin.invites.ls (EL18), never with the code.
func InviteInfo(r InviteRecord) map[string]any {
	groups := make([]any, len(r.Groups))
	for i, g := range r.Groups {
		groups[i] = g
	}
	red := []any{}
	for _, x := range r.Redeemed {
		red = append(red, map[string]any{"peer": x.Peer, "time": x.Time, "until": x.Until, "sas": InviteSASText(uint32(x.SAS))})
	}
	return map[string]any{"id": r.ID(), "groups": groups, "uses": r.Uses, "expires": r.Expires, "valid-s": r.ValidS, "flags": r.Flags,
		"anywhere": r.Anywhere, "label": textOrNil(r.Label), "created": r.Created, "redeemed": red}
}

// InviteCandidates are the addresses for a new invitation in this order (EL7): with
// reachability private or unknown first the relays with a held reservation, then the
// addresses of the own record.
func (s *AdminState) InviteCandidates() [][]byte {
	s.mu.Lock()
	defer s.mu.Unlock()
	var out [][]byte
	if s.reach != ReachPublic {
		for _, r := range s.relays {
			if b, err := ParseMultiaddr(r.address); err == nil && r.reserved {
				out = append(out, b)
			}
		}
	}
	return append(out, s.addrs...)
}

// ---------------------------------------------------------------------------
// Admin API (EL21)

// AdminInviteMethodIDs are the IDs of admin.invites.* (EL21).
type AdminInviteMethodIDs struct{ Ls, Create, Remove, Root uint64 }

// AdminInviteIDs: the IDs from PLANUNG EL21.
var AdminInviteIDs = AdminInviteMethodIDs{Ls: 67, Create: 68, Remove: 69, Root: 74}

func inviteCreateArg(m map[any]any) (InviteCreate, error) {
	c := InviteCreate{}
	for k, v := range m {
		ks, _ := k.(string)
		u := func() (uint64, error) {
			if x, ok := v.(uint64); ok && x > 0 {
				return x, nil
			}
			return 0, badRequest("args[0].%s: positive uint", ks)
		}
		b := func() (bool, error) {
			if x, ok := v.(bool); ok {
				return x, nil
			}
			return false, badRequest("args[0].%s: bool", ks)
		}
		var err error
		switch ks {
		case "groups":
			list, ok := v.([]any)
			if !ok {
				return c, badRequest("args[0].groups: list")
			}
			for i, g := range list {
				s, ok := g.(string)
				if !ok || s == "" || !namePattern.MatchString(s) {
					return c, badRequest("args[0].groups[%d]: not a valid group name", i)
				}
				c.Groups = append(c.Groups, s)
			}
		case "uses":
			c.Uses, err = u()
		case "expiresS":
			c.ExpiresS, err = u()
		case "validS":
			c.ValidS, err = u()
		case "confirm":
			c.Confirm, err = b()
			c.ConfirmSet = true
		case "mutual":
			c.Mutual, err = b()
		case "device":
			c.Device, err = b()
		case "net":
			c.Net, err = b()
		case "anywhere":
			c.Anywhere, err = b()
		case "label":
			s, ok := v.(string)
			if !ok {
				return c, badRequest("args[0].label: string")
			}
			c.Label = s
		default:
			return c, badRequest("args[0].%v: unknown", k)
		}
		if err != nil {
			return c, err
		}
	}
	return c, nil
}

// AdminInviteMethods are admin.invites.ls, .create, .remove and .root of a node from node.json.
func AdminInviteMethods(n *NodeSetup, s *AdminState, ids AdminInviteMethodIDs) []ServiceMethod {
	dir := filepath.Dir(n.Path)
	call := func(name string, id uint64, argc int, usage string, f func(args []any) (any, error)) ServiceMethod {
		return ServiceMethod{Name: name, ID: id, Describe: AdminDescribe[name], Handler: func(_ context.Context, r Request) (any, error) {
			if len(r.Args) != argc {
				return nil, badRequest("%s", usage)
			}
			n.mu.Lock()
			defer n.mu.Unlock()
			return f(r.Args)
		}}
	}
	return []ServiceMethod{
		call("admin.invites.ls", ids.Ls, 0, "[]", func([]any) (any, error) {
			now := time.Now()
			out := []any{}
			for _, r := range LoadInviteRecords(dir) {
				if InviteRecordDone(r, now) {
					os.Remove(filepath.Join(dir, InviteDir, r.ID()))
					continue
				}
				out = append(out, InviteInfo(r))
			}
			return out, nil
		}),
		call("admin.invites.create", ids.Create, 1, "[{groups, ? uses, ? expiresS, ? validS, …}]", func(a []any) (any, error) {
			m, ok := a[0].(map[any]any)
			if !ok {
				return nil, badRequest("argument must be a map")
			}
			c, err := inviteCreateArg(m)
			if err != nil {
				return nil, err
			}
			r, text, err := CreateInvite(dir, n.Invite, n.Identity.PeerID, n.Handshake.AppKey, s.InviteCandidates(), c, time.Now(), nil)
			if err != nil {
				return nil, err
			}
			return map[string]any{"id": r.ID(), "text": text, "expires": r.Expires}, nil
		}),
		call("admin.invites.remove", ids.Remove, 1, "[id]", func(a []any) (any, error) {
			id, ok := a[0].(string)
			if !ok || !inviteIDPattern.MatchString(id) {
				return nil, badRequest("id must be 16 lowercase hex characters")
			}
			path := filepath.Join(dir, InviteDir, id)
			b, err := os.ReadFile(path)
			if err != nil {
				return nil, NewCallError(CodeNotFound, "unknown invitation")
			}
			if r, err := DecodeInviteRecord(b); err == nil {
				now := uint64(time.Now().Unix())
				if slices.ContainsFunc(r.Redeemed, func(x InviteRedemption) bool { return x.Until > now }) {
					return nil, badRequest("redeemed: revoke it instead")
				}
			}
			return nil, os.Remove(path)
		}),
		call("admin.invites.root", ids.Root, 0, "[]", func([]any) (any, error) {
			if n.InviteRoot == nil {
				return nil, badRequest("invitations are off (no invite in node.json)")
			}
			out := []any{n.InviteRoot.ID}
			if n.InviteRoot.PQKey != nil {
				out = append(out, n.InviteRoot.PQKey)
			}
			return out, nil
		}),
	}
}
