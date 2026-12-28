package alligator

import (
	"bytes"
	"crypto/cipher"
	"crypto/rand"
	"math"
	"reflect"
	"sync"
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

// keyIn finds the bytes of a key in a private field, as wipeField does.
func keyIn(t *testing.T, v reflect.Value, path ...string) []byte {
	t.Helper()
	for _, name := range path {
		for v.Kind() == reflect.Pointer || v.Kind() == reflect.Interface {
			v = v.Elem()
		}
		if v = v.FieldByName(name); !v.IsValid() {
			t.Fatalf("the library has no field %s any more", name)
		}
	}
	return v.Bytes()
}

// cipherKeys: both copies of the key of one direction of a connection.
func cipherKeys(t *testing.T, s *noise.CipherState) [][]byte {
	t.Helper()
	v := reflect.ValueOf(s)
	return [][]byte{keyIn(t, v, "k"), keyIn(t, v, "c", "AEAD", "key")}
}

func aeadKey(t *testing.T, a cipher.AEAD) []byte { return keyIn(t, reflect.ValueOf(a), "key") }

// If this fails after an update of a library, wipe.go no longer finds the keys in it.
func TestKeysWiped(t *testing.T) {
	k := [32]byte(seedOf(9))
	s := noise.UnsafeNewCipherState(noiseSuite, k, 0)
	ct, err := noise.UnsafeNewCipherState(noiseSuite, k, 0).Encrypt(nil, nil, []byte("hi"))
	if err != nil {
		t.Fatal(err)
	}
	keys := cipherKeys(t, s)
	c := NewTransportStreamCipher(k, 4)
	sealed, err := SealStreamMessage(NewTransportStreamCipher(k, 4), []byte("hi"))
	if err != nil {
		t.Fatal(err)
	}
	sealer, opener := NewDatagramSealer(k), NewDatagramOpener(k)
	keys = append(keys, aeadKey(t, c.aead), aeadKey(t, sealer.aead), aeadKey(t, opener.aead))
	datagram, err := SealDatagram(sealer, []byte("hi"))
	if err != nil {
		t.Fatal(err)
	}
	for i, x := range keys {
		if zeros(x) {
			t.Fatalf("key %d is not there", i)
		}
	}
	endCipherState(s)
	endStreamCipher(c)
	endSealer(sealer)
	endOpener(opener)
	for i, x := range keys {
		if !zeros(x) {
			t.Errorf("key %d is still there", i)
		}
	}
	if _, err := s.Encrypt(nil, nil, []byte("hi")); err == nil {
		t.Error("something is encrypted with a key of zeros")
	}
	if _, err := s.Decrypt(nil, nil, ct); err == nil {
		t.Error("something is decrypted after the end")
	}
	if _, err := SealStreamMessage(c, []byte("hi")); err == nil {
		t.Error("something goes out on a stream after the end")
	}
	if _, err := ReadStreamMessage(bytes.NewReader(sealed), c); err == nil {
		t.Error("something is read from a stream after the end")
	}
	if _, err := SealDatagram(sealer, []byte("hi")); err == nil {
		t.Error("a datagram goes out after the end")
	}
	if _, _, ok := OpenDatagram(opener, datagram); ok {
		t.Error("a datagram is read after the end")
	}
}

// What the handshake library keeps to itself goes too: its chaining key and its last key.
func TestHandshakeStateWiped(t *testing.T) {
	cfg := HandshakeConfig{Profile: ProfileClassic, AppKey: "test", Seed: seedOf(1), Remote: pqID(t, seedOf(2)).PeerID}
	hs, err := NewInitiator(cfg)
	if err != nil {
		t.Fatal(err)
	}
	if _, _, err := WriteHandshake(hs, true, nil); err != nil {
		t.Fatal(err)
	}
	v := reflect.ValueOf(hs)
	keys := [][]byte{keyIn(t, v, "ss", "ck"), keyIn(t, v, "ss", "k"), keyIn(t, v, "ss", "c", "AEAD", "key")}
	for i, x := range keys {
		if zeros(x) {
			t.Fatalf("key %d is not there", i)
		}
	}
	wipeSymmetric(hs)
	for i, x := range keys {
		if !zeros(x) {
			t.Errorf("key %d is still there", i)
		}
	}
}

// connOver says whether the reader and the writers of a connection have ended.
func connOver(c *RPCConn) bool {
	over := func(mu *sync.Mutex, s *noise.CipherState) bool {
		mu.Lock()
		defer mu.Unlock()
		return s.Nonce() == math.MaxUint64
	}
	if q := c.SC.Streams; q != nil {
		if _, _, err := quicKeys(q); err == nil {
			return false
		}
	}
	return over(&c.SC.writeMu, c.SC.T.Send) && over(&c.SC.readMu, c.SC.T.Recv)
}

// At the end of a connection both sides overwrite its keys, over QUIC also those of its streams and
// datagrams (SPEC 5.1).
func TestConnectionKeysWiped(t *testing.T) {
	overAllWays(t, func(t *testing.T, _ *fastNode, c, s *RPCConn) {
		stream, err := Source(quicContext(t), c, "ticks")
		if err != nil {
			t.Fatal(err)
		}
		if _, err := StreamRecv(quicContext(t), stream); err != nil {
			t.Fatal(err)
		}
		var keys [][]byte
		var lanes []*lane
		for _, x := range []*RPCConn{c, s} {
			keys = append(keys, cipherKeys(t, x.SC.T.Send)...)
			keys = append(keys, cipherKeys(t, x.SC.T.Recv)...)
			if q := x.SC.Streams; q != nil {
				keys = append(keys, q.send[:], q.recv[:])
			}
			x.mu.Lock()
			for _, l := range openLanes(x) {
				if l.stream != nil {
					lanes = append(lanes, l)
					keys = append(keys, aeadKey(t, l.stream.send.aead), aeadKey(t, l.stream.recv.aead))
				}
			}
			x.mu.Unlock()
		}
		if len(lanes) > 0 && len(lanes) != 2 {
			t.Fatalf("%d open streams", len(lanes))
		}
		if want := map[bool]int{false: 8, true: 16}[testOverQUIC]; len(keys) != want {
			t.Fatalf("%d keys instead of %d", len(keys), want)
		}
		CloseRPC(c)
		for _, x := range []*RPCConn{c, s} {
			waitUntil(t, "the connection does not end", func() bool { return connOver(x) })
		}
		for i, l := range lanes {
			<-l.ending // its reader has ended
			waitUntil(t, "the writer of a stream does not end", func() bool {
				o := &[]*RPCConn{c, s}[i].outbox
				o.mu.Lock()
				defer o.mu.Unlock()
				return l.over
			})
		}
		for i, x := range keys {
			if !zeros(x) {
				t.Errorf("key %d is still there", i)
			}
		}
	})
}
