package alligator

import (
	"bytes"
	"encoding/hex"
	"errors"
	"net/netip"
	"slices"
	"testing"
	"time"
)

type inviteVec struct {
	Name     string   `json:"name"`
	Seed     string   `json:"seed"`
	Profile  string   `json:"profile"`
	Addrs    []string `json:"addrs"`
	Code     string   `json:"code"`
	Expires  uint64   `json:"expires"`
	Flags    uint64   `json:"flags"`
	Net      string   `json:"net"`
	PeerID   string   `json:"peer_id"`
	Text     string   `json:"text"`
	CodeHash string   `json:"code_hash"`
	ID       string   `json:"id"`
}

func (x inviteVec) invite(t *testing.T) Invite {
	p := ProfileClassic
	if x.Profile == "pq" {
		p = ProfilePQ
	}
	id, err := NewIdentity(unhexT(t, x.Seed), p)
	if err != nil {
		t.Fatal(err)
	}
	inv := Invite{PeerID: id.PeerID, Code: unhexT(t, x.Code), Expires: x.Expires, Flags: x.Flags, Net: x.Net}
	for _, a := range x.Addrs {
		inv.Addrs = append(inv.Addrs, mustMa(t, a))
	}
	return inv
}

func sameInvite(t *testing.T, name string, got, want Invite) {
	t.Helper()
	if got.PeerID != want.PeerID || !bytes.Equal(got.Code, want.Code) || got.Expires != want.Expires || got.Flags != want.Flags || got.Net != want.Net || len(got.Addrs) != len(want.Addrs) {
		t.Fatalf("%s: read %+v", name, got)
	}
	for i := range got.Addrs {
		if !bytes.Equal(got.Addrs[i], want.Addrs[i]) {
			t.Fatalf("%s: address %d", name, i)
		}
	}
}

func TestInviteVectors(t *testing.T) {
	var v struct {
		Valid   []inviteVec `json:"valid"`
		TooLong []inviteVec `json:"too_long"`
		Fit     []struct {
			inviteVec
			Candidates []string `json:"candidates"`
		} `json:"fit"`
		Aliases []struct {
			Name string `json:"name"`
			Text string `json:"text"`
			Is   string `json:"is"`
		} `json:"aliases"`
		Invalid []struct {
			Name string `json:"name"`
			Text string `json:"text"`
		} `json:"invalid"`
		SAS []struct {
			Name  string `json:"name"`
			Code  string `json:"code"`
			PeerA string `json:"peer_a"`
			PeerB string `json:"peer_b"`
			SAS   uint32 `json:"sas"`
			Text  string `json:"text"`
		} `json:"sas"`
	}
	readJSON(t, "../spec/vectors/invite.json", &v)
	for _, x := range v.Valid {
		inv := x.invite(t)
		s, err := InviteText(inv)
		if err != nil || s != x.Text {
			t.Fatalf("%s: %v", x.Name, err)
		}
		got, err := ParseInvite(s)
		if err != nil {
			t.Fatalf("%s: %v", x.Name, err)
		}
		sameInvite(t, x.Name, got, inv)
		if hex.EncodeToString(InviteCodeHash(inv.Code)) != x.CodeHash || InviteID(inv.Code) != x.ID {
			t.Fatalf("%s: code hash or id", x.Name)
		}
	}
	for _, x := range v.TooLong {
		inv := x.invite(t)
		if _, err := InviteText(inv); !errors.Is(err, ErrInviteTooLong) {
			t.Fatalf("%s: created: %v", x.Name, err)
		}
		got, err := ParseInvite(x.Text)
		if err != nil {
			t.Fatalf("%s: %v", x.Name, err)
		}
		sameInvite(t, x.Name, got, inv)
	}
	for _, x := range v.Fit {
		inv := x.invite(t)
		var cands [][]byte
		for _, a := range x.Candidates {
			cands = append(cands, mustMa(t, a))
		}
		want := inv.Addrs
		inv.Addrs = nil
		s, taken, err := FitInvite(inv, cands)
		if err != nil || s != x.Text || len(taken) != len(want) {
			t.Fatalf("%s: %v", x.Name, err)
		}
		for i := range taken {
			if !bytes.Equal(taken[i], want[i]) {
				t.Fatalf("%s: address %d", x.Name, i)
			}
		}
	}
	for _, x := range v.Aliases {
		inv, err := ParseInvite(x.Text)
		if err != nil {
			t.Fatalf("%s: %v", x.Name, err)
		}
		if s, err := InviteText(inv); err != nil || s != x.Is {
			t.Fatalf("%s: %q %v", x.Name, s, err)
		}
	}
	for _, x := range v.Invalid {
		if _, err := ParseInvite(x.Text); !errors.Is(err, ErrInvite) {
			t.Fatalf("%s: accepted", x.Name)
		}
	}
	for _, x := range v.SAS {
		n := InviteSAS(unhexT(t, x.Code), PeerID(unhexT(t, x.PeerA)), PeerID(unhexT(t, x.PeerB)))
		if n != x.SAS || InviteSASText(n) != x.Text {
			t.Fatalf("%s: %d", x.Name, n)
		}
	}
	if InviteSASText(7) != "000 007" {
		t.Fatal("leading zeros")
	}
}

