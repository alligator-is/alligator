package alligator

// pkarr (SPEC 2, PLANUNG 4.7), without a library: the encrypted ticket in a
// signed DNS packet, via HTTP relay (PUT/GET /<z32>). With "mainline" the node
// itself writes such a packet into the Mainline DHT, under a key of the day
// (mainline_entry.go). Same behaviour as js/src/pkarr.ts and rust/src/pkarr.rs
// (vectors/pkarr.json).

import (
	"bytes"
	"context"
	"crypto/ed25519"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"net/http"
	"strconv"
	"strings"
	"time"

	"golang.org/x/crypto/blake2s"
	"golang.org/x/crypto/chacha20poly1305"
)

const (
	// PkarrTTL is the TTL of the TXT record in seconds.
	PkarrTTL = 3600
	// PkarrMaxPacket is the largest DNS packet (pkarr: below 1000 bytes).
	PkarrMaxPacket = 1000
	// PkarrMaxFutureUs: a packet further in the future is not valid (5 min, as for the record).
	PkarrMaxFutureUs = 300_000_000
	// PkarrRepublish: republish after ¾ of the TTL (45 min), as for the own record.
	PkarrRepublish = PkarrTTL * time.Second * 3 / 4
)

const z32Alphabet = "ybndrfg8ejkmcpqxot1uwisza345h769"

// Z32Encode is z-base32 (Zimmermann) as in pkarr.
func Z32Encode(b []byte) string {
	var out strings.Builder
	bits, value := 0, 0
	for _, x := range b {
		value = (value<<8 | int(x)) & 0xffff
		bits += 8
		for bits >= 5 {
			out.WriteByte(z32Alphabet[(value>>(bits-5))&31])
			bits -= 5
		}
	}
	if bits > 0 {
		out.WriteByte(z32Alphabet[(value<<(5-bits))&31])
	}
	return out.String()
}

// Z32Decode reads a key: exactly 52 characters → 32 bytes; false on foreign characters
// or padding bits ≠ 0.
func Z32Decode(s string) ([]byte, bool) {
	if len(s) != 52 {
		return nil, false
	}
	out := make([]byte, 0, 32)
	bits, value := 0, 0
	for i := 0; i < len(s); i++ {
		v := strings.IndexByte(z32Alphabet, s[i])
		if v < 0 {
			return nil, false
		}
		value = (value<<5 | v) & 0xffff
		bits += 5
		if bits >= 8 {
			out = append(out, byte(value>>(bits-8)))
			bits -= 8
		}
	}
	if value&(1<<bits-1) != 0 {
		return nil, false
	}
	return out, true
}

// PkarrName is the name under pkarr: z-base32 of the Ed25519 key from the peer ID.
func PkarrName(p PeerID) string { return Z32Encode(PeerIDEd25519(p)) }

// PkarrKey is k = BLAKE2s-256(key = k_net, "pkarr" ‖ peer-id).
func PkarrKey(kNet []byte, p PeerID) []byte {
	h, err := blake2s.New256(kNet)
	if err != nil {
		panic(err)
	}
	h.Write([]byte("pkarr"))
	h.Write([]byte(p))
	return h.Sum(nil)
}

// PkarrSignable is the BEP44 form 3:seqi<µs>e1:v<length>:<packet>.
func PkarrSignable(timestampUs uint64, packet []byte) []byte {
	b := []byte("3:seqi" + strconv.FormatUint(timestampUs, 10) + "e1:v" + strconv.Itoa(len(packet)) + ":")
	return append(b, packet...)
}

// base32Lower is base32 as in bytes.ts: lowercase, without padding.
func base32Lower(b []byte) string { return strings.ToLower(b32.EncodeToString(b)) }

// base32Strict reads base32 without padding, case-insensitive, canonical only.
func base32Strict(s string) ([]byte, bool) {
	l := strings.ToLower(s)
	switch len(l) % 8 {
	case 1, 3, 6:
		return nil, false
	}
	b, err := b32.DecodeString(strings.ToUpper(l))
	if err != nil || base32Lower(b) != l {
		return nil, false
	}
	return b, true
}

// pkarrPacket is the DNS packet with the ticket from peer ID and addrs in a TXT record
// _alligator.<name>; name is the z-base32 of the key that signs the packet.
func pkarrPacket(name string, peer PeerID, kNet []byte, addrs [][]byte, nonce []byte) ([]byte, error) {
	if len(nonce) != chacha20poly1305.NonceSize {
		return nil, errors.New("alligator: nonce must be 12 bytes")
	}
	t, err := TicketText(Ticket{PeerID: peer, Addrs: addrs})
	if err != nil {
		return nil, err
	}
	plain, _ := base32Strict(t[len(TicketPrefix):])
	aead, _ := chacha20poly1305.New(PkarrKey(kNet, peer))
	sealed := aead.Seal(append([]byte{}, nonce...), nonce, plain, nil)
	text := []byte(base32Lower(sealed))
	var data []byte
	for i := 0; i < len(text); i += 255 {
		chunk := text[i:min(i+255, len(text))]
		data = append(append(data, byte(len(chunk))), chunk...)
	}
	return EncodeDNS(DNSMessage{Flags: 0x8400, Answers: []DNSRecord{{Name: "_alligator." + name, Type: DNSTypeTXT, Cls: dnsClassIN, TTL: PkarrTTL, Data: data}}})
}

