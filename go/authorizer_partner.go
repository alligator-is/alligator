package alligator

// Partners in the authorizer (SPEC 8.13, PLANUNG DK20 to DK40): mandates that came along with tokens,
// which rules hold for the tokens of a root, and whose revocation counts for what (8.8, DK23). Same in
// js/src/authorizer-partner.ts and rust/src/authorizer_partner.rs (vectors/partner.json).

import (
	"bytes"
	"cmp"
	"encoding/hex"
	"slices"
	"time"

	"github.com/eclipse-biscuit/biscuit-go/v2"
)

const (
	// MaxMandates: a node keeps at most this many mandates, and MaxPartnerMandates of one partner.
	MaxMandates        = 64
	MaxPartnerMandates = 4
	// everybody stands in Authorizer.revoked instead of a root: the application itself has revoked it.
	everybody = ""
)

// heldMandate is a mandate the node has taken on.
type heldMandate struct {
	Mandate
	// raw: as it was checked.
	raw []byte
	// ids (hex) are what the issuer may revoke: this mandate, or everything it has given the partner.
	ids [2]string
	// root is the partner, as a root with this scope (8.12).
	root *azRoot
}

// newHeldMandate reads a mandate; its signatures are not checked yet.
func newHeldMandate(raw []byte) (heldMandate, bool) {
	m, ok := ReadMandate(raw)
	if !ok {
		return heldMandate{}, false
	}
	root := newAzRoot(m.Partner, nil)
	root.scope, root.issuer = &m.Scope, m.Issuer
	ids := [2]string{hex.EncodeToString(m.ID), hex.EncodeToString(PartnerRevocationID(m.Partner))}
	return heldMandate{m, bytes.Clone(raw), ids, root}, true
}

// RevokedBy says who has revoked what: a root and the ID of a block or a mandate (8.8, 8.13).
type RevokedBy struct {
	RootID, RevocationID []byte
}

// trustedRoot is a root from roots, or the own one; nil if there is none.
func (az *Authorizer) trustedRoot(id []byte) *azRoot {
	if i := slices.IndexFunc(az.roots, func(r *azRoot) bool { return bytes.Equal(r.id, id) }); i >= 0 {
		return az.roots[i]
	}
	return nil
}

// isRevoked: is this ID (hex) revoked for what owner has signed? The revocations of a root count for what
// it has signed itself, those of a root without a scope for everything (8.8, PLANUNG DK23).
func (az *Authorizer) isRevoked(id string, owner []byte) bool {
	by := az.revoked[id]
	if by == nil {
		return false
	}
	return by[everybody] || by[hex.EncodeToString(owner)] ||
		slices.ContainsFunc(az.roots, func(r *azRoot) bool { return r.scope == nil && by[hex.EncodeToString(r.id)] })
}

// mandateCounts: does a mandate count now? Asked anew for every decision (PLANUNG DK22).
func (az *Authorizer) mandateCounts(h heldMandate, now time.Time) bool {
	issuer := az.trustedRoot(h.Issuer)
	return issuer != nil && issuer.scope == nil && MandateHolds(h.Mandate, now.Unix()) &&
		!slices.ContainsFunc(h.ids[:], func(id string) bool { return az.isRevoked(id, issuer.id) })
}

// countingMandates are those that count now.
func (az *Authorizer) countingMandates(now time.Time) []heldMandate {
	return slices.DeleteFunc(slices.Clone(az.mandates), func(h heldMandate) bool { return !az.mandateCounts(h, now) })
}

// entriesFor is what holds for the tokens of a root now: its entry in roots, otherwise one entry for each
// mandate that counts. A token may do what one of them allows; they are never mixed (8.13).
func (az *Authorizer) entriesFor(id []byte, now time.Time) []*azRoot {
	if own := az.trustedRoot(id); own != nil {
		return []*azRoot{own}
	}
	var out []*azRoot
	for _, h := range az.mandates {
		if bytes.Equal(h.root.id, id) && az.mandateCounts(h, now) {
			out = append(out, h.root)
		}
	}
	return out
}

// rulesFor are the entries that hold for this token: with MaxDays it has to end within these days (8.12,
// PLANUNG MD1), and one that is bound to a mandate has only the entries of its issuers (PLANUNG DK33). None:
// the token counts for nothing.
func (az *Authorizer) rulesFor(t *storedToken, now time.Time) []*azRoot {
	return slices.DeleteFunc(az.entriesFor(t.root.id, now), func(r *azRoot) bool {
		return r.scope != nil && r.scope.MaxDays != 0 && !t.inDays(r.scope.MaxDays, now) || !t.countsUnder(r)
	})
}

// anyRule asks for each rule that holds for a token (rulesFor) until one allows it; otherwise what says
// least about the right.
func (az *Authorizer) anyRule(t *storedToken, now time.Time, f func(*azRoot) string) string {
	out := "deny"
	for _, root := range az.rulesFor(t, now) {
		o := f(root)
		if o == "allow" {
			return o
		}
		if o == "busy" || out == "deny" {
			out = o
		}
	}
	return out
}

