package wire

import (
	"bytes"
	"encoding/json"
	"os"
	"testing"

	"github.com/flynn/noise"
)

type noiseVecFile struct {
	Cases []struct {
		Name             string `json:"name"`
		AppKey           string `json:"app_key"`
		Prologue         string `json:"prologue"`
		InitSeed         string `json:"init_seed"`
		InitEphemeral    string `json:"init_ephemeral"`
		InitRemotePeerID string `json:"init_remote_peer_id"`
		RespSeed         string `json:"resp_seed"`
		RespEphemeral    string `json:"resp_ephemeral"`
		HandshakeHash    string `json:"handshake_hash"`
		K1               string `json:"k1"`
		K2               string `json:"k2"`
		Messages         []struct {
			Payload    string `json:"payload"`
			Ciphertext string `json:"ciphertext"`
		} `json:"messages"`
		WrongAppKey  string `json:"wrong_app_key"`
		WrongProfile string `json:"wrong_profile"`
	} `json:"cases"`
	SmallOrder []struct {
		U string `json:"u"`
	} `json:"remote_static_small_order"`
}

func readJSON(t *testing.T, path string, v any) {
	t.Helper()
	b, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal(b, v); err != nil {
		t.Fatal(err)
	}
}

func TestNoiseVectors(t *testing.T) {
	var f noiseVecFile
	readJSON(t, "../vectors/noise-ik.json", &f)
	for _, c := range f.Cases {
		eq(t, c.Name+" prologue", Prologue(ProfileClassic, c.AppKey), c.Prologue)
		remote, err := ParsePeerID(hx(t, c.InitRemotePeerID))
		if err != nil {
			t.Fatal(err)
		}
		hi, err := NewInitiator(HandshakeConfig{Profile: ProfileClassic, AppKey: c.AppKey, Seed: hx(t, c.InitSeed), Remote: remote, Random: bytes.NewReader(hx(t, c.InitEphemeral))})
		if err != nil {
			t.Fatal(err)
		}
		hr, err := NewResponder(HandshakeConfig{Profile: ProfileClassic, AppKey: c.AppKey, Seed: hx(t, c.RespSeed), Random: bytes.NewReader(hx(t, c.RespEphemeral))})
		if err != nil {
			t.Fatal(err)
		}
		m := c.Messages
		m1, _, err := WriteHandshake(hi, true, hx(t, m[0].Payload))
		if err != nil {
			t.Fatal(err)
		}
		eq(t, c.Name+" nachricht 1", m1, m[0].Ciphertext)
		if p, _, err := ReadHandshake(hr, false, m1); err != nil || !bytes.Equal(p, hx(t, m[0].Payload)) {
			t.Fatalf("%s: HELLO_I: %v", c.Name, err)
		}
		m2, tr, err := WriteHandshake(hr, false, hx(t, m[1].Payload))
		if err != nil {
			t.Fatal(err)
		}
		eq(t, c.Name+" nachricht 2", m2, m[1].Ciphertext)
		_, ti, err := ReadHandshake(hi, true, m2)
		if err != nil {
			t.Fatal(err)
		}
		eq(t, c.Name+" hash", ti.HandshakeHash, c.HandshakeHash)
		k1, k2 := ti.Send.UnsafeKey(), ti.Recv.UnsafeKey()
		eq(t, c.Name+" k1", k1[:], c.K1)
		eq(t, c.Name+" k2", k2[:], c.K2)
		for i, x := range m[2:] {
			from, to := ti, tr
			if i%2 == 1 {
				from, to = tr, ti
			}
			ct, err := from.Send.Encrypt(nil, nil, hx(t, x.Payload))
			if err != nil {
				t.Fatal(err)
			}
			eq(t, c.Name+" transport", ct, x.Ciphertext)
			if _, err := to.Recv.Decrypt(nil, nil, ct); err != nil {
				t.Fatal(err)
			}
		}
		for _, wrong := range []HandshakeConfig{
			{Profile: ProfileClassic, AppKey: c.WrongAppKey, Seed: hx(t, c.RespSeed)},
			{Profile: ProfilePQ, AppKey: c.AppKey, Seed: hx(t, c.RespSeed)},
		} {
			hw, _ := NewResponder(wrong)
			if _, _, err := ReadHandshake(hw, false, hx(t, m[0].Ciphertext)); err == nil {
				t.Errorf("%s: falscher appKey/Profil angenommen", c.Name)
			}
		}
		// Veränderte Nachricht 1 wird abgelehnt.
		bad := hx(t, m[0].Ciphertext)
		bad[len(bad)-1] ^= 1
		hb, _ := NewResponder(HandshakeConfig{Profile: ProfileClassic, AppKey: c.AppKey, Seed: hx(t, c.RespSeed)})
		if _, _, err := ReadHandshake(hb, false, bad); err == nil {
			t.Errorf("%s: veränderte Nachricht angenommen", c.Name)
		}
	}
	for _, s := range f.SmallOrder {
		hs, err := NewInitiatorRaw(make([]byte, 32), ProfileClassic, "", hx(t, s.U))
		if err != nil {
			t.Fatal(err)
		}
		if _, _, err := WriteHandshake(hs, true, nil); err == nil {
			t.Errorf("DH mit kleiner Ordnung angenommen: %s", s.U)
		}
	}
}

