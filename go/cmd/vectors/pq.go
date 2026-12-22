package main

import (
	"bytes"
	"crypto/mlkem"
	"crypto/mlkem/mlkemtest"

	alligator "alligator.is/go"
)

// Vectors for the handshake in profile pq (SPEC 4.1). Computed independently of the flow
// in core: HELLOs, Noise messages, split keys and k1', k2'.

type pqCase struct {
	Name     string `json:"name"`
	AppKey   string `json:"app_key"`
	Features string `json:"features"`
	Outcome  string `json:"outcome"`

	InitSeed      string `json:"init_seed"`
	InitEphemeral string `json:"init_ephemeral"`
	InitKEMRandom string `json:"init_kem_random"`
	// State of the cache at the initiator: knows ek-r, and whether the responder knows ek-i.
	InitHasRespKey bool `json:"init_has_resp_key"`
	InitRespKnows  bool `json:"init_resp_knows_key"`

	RespSeed      string `json:"resp_seed"`
	RespEphemeral string `json:"resp_ephemeral"`
	RespKEMRandom string `json:"resp_kem_random"`
	// State of the cache at the responder: knows ek-i.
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
		"Alligator v2, profile pq (SPEC 4.1). Generated with go/cmd/vectors.",
		"Seeds: init_seed and resp_seed; peer IDs and static ML-KEM keys in profile pq (SPEC 1). init_ephemeral/resp_ephemeral: fixed private X25519 ephemeral keys of Noise.",
		"init_kem_random: 64 bytes d ‖ z for the ephemeral ML-KEM key pair (KeyGen_internal), then 32 bytes m for Encaps to ek-r (only if init_has_resp_key).",
		"resp_kem_random: 32 bytes m for Encaps to kem-ek, then 32 bytes m for Encaps to ek-i (only if kem-ct-r is sent and ek-i is known or sent along). Encaps with m is ML-KEM.Encaps_internal (FIPS 203).",
		"Cache: init_has_resp_key = the initiator knows ek-r; init_resp_knows_key = it assumes the responder knows ek-i (then no static-ek-i); resp_has_init_key = the responder knows ek-i.",
		"messages: Noise message 1 and 2 without length prefix; sizes with prefix. k1/k2: split keys of Noise (k1: initiator → responder), handshake_hash: h after message 2.",
		"For outcome ok: (k1_pq, k2_pq) = HKDF(h, \"alligator/2 pq\" ‖ k1 ‖ k2 ‖ ss_e ‖ ss_r ‖ ss_i, 2), the transport keys with nonce 0.",
		"outcome static_key_fetched: HELLO_R carries static-ek-r, both close; the initiator stores ek-r. outcome static_key_wanted: kem-ct-i = null, both close; the initiator reconnects with static-ek-i.",
	}}
	ini := mustPQ(seedBytes(1))
	res := mustPQ(seedBytes(2))
	ekI := ini.MLKEM.EncapsulationKey().Bytes()
	ekR := res.MLKEM.EncapsulationKey().Bytes()
	mh := unhex("00112233445566778899aabbccddeeff")
	type spec struct {
		name, label           string // label (German original name) feeds the fixed seeds
		features              uint64
		hasR, knows, respHasI bool
		outcome               string
		size1, size2          int
	}
	for _, s := range []spec{
		{"both keys known", "beide Schlüssel bekannt", 0, true, true, true, "ok", 2467, 2253},
		{"first contact with static-ek-i", "erster Kontakt mit static-ek-i", 0, true, false, false, "ok", 3653, 2253},
		{"fetch of static-ek-r", "Abruf von static-ek-r", 0, false, false, false, "static_key_fetched", 1377, 2349},
		{"responder does not know ek-i", "Responder kennt ek-i nicht", 0, true, true, false, "static_key_wanted", 2467, 1163},
		{"both keys known, level 1", "beide Schlüssel bekannt, Stufe 1", 1, true, true, true, "ok", 2604, 2390},
	} {
		appKey := "alligator-test"
		ei, er := fixed("pq "+s.label+" ephemeral i"), fixed("pq "+s.label+" ephemeral r")
		kemI := append(fixed("pq "+s.label+" kem d"), fixed("pq "+s.label+" kem z")...)
		kemR := fixed("pq " + s.label + " kem m-e")
		c := pqCase{Name: s.name, AppKey: appKey, Features: "0", Outcome: s.outcome,
			InitSeed: h(ini.Seed[:]), InitEphemeral: h(ei), InitHasRespKey: s.hasR, InitRespKnows: s.knows,
			RespSeed: h(res.Seed[:]), RespEphemeral: h(er), RespHasInitKey: s.respHasI, ManifestHash: h(mh)}
		if s.features != 0 {
			c.Features = "1"
		}
		// HELLO_I
		dkE, err := mlkem.NewDecapsulationKey768(kemI)
		must(err)
		hi := alligator.Hello{Features: s.features, PeerID: ini.PeerID, ManifestHash: mh, KEM: dkE.EncapsulationKey().Bytes()}
		var ssR []byte
		if s.hasR {
			m := fixed("pq " + s.label + " kem m-r")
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
		hr := alligator.Hello{Features: s.features, ManifestHash: mh}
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
			m := fixed("pq " + s.label + " kem m-i")
			kemR = append(kemR, m...)
			key, err := mlkem.NewEncapsulationKey768(ekI)
			must(err)
			ssI, hr.KEMStatic, err = mlkemtest.Encapsulate768(key, m)
			must(err)
			if got, _ := res.MLKEM.Decapsulate(hi.KEMStatic); !bytes.Equal(got, ssR) {
				panic("ss-r")
			}
		}
		helloI, err := alligator.EncodeHello(hi, true)
		must(err)
		helloR, err := alligator.EncodeHello(hr, false)
		must(err)
		// Noise IK with the HELLOs as payload
		cfgI := alligator.HandshakeConfig{Profile: alligator.ProfilePQ, AppKey: appKey, Seed: ini.Seed[:], Remote: res.PeerID, Random: bytes.NewReader(ei)}
		cfgR := alligator.HandshakeConfig{Profile: alligator.ProfilePQ, AppKey: appKey, Seed: res.Seed[:], Random: bytes.NewReader(er)}
		hsI, err := alligator.NewInitiator(cfgI)
		must(err)
		hsR, err := alligator.NewResponder(cfgR)
		must(err)
		m1, _, err := alligator.WriteHandshake(hsI, true, helloI)
		must(err)
		if _, _, err := alligator.ReadHandshake(hsR, false, m1); err != nil {
			panic(err)
		}
		m2, tr, err := alligator.WriteHandshake(hsR, false, helloR)
		must(err)
		_, ti, err := alligator.ReadHandshake(hsI, true, m2)
		must(err)
		if len(m1)+2 != s.size1 || len(m2)+2 != s.size2 {
			panic("size deviates from SPEC 4.1: " + s.name)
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
			ikm := append([]byte("alligator/2 pq"), k1[:]...)
			ikm = append(append(append(append(ikm, k2[:]...), ssE...), ssR...), ssI...)
			out := alligator.NoiseHKDF(ti.HandshakeHash, ikm, 2)
			c.SSR, c.SSI, c.K1PQ, c.K2PQ = h(ssR), h(ssI), h(out[0]), h(out[1])
		}
		f.Cases = append(f.Cases, c)
	}
	return f
}

func mustPQ(seed []byte) alligator.Identity {
	id, err := alligator.NewIdentity(seed, alligator.ProfilePQ)
	must(err)
	return id
}

func seedBytes(b byte) []byte { return bytes.Repeat([]byte{b}, 32) }
