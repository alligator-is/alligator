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
	"crypto/subtle"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"iter"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"sort"
	"strings"
	"sync"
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
	// AnywhereSet: Anywhere was given (otherwise true as soon as there are own devices, EL23).
	AnywhereSet bool
	Label       string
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
	// a device always, otherwise by default as soon as there are own devices (EL23)
	anywhere := c.Anywhere
	if c.Device {
		anywhere = true
	} else if !c.AnywhereSet {
		anywhere = len(ownDevices(dir, nil)) > 0
	}
	r := InviteRecord{CodeHash: InviteCodeHash(code), Groups: slices.Clone(c.Groups), Uses: uses, Expires: uint64(now.Unix()) + expiresS,
		ValidS: validS, Flags: flags, Anywhere: anywhere, Created: uint64(now.Unix()), Redeemed: nil}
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
type AdminInviteMethodIDs struct {
	Renew, Ls, Create, Remove, Revoke, Pending, Confirm, Accept, Root uint64
	DevicesRevoke, DevicesLost, InviteGone, Lost, Devices             uint64
}

// AdminInviteIDs: the IDs from PLANUNG EL21.
var AdminInviteIDs = AdminInviteMethodIDs{Renew: 66, Ls: 67, Create: 68, Remove: 69, Revoke: 70, Pending: 71, Confirm: 72, Accept: 73, Root: 74,
	DevicesRevoke: 75, DevicesLost: 76, InviteGone: 77, Lost: 78, Devices: 79}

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
			c.AnywhereSet = true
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
// recordArg reads invites/<id> for an admin method: 400 for a bad ID, 404 if missing; valid
// is false for a record that cannot be read.
func recordArg(dir string, v any) (InviteRecord, bool, error) {
	id, ok := v.(string)
	if !ok || !inviteIDPattern.MatchString(id) {
		return InviteRecord{}, false, badRequest("id must be 16 lowercase hex characters")
	}
	b, err := os.ReadFile(filepath.Join(dir, InviteDir, id))
	if err != nil {
		return InviteRecord{}, false, NewCallError(CodeNotFound, "unknown invitation")
	}
	r, err := DecodeInviteRecord(b)
	return r, err == nil, nil
}

func AdminInviteMethods(n *NodeSetup, s *AdminState, ids AdminInviteMethodIDs, dial InviteDial) []ServiceMethod {
	dir := filepath.Dir(n.Path)
	call := func(name string, id uint64, argc int, usage string, f func(args []any) (any, error)) ServiceMethod {
		return ServiceMethod{Name: name, ID: id, Describe: AdminDescribe[name], Handler: func(_ context.Context, r Request) (any, error) {
			if len(r.Args) != argc && (argc >= 0 || len(r.Args) < 1 || len(r.Args) > 2) {
				return nil, badRequest("%s", usage)
			}
			n.mu.Lock()
			defer n.mu.Unlock()
			return f(r.Args)
		}}
	}
	methods := []ServiceMethod{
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
			r, valid, err := recordArg(dir, a[0])
			if err != nil {
				return nil, err
			}
			now := uint64(time.Now().Unix())
			if valid && slices.ContainsFunc(r.Redeemed, func(x InviteRedemption) bool { return x.Until > now }) {
				return nil, badRequest("redeemed: revoke it instead")
			}
			return nil, os.Remove(filepath.Join(dir, InviteDir, a[0].(string)))
		}),
		// argc -1: one or two arguments
		{Name: "admin.invites.revoke", ID: ids.Revoke, Describe: AdminDescribe["admin.invites.revoke"], Handler: func(ctx context.Context, q Request) (any, error) {
			if len(q.Args) < 1 || len(q.Args) > 2 {
				return nil, badRequest("[id, ? peer-id]")
			}
			n.mu.Lock()
			count, err := revokeInvite(n, q.Args)
			n.mu.Unlock()
			if err != nil {
				return nil, err
			}
			// the other own devices revoke them too (EL24)
			SyncInvites(ctx, n, s.Conns())
			return count, nil
		}},
		{Name: "admin.invites.accept", ID: ids.Accept, Describe: AdminDescribe["admin.invites.accept"], Handler: func(ctx context.Context, r Request) (any, error) {
			if len(r.Args) < 1 || len(r.Args) > 2 {
				return nil, badRequest("[invite-text, ? back-groups]")
			}
			text, ok := r.Args[0].(string)
			if !ok {
				return nil, badRequest("invite-text must be tstr")
			}
			var back []string
			if len(r.Args) > 1 {
				list, ok := r.Args[1].([]any)
				back = []string{}
				for _, g := range list {
					x, isText := g.(string)
					if !isText || x == "" || !namePattern.MatchString(x) {
						ok = false
					}
					back = append(back, x)
				}
				if !ok {
					return nil, badRequest("back-groups must be a list of group names")
				}
			}
			if dial == nil {
				return nil, NewCallError(CodeUnreachable, "node cannot dial")
			}
			// without n.mu: dialing reads the own tokens under it
			acc, err := acceptInviteWith(ctx, dial, n, text, back)
			if err != nil {
				return nil, err
			}
			return map[string]any{"peer": []byte(acc.Peer), "root": acc.RootID, "ref": acc.Ref, "sas": InviteSASText(acc.SAS), "back": acc.Back, "device": acc.Device}, nil
		}},
		{Name: "admin.invites.pending", ID: ids.Pending, Kind: KindOutput, Describe: AdminDescribe["admin.invites.pending"], Stream: func(ctx context.Context, r Request, _ iter.Seq2[any, error], out func(any) error) (any, error) {
			if len(r.Args) != 1 {
				return nil, badRequest("[live]")
			}
			live, isBool := r.Args[0].(bool)
			if !isBool {
				return nil, badRequest("live must be bool")
			}
			var now []InvitePending
			f := newFeed()
			if live {
				var stop func()
				now, stop = n.waiting.watch(func(p InvitePending, end int64) { f.push(InvitePendingValue(p, end)) })
				defer stop()
			} else {
				now = n.waiting.list()
			}
			for _, p := range now {
				if err := out(InvitePendingValue(p, 0)); err != nil {
					return nil, err
				}
			}
			if !live {
				return uint64(len(now)), nil
			}
			return follow(ctx, f, out)
		}},
		{Name: "admin.invites.confirm", ID: ids.Confirm, Describe: AdminDescribe["admin.invites.confirm"], Handler: func(_ context.Context, r Request) (any, error) {
			if len(r.Args) != 3 {
				return nil, badRequest("[id, peer-id, ok]")
			}
			id, isText := r.Args[0].(string)
			if !isText || !inviteIDPattern.MatchString(id) {
				return nil, badRequest("id must be 16 lowercase hex characters")
			}
			peer, isBytes := r.Args[1].([]byte)
			if !isBytes {
				return nil, badRequest("peer-id must be bstr")
			}
			ok, isBool := r.Args[2].(bool)
			if !isBool {
				return nil, badRequest("ok must be bool")
			}
			if !ConfirmInvite(n, id, peer, ok) {
				return nil, NewCallError(CodeNotFound, "no waiting redemption")
			}
			return nil, nil
		}},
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
	// node.invite.renew only on nodes with invite (EL17)
	if n.Invite != nil && n.InviteRoot != nil {
		methods = append(methods, inviteRenewMethod(n, ids.Renew, time.Now))
	}
	methods = append(methods, inviteDeviceMethods(n, ids)...)
	return append(methods, adminDeviceMethods(n, s, ids)...)
}

