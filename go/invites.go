package alligator

// Invitations at the inviting node A (PLANUNG 68, step 4c.3): the invitation root in
// invites/root.seed (EL2), records in invites/<id> (EL5), tokens of the invitation root
// (EL13), revocations signed by a root (EL18) and admin.invites.ls/create/remove/root
// (EL21). Same formats as js/src/invites.ts and rust/src/invites.rs (vectors/invite.json).

import (
	"bytes"
	"crypto/ed25519"
	"crypto/mldsa"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"time"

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
	// MinInviteExpiresS is the shortest time in seconds until an invitation expires (1 minute).
	MinInviteExpiresS = 60
	// MaxInviteExpiresS is the longest time in seconds until an invitation expires (30 days).
	MaxInviteExpiresS = 30 * 86_400
	// DefaultInviteValidS is the default validity in seconds of a redemption's tokens (90 days).
	DefaultInviteValidS = 90 * 86_400
	// MinInviteValidS is the shortest validity in seconds of a redemption's tokens (1 hour).
	MinInviteValidS = 3_600
	// MaxInviteValidS is the longest validity in seconds of a redemption's tokens (90 days).
	MaxInviteValidS = 90 * 86_400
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
	// Via: renewed for these own devices; on the word of each of them the token rests (EL24,
	// PLANUNG IW1).
	Via [][]byte
}

// InviteTokenCode is the authority block of an invitation token (EL13): holder, one group fact
// per group, the validity and via for the renewal at another own device (EL24), the expiry and
// (without anywhere) the node check, in this order.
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
	lines = append(lines, fmt.Sprintf("valid_s(%d);", g.ValidS))
	for _, v := range g.Via {
		if _, err := ParsePeerID(v); err != nil {
			return "", err
		}
		lines = append(lines, fmt.Sprintf("via(hex:%x);", v))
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
	return signRootCose(r, revokeAAD, payload)
}

// signCose1 signs payload as COSE_Sign1 with Ed25519 and the given external_aad.
func signCose1(key ed25519.PrivateKey, aad, payload []byte) ([]byte, error) {
	tbs, err := EncodeValue([]any{"Signature1", hdrEdDSA, aad, payload})
	if err != nil {
		return nil, err
	}
	return EncodeValue([]any{hdrEdDSA, map[any]any{}, payload, ed25519.Sign(key, tbs)})
}

// signRootCose signs payload with a root as a revocation is signed (8.8), with the given
// external_aad.
func signRootCose(r *RootKey, aad, payload []byte) ([]byte, error) {
	key := ed25519.NewKeyFromSeed(r.Seed)
	if r.sk == nil {
		return signCose1(key, aad, payload)
	}
	tbs := func(prot []byte) ([]byte, error) {
		return EncodeValue([]any{"Signature", []byte{}, prot, aad, payload})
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
