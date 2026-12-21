package main

import (
	"bytes"

	wire "alligator-wire"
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

// helloClassic baut HELLO_I bzw. HELLO_R im Profil classic ohne Tokens (SPEC 4):
// CBOR [features, peer-id, manifest-hash] bzw. [features, manifest-hash].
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

func noiseVectors(ids []wire.Identity) noiseFile {
	f := noiseFile{
		Comment: []string{
			"Alligator Wire v2, SPEC Abschnitt 4 (Noise IK). Erzeugt mit go/cmd/vectors (flynn/noise v1.1.0).",
			"Statische Schlüssel: init_static/resp_static = x25519_private(seed) (SPEC 1). Der Initiator kennt das Ziel über init_remote_peer_id.",
			"Ephemeral-Keys sind feste private X25519-Schlüssel. messages[0..1] sind die Handshake-Nachrichten mit HELLO_I/HELLO_R (Profil classic, ohne Tokens, Metadaten-Stufe 0), danach Transport-Nachrichten abwechselnd Initiator → Responder und zurück.",
			"k1 = Schlüssel Initiator → Responder, k2 = Responder → Initiator (Noise Split).",
			"wrong_app_key: ein Responder mit diesem appKey MUSS messages[0] ablehnen. wrong_profile: ebenso ein Responder mit diesem Profil.",
			"remote_static_small_order: ein Initiator mit diesem statischen Schlüssel des Ziels MUSS abbrechen (DH-Ergebnis aus lauter Nullen).",
		},
		Protocol: wire.NoiseProtocol,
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
		ci, _ := wire.NewIdentity(iniSeed, wire.ProfileClassic)
		cr, _ := wire.NewIdentity(resSeed, wire.ProfileClassic)
		ei, er := fixed(p.name+" ephemeral i"), fixed(p.name+" ephemeral r")
		mh := unhex(p.mh)
		hi, err := wire.NewInitiator(wire.HandshakeConfig{Profile: wire.ProfileClassic, AppKey: p.appKey, Seed: iniSeed, Remote: cr.PeerID, Random: bytes.NewReader(ei)})
		must(err)
		hr, err := wire.NewResponder(wire.HandshakeConfig{Profile: wire.ProfileClassic, AppKey: p.appKey, Seed: resSeed, Random: bytes.NewReader(er)})
		must(err)
		helloI := helloClassic([]byte(ci.PeerID), mh)
		helloR := helloClassic(nil, mh)
		m1, _, err := wire.WriteHandshake(hi, true, helloI)
		must(err)
		got, _, err := wire.ReadHandshake(hr, false, m1)
		must(err)
		if !bytes.Equal(got, helloI) {
			panic("HELLO_I")
		}
		m2, tr, err := wire.WriteHandshake(hr, false, helloR)
		must(err)
		got, ti, err := wire.ReadHandshake(hi, true, m2)
		must(err)
		if !bytes.Equal(got, helloR) || ti == nil || tr == nil {
			panic("HELLO_R")
		}
		if len(m1) != 151 || len(m2) != 67 {
			panic("Größe der Handshake-Nachrichten weicht von SPEC 4 ab")
		}
		if !bytes.Equal(ti.HandshakeHash, tr.HandshakeHash) {
			panic("Handshake-Hash")
		}
		k1, k2 := ti.Send.UnsafeKey(), ti.Recv.UnsafeKey()
		c := noiseCase{
			Name: p.name, Profile: "classic", AppKey: p.appKey,
			Prologue: h(wire.Prologue(wire.ProfileClassic, p.appKey)),
			InitSeed: h(iniSeed), InitStatic: h(wire.X25519Private(iniSeed)), InitEphemeral: h(ei),
			InitRemotePeerID: h([]byte(cr.PeerID)),
			RespSeed:         h(resSeed), RespStatic: h(wire.X25519Private(resSeed)), RespEphemeral: h(er),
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
		// Falscher appKey und falsches Profil lassen Nachricht 1 scheitern.
		for _, wrong := range []wire.HandshakeConfig{
			{Profile: wire.ProfileClassic, AppKey: c.WrongAppKeyFails, Seed: resSeed},
			{Profile: wire.ProfilePQ, AppKey: p.appKey, Seed: resSeed},
		} {
			hw, err := wire.NewResponder(wrong)
			must(err)
			if _, _, err := wire.ReadHandshake(hw, false, m1); err == nil {
				panic("falscher appKey/Profil angenommen")
			}
		}
		f.Cases = append(f.Cases, c)
	}
	// Kleine Ordnung auf der Montgomery-Kurve: DH ergibt lauter Nullen.
	for _, u := range []smallOrderCase{
		{"0000000000000000000000000000000000000000000000000000000000000000", "u = 0"},
		{"0100000000000000000000000000000000000000000000000000000000000000", "u = 1"},
		{"e0eb7a7c3b41b8ae1656e3faf19fc46ada098deb9c32b1fd866205165f49b800", "Ordnung 8"},
		{"5f9c95bca3508c24b1d0b1559c83ef5b04445cc4581c8e86d8224eddd09f1157", "Ordnung 8"},
		{"ecffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f", "u = p − 1"},
	} {
		hs, err := wire.NewInitiatorRaw(ids[1].Seed[:], wire.ProfileClassic, "", unhex(u.U))
		must(err)
		if _, _, err := wire.WriteHandshake(hs, true, nil); err == nil {
			panic("DH mit kleiner Ordnung angenommen: " + u.Reason)
		}
		f.SmallOrder = append(f.SmallOrder, u)
	}
	return f
}
