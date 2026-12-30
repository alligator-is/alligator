package alligator

// Invitation records (EL5, EL18): encoding, decoding and storage in invites/<id>.
// Part of invites.go.

import (
	"bytes"
	"encoding/hex"
	"errors"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"sort"
	"time"
)

// ---------------------------------------------------------------------------
// Records (EL5, EL18)

// InviteRedemption is one redemption of an invitation (filled from step 4c.4): peer ID of
// B, time and expiry of its tokens in seconds and the tokens issued for it ([token, ? seal]
// as in tokens/).
type InviteRedemption struct {
	Peer   []byte
	Time   uint64
	Until  uint64
	Tokens []TokenBundle
	// Groups are its own, once they were changed (admin.invites.regroup, PLANUNG GR1); nil = those of the
	// invitation.
	Groups []string
}

// redemptionGroups are the groups of a redemption: its own, or those of the invitation.
func redemptionGroups(r InviteRecord, d InviteRedemption) []string {
	if d.Groups != nil {
		return d.Groups
	}
	return r.Groups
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
	// Via: renewed for these own devices; if one of them is lost, its tokens are revoked (EL24,
	// PLANUNG IW1). nil = none.
	Via [][]byte
}

// MaxInviteDevices: at most this many devices in Via, and own devices in the results of $invite and
// node.invite.renew.
const MaxInviteDevices = 16

// ID of the record: the first 8 bytes of the code hash as 16 hex characters (EL5).
func (r InviteRecord) ID() string { return hex.EncodeToString(r.CodeHash[:8]) }

func textOrNil(s *string) any {
	if s == nil {
		return nil
	}
	return *s
}

// EncodeInviteRecord: CBOR [code-hash, groups, uses, expires, valid-s, flags, anywhere,
// created, label / null, net / null, [* [peer, time, 0, until, [* [token, ? seal]], ? groups]], ? via].
// The 0 keeps the place of a field that is no longer used.
func EncodeInviteRecord(r InviteRecord) ([]byte, error) {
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
		e := []any{x.Peer, x.Time, uint64(0), x.Until, toks}
		if x.Groups != nil {
			e = append(e, namesValue(x.Groups))
		}
		red = append(red, e)
	}
	out := []any{r.CodeHash, namesValue(r.Groups), r.Uses, r.Expires, r.ValidS, r.Flags, r.Anywhere, r.Created, textOrNil(r.Label), textOrNil(r.Net), red}
	if r.Via != nil {
		via := make([]any, len(r.Via))
		for i, p := range r.Via {
			via[i] = p
		}
		out = append(out, via)
	}
	return EncodeValue(out)
}

// namesValue is a list of names as a value.
func namesValue(names []string) []any {
	out := make([]any, len(names))
	for i, x := range names {
		out[i] = x
	}
	return out
}

// groupNames reads 1 to 4 group names.
func groupNames(v any) ([]string, bool) {
	list, ok := v.([]any)
	if !ok || len(list) == 0 || len(list) > MaxInviteGroups {
		return nil, false
	}
	var out []string
	for _, x := range list {
		s, ok := x.(string)
		if !ok || s == "" || !namePattern.MatchString(s) {
			return nil, false
		}
		out = append(out, s)
	}
	return out, true
}

// ErrInviteRecord reports an invalid record file.
var ErrInviteRecord = errors.New("alligator: invalid invite record")

// DecodeInviteRecord reads a record strictly: deterministic CBOR, types and lengths as in
// EncodeInviteRecord. The unused field may hold any number (older records), so that their
// tokens can still be revoked.
func DecodeInviteRecord(b []byte) (InviteRecord, error) {
	v, err := DecodeValue(b)
	if err != nil {
		return InviteRecord{}, ErrInviteRecord
	}
	if again, err := EncodeValue(v); err != nil || !bytes.Equal(again, b) {
		return InviteRecord{}, ErrInviteRecord
	}
	a, ok := v.([]any)
	if !ok || (len(a) != 11 && len(a) != 12) {
		return InviteRecord{}, ErrInviteRecord
	}
	r := InviteRecord{}
	var ok1, ok2, ok3, ok4, ok5, ok6, ok7 bool
	r.CodeHash, ok1 = a[0].([]byte)
	r.Groups, ok2 = groupNames(a[1])
	r.Uses, ok3 = a[2].(uint64)
	r.Expires, ok4 = a[3].(uint64)
	r.ValidS, ok5 = a[4].(uint64)
	r.Flags, ok6 = a[5].(uint64)
	r.Anywhere, ok7 = a[6].(bool)
	created, ok8 := a[7].(uint64)
	red, ok9 := a[10].([]any)
	if !ok1 || !ok2 || !ok3 || !ok4 || !ok5 || !ok6 || !ok7 || !ok8 || !ok9 || len(r.CodeHash) != 32 {
		return InviteRecord{}, ErrInviteRecord
	}
	r.Created = created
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
		if !ok || len(e) != 5 && len(e) != 6 {
			return InviteRecord{}, ErrInviteRecord
		}
		peer, ok1 := e[0].([]byte)
		tm, ok2 := e[1].(uint64)
		_, ok3 := e[2].(uint64)
		until, ok4 := e[3].(uint64)
		toks, ok5 := e[4].([]any)
		if !ok1 || !ok2 || !ok3 || !ok4 || !ok5 {
			return InviteRecord{}, ErrInviteRecord
		}
		if _, err := ParsePeerID(peer); err != nil {
			return InviteRecord{}, ErrInviteRecord
		}
		rd := InviteRedemption{Peer: peer, Time: tm, Until: until}
		if len(e) == 6 {
			if rd.Groups, ok = groupNames(e[5]); !ok {
				return InviteRecord{}, ErrInviteRecord
			}
		}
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
	if len(a) == 12 {
		via, ok := a[11].([]any)
		if !ok || len(via) == 0 || len(via) > MaxInviteDevices {
			return InviteRecord{}, ErrInviteRecord
		}
		for _, x := range via {
			p, ok := x.([]byte)
			if !ok {
				return InviteRecord{}, ErrInviteRecord
			}
			if _, err := ParsePeerID(p); err != nil {
				return InviteRecord{}, ErrInviteRecord
			}
			r.Via = append(r.Via, p)
		}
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

// isInvitation: is it the record of an invitation somebody could redeem? Not a counter-token (EL15)
// and not what was renewed for a token of another own device (EL24): those are made without uses and
// already expired.
func isInvitation(r InviteRecord) bool { return r.Expires > r.Created }

// renewedFor: does the record hold what was renewed on the word of the own device peer (EL24)? One from
// before 0.162 does not say which device that was (no flags, no uses, expired when it was made): it
// counts for each of them.
func renewedFor(r InviteRecord, peer []byte) bool {
	if len(r.Via) > 0 {
		return hasID(r.Via, peer)
	}
	return r.Flags == 0 && r.Uses == 0 && r.Expires == r.Created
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
