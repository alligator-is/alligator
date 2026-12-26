package alligator

// The file renewals.key next to node.json (SPEC 2.6): the ring of keys on the disk. Part of
// renewals.go; same behaviour as js/src/renewals.ts and rust/src/renewals.rs.

import (
	"bytes"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"os"
)

// EncodeKeyRing is [2, start: key-id, [* [renewal-entry, renewal-path]], [* [appKey, since]], [* [by, [*
// [who, at, own]]]], last: [key-id, seq, from] / null] (appendix C).
func EncodeKeyRing(r *KeyRing) ([]byte, error) {
	entries := make([]any, len(r.Renewals))
	for i, x := range r.Renewals {
		entries[i] = []any{RenewalEntryValue(x.Entry), renewalPathValue(x.By)}
	}
	keys := []any{}
	for _, k := range heldKeys(r, RingKeys(r), r.Last) {
		key, _ := RingKey(r, k.ID)
		keys = append(keys, []any{key, heldSince(r, k.ID)})
	}
	left := make([]any, len(r.Left))
	for i, l := range r.Left {
		marks := make([]any, len(l.Marks))
		for j, m := range l.Marks {
			marks[j] = []any{m.Who, m.At, m.Own}
		}
		left[i] = []any{l.By, marks}
	}
	var last any
	if r.Last != nil {
		last = []any{r.Last.ID, r.Last.Seq, r.Last.From}
	}
	return EncodeValue([]any{uint64(2), AppKeyID(r.Start), entries, keys, left, last})
}

// leftFromValue reads [* [by, [* [who, at, own]]]], each with at most 1000 marks; false if it does not fit.
func leftFromValue(v any) ([]LeftMarks, bool) {
	list, ok := v.([]any)
	if !ok || len(list) > MaxLeftMarks {
		return nil, false
	}
	var left []LeftMarks
	for _, x := range list {
		a, _ := x.([]any)
		if len(a) != 2 {
			return nil, false
		}
		by, ok1 := id16(a[0])
		ms, ok2 := a[1].([]any)
		if !ok1 || !ok2 || len(ms) > MaxRenewalMarks {
			return nil, false
		}
		l := LeftMarks{By: by}
		for _, y := range ms {
			m, _ := y.([]any)
			if len(m) != 3 {
				return nil, false
			}
			who, ok1 := id16(m[0])
			at, ok2 := renewalUint(m[1])
			own, ok3 := m[2].(bool)
			if !ok1 || !ok2 || !ok3 {
				return nil, false
			}
			l.Marks = append(l.Marks, RenewalMark{Who: who, At: at, Out: true, Own: own})
		}
		left = append(left, l)
	}
	return left, true
}

// DecodeKeyRing reads the content of renewals.key for the appKey of the settings; ErrRenewalsFile
// for a broken file. If that appKey was replaced by hand by one that no renewal names, it belongs
// to another network: then nothing in the file counts.
func DecodeKeyRing(b []byte, start string) (*KeyRing, error) {
	v, err := DecodeValue(b)
	a, ok := v.([]any)
	if err != nil || !ok || len(a) != 6 || a[0] != uint64(2) {
		return nil, ErrRenewalsFile
	}
	was, ok1 := a[1].([]byte)
	entries, ok2 := a[2].([]any)
	keys, ok3 := a[3].([]any)
	left, ok4 := leftFromValue(a[4])
	if !ok1 || !ok2 || !ok3 || !ok4 || len(entries) > MaxRenewals {
		return nil, ErrRenewalsFile
	}
	r := CreateKeyRing(start)
	r.Left = left
	for _, x := range entries {
		a, _ := x.([]any)
		if len(a) != 2 {
			return nil, ErrRenewalsFile
		}
		e, ok1 := RenewalEntryFromValue(a[0])
		by, ok2 := RenewalPathFromValue(a[1])
		if !ok1 || !ok2 {
			return nil, ErrRenewalsFile
		}
		renewal, err := VerifyRenewal(e)
		if err != nil {
			return nil, ErrRenewalsFile
		}
		r.Renewals = append(r.Renewals, KnownRenewal{Renewal: renewal, Entry: e, By: by})
	}
	for _, x := range keys {
		a, _ := x.([]any)
		if len(a) != 2 {
			return nil, ErrRenewalsFile
		}
		key, ok1 := a[0].(string)
		since, ok2 := renewalUint(a[1])
		if !ok1 || !ok2 {
			return nil, ErrRenewalsFile
		}
		r.Keys[hex.EncodeToString(AppKeyID(key))] = HeldKey{Key: key, Since: since}
	}
	if a[5] != nil {
		last, ok := parseRenewalLast(a[5])
		if _, held := r.Keys[hex.EncodeToString(last.ID)]; !ok || !held {
			return nil, ErrRenewalsFile
		}
		r.Last = &last
	}
	if len(r.Renewals) == 0 {
		return CreateKeyRing(start), nil
	}
	id, names := AppKeyID(start), RingKeys(r)
	if !bytes.Equal(was, id) && !namesKey(names, id) && (r.Last == nil || !bytes.Equal(r.Last.ID, id)) {
		return CreateKeyRing(start), nil
	}
	if len(heldKeys(r, names, r.Last)) == 0 {
		return nil, ErrRenewalsFile
	}
	return r, nil
}

// parseRenewalLast reads [key-id, seq, from]; unlike in a renewal the two times may be any.
func parseRenewalLast(v any) (RenewalKey, bool) {
	a, _ := v.([]any)
	if len(a) != 3 {
		return RenewalKey{}, false
	}
	id, ok1 := id16(a[0])
	seq, ok2 := renewalUint(a[1])
	from, ok3 := renewalUint(a[2])
	return RenewalKey{ID: id, Seq: seq, From: from}, ok1 && ok2 && ok3
}

// LoadKeyRing reads renewals.key; a missing file is a ring without renewals, a broken one an error.
func LoadKeyRing(file, start string) (*KeyRing, error) {
	b, err := os.ReadFile(file)
	if errors.Is(err, os.ErrNotExist) {
		return CreateKeyRing(start), nil
	}
	if err != nil {
		return nil, err
	}
	return DecodeKeyRing(b, start)
}

// SaveKeyRing writes renewals.key via a temporary file and renaming, readable only for the user.
// It is on the disk before it takes the place of the old one: with a broken file the node would
// not start.
func SaveKeyRing(file string, r *KeyRing) error {
	b, err := EncodeKeyRing(r)
	if err != nil {
		return err
	}
	return WritePrivate(file, b)
}

// WritePrivate writes a file as SaveKeyRing does.
func WritePrivate(file string, b []byte) error {
	// a name of its own: the node, the command and the app may write at the same time
	name := make([]byte, 4)
	rand.Read(name)
	tmp := file + "." + hex.EncodeToString(name) + ".tmp"
	f, err := os.OpenFile(tmp, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
	if err != nil {
		return err
	}
	if _, err = f.Write(b); err == nil {
		err = f.Sync()
	}
	if err = errors.Join(err, f.Close()); err == nil {
		err = os.Rename(tmp, file)
	}
	if err != nil {
		_ = os.Remove(tmp) // the first error says more
	}
	return err
}
