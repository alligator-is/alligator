package main

import (
	"bytes"

	alligator "alligator.is/go"
	"golang.org/x/crypto/blake2s"
)

type noiseMsg struct {
	Payload    string `json:"payload"`
	Ciphertext string `json:"ciphertext"`
}

type noiseCase struct {
	Name               string     `json:"name"`
	Profile            string     `json:"profile"`
	AppKey             string     `json:"app_key"`
	Prologue           string     `json:"prologue"`
	InitSeed           string     `json:"init_seed"`
	InitStatic         string     `json:"init_static"`
	InitEphemeral      string     `json:"init_ephemeral"`
	InitRemotePeerID   string     `json:"init_remote_peer_id"`
	RespSeed           string     `json:"resp_seed"`
	RespStatic         string     `json:"resp_static"`
	RespEphemeral      string     `json:"resp_ephemeral"`
	HandshakeHash      string     `json:"handshake_hash"`
	K1                 string     `json:"k1"`
	K2                 string     `json:"k2"`
	Messages           []noiseMsg `json:"messages"`
	WrongAppKeyFails   string     `json:"wrong_app_key"`
	WrongProfilePrefix string     `json:"wrong_profile"`
}

type smallOrderCase struct {
	U      string `json:"u"`
	Reason string `json:"reason"`
}

type noiseFile struct {
	Comment    []string         `json:"comment"`
	Protocol   string           `json:"protocol"`
	Cases      []noiseCase      `json:"cases"`
	SmallOrder []smallOrderCase `json:"remote_static_small_order"`
}

// helloClassic builds HELLO_I or HELLO_R in profile classic without tokens (SPEC 4):
// CBOR [features, peer-id, manifest-hash] or [features, manifest-hash].
func helloClassic(peerID []byte, manifestHash []byte) []byte {
	var b []byte
	if peerID != nil {
		b = append(b, 0x83, 0x00, 0x58, byte(len(peerID)))
		b = append(b, peerID...)
	} else {
		b = append(b, 0x82, 0x00)
	}
	b = append(b, 0x50)
	return append(b, manifestHash...)
}

func fixed(label string) []byte {
	h := blake2s.Sum256([]byte(label))
	return h[:]
}

