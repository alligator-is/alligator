package alligator

// Encryption of the datagrams with fast data (SPEC 5.7). They may get lost and overtake each other, so
// each one carries its counter, and the receiver remembers which ones it has had. Same behaviour as
// rust/src/datagram.rs (vectors/datagram.json).

import (
	"crypto/cipher"
	"encoding/binary"
	"math"

	"golang.org/x/crypto/chacha20poly1305"
)

const (
	datagramLabel = "alligator/2 datagram"
	// DatagramWindow is how many of the last counters a receiver remembers.
	DatagramWindow = 1024
	// datagramCost is what the encryption adds: the counter and the tag.
	datagramCost = 8 + chacha20poly1305.Overhead
)

// DatagramKey is the key of all datagrams of one direction: BLAKE2s-256(key = k, "alligator/2 datagram").
// k is the key of the direction after the handshake.
func DatagramKey(k [32]byte) [32]byte { return [32]byte(blake2sKeyed(k[:], []byte(datagramLabel))) }

func datagramAEAD(k [32]byte) cipher.AEAD {
	key := DatagramKey(k)
	aead, err := chacha20poly1305.New(key[:])
	if err != nil {
		panic(err) // the key is 32 bytes long
	}
	clear(key[:])
	return aead
}

func datagramNonce(n uint64) []byte {
	nonce := make([]byte, chacha20poly1305.NonceSize)
	binary.LittleEndian.PutUint64(nonce[4:], n)
	return nonce
}

// DatagramSealer encrypts the datagrams of one direction. Not for use by several goroutines at once.
type DatagramSealer struct {
	aead cipher.AEAD
	n    uint64
}

// NewDatagramSealer begins with the counter at 0.
func NewDatagramSealer(k [32]byte) *DatagramSealer { return &DatagramSealer{aead: datagramAEAD(k)} }

// SealDatagram encrypts the plaintext of the next datagram; ErrConnection once the counters are used up.
func SealDatagram(s *DatagramSealer, plaintext []byte) ([]byte, error) {
	if s.n == math.MaxUint64 {
		return nil, ErrConnection
	}
	out := binary.BigEndian.AppendUint64(make([]byte, 0, len(plaintext)+datagramCost), s.n)
	out = s.aead.Seal(out, datagramNonce(s.n), plaintext, nil)
	s.n++
	return out, nil
}

// endSealer overwrites the key once the connection is over (SPEC 5.1).
func endSealer(s *DatagramSealer) {
	s.n = math.MaxUint64
	wipeAEAD(s.aead)
}

// DatagramOpener decrypts the datagrams of the other direction. Not for use by several goroutines at once.
type DatagramOpener struct {
	aead   cipher.AEAD
	window datagramWindow
	over   bool
}

// NewDatagramOpener begins without any datagram.
func NewDatagramOpener(k [32]byte) *DatagramOpener { return &DatagramOpener{aead: datagramAEAD(k)} }

// OpenDatagram gives the plaintext and the counter; false for one that is to be ignored: forged, had
// already or too old.
func OpenDatagram(o *DatagramOpener, msg []byte) (plaintext []byte, n uint64, ok bool) {
	if o.over || len(msg) < datagramCost {
		return nil, 0, false
	}
	n = binary.BigEndian.Uint64(msg)
	if n == math.MaxUint64 || !isFresh(&o.window, n) {
		return nil, 0, false
	}
	pt, err := o.aead.Open(nil, datagramNonce(n), msg[8:], nil)
	if err != nil {
		return nil, 0, false
	}
	remember(&o.window, n) // only now: a forged one must not take the place of a real one
	return pt, n, true
}

// endOpener overwrites the key once the connection is over (SPEC 5.1).
func endOpener(o *DatagramOpener) {
	o.over = true
	wipeAEAD(o.aead)
}

// datagramWindow remembers the counters that came, up to DatagramWindow behind the newest.
type datagramWindow struct {
	any  bool
	last uint64
	seen [DatagramWindow / 64]uint64 // counter n is bit n % DatagramWindow
}

func isFresh(w *datagramWindow, n uint64) bool {
	if !w.any || n > w.last {
		return true
	}
	return w.last-n < DatagramWindow && w.seen[n%DatagramWindow/64]&(1<<(n%64)) == 0
}

func remember(w *datagramWindow, n uint64) {
	if !w.any || n > w.last {
		if !w.any || n-w.last >= DatagramWindow {
			clear(w.seen[:])
		} else {
			for i := w.last + 1; i < n; i++ { // those between have not come yet
				w.seen[i%DatagramWindow/64] &^= 1 << (i % 64)
			}
		}
		w.any, w.last = true, n
	}
	w.seen[n%DatagramWindow/64] |= 1 << (n % 64)
}