// revokeInvite: admin.invites.revoke [id, ? peer-id] (EL18); the revoked peers are queued
// for the other own devices (EL24). Under n.mu.
func revokeInvite(n *NodeSetup, a []any) (any, error) {
	dir := filepath.Dir(n.Path)
	r, valid, err := recordArg(dir, a[0])
	if err != nil {
		return nil, err
	}
	var peer []byte
	if len(a) > 1 {
		p, ok := a[1].([]byte)
		if !ok {
			return nil, badRequest("peer-id must be bstr")
		}
		if _, err := ParsePeerID(p); err != nil {
			return nil, badRequest("not a valid peer ID")
		}
		peer = p
	}
	if !valid {
		return nil, badRequest("invalid invite record")
	}
	of := func(x InviteRedemption) bool { return peer == nil || bytes.Equal(x.Peer, peer) }
	if peer != nil && !slices.ContainsFunc(r.Redeemed, of) {
		return nil, NewCallError(CodeNotFound, "peer did not redeem this invitation")
	}
	peers := [][]byte{}
	for _, x := range r.Redeemed {
		if of(x) {
			peers = append(peers, x.Peer)
		}
	}
	count, err := revokeRedemptions(n, &r, of)
	if err != nil {
		return nil, err
	}
	if err := storeInviteRecord(dir, r, time.Now()); err != nil {
		return nil, err
	}
	return uint64(count), tellRevoked(n, peers)
}

// ---------------------------------------------------------------------------
// Redeeming at A: $invite (EL9–EL12, step 4c.4)

// Brakes of $invite (EL11, SPEC 9.2): fixed, not in limits.
const (
	InviteFailures   = 5                // failed attempts per IPv4 address, IPv6 /64 or relay peer …
	InviteWindow     = 10 * time.Minute // … within this window, then 429 until it ends
	InviteConcurrent = 4                // redemptions at the same time in the node
	InvitePerMinute  = 60               // attempts per minute in the node
	InviteArgsMax    = 32               // CBOR size of the arguments without back
	InviteArgsBack   = 12_288           // with back (token, seal and root-pq-key in profile pq)
	// InviteRefused is the one text of every refusal (EL10): no oracle.
	InviteRefused = "invite"
	// InviteTooMany is the text of 429 (EL11).
	InviteTooMany = "too many invite attempts"
)

// InviteBack is the counter-token of back (EL15, PLANUNG IC1): root ID of B's invitation
// root and the token.
type InviteBack struct {
	RootID []byte
	Bundle TokenBundle
}

// InviteArgs checks the arguments of $invite (EL10, EL11, IC1): [code: bstr .size 16, ? back:
// [root-id, token-result]]. The same messages in TS, Go and Rust (11.1).
func InviteArgs(args []any) (code []byte, back *InviteBack, err error) {
	if len(args) < 1 || len(args) > 2 {
		return nil, nil, badRequest("[code, ? back]")
	}
	limit := InviteArgsMax
	if len(args) > 1 {
		limit = InviteArgsBack
	}
	if raw, err := EncodeValue(args); err != nil || len(raw) > limit {
		return nil, nil, badRequest("arguments too large")
	}
	code, ok := args[0].([]byte)
	if !ok || len(code) != InviteCodeLen {
		return nil, nil, badRequest("code must be %d bytes", InviteCodeLen)
	}
	if len(args) == 1 {
		return code, nil, nil
	}
	if x, isList := args[1].([]any); isList && len(x) == 2 {
		if root, isBytes := x[0].([]byte); isBytes {
			if bundle, ok := BundleFromValue(x[1]); ok {
				return code, &InviteBack{RootID: root, Bundle: bundle}, nil
			}
		}
	}
	return nil, nil, badRequest("back must be [root-id, token-result]")
}

// ---------------------------------------------------------------------------
// Confirmation (EL14, step 4c.5)

// InviteConfirmWait is how long $invite waits for a human (PLANUNG IC2): it ends before the
// rest of 120 s.
const InviteConfirmWait = 110 * time.Second

// InvitePending is a redemption waiting for confirmation (admin.invites.pending, OnInvite).
type InvitePending struct {
	ID     string
	Peer   PeerID
	Label  *string
	Groups []string
	SAS    uint32
	Since  time.Time
}

