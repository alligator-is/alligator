package alligator

// The packet of pkarr (SPEC 2, PLANUNG 4.7), without a library: a node puts its ticket encrypted
// into a DNS packet. Signed under a key of the day it is an entry (mainline_entry.go), which goes to
// the own relays (pkarr_relay.go) and, with "mainline", into the Mainline DHT. Same behaviour as
// js/src/pkarr.ts and rust/src/pkarr.rs (vectors/pkarr.json).

import (
	"errors"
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

// openPkarrPacket opens the DNS packet of pkarrPacket: the checks of OpenPkarr and OpenMainlineEntry from dns on.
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