// TestCacophony prüft flynn/noise gegen den IK-Vektor aus cacophony.
func TestCacophony(t *testing.T) {
	var f struct {
		Vectors []struct {
			InitPrologue     string `json:"init_prologue"`
			InitStatic       string `json:"init_static"`
			InitEphemeral    string `json:"init_ephemeral"`
			InitRemoteStatic string `json:"init_remote_static"`
			RespPrologue     string `json:"resp_prologue"`
			RespStatic       string `json:"resp_static"`
			RespEphemeral    string `json:"resp_ephemeral"`
			HandshakeHash    string `json:"handshake_hash"`
			Messages         []struct {
				Payload    string `json:"payload"`
				Ciphertext string `json:"ciphertext"`
			} `json:"messages"`
		} `json:"vectors"`
	}
	readJSON(t, "../vectors/cacophony-ik.json", &f)
	for _, v := range f.Vectors {
		kp := func(priv string) noise.DHKey {
			k, err := noise.DH25519.GenerateKeypair(bytes.NewReader(hx(t, priv)))
			if err != nil {
				t.Fatal(err)
			}
			return k
		}
		hi, _ := noise.NewHandshakeState(noise.Config{CipherSuite: noiseSuite, Pattern: noise.HandshakeIK, Initiator: true,
			Prologue: hx(t, v.InitPrologue), StaticKeypair: kp(v.InitStatic), PeerStatic: hx(t, v.InitRemoteStatic), Random: bytes.NewReader(hx(t, v.InitEphemeral))})
		hr, _ := noise.NewHandshakeState(noise.Config{CipherSuite: noiseSuite, Pattern: noise.HandshakeIK,
			Prologue: hx(t, v.RespPrologue), StaticKeypair: kp(v.RespStatic), Random: bytes.NewReader(hx(t, v.RespEphemeral))})
		m1, _, _, err := hi.WriteMessage(nil, hx(t, v.Messages[0].Payload))
		if err != nil {
			t.Fatal(err)
		}
		eq(t, "cacophony 1", m1, v.Messages[0].Ciphertext)
		hr.ReadMessage(nil, m1)
		m2, r1, r2, _ := hr.WriteMessage(nil, hx(t, v.Messages[1].Payload))
		eq(t, "cacophony 2", m2, v.Messages[1].Ciphertext)
		_, i1, i2, err := hi.ReadMessage(nil, m2)
		if err != nil {
			t.Fatal(err)
		}
		eq(t, "cacophony hash", hi.ChannelBinding(), v.HandshakeHash)
		for i, x := range v.Messages[2:] {
			cs := i1
			if i%2 == 1 {
				cs = r2
			}
			ct, _ := cs.Encrypt(nil, nil, hx(t, x.Payload))
			eq(t, "cacophony transport", ct, x.Ciphertext)
		}
		_, _ = r1, i2
	}
}