// InvitePendingValue is the item of admin.invites.pending; end (ms) only in the live stream,
// when it is decided or over.
func InvitePendingValue(p InvitePending, end int64) map[string]any {
	groups := make([]any, len(p.Groups))
	for i, g := range p.Groups {
		groups[i] = g
	}
	m := map[string]any{"id": p.ID, "peer": []byte(p.Peer), "label": textOrNil(p.Label), "groups": groups, "sas": InviteSASText(p.SAS), "since": uint64(p.Since.UnixMilli())}
	if end > 0 {
		m["end"] = uint64(end)
	}
	return m
}

type inviteWait struct {
	p  InvitePending
	ch chan bool // exactly one decision
}

// inviteWaiting holds the waiting redemptions of a node and who watches them.
type inviteWaiting struct {
	mu       sync.Mutex
	waiting  map[string]*inviteWait
	watchers map[uint64]func(InvitePending, int64)
	next     uint64
}

func newInviteWaiting() *inviteWaiting {
	return &inviteWaiting{waiting: map[string]*inviteWait{}, watchers: map[uint64]func(InvitePending, int64){}}
}

func pendingKey(id string, peer []byte) string { return id + "/" + hex.EncodeToString(peer) }

func (w *inviteWaiting) watch(f func(InvitePending, int64)) (now []InvitePending, stop func()) {
	w.mu.Lock()
	defer w.mu.Unlock()
	id := w.next
	w.next++
	w.watchers[id] = f
	return w.listLocked(), func() {
		w.mu.Lock()
		delete(w.watchers, id)
		w.mu.Unlock()
	}
}

func (w *inviteWaiting) list() []InvitePending {
	w.mu.Lock()
	defer w.mu.Unlock()
	return w.listLocked()
}

func (w *inviteWaiting) listLocked() []InvitePending {
	out := make([]InvitePending, 0, len(w.waiting))
	for _, e := range w.waiting {
		out = append(out, e.p)
	}
	slices.SortFunc(out, func(a, b InvitePending) int { return a.Since.Compare(b.Since) })
	return out
}

func (w *inviteWaiting) notify(p InvitePending, end int64) {
	w.mu.Lock()
	fs := make([]func(InvitePending, int64), 0, len(w.watchers))
	for _, f := range w.watchers {
		fs = append(fs, f)
	}
	w.mu.Unlock()
	for _, f := range fs {
		f(p, end)
	}
}

// decide ends the wait of e, if it still waits.
func (w *inviteWaiting) decide(key string, e *inviteWait, ok bool) bool {
	w.mu.Lock()
	if w.waiting[key] != e {
		w.mu.Unlock()
		return false
	}
	delete(w.waiting, key)
	w.mu.Unlock()
	e.ch <- ok
	w.notify(e.p, time.Now().UnixMilli())
	return true
}

// wait waits for a decision on p, at most d; without one it is a refusal.
func (w *inviteWaiting) wait(ctx context.Context, p InvitePending, d time.Duration) bool {
	key := pendingKey(p.ID, []byte(p.Peer))
	e := &inviteWait{p: p, ch: make(chan bool, 1)}
	w.mu.Lock()
	old := w.waiting[key]
	w.mu.Unlock()
	if old != nil { // a second redemption of the same peer replaces the first
		w.decide(key, old, false)
	}
	w.mu.Lock()
	w.waiting[key] = e
	w.mu.Unlock()
	w.notify(p, 0)
	t := time.NewTimer(d)
	defer t.Stop()
	select {
	case ok := <-e.ch:
		return ok
	case <-t.C:
	case <-ctx.Done():
	}
	w.decide(key, e, false)
	return <-e.ch
}

// ConfirmInvite decides a waiting redemption (admin.invites.confirm, OnInvite); false if none
// waits.
func ConfirmInvite(n *NodeSetup, id string, peer []byte, ok bool) bool {
	key := pendingKey(id, peer)
	n.waiting.mu.Lock()
	e := n.waiting.waiting[key]
	n.waiting.mu.Unlock()
	return e != nil && n.waiting.decide(key, e, ok)
}

// WatchInvites calls f for every redemption that starts waiting (end 0) and when it is
// decided or over (end = time in ms); stop ends it.
func WatchInvites(n *NodeSetup, f func(p InvitePending, end int64)) (stop func()) {
	_, stop = n.waiting.watch(f)
	return stop
}

type inviteBrake struct {
	mu      sync.Mutex
	fails   map[string]*inviteFails
	running int
	minute  time.Time
	count   int
}

type inviteFails struct {
	start time.Time
	n     int
}

// NewInviteHook is the handler of $invite for a node with invite (EL9–EL11, EL13–EL15, EL19):
// order arguments, brake, code hash, expiry, uses, back, confirmation, issue. The same peer
// gets its token again without a new use while the record exists. Record and tokens change
// under n.mu, so of two redemptions with uses 1 exactly one wins; the wait for a human runs
// outside, and after it the record is checked again.
func NewInviteHook(n *NodeSetup, now func() time.Time) InviteHook {
	return newInviteHook(n, now, InviteConfirmWait)
}