// CreatePkarr creates the payload for the relay: signature ‖ uint64be(µs) ‖ packet, with the
// ticket from peer ID and addrs (without static-ek; the caller picks only public addresses).
func CreatePkarr(id *Identity, kNet []byte, addrs [][]byte, timestampUs uint64, nonce []byte) ([]byte, error) {
	packet, err := pkarrPacket(PkarrName(id.PeerID), id.PeerID, kNet, addrs, nonce)
	if err != nil {
		return nil, err
	}
	if len(packet) > PkarrMaxPacket {
		return nil, fmt.Errorf("alligator: pkarr packet too large (%d bytes)", len(packet))
	}
	sig := ed25519.Sign(id.Ed25519, PkarrSignable(timestampUs, packet))
	out := append(sig, binary.BigEndian.AppendUint64(nil, timestampUs)...)
	return append(out, packet...), nil
}

// VerifyPkarr checks size and signature ("size", "signature") and returns timestamp and packet.
func VerifyPkarr(payload []byte, edKey []byte) (uint64, []byte, string) {
	if len(payload) < 72+12 || len(payload) > 72+PkarrMaxPacket {
		return 0, nil, "size"
	}
	ts := binary.BigEndian.Uint64(payload[64:72])
	packet := payload[72:]
	if ts > maxSafeInt || !ed25519.Verify(edKey, PkarrSignable(ts, packet), payload[:64]) {
		return 0, nil, "signature"
	}
	return ts, packet, ""
}

// OpenPkarr checks and opens a payload. Errors (same order in all languages):
// size, signature, future, dns, txt, decrypt, ticket. The caller filters the addresses
// like foreign addresses (SPEC 2).
func OpenPkarr(payload []byte, peer PeerID, kNet []byte, nowUs uint64) ([][]byte, uint64, string) {
	ts, packet, e := VerifyPkarr(payload, PeerIDEd25519(peer))
	if e != "" {
		return nil, 0, e
	}
	if ts > nowUs+PkarrMaxFutureUs {
		return nil, 0, "future"
	}
	addrs, e := openPkarrPacket(packet, PkarrName(peer), peer, kNet)
	if e != "" {
		return nil, 0, e
	}
	return addrs, ts, ""
}

// openPkarrPacket opens the DNS packet of pkarrPacket: the checks of OpenPkarr from dns on.
func openPkarrPacket(packet []byte, name string, peer PeerID, kNet []byte) ([][]byte, string) {
	m, ok := DecodeDNS(packet)
	if !ok {
		return nil, "dns"
	}
	var rec *DNSRecord
	for i := range m.Answers {
		x := &m.Answers[i]
		if x.Type == DNSTypeTXT && x.Cls == dnsClassIN && SameName(x.Name, "_alligator."+name) {
			rec = x
			break
		}
	}
	if rec == nil {
		return nil, "txt"
	}
	var text []byte
	for i := 0; i < len(rec.Data); {
		n := int(rec.Data[i])
		if i+1+n > len(rec.Data) {
			return nil, "txt"
		}
		text = append(text, rec.Data[i+1:i+1+n]...)
		i += 1 + n
	}
	sealed, ok := base32Strict(string(text))
	if !ok || len(sealed) < 12+16 {
		return nil, "decrypt"
	}
	aead, _ := chacha20poly1305.New(PkarrKey(kNet, peer))
	plain, err := aead.Open(nil, sealed[:12], sealed[12:], nil)
	if err != nil {
		return nil, "decrypt"
	}
	t, err := ParseTicket(TicketPrefix + base32Lower(plain))
	if err != nil || t.PeerID != peer || t.StaticEK != nil {
		return nil, "ticket"
	}
	return t.Addrs, ""
}

func pkarrURL(relay string, peer PeerID) string {
	return strings.TrimRight(relay, "/") + "/" + PkarrName(peer)
}

// PublishPkarr sends the payload to a relay (PUT /<z32>); error on a
// response other than 2xx (409: older than known).
func PublishPkarr(ctx context.Context, relay string, peer PeerID, payload []byte) error {
	req, err := http.NewRequestWithContext(ctx, http.MethodPut, pkarrURL(relay, peer), bytes.NewReader(payload))
	if err != nil {
		return err
	}
	r, err := http.DefaultClient.Do(req)
	if err != nil {
		return err
	}
	defer r.Body.Close()
	io.Copy(io.Discard, io.LimitReader(r.Body, 4096))
	if r.StatusCode < 200 || r.StatusCode > 299 {
		return fmt.Errorf("alligator: pkarr relay %s: %d", relay, r.StatusCode)
	}
	return nil
}

// FetchPkarr fetches the payload from the relay (GET /<z32>); nil without error on 404.
func FetchPkarr(ctx context.Context, relay string, peer PeerID) ([]byte, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, pkarrURL(relay, peer), nil)
	if err != nil {
		return nil, err
	}
	r, err := http.DefaultClient.Do(req)
	if err != nil {
		return nil, err
	}
	defer r.Body.Close()
	b, err := io.ReadAll(io.LimitReader(r.Body, 72+PkarrMaxPacket+1))
	if err != nil {
		return nil, err
	}
	if r.StatusCode == http.StatusNotFound {
		return nil, nil
	}
	if r.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("alligator: pkarr relay %s: %d", relay, r.StatusCode)
	}
	return b, nil
}
