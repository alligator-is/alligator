package alligator

// Renewing at another own device (PLANUNG EL24, IG5, IW1): L renews for a token of the invitation root of H
// and names in the new one the devices on whose word it rests. Same behaviour as renewForDevice in
// js/src/invite-devices.ts and rust/src.

import (
	"bytes"
	"crypto/rand"
	"encoding/hex"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
	"time"

	"github.com/eclipse-biscuit/biscuit-go/v2"
)

// maxViaRecords: different renewals for one caller and one own device, with other groups or another
// validity.
const maxViaRecords = 8

var (
	onlyExpiryPattern = regexp.MustCompile(`checks: \[check if time\(\$t\), \$t < (\d{4}-\d\d-\d\dT[\d:]+(?:Z|[+-]\d\d:\d\d))\]\s+version: `)
	validSPattern     = regexp.MustCompile(`\bvalid_s\((\d+)\)`)
	viaPattern        = regexp.MustCompile(`\bvia\(hex:([0-9a-f]+)\)`)
)

// deviceGrant is what a token of an own device says for its renewal at another one: its expiry, how long
// it was issued for, and the devices on whose word it rests.
type deviceGrant struct {
	expires uint64
	validS  uint64
	via     [][]byte
}

// readDeviceGrant reads it from a token. False: it does not say how long it was issued for, or has a
// further block or another check than the expiry: what that forbids, the new token would allow.
func readDeviceGrant(token []byte) (deviceGrant, bool) {
	blocks, err := guarded(func() (int, error) {
		tok, err := biscuit.Unmarshal(token)
		if err != nil {
			return 0, err
		}
		return tok.BlockCount(), nil // the authority block does not count there
	})
	if err != nil || blocks != 0 {
		return deviceGrant{}, false
	}
	text, err := authorityText(token)
	if err != nil {
		return deviceGrant{}, false
	}
	m, v := onlyExpiryPattern.FindStringSubmatch(text), validSPattern.FindStringSubmatch(text)
	if m == nil || v == nil {
		return deviceGrant{}, false
	}
	exp, err := time.Parse(time.RFC3339, m[1])
	if err != nil || exp.Unix() < 0 {
		return deviceGrant{}, false
	}
	g := deviceGrant{expires: uint64(exp.Unix())}
	if g.validS, err = strconv.ParseUint(v[1], 10, 64); err != nil || g.validS < MinInviteValidS || g.validS > MaxInviteValidS {
		return deviceGrant{}, false
	}
	for _, x := range viaPattern.FindAllStringSubmatch(text, -1) {
		p, err := hex.DecodeString(x[1])
		if err != nil {
			return deviceGrant{}, false
		}
		g.via = append(g.via, p)
	}
	return g, true
}

// renewForDevice renews for a token of another own device: the caller presented the token ref of the
// invitation root of an own device that is not lost, and it holds here now. It says how long it was
// issued for (valid_s), and the new one from the own root gets no more than that: the groups it gives
// here, the same validity, no other check. The record names the devices on whose word the token rests
// (via), so that it goes when one of them is lost; the same caller gets it again. Under n.mu.
func renewForDevice(n *NodeSetup, peer PeerID, ref []byte, now time.Time) (TokenBundle, error) {
	none := NewCallError(CodeForbidden, "no redemption")
	dir, nowS := filepath.Dir(n.Path), uint64(now.Unix())
	rootID, given, ok := tokenHere(n.Authorizer, []byte(peer), ref, now)
	if !ok || n.RPC.Access == nil || n.RPC.Access.Store == nil {
		return TokenBundle{}, none
	}
	own := slices.DeleteFunc(LoadInviteDevices(dir).Devices, func(x OwnDevice) bool { return x.Lost })
	i := slices.IndexFunc(own, func(x OwnDevice) bool { return bytes.Equal(x.RootID, rootID) })
	old, stored := StoreGet(n.RPC.Access.Store, ref)
	if i < 0 || !stored {
		return TokenBundle{}, none
	}
	dev := own[i].Peer
	g, ok := readDeviceGrant(old.Token)
	if !ok {
		return TokenBundle{}, none
	}
	via := [][]byte{dev}
	for _, p := range g.via {
		if bytes.Equal(p, []byte(n.Identity.PeerID)) || bytes.Equal(p, dev) {
			continue
		}
		// of a device this node does not know it would not hear that it is lost
		if !slices.ContainsFunc(own, func(x OwnDevice) bool { return bytes.Equal(x.Peer, p) }) {
			return TokenBundle{}, none
		}
		via = append(via, p)
	}
	groups := inviteGroupsNow(n, given)
	if len(via) > MaxInviteDevices || len(groups) == 0 {
		return TokenBundle{}, none
	}
	if !inviteRenewDue(g.expires, g.validS, nowS) {
		return TokenBundle{}, NewCallError(CodeForbidden, "not due")
	}
	known := 0
	for _, r := range LoadInviteRecords(dir) {
		k := redemptionOf(r, peer, nowS, nil)
		if k < 0 || !hasID(r.Via, dev) {
			continue
		}
		known++
		// one that names fewer devices would stay when one of the others is lost
		names := !slices.ContainsFunc(via, func(p []byte) bool { return !hasID(r.Via, p) })
		if r.ValidS == g.validS && slices.Equal(r.Groups, groups) && names {
			return renewRedemption(n, r, k, true, now)
		}
	}
	if known >= maxViaRecords {
		return TokenBundle{}, none
	}
	issued, err := IssueInviteToken(n.InviteRoot, InviteGrant{Holder: []byte(peer), Groups: groups, ValidS: g.validS, Via: via}, now)
	if err != nil {
		return TokenBundle{}, err
	}
	t := TokenBundle{Token: issued.Token, Seal: issued.Seal}
	code := make([]byte, InviteCodeLen)
	if _, err := rand.Read(code); err != nil {
		return TokenBundle{}, err
	}
	r := InviteRecord{CodeHash: InviteCodeHash(code), Groups: groups, Expires: nowS, ValidS: g.validS, Anywhere: true, Created: nowS, Via: via,
		Redeemed: []InviteRedemption{{Peer: []byte(peer), Time: nowS, Until: nowS + g.validS, Tokens: []TokenBundle{t}}}}
	if err := SaveInviteRecord(dir, r); err != nil {
		return TokenBundle{}, err
	}
	if n.RPC.Audit != nil {
		Audit(n.RPC.Audit, "invite", []byte(peer), "", "renew "+r.ID(), now)
	}
	return withRootKey(n.InviteRoot, t), nil
}
