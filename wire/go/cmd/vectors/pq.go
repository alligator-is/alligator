package main

import (
	"bytes"
	"crypto/mlkem"
	"crypto/mlkem/mlkemtest"

	wire "alligator-wire"
)

// Vektoren für den Handshake im Profil pq (SPEC 4.1). Unabhängig vom Ablauf in wire
// berechnet: HELLOs, Noise-Nachrichten, Split-Schlüssel und k1', k2'.

type pqCase struct {
	Name     string `json:"name"`
	AppKey   string `json:"app_key"`
	Features string `json:"features"`
	Outcome  string `json:"outcome"`

	InitSeed      string `json:"init_seed"`
	InitEphemeral string `json:"init_ephemeral"`
	InitKEMRandom string `json:"init_kem_random"`
	// Zustand des Caches beim Initiator: kennt ek-r, und ob der Responder ek-i kennt.
	InitHasRespKey bool `json:"init_has_resp_key"`
	InitRespKnows  bool `json:"init_resp_knows_key"`

	RespSeed      string `json:"resp_seed"`
	RespEphemeral string `json:"resp_ephemeral"`
	RespKEMRandom string `json:"resp_kem_random"`
	// Zustand des Caches beim Responder: kennt ek-i.
	RespHasInitKey bool `json:"resp_has_init_key"`

	ManifestHash string   `json:"manifest_hash"`
	HelloI       string   `json:"hello_i"`
	HelloR       string   `json:"hello_r"`
	Messages     []string `json:"messages"`
	Sizes        []int    `json:"sizes"`

	HandshakeHash string `json:"handshake_hash"`
	K1            string `json:"k1"`
	K2            string `json:"k2"`
	SSE           string `json:"ss_e"`
	SSR           string `json:"ss_r,omitempty"`
	SSI           string `json:"ss_i,omitempty"`
	K1PQ          string `json:"k1_pq,omitempty"`
	K2PQ          string `json:"k2_pq,omitempty"`
}

type pqFile struct {
	Comment []string `json:"comment"`
	Cases   []pqCase `json:"cases"`
}

