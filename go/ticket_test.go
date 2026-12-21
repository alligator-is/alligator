package alligator

import (
	"bytes"
	"encoding/hex"
	"testing"
)

func TestTicketVectors(t *testing.T) {
	var v struct {
		Valid []struct {
			Name     string   `json:"name"`
			Seed     string   `json:"seed"`
			Profile  string   `json:"profile"`
			Addrs    []string `json:"addrs"`
			StaticEK bool     `json:"static_ek"`
			PeerID   string   `json:"peer_id"`
			Text     string   `json:"text"`
		} `json:"valid"`
		Aliases []struct {
			Name string `json:"name"`
			Text string `json:"text"`
			Is   string `json:"is"`
		} `json:"aliases"`
		Invalid []struct {
			Name string `json:"name"`
			Text string `json:"text"`
		} `json:"invalid"`
	}
	readJSON(t, "../spec/vectors/ticket.json", &v)
	for _, x := range v.Valid {
		p := ProfileClassic
		if x.Profile == "pq" {
			p = ProfilePQ
		}
		id, err := NewIdentity(unhexT(t, x.Seed), p)
		if err != nil {
			t.Fatal(err)
		}
		tk := Ticket{PeerID: id.PeerID}
		for _, a := range x.Addrs {
			tk.Addrs = append(tk.Addrs, mustMa(t, a))
		}
		if x.StaticEK {
			tk.StaticEK = id.MLKEM.EncapsulationKey().Bytes()
		}
		s, err := TicketText(tk)
		if err != nil || s != x.Text {
			t.Fatalf("%s: %v", x.Name, err)
		}
		got, err := ParseTicket(s)
		if err != nil || hex.EncodeToString([]byte(got.PeerID)) != x.PeerID || len(got.Addrs) != len(tk.Addrs) || (got.StaticEK != nil) != x.StaticEK {
			t.Fatalf("%s: read %v", x.Name, err)
		}
		for i := range got.Addrs {
			if !bytes.Equal(got.Addrs[i], tk.Addrs[i]) {
				t.Fatalf("%s: address %d", x.Name, i)
			}
		}
	}
	for _, x := range v.Aliases {
		got, err := ParseTicket(x.Text)
		if err != nil {
			t.Fatalf("%s: %v", x.Name, err)
		}
		if s, _ := TicketText(got); s != x.Is {
			t.Fatalf("%s: different ticket", x.Name)
		}
	}
	for _, x := range v.Invalid {
		if _, err := ParseTicket(x.Text); err == nil {
			t.Errorf("accepted: %s", x.Name)
		}
	}
}
