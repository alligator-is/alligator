package alligator

// Creating invitations (EL5–EL7). Part of invites.go.

import (
	"bytes"
	"crypto/rand"
	"fmt"
	"io"
	"net/netip"
	"slices"
	"time"
	"unicode/utf8"
)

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
	// two devices with one code could not be told apart, and a lost one could come back with it
	if c.Device && uses != 1 {
		return InviteRecord{}, "", badRequest("args[0].uses: 1 for an own device")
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
		todo, err := LoadKeyTodo(dir)
		if err != nil {
			return InviteRecord{}, "", err
		}
		if todo.Guest {
			flags |= InviteGuest
		}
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
		red = append(red, map[string]any{"peer": x.Peer, "time": x.Time, "until": x.Until})
	}
	return map[string]any{"id": r.ID(), "groups": groups, "uses": r.Uses, "expires": r.Expires, "valid-s": r.ValidS, "flags": r.Flags,
		"anywhere": r.Anywhere, "label": textOrNil(r.Label), "created": r.Created, "redeemed": red}
}

// InviteCandidates are the addresses for a new invitation in this order (EL7): with
// reachability private or unknown first the relays with a held reservation, then the
// addresses of the own record, then the bound listen addresses without 0.0.0.0 and ::
// (PLANUNG BA8; a node on a LAN or on 127.0.0.1 without announce has no other).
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
	// behind a NAT the record names the relays too: every address only once
	for _, a := range slices.Concat(s.addrs, s.listen) {
		if !slices.ContainsFunc(out, func(x []byte) bool { return bytes.Equal(x, a) }) {
			out = append(out, a)
		}
	}
	return out
}

// ListenMultiaddrs: bound TCP addresses as multiaddrs, without 0.0.0.0 and :: (for
// invitations, PLANUNG BA8).
func ListenMultiaddrs(bound []netip.AddrPort) [][]byte {
	var out [][]byte
	for _, a := range bound {
		if a.Addr().IsUnspecified() {
			continue
		}
		p := "ip4"
		if a.Addr().Is6() {
			p = "ip6"
		}
		if b, err := ParseMultiaddr(fmt.Sprintf("/%s/%s/tcp/%d", p, a.Addr(), a.Port())); err == nil {
			out = append(out, b)
		}
	}
	return out
}