// findPartner looks for the partner that signed a token, if no root in roots did: among the mandates the
// node knows and those in the bundle. The signature of a new mandate is checked last. fresh are those that
// are new here; it takes nothing on, takeMandates does.
func (az *Authorizer) findPartner(tok *biscuit.Biscuit, t TokenBundle, now time.Time) (root *azRoot, fresh []heldMandate) {
	known := az.countingMandates(now)
	partners := partnersOf(known)
	if i := slices.IndexFunc(partners, func(p *azRoot) bool { return isSignedBy(tok, p) }); i >= 0 {
		root = partners[i]
	}
	for _, b := range t.Mandates[:min(len(t.Mandates), MaxBundleMandates)] {
		h, ok := newHeldMandate(b.Mandate)
		if !ok || !az.mandateCounts(h, now) || root != nil && !bytes.Equal(root.id, h.Partner) {
			continue
		}
		if !mandateFits(slices.Concat(known, fresh), h) || root == nil && !isSignedBy(tok, h.root) || !az.signedByIssuer(b, h.Mandate) {
			continue
		}
		// Only now: parsing costs much more than the rest, and everybody can write names of groups
		// (PLANUNG DK38).
		if _, err := az.scopedPolicies(true, h.Scope.Groups); err != nil {
			continue // a group that no policy can name
		}
		if root == nil {
			root = h.root
		}
		fresh = append(fresh, h)
	}
	return root, fresh
}

// partnersOf are the partners of these mandates, each once: trying one costs a signature.
func partnersOf(list []heldMandate) []*azRoot {
	var out []*azRoot
	for _, h := range list {
		if !slices.ContainsFunc(out, func(p *azRoot) bool { return bytes.Equal(p.id, h.Partner) }) {
			out = append(out, h.root)
		}
	}
	return out
}

// ofPartner are the mandates in list for the partner of h.
func ofPartner(list []heldMandate, h heldMandate) []heldMandate {
	return slices.DeleteFunc(slices.Clone(list), func(x heldMandate) bool { return !bytes.Equal(x.Partner, h.Partner) })
}

// mandateFits: is h new, and is there a place for it? With MaxPartnerMandates the one that ends first makes
// room, so that it does not matter which comes first (PLANUNG DK39).
func mandateFits(all []heldMandate, h heldMandate) bool {
	same := ofPartner(all, h)
	if slices.ContainsFunc(same, func(x heldMandate) bool { return bytes.Equal(x.ID, h.ID) }) {
		return false
	}
	if len(same) < MaxPartnerMandates {
		return len(all) < MaxMandates
	}
	longer := slices.DeleteFunc(same, func(x heldMandate) bool { return x.Until < h.Until })
	return len(longer) < MaxPartnerMandates
}

// signedByIssuer checks the signatures; the ML-DSA key that came along has to match the root ID, then the
// node keeps it (8.11, PLANUNG DK19).
func (az *Authorizer) signedByIssuer(b BundleMandate, m Mandate) bool {
	issuer := az.trustedRoot(m.Issuer)
	key := issuer.pqKey
	if key == nil {
		key = b.IssuerPQKey
	}
	if _, err := VerifyMandate(b.Mandate, key); err != nil {
		return false
	}
	if issuer.pqKey == nil && RootPQKeyMatches(m.Issuer, key) {
		issuer.pqKey = bytes.Clone(key)
	}
	return true
}

// takeMandates takes on new mandates of one partner and forgets those that no longer count, and of more than
// MaxPartnerMandates of the partner those that end first. True: one that still counted is gone.
func (az *Authorizer) takeMandates(fresh []heldMandate, now time.Time) bool {
	if len(fresh) == 0 {
		return false
	}
	all := append(az.countingMandates(now), fresh...)
	same := ofPartner(all, fresh[0])
	slices.SortStableFunc(same, func(a, b heldMandate) int { return cmp.Compare(b.Until, a.Until) })
	over := same[min(len(same), MaxPartnerMandates):]
	az.mandates = slices.DeleteFunc(all, func(h heldMandate) bool {
		return slices.ContainsFunc(over, func(x heldMandate) bool { return bytes.Equal(x.ID, h.ID) })
	})
	return len(over) > 0
}

