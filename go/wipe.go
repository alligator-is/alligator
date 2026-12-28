package alligator

// Overwriting keys that nobody needs any more (SPEC 4, 5.1). flynn/noise and x/crypto keep theirs in private
// fields and offer nothing for it, so the fields are looked up by their names. Should an update of a library
// rename one, TestKeysWiped fails, and the key is only dropped, as before. Copies that Go has made of the
// memory stay.

import (
	"crypto/cipher"
	"math"
	"reflect"

	"github.com/flynn/noise"
)

// wipeField overwrites the bytes in a private field of a struct that v points to or that is addressable.
func wipeField(v reflect.Value, name string) {
	f := reflect.Indirect(v).FieldByName(name)
	if !f.IsValid() {
		return
	}
	switch k := f.Kind(); {
	case k != reflect.Slice && (k != reflect.Array || !f.CanAddr()):
	case f.Type().Elem().Kind() == reflect.Uint8:
		clear(f.Bytes())
	}
}

// wipeAEAD overwrites the key of ChaCha20-Poly1305; a must not be used any more.
func wipeAEAD(a cipher.AEAD) {
	if v := reflect.ValueOf(a); v.Kind() == reflect.Pointer && v.Elem().Kind() == reflect.Struct {
		wipeField(v, "key")
	}
}

// wipeCipherState overwrites both copies of the key: its own and the one of the cipher in it.
func wipeCipherState(v reflect.Value) {
	wipeField(v, "k")
	c := reflect.Indirect(v).FieldByName("c") // an interface with a struct that embeds the AEAD
	if !c.IsValid() || c.Kind() != reflect.Interface || c.Elem().Kind() != reflect.Struct {
		return
	}
	if a := c.Elem().FieldByName("AEAD"); a.IsValid() && a.Kind() == reflect.Interface && a.Elem().Kind() == reflect.Pointer {
		wipeField(a.Elem(), "key")
	}
}

// endCipherState overwrites the key of one direction. Nothing can be encrypted or decrypted with it any
// more, above all not with a key of zeros.
func endCipherState(s *noise.CipherState) {
	s.SetNonce(math.MaxUint64)
	wipeCipherState(reflect.ValueOf(s))
}

// wipeSymmetric overwrites the chaining key and the last key of a handshake that is over.
func wipeSymmetric(hs *noise.HandshakeState) {
	ss := reflect.ValueOf(hs).Elem().FieldByName("ss")
	if !ss.IsValid() || ss.Kind() != reflect.Struct {
		return
	}
	wipeField(ss, "ck")
	wipeCipherState(ss)
}

// endSending: this side sends nothing more over the connection, its key goes (SPEC 5.1).
func endSending(c *SecureConn) {
	c.writeMu.Lock()
	defer c.writeMu.Unlock()
	endCipherState(c.T.Send)
}

// endReceiving: this side reads nothing more from the connection, the key of the other side goes.
func endReceiving(c *SecureConn) {
	c.readMu.Lock()
	defer c.readMu.Unlock()
	endCipherState(c.T.Recv)
}

// closeConn ends a connection over which no calls go, and overwrites its keys (SPEC 5.1). With calls the
// reader and the writer do that at their end.
func closeConn(c *SecureConn) {
	c.Conn.Close()
	endSending(c)
	endReceiving(c)
}