func newInviteHook(n *NodeSetup, now func() time.Time, confirmWait time.Duration) InviteHook {
	dir := filepath.Dir(n.Path)
	br := &inviteBrake{fails: map[string]*inviteFails{}}
	log := func(peer PeerID, detail string) {
		if n.RPC.Audit != nil {
			Audit(n.RPC.Audit, "invite", []byte(peer), "", detail, now())
		}
	}
	return func(ctx context.Context, q InviteQuery) (any, TokenBundle, error) {
		code, back, err := InviteArgs(q.Args)
		if err != nil {
			return nil, TokenBundle{}, err
		}
		t := now()
		br.mu.Lock()
		if f := br.fails[q.From]; f != nil && t.Sub(f.start) >= InviteWindow {
			delete(br.fails, q.From)
		}
		if t.Sub(br.minute) >= time.Minute {
			br.minute, br.count = t, 0
		}
		f := br.fails[q.From]
		if (f != nil && f.n >= InviteFailures) || br.running >= InviteConcurrent || br.count >= InvitePerMinute {
			br.mu.Unlock()
			log(q.Peer, "rate")
			return nil, TokenBundle{}, NewCallError(CodeTooMany, InviteTooMany)
		}
		br.count++
		br.running++
		br.mu.Unlock()
		defer func() {
			br.mu.Lock()
			br.running--
			br.mu.Unlock()
		}()
		refuse := func(reason string) (any, TokenBundle, error) {
			br.mu.Lock()
			if f := br.fails[q.From]; f != nil {
				f.n++
			} else {
				br.fails[q.From] = &inviteFails{start: t, n: 1}
			}
			br.mu.Unlock()
			log(q.Peer, reason)
			return nil, TokenBundle{}, NewCallError(CodeForbidden, InviteRefused)
		}
		hash := InviteCodeHash(code)
		id := hex.EncodeToString(hash[:8])
		root := n.InviteRoot
		// with the other own devices, so that B reaches them and takes their reports (EL23)
		result := func(b TokenBundle) (any, TokenBundle, error) {
			if b.Seal != nil {
				b.RootPQKey = bytes.Clone(root.PQKey)
			}
			if devices := ownDevices(dir, []byte(q.Peer)); len(devices) > 0 {
				return []any{root.ID, BundleValue(b), devices}, b, nil
			}
			return []any{root.ID, BundleValue(b)}, b, nil
		}
		// step checks under n.mu; wait is set when a human has to confirm first
		step := func(confirmed bool) (v any, tok TokenBundle, wait *InviteRecord, err error) {
			n.mu.Lock()
			defer n.mu.Unlock()
			raw, err := os.ReadFile(filepath.Join(dir, InviteDir, id))
			if err != nil {
				v, tok, err = refuse("unknown")
				return
			}
			r, err := DecodeInviteRecord(raw)
			if err != nil || subtle.ConstantTimeCompare(r.CodeHash, hash) != 1 {
				v, tok, err = refuse("unknown")
				return
			}
			nowS := uint64(now().Unix())
			// without the bit mutual, back is ignored (EL15)
			b := back
			if r.Flags&InviteMutual == 0 {
				b = nil
			}
			// an own device: the roots are swapped (EL23)
			device := r.Flags&InviteDevice != 0
			keep := func() error {
				if b == nil {
					return nil
				}
				if err := keepBack(n, b); err != nil {
					return err
				}
				if device {
					return addDevice(n, q.Peer, b.RootID, b.Bundle.RootPQKey)
				}
				return nil
			}
			for _, x := range r.Redeemed {
				if bytes.Equal(x.Peer, []byte(q.Peer)) && x.Until > nowS && len(x.Tokens) > 0 {
					if err = keep(); err != nil {
						return
					}
					log(q.Peer, "ok "+id)
					v, tok, err = result(x.Tokens[len(x.Tokens)-1])
					return
				}
			}
			switch {
			case r.Expires <= nowS:
				v, tok, err = refuse("expired " + id)
				return
			case r.Uses == 0:
				v, tok, err = refuse("used " + id)
				return
			}
			if b != nil {
				if err = checkBack(n, b); err != nil {
					return
				}
			}
			if device && b == nil {
				err = badRequest("device needs back")
				return
			}
			if r.Flags&InviteConfirm != 0 && !confirmed {
				return nil, TokenBundle{}, &r, nil
			}
			g := InviteGrant{Holder: []byte(q.Peer), Groups: r.Groups, ValidS: r.ValidS}
			if !r.Anywhere {
				g.Node = []byte(n.Identity.PeerID)
			}
			issued, err := IssueInviteToken(root, g, time.Unix(int64(nowS), 0))
			if err != nil {
				return
			}
			tk := TokenBundle{Token: issued.Token, Seal: issued.Seal}
			r.Uses--
			r.Redeemed = append(r.Redeemed, InviteRedemption{Peer: []byte(q.Peer), Time: nowS, SAS: uint64(InviteSAS(code, n.Identity.PeerID, q.Peer)), Until: nowS + r.ValidS, Tokens: []TokenBundle{tk}})
			if err = SaveInviteRecord(dir, r); err != nil {
				return
			}
			if err = keep(); err != nil {
				return
			}
			log(q.Peer, "ok "+id)
			v, tok, err = result(tk)
			return
		}
		v, tok, r, err := step(false)
		if r == nil {
			return v, tok, err
		}
		p := InvitePending{ID: id, Peer: q.Peer, Label: r.Label, Groups: r.Groups, SAS: InviteSAS(code, n.Identity.PeerID, q.Peer), Since: now()}
		if !n.waiting.wait(ctx, p, confirmWait) {
			return refuse("declined " + id)
		}
		v, tok, r, err = step(true)
		if r != nil {
			return refuse("declined " + id)
		}
		return v, tok, err
	}
}

// checkBack checks back like admin.tokens.put with a root ID (EL15, EL16): holder = A.
func checkBack(n *NodeSetup, b *InviteBack) error {
	if r := CheckForeignToken(n.Authorizer, b.RootID, []byte(n.Identity.PeerID), b.Bundle); r != "ok" {
		return badRequest("back rejected: %s", r)
	}
	return nil
}

// keepBack keeps the checked counter-token in held/ with .root (EL15). Under n.mu.
func keepBack(n *NodeSetup, b *InviteBack) error {
	if err := checkBack(n, b); err != nil {
		return err
	}
	_, err := keepForeignToken(n, b.RootID, b.Bundle)
	return err
}