// checkedBundle is what a node stores of a bundle after AddToken (8.7, PLANUNG DK37): only what it has checked.
// Mandates that did not count here are left out, and keys that do not belong to the root or issuer.
func checkedBundle(az *Authorizer, peer []byte, t TokenBundle) TokenBundle {
	az.mu.Lock()
	defer az.mu.Unlock()
	out := TokenBundle{Token: t.Token}
	ref, list := hex.EncodeToString(TokenRef(t.Token)), az.peers[hex.EncodeToString(peer)]
	if i := slices.IndexFunc(list, func(x *storedToken) bool { return x.ref == ref }); i >= 0 && RootIDProfile(list[i].root.id) == "pq" {
		out.Seal = t.Seal
		if t.Seal != nil && RootPQKeyMatches(list[i].root.id, t.RootPQKey) {
			out.RootPQKey = t.RootPQKey
		}
	}
	for _, b := range t.Mandates {
		m, ok := ReadMandate(b.Mandate)
		held := slices.IndexFunc(az.mandates, func(h heldMandate) bool { return bytes.Equal(h.ID, m.ID) })
		if !ok || held < 0 {
			continue
		}
		c := BundleMandate{Mandate: az.mandates[held].raw}
		if RootPQKeyMatches(m.Issuer, b.IssuerPQKey) {
			c.IssuerPQKey = b.IssuerPQKey
		}
		// two copies of the same one: the one with the key
		if i := slices.IndexFunc(out.Mandates, func(x BundleMandate) bool { return bytes.Equal(x.Mandate, c.Mandate) }); i < 0 {
			out.Mandates = append(out.Mandates, c)
		} else if out.Mandates[i].IssuerPQKey == nil {
			out.Mandates[i] = c
		}
	}
	return out
}

// partnerRoots are the partners with a mandate that counts now, each once, with its ML-DSA key if known:
// whose revocations a node has to know. The caller holds az.mu.
func (az *Authorizer) partnerRoots(now time.Time) []RevocationRootConfig {
	out := []RevocationRootConfig{}
	for _, h := range az.mandates {
		if az.trustedRoot(h.root.id) != nil || !az.mandateCounts(h, now) {
			continue
		}
		if !slices.ContainsFunc(out, func(r RevocationRootConfig) bool { return bytes.Equal(r.RootID, h.root.id) }) {
			out = append(out, RevocationRootConfig{RootID: h.root.id, RootPQKey: az.rootPQKey(h.root.id)})
		}
	}
	return out
}

// rootPQKey is the known ML-DSA-65 key of a root or partner; nil if there is none.
func (az *Authorizer) rootPQKey(id []byte) []byte {
	for _, r := range az.roots {
		if r.pqKey != nil && bytes.Equal(r.id, id) {
			return bytes.Clone(r.pqKey)
		}
	}
	for _, h := range az.mandates {
		if h.root.pqKey != nil && bytes.Equal(h.root.id, id) {
			return bytes.Clone(h.root.pqKey)
		}
	}
	return nil
}

// ForgetRevoked forgets revocations whose entry was deleted after until (8.8): the token has expired
// anyway then, and the list does not grow forever.
func ForgetRevoked(az *Authorizer, list []RevokedBy) {
	az.mu.Lock()
	defer az.mu.Unlock()
	az.forgetRevoked(list)
}

func (az *Authorizer) forgetRevoked(list []RevokedBy) {
	if len(list) == 0 {
		return
	}
	for _, x := range list {
		id := hex.EncodeToString(x.RevocationID)
		by := az.revoked[id]
		delete(by, hex.EncodeToString(x.RootID))
		if len(by) == 0 {
			delete(az.revoked, id)
		}
	}
	az.clearCaches()
}

// RevokeBy takes in revocations of roots (8.8): they count for what this root has signed, those of a root
// without a scope for everything. Affected tokens are dropped, the cache is cleared (8.5).
func RevokeBy(az *Authorizer, list []RevokedBy) {
	az.mu.Lock()
	defer az.mu.Unlock()
	az.revokeBy(list)
}

func (az *Authorizer) revokeBy(list []RevokedBy) {
	for _, x := range list {
		az.noteRevoked(hex.EncodeToString(x.RevocationID), hex.EncodeToString(x.RootID))
	}
	az.dropRevoked()
}

// Revoke revokes IDs as the application itself, without a signed entry: they count whoever signed the
// token.
func Revoke(az *Authorizer, ids [][]byte) {
	az.mu.Lock()
	defer az.mu.Unlock()
	for _, id := range ids {
		az.noteRevoked(hex.EncodeToString(id), everybody)
	}
	az.dropRevoked()
}

func (az *Authorizer) noteRevoked(id, by string) {
	if az.revoked[id] == nil {
		az.revoked[id] = map[string]bool{}
	}
	az.revoked[id][by] = true
}

// dropRevoked drops the tokens that are revoked now and clears the caches (8.5, 8.8).
func (az *Authorizer) dropRevoked() {
	for p, list := range az.peers {
		keep := slices.DeleteFunc(list, func(x *storedToken) bool {
			return slices.ContainsFunc(x.revocationIDs, func(id string) bool { return az.isRevoked(id, x.root.id) })
		})
		if len(keep) == 0 {
			delete(az.peers, p)
		} else {
			az.peers[p] = keep
		}
	}
	az.clearCaches()
}
