package alligator

import (
	"bytes"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"os"
	"testing"
)

type dhtBlindVecFile struct {
	Valid []struct {
		Name, Seed, Profile, Message, Signature string
		PeerID                                  string `json:"peer_id"`
		AppKey                                  string `json:"app_key"`
		KNet                                    string `json:"k_net"`
		Day                                     uint32
		Factor                                  string
		BlindKey                                string `json:"blind_key"`
		BlindScalar                             string `json:"blind_scalar"`
		BlindPrefix                             string `json:"blind_prefix"`
	}
	Factors []struct {
		Name, Seed, Raw, Factor, Message, Signature string
		BlindKey                                    string `json:"blind_key"`
		BlindScalar                                 string `json:"blind_scalar"`
	}
	RejectedKeys  []struct{ Name, Key string } `json:"rejected_keys"`
	BadSignatures []struct {
		Name, Message, Signature string
		BlindKey                 string `json:"blind_key"`
	} `json:"bad_signatures"`
}

func TestDHTBlindVectors(t *testing.T) {
	raw, err := os.ReadFile("../spec/vectors/dht-blind.json")
	if err != nil {
		t.Fatal(err)
	}
	var v dhtBlindVecFile
	if err := json.Unmarshal(raw, &v); err != nil {
		t.Fatal(err)
	}
	un := func(s string) []byte {
		b, err := hex.DecodeString(s)
		if err != nil {
			t.Fatal(err)
		}
		return b
	}
	eq := func(name, what string, got []byte, want string) {
		t.Helper()
		if hex.EncodeToString(got) != want {
			t.Errorf("%s: %s = %x, want %s", name, what, got, want)
		}
	}
	for _, x := range v.Valid {
		peer, err := ParsePeerID(un(x.PeerID))
		if err != nil {
			t.Fatal(err)
		}
		eq(x.Name, "k_net", NetKey(x.AppKey), x.KNet)
		h := DHTBlindFactor(un(x.KNet), peer, x.Day)
		eq(x.Name, "factor", h, x.Factor)
		pub, err := BlindPublicKey(PeerIDEd25519(peer), h)
		if err != nil {
			t.Fatal(err)
		}
		eq(x.Name, "blind_key", pub, x.BlindKey)
		k, err := NewBlindedKey(un(x.Seed), h)
		if err != nil {
			t.Fatal(err)
		}
		eq(x.Name, "public key", k.PublicKey[:], x.BlindKey)
		eq(x.Name, "scalar", k.Scalar[:], x.BlindScalar)
		eq(x.Name, "prefix", k.Prefix[:], x.BlindPrefix)
		sig, err := SignBlinded(k, un(x.Message))
		if err != nil {
			t.Fatal(err)
		}
		eq(x.Name, "signature", sig, x.Signature)
		if !VerifyEd25519(un(x.Signature), un(x.Message), un(x.BlindKey)) || VerifyEd25519(un(x.Signature), un(x.Message), PeerIDEd25519(peer)) {
			t.Errorf("%s: check of the signature", x.Name)
		}
	}
	for _, x := range v.Factors {
		k, err := NewBlindedKey(un(x.Seed), un(x.Raw))
		if err != nil {
			t.Fatal(err)
		}
		id, _ := NewIdentity(un(x.Seed), ProfileClassic)
		pub, err := BlindPublicKey(PeerIDEd25519(id.PeerID), un(x.Factor))
		if err != nil {
			t.Fatal(err)
		}
		eq(x.Name, "blind_key", pub, x.BlindKey)
		eq(x.Name, "public key", k.PublicKey[:], x.BlindKey)
		eq(x.Name, "scalar", k.Scalar[:], x.BlindScalar)
		sig, _ := SignBlinded(k, un(x.Message))
		eq(x.Name, "signature", sig, x.Signature)
		if !VerifyEd25519(sig, un(x.Message), pub) {
			t.Errorf("%s: signature rejected", x.Name)
		}
	}
	for _, x := range v.RejectedKeys {
		if _, err := BlindPublicKey(un(x.Key), make([]byte, 32)); err == nil {
			t.Errorf("blinded: %s", x.Name)
		}
	}
	for _, x := range v.BadSignatures {
		if VerifyEd25519(un(x.Signature), un(x.Message), un(x.BlindKey)) {
			t.Errorf("accepted: %s", x.Name)
		}
	}
	if len(v.Valid) < 5 || len(v.Factors) < 4 || len(v.RejectedKeys) < 5 || len(v.BadSignatures) < 8 {
		t.Error("vectors missing")
	}
}

// TestDHTBlindRandom: both ways to the blinded key agree, and the signature passes the check.
func TestDHTBlindRandom(t *testing.T) {
	for range 200 {
		b := make([]byte, 96)
		rand.Read(b)
		id, _ := NewIdentity(b[:32], ProfileClassic)
		k, err := NewBlindedKey(b[:32], b[32:64])
		if err != nil {
			t.Fatal(err)
		}
		pub, err := BlindPublicKey(PeerIDEd25519(id.PeerID), b[32:64])
		if err != nil || !bytes.Equal(pub, k.PublicKey[:]) {
			t.Fatalf("%x: %x != %x (%v)", b, pub, k.PublicKey, err)
		}
		sig, err := SignBlinded(k, b[64:])
		if err != nil || !VerifyEd25519(sig, b[64:], pub) {
			t.Fatalf("%x: signature rejected (%v)", b, err)
		}
	}
	if _, err := BlindPublicKey(make([]byte, 32), make([]byte, 31)); err != ErrBlindFactor {
		t.Error("factor of 31 bytes accepted")
	}
	if _, err := NewBlindedKey(make([]byte, 31), make([]byte, 32)); err != ErrSeedLength {
		t.Error("seed of 31 bytes accepted")
	}
}