func pqVectors() pqFile {
	f := pqFile{Comment: []string{
		"Alligator Wire v2, Profil pq (SPEC 4.1). Erzeugt mit go/cmd/vectors.",
		"Seeds: init_seed und resp_seed; Peer-IDs und statische ML-KEM-Schlüssel im Profil pq (SPEC 1). init_ephemeral/resp_ephemeral: feste private X25519-Ephemeral-Keys von Noise.",
		"init_kem_random: 64 Byte d ‖ z für das ephemere ML-KEM-Schlüsselpaar (KeyGen_internal), danach 32 Byte m für Encaps an ek-r (nur wenn init_has_resp_key).",
		"resp_kem_random: 32 Byte m für Encaps an kem-ek, danach 32 Byte m für Encaps an ek-i (nur wenn kem-ct-r gesendet und ek-i bekannt oder mitgesendet). Encaps mit m ist ML-KEM.Encaps_internal (FIPS 203).",
		"Cache: init_has_resp_key = der Initiator kennt ek-r; init_resp_knows_key = er nimmt an, der Responder kennt ek-i (dann kein static-ek-i); resp_has_init_key = der Responder kennt ek-i.",
		"messages: Noise-Nachricht 1 und 2 ohne Längenpräfix; sizes mit Präfix. k1/k2: Split-Schlüssel von Noise (k1: Initiator → Responder), handshake_hash: h nach Nachricht 2.",
		"Bei outcome ok: (k1_pq, k2_pq) = HKDF(h, \"alligator-wire/2 pq\" ‖ k1 ‖ k2 ‖ ss_e ‖ ss_r ‖ ss_i, 2), die Transport-Schlüssel mit Nonce 0.",
		"outcome static_key_fetched: HELLO_R trägt static-ek-r, beide schließen; der Initiator speichert ek-r. outcome static_key_wanted: kem-ct-i = null, beide schließen; der Initiator baut mit static-ek-i neu auf.",
	}}
	ini := mustPQ(seedBytes(1))
	res := mustPQ(seedBytes(2))
	ekI := ini.MLKEM.EncapsulationKey().Bytes()
	ekR := res.MLKEM.EncapsulationKey().Bytes()
	mh := unhex("00112233445566778899aabbccddeeff")
	type spec struct {
		name                  string
		features              uint64
		hasR, knows, respHasI bool
		outcome               string
		size1, size2          int
	}
	for _, s := range []spec{
		{"beide Schlüssel bekannt", 0, true, true, true, "ok", 2467, 2253},
		{"erster Kontakt mit static-ek-i", 0, true, false, false, "ok", 3653, 2253},
		{"Abruf von static-ek-r", 0, false, false, false, "static_key_fetched", 1377, 2349},
		{"Responder kennt ek-i nicht", 0, true, true, false, "static_key_wanted", 2467, 1163},
		{"beide Schlüssel bekannt, Stufe 1", 1, true, true, true, "ok", 2604, 2390},
	} {
		appKey := "alligator-test"
		ei, er := fixed("pq "+s.name+" ephemeral i"), fixed("pq "+s.name+" ephemeral r")
		kemI := append(fixed("pq "+s.name+" kem d"), fixed("pq "+s.name+" kem z")...)
		kemR := fixed("pq " + s.name + " kem m-e")
		c := pqCase{Name: s.name, AppKey: appKey, Features: "0", Outcome: s.outcome,
			InitSeed: h(ini.Seed[:]), InitEphemeral: h(ei), InitHasRespKey: s.hasR, InitRespKnows: s.knows,
			RespSeed: h(res.Seed[:]), RespEphemeral: h(er), RespHasInitKey: s.respHasI, ManifestHash: h(mh)}
		if s.features != 0 {
			c.Features = "1"
		}
		// HELLO_I
		dkE, err := mlkem.NewDecapsulationKey768(kemI)
		must(err)
		hi := wire.Hello{Features: s.features, PeerID: ini.PeerID, ManifestHash: mh, KEM: dkE.EncapsulationKey().Bytes()}
		var ssR []byte
		if s.hasR {
			m := fixed("pq " + s.name + " kem m-r")
			kemI = append(kemI, m...)
			key, err := mlkem.NewEncapsulationKey768(ekR)
			must(err)
			ssR, hi.KEMStatic, err = mlkemtest.Encapsulate768(key, m)
			must(err)
			if !s.knows {
				hi.StaticEK = ekI
			}
		}
		// HELLO_R
		hr := wire.Hello{Features: s.features, ManifestHash: mh}
		keyE, err := mlkem.NewEncapsulationKey768(hi.KEM)
		must(err)
		ssE, ct, err := mlkemtest.Encapsulate768(keyE, kemR)
		must(err)
		hr.KEM = ct
		var ssI []byte
		switch {
		case !s.hasR:
			hr.StaticEK = ekR
		case s.respHasI || hi.StaticEK != nil:
			m := fixed("pq " + s.name + " kem m-i")
			kemR = append(kemR, m...)
			key, err := mlkem.NewEncapsulationKey768(ekI)
			must(err)
			ssI, hr.KEMStatic, err = mlkemtest.Encapsulate768(key, m)
			must(err)
			if got, _ := res.MLKEM.Decapsulate(hi.KEMStatic); !bytes.Equal(got, ssR) {
				panic("ss-r")
			}
		}
		helloI, err := wire.EncodeHello(hi, true)
		must(err)
		helloR, err := wire.EncodeHello(hr, false)
		must(err)
		// Noise IK mit den HELLOs als Payload
		cfgI := wire.HandshakeConfig{Profile: wire.ProfilePQ, AppKey: appKey, Seed: ini.Seed[:], Remote: res.PeerID, Random: bytes.NewReader(ei)}
		cfgR := wire.HandshakeConfig{Profile: wire.ProfilePQ, AppKey: appKey, Seed: res.Seed[:], Random: bytes.NewReader(er)}
		hsI, err := wire.NewInitiator(cfgI)
		must(err)
		hsR, err := wire.NewResponder(cfgR)
		must(err)
		m1, _, err := wire.WriteHandshake(hsI, true, helloI)
		must(err)
		if _, _, err := wire.ReadHandshake(hsR, false, m1); err != nil {
			panic(err)
		}
		m2, tr, err := wire.WriteHandshake(hsR, false, helloR)
		must(err)
		_, ti, err := wire.ReadHandshake(hsI, true, m2)
		must(err)
		if len(m1)+2 != s.size1 || len(m2)+2 != s.size2 {
			panic("Größe weicht von SPEC 4.1 ab: " + s.name)
		}
		k1, k2 := ti.Send.UnsafeKey(), ti.Recv.UnsafeKey()
		if tr.Recv.UnsafeKey() != k1 {
			panic("Split")
		}
		c.InitKEMRandom, c.RespKEMRandom = h(kemI), h(kemR)
		c.HelloI, c.HelloR = h(helloI), h(helloR)
		c.Messages = []string{h(m1), h(m2)}
		c.Sizes = []int{s.size1, s.size2}
		c.HandshakeHash, c.K1, c.K2, c.SSE = h(ti.HandshakeHash), h(k1[:]), h(k2[:]), h(ssE)
		if s.outcome == "ok" {
			if got, _ := dkE.Decapsulate(hr.KEM); !bytes.Equal(got, ssE) {
				panic("ss-e")
			}
			ikm := append([]byte("alligator-wire/2 pq"), k1[:]...)
			ikm = append(append(append(append(ikm, k2[:]...), ssE...), ssR...), ssI...)
			out := wire.NoiseHKDF(ti.HandshakeHash, ikm, 2)
			c.SSR, c.SSI, c.K1PQ, c.K2PQ = h(ssR), h(ssI), h(out[0]), h(out[1])
		}
		f.Cases = append(f.Cases, c)
	}
	return f
}

func mustPQ(seed []byte) wire.Identity {
	id, err := wire.NewIdentity(seed, wire.ProfilePQ)
	must(err)
	return id
}

func seedBytes(b byte) []byte { return bytes.Repeat([]byte{b}, 32) }