func noiseVectors(ids []alligator.Identity) noiseFile {
	f := noiseFile{
		Comment: []string{
			"Alligator v2, SPEC section 4 (Noise IK). Generated with go/cmd/vectors (flynn/noise v1.1.0).",
			"Static keys: init_static/resp_static = x25519_private(seed) (SPEC 1). The initiator knows the target via init_remote_peer_id.",
			"Ephemeral keys are fixed private X25519 keys. messages[0..1] are the handshake messages with HELLO_I/HELLO_R (profile classic, without tokens, metadata level 0), followed by transport messages alternating initiator → responder and back.",
			"k1 = key initiator → responder, k2 = responder → initiator (Noise Split).",
			"wrong_app_key: a responder with this appKey MUST reject messages[0]. wrong_profile: likewise a responder with this profile.",
			"remote_static_small_order: an initiator with this static key of the target MUST abort (DH result of all zeros).",
		},
		Protocol: alligator.NoiseProtocol,
	}
	type pair struct {
		name     string
		ini, res int
		appKey   string
		mh       string
	}
	pairs := []pair{
		{"classic-1", 1, 3, "alligator-test", "00112233445566778899aabbccddeeff"},
		{"classic-2", 3, 2, "", "ffeeddccbbaa99887766554433221100"},
	}
	for _, p := range pairs {
		ini, res := ids[p.ini], ids[p.res]
		iniSeed, resSeed := ini.Seed[:], res.Seed[:]
		ci, _ := alligator.NewIdentity(iniSeed, alligator.ProfileClassic)
		cr, _ := alligator.NewIdentity(resSeed, alligator.ProfileClassic)
		ei, er := fixed(p.name+" ephemeral i"), fixed(p.name+" ephemeral r")
		mh := unhex(p.mh)
		hi, err := alligator.NewInitiator(alligator.HandshakeConfig{Profile: alligator.ProfileClassic, AppKey: p.appKey, Seed: iniSeed, Remote: cr.PeerID, Random: bytes.NewReader(ei)})
		must(err)
		hr, err := alligator.NewResponder(alligator.HandshakeConfig{Profile: alligator.ProfileClassic, AppKey: p.appKey, Seed: resSeed, Random: bytes.NewReader(er)})
		must(err)
		helloI := helloClassic([]byte(ci.PeerID), mh)
		helloR := helloClassic(nil, mh)
		m1, _, err := alligator.WriteHandshake(hi, true, helloI)
		must(err)
		got, _, err := alligator.ReadHandshake(hr, false, m1)
		must(err)
		if !bytes.Equal(got, helloI) {
			panic("HELLO_I")
		}
		m2, tr, err := alligator.WriteHandshake(hr, false, helloR)
		must(err)
		got, ti, err := alligator.ReadHandshake(hi, true, m2)
		must(err)
		if !bytes.Equal(got, helloR) || ti == nil || tr == nil {
			panic("HELLO_R")
		}
		if len(m1) != 151 || len(m2) != 67 {
			panic("size of the handshake messages deviates from SPEC 4")
		}
		if !bytes.Equal(ti.HandshakeHash, tr.HandshakeHash) {
			panic("handshake hash")
		}
		k1, k2 := ti.Send.UnsafeKey(), ti.Recv.UnsafeKey()
		c := noiseCase{
			Name: p.name, Profile: "classic", AppKey: p.appKey,
			Prologue: h(alligator.Prologue(alligator.ProfileClassic, p.appKey)),
			InitSeed: h(iniSeed), InitStatic: h(alligator.X25519Private(iniSeed)), InitEphemeral: h(ei),
			InitRemotePeerID: h([]byte(cr.PeerID)),
			RespSeed:         h(resSeed), RespStatic: h(alligator.X25519Private(resSeed)), RespEphemeral: h(er),
			HandshakeHash: h(ti.HandshakeHash), K1: h(k1[:]), K2: h(k2[:]),
			Messages:         []noiseMsg{{h(helloI), h(m1)}, {h(helloR), h(m2)}},
			WrongAppKeyFails: p.appKey + "x", WrongProfilePrefix: "pq",
		}
		transportPayloads := [][]byte{[]byte("erster Aufruf"), []byte("Antwort"), {}, bytes.Repeat([]byte{0xab}, 300)}
		for i, pl := range transportPayloads {
			from, to := ti, tr
			if i%2 == 1 {
				from, to = tr, ti
			}
			ct, err := from.Send.Encrypt(nil, nil, pl)
			must(err)
			back, err := to.Recv.Decrypt(nil, nil, ct)
			must(err)
			if !bytes.Equal(back, pl) {
				panic("Transport")
			}
			c.Messages = append(c.Messages, noiseMsg{h(pl), h(ct)})
		}
		// Wrong appKey and wrong profile make message 1 fail.
		for _, wrong := range []alligator.HandshakeConfig{
			{Profile: alligator.ProfileClassic, AppKey: c.WrongAppKeyFails, Seed: resSeed},
			{Profile: alligator.ProfilePQ, AppKey: p.appKey, Seed: resSeed},
		} {
			hw, err := alligator.NewResponder(wrong)
			must(err)
			if _, _, err := alligator.ReadHandshake(hw, false, m1); err == nil {
				panic("wrong appKey/profile accepted")
			}
		}
		f.Cases = append(f.Cases, c)
	}
	// Small order on the Montgomery curve: DH yields all zeros.
	for _, u := range []smallOrderCase{
		{"0000000000000000000000000000000000000000000000000000000000000000", "u = 0"},
		{"0100000000000000000000000000000000000000000000000000000000000000", "u = 1"},
		{"e0eb7a7c3b41b8ae1656e3faf19fc46ada098deb9c32b1fd866205165f49b800", "order 8"},
		{"5f9c95bca3508c24b1d0b1559c83ef5b04445cc4581c8e86d8224eddd09f1157", "order 8"},
		{"ecffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f", "u = p − 1"},
	} {
		hs, err := alligator.NewInitiatorRaw(ids[1].Seed[:], alligator.ProfileClassic, "", unhex(u.U))
		must(err)
		if _, _, err := alligator.WriteHandshake(hs, true, nil); err == nil {
			panic("DH with small order accepted: " + u.Reason)
		}
		f.SmallOrder = append(f.SmallOrder, u)
	}
	return f
}
