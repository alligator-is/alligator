package alligator

import (
	"bytes"
	"crypto/rand"
	"testing"

	"github.com/flynn/noise"
)

// keepRandom gives real randomness and keeps the memory it has written into.
type keepRandom struct{ taken [][]byte }

func (k *keepRandom) Read(p []byte) (int, error) {
	k.taken = append(k.taken, p)
	return rand.Read(p)
}

func zeros(b []byte) bool { return len(b) > 0 && bytes.Count(b, []byte{0}) == len(b) }

// After the handshake its one-time keys are overwritten (SPEC 4), also those of profile pq (4.1).
func TestHandshakeWiped(t *testing.T) {
	client, server := pqID(t, seedOf(1)), pqID(t, seedOf(2))
	ephemeral, kem := &keepRandom{}, &keepRandom{}
	cc := HandshakeConfig{Profile: ProfilePQ, AppKey: "test", Seed: seedOf(1), Remote: server.PeerID, Keys: NewKeyCache(0), Random: ephemeral, KEMRandom: kem}
	cs := HandshakeConfig{Profile: ProfilePQ, AppKey: "test", Seed: seedOf(2), Keys: NewKeyCache(0), Random: ephemeral}
	hi, err := NewInitiator(cc)
	if err != nil {
		t.Fatal(err)
	}
	hr, err := NewResponder(cs)
	if err != nil {
		t.Fatal(err)
	}
	m1, _, err := WriteHandshake(hi, true, nil)
	if err != nil {
		t.Fatal(err)
	}
	if zeros(hi.LocalEphemeral().Private) {
		t.Fatal("the one-time key is needed until message 2")
	}
	if _, _, err := ReadHandshake(hr, false, m1); err != nil {
		t.Fatal(err)
	}
	m2, tr, err := WriteHandshake(hr, false, nil)
	if err != nil {
		t.Fatal(err)
	}
	_, ti, err := ReadHandshake(hi, true, m2)
	if err != nil {
		t.Fatal(err)
	}
	if len(ephemeral.taken) != 2 {
		t.Fatalf("%d one-time keys", len(ephemeral.taken))
	}
	for i, x := range [][]byte{hi.LocalEphemeral().Private, hr.LocalEphemeral().Private, ephemeral.taken[0], ephemeral.taken[1]} {
		if !zeros(x) {
			t.Errorf("one-time key %d is still there", i)
		}
	}

	if err := StoreStaticKey(cc.Keys, server.PeerID, server.MLKEM.EncapsulationKey().Bytes()); err != nil {
		t.Fatal(err)
	}
	h, r := Hello{PeerID: client.PeerID, ManifestHash: manifestHash()}, Hello{ManifestHash: manifestHash()}
	st, err := pqHelloI(cc, client, &h, false)
	if err != nil {
		t.Fatal(err)
	}
	if len(kem.taken[0]) != 64 || !zeros(kem.taken[0]) {
		t.Error("the seed of the one-time ML-KEM key is still there")
	}
	pq, err := pqHelloR(cs, server, h, &r)
	if err != nil || pq == nil {
		t.Fatal(pq, err)
	}
	ssR := st.ssR
	if err := pqFinishInitiator(cc, client, st, r, ti); err != nil {
		t.Fatal(err)
	}
	rekey(tr, false, pq.ssE, pq.ssR, pq.ssI)
	for i, x := range [][]byte{ssR, pq.ssE, pq.ssR, pq.ssI} {
		if !zeros(x) {
			t.Errorf("shared secret %d is still there", i)
		}
	}
	if st.dk != nil {
		t.Error("the one-time ML-KEM key is still held")
	}
	same := func(a, b *noise.CipherState) bool {
		x, y := a.UnsafeKey(), b.UnsafeKey()
		return x == y && !zeros(x[:])
	}
	if !same(ti.Send, tr.Recv) || !same(ti.Recv, tr.Send) {
		t.Error("the two sides have different keys")
	}
}
