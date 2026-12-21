package wire

import (
	"bytes"
	"encoding/hex"
	"encoding/json"
	"os"
	"testing"
)

type identityFile struct {
	Identities []struct {
		Seed          string `json:"seed"`
		Ed25519Public string `json:"ed25519_public"`
		X25519Private string `json:"x25519_private"`
		X25519Public  string `json:"x25519_public"`
		Classic       struct {
			PeerID string `json:"peer_id"`
			Text   string `json:"text"`
		} `json:"classic"`
		PQ struct {
			MLKEMSeed   string `json:"mlkem_seed"`
			MLKEMEk     string `json:"mlkem_ek"`
			MLKEMEkHash string `json:"mlkem_ek_hash"`
			PeerID      string `json:"peer_id"`
			Text        string `json:"text"`
		} `json:"pq"`
	} `json:"identities"`
	TextValid []struct {
		Text   string `json:"text"`
		PeerID string `json:"peer_id"`
	} `json:"text_valid"`
	InvalidIDs []struct {
		PeerID string `json:"peer_id"`
		Reason string `json:"reason"`
	} `json:"invalid_peer_ids"`
	InvalidTexts []struct {
		Text   string `json:"text"`
		Reason string `json:"reason"`
	} `json:"invalid_texts"`
	StaticKeyBad []struct {
		PeerIDOf  int    `json:"peer_id_of"`
		MLKEMEkOf int    `json:"mlkem_ek_of"`
		Profile   string `json:"profile"`
	} `json:"static_key_mismatch"`
}

func loadIdentityVectors(t *testing.T) identityFile {
	t.Helper()
	b, err := os.ReadFile("../vectors/identity.json")
	if err != nil {
		t.Fatal(err)
	}
	var f identityFile
	if err := json.Unmarshal(b, &f); err != nil {
		t.Fatal(err)
	}
	return f
}

func hx(t *testing.T, s string) []byte {
	t.Helper()
	b, err := hex.DecodeString(s)
	if err != nil {
		t.Fatal(err)
	}
	return b
}

func eq(t *testing.T, what string, got []byte, want string) {
	t.Helper()
	if hex.EncodeToString(got) != want {
		t.Errorf("%s: %x, erwartet %s", what, got, want)
	}
}

func TestIdentityVectors(t *testing.T) {
	f := loadIdentityVectors(t)
	for _, v := range f.Identities {
		seed := hx(t, v.Seed)
		c, err := NewIdentity(seed, ProfileClassic)
		if err != nil {
			t.Fatal(err)
		}
		q, err := NewIdentity(seed, ProfilePQ)
		if err != nil {
			t.Fatal(err)
		}
		eq(t, "ed25519", PeerIDEd25519(c.PeerID), v.Ed25519Public)
		eq(t, "x25519 privat", X25519Private(seed), v.X25519Private)
		eq(t, "x25519 öffentlich", PeerIDX25519(c.PeerID), v.X25519Public)
		eq(t, "x25519 öffentlich (pq)", PeerIDX25519(q.PeerID), v.X25519Public)
		eq(t, "classic peer-id", []byte(c.PeerID), v.Classic.PeerID)
		eq(t, "mlkem seed", MLKEMSeed(seed), v.PQ.MLKEMSeed)
		eq(t, "mlkem ek", q.MLKEM.EncapsulationKey().Bytes(), v.PQ.MLKEMEk)
		eq(t, "pq peer-id", []byte(q.PeerID), v.PQ.PeerID)
		if PeerIDText(c.PeerID) != v.Classic.Text || PeerIDText(q.PeerID) != v.PQ.Text {
			t.Errorf("Textform falsch")
		}
		for _, s := range []string{v.Classic.Text, v.PQ.Text} {
			p, err := ParsePeerIDText(s)
			if err != nil {
				t.Errorf("Textform abgelehnt: %v", err)
			}
			if _, err := ParsePeerID([]byte(p)); err != nil {
				t.Errorf("Peer-ID abgelehnt: %v", err)
			}
		}
		if err := VerifyStaticKey(q.PeerID, hx(t, v.PQ.MLKEMEk)); err != nil {
			t.Errorf("statischer Schlüssel abgelehnt: %v", err)
		}
	}
	for _, v := range f.TextValid {
		p, err := ParsePeerIDText(v.Text)
		if err != nil || !bytes.Equal([]byte(p), hx(t, v.PeerID)) {
			t.Errorf("Textform %q: %v", v.Text, err)
		}
	}
	for _, v := range f.InvalidIDs {
		if _, err := ParsePeerID(hx(t, v.PeerID)); err == nil {
			t.Errorf("ungültige Peer-ID angenommen (%s): %s", v.Reason, v.PeerID)
		}
	}
	for _, v := range f.InvalidTexts {
		if _, err := ParsePeerIDText(v.Text); err == nil {
			t.Errorf("ungültige Textform angenommen (%s): %q", v.Reason, v.Text)
		}
	}
	for _, v := range f.StaticKeyBad {
		var p []byte
		if v.Profile == "classic" {
			p = hx(t, f.Identities[v.PeerIDOf].Classic.PeerID)
		} else {
			p = hx(t, f.Identities[v.PeerIDOf].PQ.PeerID)
		}
		if VerifyStaticKey(PeerID(p), hx(t, f.Identities[v.MLKEMEkOf].PQ.MLKEMEk)) == nil {
			t.Errorf("falscher statischer Schlüssel angenommen")
		}
	}
}

func TestSeedLength(t *testing.T) {
	if _, err := NewIdentity(make([]byte, 31), ProfilePQ); err != ErrSeedLength {
		t.Errorf("31-Byte-Seed angenommen")
	}
}