// revokeRedemptions revokes the tokens of the redemptions `which` of a record with the
// invitation root (EL18): one entry per token (seq after the highest of the root, until =
// expiry of the redemption), taken over at once, then the redemptions leave the record.
// Returns the number of entries. Under n.mu.
func revokeRedemptions(n *NodeSetup, r *InviteRecord, which func(InviteRedemption) bool) (int, error) {
	root, store := n.InviteRoot, n.RPC.Revocations
	if root == nil || store == nil {
		return 0, nil
	}
	_, seq, _ := RevocationsSince(store, root.ID, 0)
	count := 0
	var keep []InviteRedemption
	for _, x := range r.Redeemed {
		if !which(x) {
			keep = append(keep, x)
			continue
		}
		for _, t := range x.Tokens {
			ids, err := TokenRevocationIDs(t.Token)
			if err != nil || len(ids) == 0 {
				continue
			}
			seq++
			entry, err := SignRevocation(root, seq, ids[0], x.Until)
			if err != nil {
				return count, err
			}
			if res, rev := AddRevocation(store, entry, time.Now()); res == "ok" {
				Revoke(n.Authorizer, [][]byte{rev.RevocationID})
			}
			count++
		}
	}
	r.Redeemed = keep
	return count, nil
}

// storeInviteRecord writes the record back, or deletes it when it is done (EL19).
func storeInviteRecord(dir string, r InviteRecord, now time.Time) error {
	if InviteRecordDone(r, now) {
		err := os.Remove(filepath.Join(dir, InviteDir, r.ID()))
		if errors.Is(err, os.ErrNotExist) {
			return nil
		}
		return err
	}
	return SaveInviteRecord(dir, r)
}

// inviteRedemptionsOf: the peer's redemptions for admin.privacy.export (EL19):
// {id, label, time, until, sas}.
func inviteRedemptionsOf(dir string, peer []byte) []any {
	out := []any{}
	for _, r := range LoadInviteRecords(dir) {
		for _, x := range r.Redeemed {
			if bytes.Equal(x.Peer, peer) {
				out = append(out, map[string]any{"id": r.ID(), "label": textOrNil(r.Label), "time": x.Time, "until": x.Until, "sas": InviteSASText(uint32(x.SAS))})
			}
		}
	}
	return out
}

// forgetInviteRedemptions: deletion for admin.privacy.delete (EL19); the peer's redemptions
// leave the records, their tokens are revoked first. Returns the number of redemptions.
// Under n.mu.
func forgetInviteRedemptions(n *NodeSetup, peer []byte) (int, error) {
	dir := filepath.Dir(n.Path)
	found := 0
	of := func(x InviteRedemption) bool { return bytes.Equal(x.Peer, peer) }
	for _, r := range LoadInviteRecords(dir) {
		k := 0
		for _, x := range r.Redeemed {
			if of(x) {
				k++
			}
		}
		if k == 0 {
			continue
		}
		found += k
		if _, err := revokeRedemptions(n, &r, of); err != nil {
			return found, err
		}
		if err := storeInviteRecord(dir, r, time.Now()); err != nil {
			return found, err
		}
	}
	return found, nil
}

// ---------------------------------------------------------------------------
// Accepting at B (EL16, step 4c.4)

// InviteAccepted is what AcceptInvite gives back; Conn is the connection to A, where B is
// admitted. SAS is the comparison number (EL14), Back whether A got a counter-token (EL15).
type InviteAccepted struct {
	Conn   *RPCConn
	Peer   PeerID
	RootID []byte
	Ref    []byte
	Bundle TokenBundle
	SAS    uint32
	Back   bool
	// Device: B became an own device of A (EL23); Devices: the other own devices of A.
	Device  bool
	Devices []PeerID
}

// InviteDial dials a peer with the node's identity and tokens (D4).
type InviteDial func(ctx context.Context, peer PeerID, addrs [][]byte) (*RPCConn, error)

// backGroupsArg checks the groups of the counter-token: names from the own invite.groups
// (EL15).
func backGroupsArg(n *NodeSetup, groups []string) error {
	if n.Invite == nil || n.InviteRoot == nil {
		return badRequest("invitations are off (no invite in node.json)")
	}
	if len(groups) == 0 || len(groups) > MaxInviteGroups {
		return badRequest("back-groups: 1 to %d groups", MaxInviteGroups)
	}
	for i, g := range groups {
		if slices.Index(groups, g) != i {
			return badRequest("back-groups[%d]: duplicate", i)
		}
		if !slices.Contains(n.Invite.Groups, g) {
			return badRequest("back-groups[%d]: scope", i)
		}
	}
	return nil
}

// backToken is the counter-token for A (EL15, PLANUNG IC4): issued with the own invitation
// root, kept in a record of its own in invites/ (bit mutual, no uses, the code never shown),
// so that admin.invites.ls, .revoke and privacy see it. A still valid one with the same
// groups is used again. Under n.mu.
func backToken(n *NodeSetup, a PeerID, groups []string, sas uint32, now time.Time, device bool) (r InviteRecord, fresh bool, err error) {
	dir := filepath.Dir(n.Path)
	nowS := uint64(now.Unix())
	// for an own device the token holds on all own devices (EL23)
	flags := uint64(InviteMutual)
	if device {
		flags |= InviteDevice
	}
	for _, r := range LoadInviteRecords(dir) {
		if r.Flags != flags || r.Uses != 0 || !slices.Equal(r.Groups, groups) {
			continue
		}
		for _, x := range r.Redeemed {
			if bytes.Equal(x.Peer, []byte(a)) && x.Until > nowS && len(x.Tokens) > 0 {
				return r, false, nil
			}
		}
	}
	code := make([]byte, InviteCodeLen)
	if _, err := rand.Read(code); err != nil {
		return r, false, err
	}
	g := InviteGrant{Holder: []byte(a), Groups: groups, ValidS: DefaultInviteValidS}
	if !device {
		g.Node = []byte(n.Identity.PeerID)
	}
	issued, err := IssueInviteToken(n.InviteRoot, g, time.Unix(int64(nowS), 0))
	if err != nil {
		return r, false, err
	}
	r = InviteRecord{CodeHash: InviteCodeHash(code), Groups: groups, Expires: nowS, ValidS: DefaultInviteValidS, Flags: flags, Anywhere: device, Created: nowS,
		Redeemed: []InviteRedemption{{Peer: []byte(a), Time: nowS, SAS: uint64(sas), Until: nowS + DefaultInviteValidS, Tokens: []TokenBundle{{Token: issued.Token, Seal: issued.Seal}}}}}
	return r, true, SaveInviteRecord(dir, r)
}