// The flag bits of a read invite (EL6): unknown ones are kept, so the text stays the same.
func TestInviteFlags(t *testing.T) {
	id, err := NewIdentity(bytes.Repeat([]byte{1}, 32), ProfileClassic)
	if err != nil {
		t.Fatal(err)
	}
	inv := Invite{PeerID: id.PeerID, Code: make([]byte, 16), Expires: 1, Flags: 0x80 | InviteMutual}
	s, err := InviteText(inv)
	if err != nil {
		t.Fatal(err)
	}
	got, err := ParseInvite(s)
	if err != nil || got.Flags&InviteMutual == 0 || got.Flags&InviteConfirm != 0 || got.Flags != inv.Flags {
		t.Fatalf("%+v %v", got, err)
	}
}

// Invitation addresses: record first, then the bound listen addresses without 0.0.0.0 and ::
// (PLANUNG BA8).
func TestInviteCandidatesWithListen(t *testing.T) {
	s := NewAdmin(PeerID(peerOf(1)), ProfileClassic, 0, nil, time.Now())
	if c := s.InviteCandidates(); len(c) != 0 {
		t.Fatal("no record, no listen: no address", c)
	}
	var bound []netip.AddrPort
	for _, a := range []string{"127.0.0.1:4100", "0.0.0.0:4101", "[::]:4102", "203.0.113.5:4001", "[fe80::1]:4103"} {
		bound = append(bound, netip.MustParseAddrPort(a))
	}
	s.SetListen(ListenMultiaddrs(bound))
	rec, _ := ParseMultiaddr("/ip4/203.0.113.5/tcp/4001")
	s.SetReach(ReachPublic, [][]byte{rec})
	texts := func() (got []string) {
		for _, b := range s.InviteCandidates() {
			txt, _ := MultiaddrText(b)
			got = append(got, txt)
		}
		return got
	}
	want := []string{"/ip4/203.0.113.5/tcp/4001", "/ip4/127.0.0.1/tcp/4100", "/ip6/fe80::1/tcp/4103"}
	if got := texts(); !slices.Equal(got, want) {
		t.Fatal(got)
	}
	// behind a NAT the own record names the relay too (13.3): it comes only once (4c.9)
	relay := "/ip4/203.0.113.10/tcp/4100/alg-relay/" + PeerIDText(PeerID(peerOf(2)))
	s.SetRelays([]string{relay})
	s.SetReserved(0, true)
	ra, _ := ParseMultiaddr(relay)
	s.SetReach(ReachPrivate, [][]byte{rec, ra})
	if got := texts(); !slices.Equal(got, append([]string{relay}, want...)) {
		t.Fatal(got)
	}
}
