package alligator

// Encryption of a connection whose transport has several streams, such as QUIC (SPEC 5.5). The
// streams arrive in any order, so each one has a key and a counter of its own in each direction.
// Noise stays the encryption of the data; what the transport does itself does not count. Same
// behaviour as rust/src/transport_stream.rs (vectors/transport-stream.json).

import (
	"crypto/cipher"
	"encoding/binary"
	"errors"
	"io"
	"math"

	"golang.org/x/crypto/chacha20poly1305"
)

const transportStreamLabel = "alligator/2 stream"

// TransportStreamKey is the key of one stream in one direction: BLAKE2s-256(key = k, "alligator/2
// stream" ‖ uint64be(stream)). k is the key of the direction after the handshake; with several
// streams it never encrypts anything itself. stream is a number that both sides give the stream and
// that comes only once in a connection; over QUIC it is the ID of the stream.
func TransportStreamKey(k [32]byte, stream uint64) [32]byte {
	id := binary.BigEndian.AppendUint64(nil, stream)
	return [32]byte(blake2sKeyed(k[:], []byte(transportStreamLabel), id))
}

// TransportStreamCipher encrypts or decrypts the messages of one stream in one direction. Not for use by
// several goroutines at once.
type TransportStreamCipher struct {
	aead cipher.AEAD
	n    uint64
	// failed: nothing goes any more after an error, it ends the connection (SPEC 5.1)
	failed bool
}

// NewTransportStreamCipher begins a stream in one direction, with the counter at 0.
func NewTransportStreamCipher(k [32]byte, stream uint64) *TransportStreamCipher {
	key := TransportStreamKey(k, stream)
	aead, err := chacha20poly1305.New(key[:])
	if err != nil {
		panic(err) // the key is 32 bytes long
	}
	clear(key[:])
	return &TransportStreamCipher{aead: aead}
}

// endStreamCipher overwrites the key of a direction that is over (SPEC 5.1); c gives nothing any more.
func endStreamCipher(c *TransportStreamCipher) {
	c.failed = true
	wipeAEAD(c.aead)
}

// streamNonce is the nonce of the next message, as in Noise: 4 zero bytes ‖ uint64le(n). The last
// value stays unused.
func streamNonce(c *TransportStreamCipher) ([]byte, error) {
	if c.failed || c.n == math.MaxUint64 {
		return nil, ErrConnection
	}
	nonce := make([]byte, chacha20poly1305.NonceSize)
	binary.LittleEndian.PutUint64(nonce[4:], c.n)
	return nonce, nil
}

// SealStreamMessage encrypts a plaintext of at most MaxPlaintext bytes and puts the length in front of
// it, ready for the stream.
func SealStreamMessage(c *TransportStreamCipher, plaintext []byte) ([]byte, error) {
	if len(plaintext) > MaxPlaintext {
		return nil, ErrMessageTooLarge
	}
	nonce, err := streamNonce(c)
	if err != nil {
		return nil, err
	}
	c.n++
	n := len(plaintext) + chacha20poly1305.Overhead
	out := binary.BigEndian.AppendUint16(make([]byte, 0, 2+n), uint16(n))
	return c.aead.Seal(out, nonce, plaintext, nil), nil
}

// OpenStreamMessage decrypts the next message, given without its length. After an error the connection
// is to be closed (SPEC 5.1); c gives nothing any more.
func OpenStreamMessage(c *TransportStreamCipher, msg []byte) ([]byte, error) {
	nonce, err := streamNonce(c)
	if err != nil {
		return nil, err
	}
	pt, err := c.aead.Open(nil, nonce, msg, nil)
	if err != nil {
		c.failed = true
		return nil, ErrConnection
	}
	c.n++
	return pt, nil
}

// ReadStreamMessage reads and decrypts the next message of a stream. io.EOF only where a message could
// begin; a stream that ends within a message gives io.ErrUnexpectedEOF. The end of a stream is
// not encrypted, so somebody in the middle can end it at any place: whether a call is complete, only
// its frames tell.
func ReadStreamMessage(r io.Reader, c *TransportStreamCipher) ([]byte, error) {
	var l [2]byte
	if _, err := io.ReadFull(r, l[:]); err != nil {
		return nil, err
	}
	n := binary.BigEndian.Uint16(l[:])
	if n < chacha20poly1305.Overhead {
		c.failed = true
		return nil, ErrConnection
	}
	msg, err := readGrowing(r, int(n))
	if err != nil {
		return nil, err
	}
	return OpenStreamMessage(c, msg)
}

// readFirst is the room for a message before anything of it has come.
const readFirst = 4 << 10

// readGrowing reads n bytes. The length alone, which costs the other side two bytes, gets it no room for a whole
// message: the buffer grows with what has come, to four times of it (PLANUNG QU6a).
func readGrowing(r io.Reader, n int) ([]byte, error) {
	msg := make([]byte, 0, min(n, readFirst))
	for {
		have := len(msg)
		msg = msg[:cap(msg)]
		if _, err := io.ReadFull(r, msg[have:]); err != nil {
			if errors.Is(err, io.EOF) {
				err = io.ErrUnexpectedEOF
			}
			return nil, err
		}
		if len(msg) == n {
			return msg, nil
		}
		msg = append(make([]byte, 0, min(n, 4*len(msg))), msg...)
	}
}