// backBundle is the counter-token of the record for A, with the root-pq-key in profile pq.
func backBundle(n *NodeSetup, r InviteRecord, a PeerID) TokenBundle {
	for _, x := range r.Redeemed {
		if bytes.Equal(x.Peer, []byte(a)) && len(x.Tokens) > 0 {
			t := x.Tokens[len(x.Tokens)-1]
			b := TokenBundle{Token: t.Token, Seal: t.Seal}
			if t.Seal != nil {
				b.RootPQKey = bytes.Clone(n.InviteRoot.PQKey)
			}
			return b
		}
	}
	return TokenBundle{}
}

// acceptInviteWith accepts an invitation (EL9, EL14–EL16): dials A, calls $invite with the
// code (with the bit mutual and backGroups also with a counter-token), checks the token
// (precheck, signature with the key from the root ID, seal in profile pq, holder = own peer
// ID) and keeps it in held/ with held/<token-ref>.root. Errors of A come back unchanged (403
// invite, 429, 404); then a new counter-token is revoked again.
func acceptInviteWith(ctx context.Context, dial InviteDial, n *NodeSetup, text string, backGroups []string) (InviteAccepted, error) {
	inv, err := ParseInvite(text)
	if err != nil {
		return InviteAccepted{}, badRequest("%s", strings.TrimPrefix(err.Error(), "alligator: "))
	}
	if inv.Net != "" && inv.Net != n.Handshake.AppKey {
		return InviteAccepted{}, badRequest("invitation for another network")
	}
	// an own device sends its root with all own invite.groups (EL23, PLANUNG IG1)
	device := inv.Flags&InviteDevice != 0
	if device {
		if n.Invite == nil || n.InviteRoot == nil {
			return InviteAccepted{}, badRequest("invitations are off (no invite in node.json)")
		}
		backGroups = slices.Clone(n.Invite.Groups)
	} else if backGroups != nil {
		if err := backGroupsArg(n, backGroups); err != nil {
			return InviteAccepted{}, err
		}
	}
	sas := InviteSAS(inv.Code, inv.PeerID, n.Identity.PeerID)
	conn, err := dial(ctx, inv.PeerID, inv.Addrs)
	if err != nil {
		return InviteAccepted{}, NewCallError(CodeUnreachable, "inviting node unreachable")
	}
	args := []any{inv.Code}
	var back *InviteRecord
	fresh := false
	if backGroups != nil && inv.Flags&InviteMutual != 0 {
		n.mu.Lock()
		r, isNew, err := backToken(n, inv.PeerID, backGroups, sas, time.Now(), device)
		n.mu.Unlock()
		if err != nil {
			return InviteAccepted{}, err
		}
		back, fresh = &r, isNew
		args = append(args, []any{n.InviteRoot.ID, BundleValue(backBundle(n, r, inv.PeerID))})
	}
	v, err := Invoke(ctx, conn, MethodInvite, args)
	var ce *CallError
	if err != nil && errors.As(err, &ce) && ce.Code == CodeGoingAway {
		// the connection was being closed ($goaway, e.g. a duplicate after SPEC 5.2): the
		// handler did not run; once more over the preferred one (PLANUNG ZBB5)
		if conn, err = dial(ctx, inv.PeerID, inv.Addrs); err == nil {
			v, err = Invoke(ctx, conn, MethodInvite, args)
		}
	}
	if err != nil {
		if fresh {
			n.mu.Lock()
			if _, e := revokeRedemptions(n, back, func(InviteRedemption) bool { return true }); e == nil {
				_ = storeInviteRecord(filepath.Dir(n.Path), *back, time.Now())
			}
			n.mu.Unlock()
		}
		return InviteAccepted{}, err
	}
	bad := NewCallError(CodeInternal, "invalid answer to $invite")
	a, ok := v.([]any)
	if !ok || len(a) < 2 || len(a) > 3 {
		return InviteAccepted{}, bad
	}
	rootID, ok := a[0].([]byte)
	if !ok {
		return InviteAccepted{}, bad
	}
	if _, err := ParseRootID(rootID); err != nil {
		return InviteAccepted{}, bad
	}
	b, ok := BundleFromValue(a[1])
	if !ok {
		return InviteAccepted{}, bad
	}
	if r := CheckForeignToken(n.Authorizer, rootID, []byte(n.Identity.PeerID), b); r != "ok" {
		return InviteAccepted{}, NewCallError(CodeInternal, "token of the invitation rejected: "+r)
	}
	var devices []PeerID
	if len(a) == 3 {
		devices = devicesArg(a[2])
	}
	n.mu.Lock()
	ref, err := keepInviteToken(n, rootID, b, heldFrom{Peer: inv.PeerID, At: uint64(time.Now().Unix()), Devices: devices})
	if err == nil && device {
		err = addDevice(n, inv.PeerID, rootID, b.RootPQKey)
	}
	refreshKnownPeers(n)
	n.mu.Unlock()
	if err != nil {
		return InviteAccepted{}, err
	}
	if back != nil {
		// A may call at once: the counter-token counts as presented by A (EL15, IC4)
		bb := backBundle(n, *back, inv.PeerID)
		if AddToken(n.Authorizer, []byte(inv.PeerID), bb) == "ok" && n.RPC.Access != nil && n.RPC.Access.Store != nil {
			_ = StorePut(n.RPC.Access.Store, bb)
		}
		admitIfTokens(conn)
	}
	return InviteAccepted{Conn: conn, Peer: inv.PeerID, RootID: rootID, Ref: ref, Bundle: b, SAS: sas, Back: back != nil, Device: device, Devices: devices}, nil
}

// AcceptInvite accepts an invitation (PLANUNG EL9, EL14–EL16): the node takes its preferred
// connection to the inviting node like NodeConnect (dialing the addresses of the invitation
// only without one, ZBB5), redeems the code with $invite (with the bit mutual and backGroups
// with a counter-token for A), checks the token and keeps it in held/ with
// held/<token-ref>.root. The returned connection belongs to the node's pool (do not close
// it) and is admitted at once (EL12); SAS is the comparison number to show (compute it
// before with InviteSAS).
func AcceptInvite(ctx context.Context, n *RunningNode, text string, backGroups []string) (InviteAccepted, error) {
	return acceptInviteWith(ctx, inviteConnect(n), n.Setup, text, backGroups)
}

// inviteConnect is the dialing of AcceptInvite and admin.invites.accept: the preferred
// connection of the node; a new one of its own could be closed at once as a duplicate
// (SPEC 5.2, PLANUNG ZBB5).
func inviteConnect(n *RunningNode) InviteDial {
	return func(ctx context.Context, p PeerID, a [][]byte) (*RPCConn, error) {
		return NodeConnect(ctx, n, p, ConnectOptions{Addrs: a})
	}
}

// ---------------------------------------------------------------------------
// Renewing (EL17, step 4c.6)

const (
	// InviteRenewMethod is node.invite.renew (ID 66, PLANUNG EL17, IR1).
	InviteRenewMethod = "node.invite.renew"
	// MethodInviteRenew is its ID (EL21).
	MethodInviteRenew = 66
	// InviteRenewRetry: at most one attempt per token and hour at B (EL17).
	InviteRenewRetry = time.Hour
	// InviteRenewCheck: how often a running node looks for due tokens.
	InviteRenewCheck = 10 * time.Minute
)

var inviteRenewDescribe = map[string]any{
	"desc": "renews the caller's token of an invitation in the last third of its validity (EL17)",
	"args": map[string]any{"t": "tuple", "elems": []any{map[string]any{"t": "bytes", "opt": true, "desc": "token-ref"}}},
	"result": map[string]any{"t": "tuple", "elems": []any{map[string]any{"t": "bytes", "desc": "root-id"}, map[string]any{"t": "array", "desc": "token-result"},
		map[string]any{"t": "array", "items": map[string]any{"t": "bytes"}, "opt": true, "desc": "devices"}}},
}

// IsFreeMethod: methods every admitted peer may call without a right: node.nat.* (13.2) and
// node.invite.renew (EL17).
func IsFreeMethod(name string) bool {
	switch name {
	case InviteRenewMethod, "node.devices.revoke", "node.devices.lost", "node.invite.gone":
		return true
	}
	return IsNatMethod(name)
}

// inviteRenewDue: is until − now at most a third of validS (EL17)?
func inviteRenewDue(until, validS, nowS uint64) bool {
	return until <= nowS || (until-nowS)*3 <= validS
}

// inviteRenewMethod is node.invite.renew [? token-ref] (EL17, PLANUNG IR1–IR4): for every
// admitted peer without a right, only on nodes with invite. The caller needs a redemption in
// a record that is not over, with the given token (or, without token-ref, the due one that
// ends first), and at most a third of valid-s left; otherwise 403 (no redemption, not due).
// The new token has the same groups and checks and a new expiry; the redemption keeps it and
// the one before (older ones are over), so a revocation hits both. Like $invite, the new
// token counts as presented.
func inviteRenewMethod(n *NodeSetup, id uint64, now func() time.Time) ServiceMethod {
	dir := filepath.Dir(n.Path)
	return ServiceMethod{Name: InviteRenewMethod, ID: id, Describe: inviteRenewDescribe, Handler: func(_ context.Context, q Request) (any, error) {
		var ref []byte
		if len(q.Args) > 1 {
			return nil, badRequest("[? token-ref]")
		}
		if len(q.Args) == 1 {
			b, ok := q.Args[0].([]byte)
			if !ok || len(b) != 16 {
				return nil, badRequest("[? token-ref]")
			}
			ref = b
		}
		root := n.InviteRoot
		if root == nil || q.Peer == "" {
			return nil, NewCallError(CodeForbidden, "no redemption")
		}
		n.mu.Lock()
		defer n.mu.Unlock()
		nowS := uint64(now().Unix())
		mine := func(r InviteRecord) int {
			return slices.IndexFunc(r.Redeemed, func(d InviteRedemption) bool {
				return bytes.Equal(d.Peer, []byte(q.Peer)) && d.Until > nowS && len(d.Tokens) > 0 &&
					(ref == nil || slices.ContainsFunc(d.Tokens, func(t TokenBundle) bool { return bytes.Equal(TokenRef(t.Token), ref) }))
			})
		}
		// without token-ref: the due redemption that ends first, else any (then 403 not due)
		var best *InviteRecord
		bi := -1
		better := func(r InviteRecord, i int) bool {
			if best == nil {
				return true
			}
			d, bd := r.Redeemed[i], best.Redeemed[bi]
			due, bdue := inviteRenewDue(d.Until, r.ValidS, nowS), inviteRenewDue(bd.Until, best.ValidS, nowS)
			return due && !bdue || due == bdue && d.Until < bd.Until
		}
		for _, r := range LoadInviteRecords(dir) {
			if i := mine(r); i >= 0 && better(r, i) {
				r := r
				best, bi = &r, i
			}
		}
		answer := func(tok TokenBundle) (any, error) {
			if AddToken(n.Authorizer, []byte(q.Peer), tok) == "ok" && n.RPC.Access != nil && n.RPC.Access.Store != nil {
				_ = StorePut(n.RPC.Access.Store, tok)
			}
			if devices := ownDevices(dir, []byte(q.Peer)); len(devices) > 0 {
				return []any{root.ID, BundleValue(tok), devices}, nil
			}
			return []any{root.ID, BundleValue(tok)}, nil
		}
		if best == nil {
			// a token of another own device (EL24)
			if ref != nil {
				tok, err := renewForDevice(n, q.Peer, ref, now())
				if err != nil {
					return nil, err
				}
				return answer(tok)
			}
			return nil, NewCallError(CodeForbidden, "no redemption")
		}
		d := &best.Redeemed[bi]
		if !inviteRenewDue(d.Until, best.ValidS, nowS) {
			return nil, NewCallError(CodeForbidden, "not due")
		}
		g := InviteGrant{Holder: []byte(q.Peer), Groups: best.Groups, ValidS: best.ValidS}
		if !best.Anywhere {
			g.Node = []byte(n.Identity.PeerID)
		}
		issued, err := IssueInviteToken(root, g, time.Unix(int64(nowS), 0))
		if err != nil {
			return nil, err
		}
		tok := TokenBundle{Token: issued.Token, Seal: issued.Seal}
		d.Tokens = []TokenBundle{d.Tokens[len(d.Tokens)-1], tok}
		d.Until = nowS + best.ValidS
		if err := SaveInviteRecord(dir, *best); err != nil {
			return nil, err
		}
		if n.RPC.Audit != nil {
			Audit(n.RPC.Audit, "invite", []byte(q.Peer), "", "renew "+best.ID(), now())
		}
		if tok.Seal != nil {
			tok.RootPQKey = bytes.Clone(root.PQKey)
		}
		return answer(tok)
	}}
}

var tokenExpiryPattern = regexp.MustCompile(`time\(\$t\), \$t < (\d{4}-\d\d-\d\dT[\d:]+(?:Z|[+-]\d\d:\d\d))`)

// tokenExpiry is the expiry from the authority block (check if time($t), $t < …); String
// shows the authority block first (Code leaves it out).
func tokenExpiry(token []byte) (time.Time, bool) {
	tok, err := biscuit.Unmarshal(token)
	if err != nil {
		return time.Time{}, false
	}
	text := tok.String()
	if i := strings.Index(text, "blocks:"); i >= 0 {
		text = text[:i]
	}
	m := tokenExpiryPattern.FindStringSubmatch(text)
	if m == nil {
		return time.Time{}, false
	}
	t, err := time.Parse(time.RFC3339, m[1])
	return t, err == nil
}

// RenewHeldInvites renews own tokens of invitations at B (EL17, PLANUNG IR5, IR6): every
// token in held/ with held/<ref>.from (the inviting node and when the token came) whose
// remaining time is at most a third of the time it had, if a connection to that node is in
// conns; at most once per hour per token (attempts). The new token replaces the old one in
// held/. Returns how many were renewed.
func RenewHeldInvites(ctx context.Context, n *NodeSetup, conns []*RPCConn, attempts map[string]time.Time, now time.Time) int {
	dir := HeldDir(n.Path)
	n.mu.Lock()
	held := slices.Clone(n.held)
	n.mu.Unlock()
	nowS := uint64(now.Unix())
	renewed := 0
	for _, b := range held {
		ref := TokenRef(b.Token)
		key := hex.EncodeToString(ref)
		from, ok := loadHeldFrom(dir, ref)
		rootID, ok2 := loadHeldRoot(dir, ref)
		if !ok || !ok2 {
			continue
		}
		exp, ok := tokenExpiry(b.Token)
		if !ok {
			continue
		}
		e := uint64(exp.Unix())
		if e <= nowS || e < from.At || !inviteRenewDue(e, e-from.At, nowS) {
			continue
		}
		if last, tried := attempts[key]; tried && now.Sub(last) < InviteRenewRetry {
			continue
		}
		// first the inviting node, then its other own devices (EL24)
		var candidates []*RPCConn
		for _, p := range fromGroup(from) {
			for _, c := range conns {
				if c.Peer == p && !Closed(c) {
					candidates = append(candidates, c)
				}
			}
		}
		if len(candidates) == 0 {
			continue
		}
		attempts[key] = now
		for _, c := range candidates {
			if renewHeldAt(ctx, n, c, ref, rootID, from, nowS) {
				delete(attempts, key)
				renewed++
				break
			}
		}
	}
	return renewed
}

// renewHeldAt asks one node for a new token (EL17, EL24); another own device of the inviting
// node issues with its own root. Refused or gone: false.
func renewHeldAt(ctx context.Context, n *NodeSetup, c *RPCConn, ref, rootID []byte, from heldFrom, nowS uint64) bool {
	cctx, cancel := context.WithTimeout(ctx, 10*time.Second)
	v, err := Invoke(cctx, c, MethodInviteRenew, []any{ref})
	cancel()
	if err != nil {
		return false
	}
	a, isList := v.([]any)
	if !isList || len(a) < 2 || len(a) > 3 {
		return false
	}
	got, isBytes := a[0].([]byte)
	nb, isBundle := BundleFromValue(a[1])
	if !isBytes || !isBundle || c.Peer == from.Peer && !bytes.Equal(got, rootID) || CheckForeignToken(n.Authorizer, got, []byte(n.Identity.PeerID), nb) != "ok" {
		return false
	}
	var devices []PeerID
	if len(a) == 3 {
		devices = devicesArg(a[2])
	}
	n.mu.Lock()
	defer n.mu.Unlock()
	if _, err := keepInviteToken(n, got, nb, heldFrom{Peer: c.Peer, At: nowS, Devices: devices, Lost: from.Lost}); err != nil {
		return false
	}
	removeHeld(n, ref)
	refreshKnownPeers(n)
	return true
}

// RenewInvites renews due tokens of invitations of a running node now (PLANUNG EL17, IR5,
// IR6); the node does it by itself every 10 minutes. now moves the clock (tests). Returns
// how many were renewed.
func RenewInvites(ctx context.Context, n *RunningNode, now time.Time) int {
	n.renewMu.Lock()
	defer n.renewMu.Unlock()
	if n.renewAttempts == nil {
		n.renewAttempts = map[string]time.Time{}
	}
	return RenewHeldInvites(ctx, n.Setup, n.Admin.Conns(), n.renewAttempts, now)
}
