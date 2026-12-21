package wire

// pkarr (SPEC 2, PLANUNG 4.7), ohne Bibliothek: das verschlüsselte Ticket in einem
// signierten DNS-Paket, per HTTP-Relay (PUT/GET /<z32>). Gleiches Verhalten wie
// js/src/pkarr.ts und rust/src/pkarr.rs (vectors/pkarr.json).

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
	// PkarrTTL ist die TTL des TXT-Eintrags in Sekunden.
	PkarrTTL = 3600
	// PkarrMaxPacket ist das größte DNS-Paket (pkarr: unter 1000 Byte).
	PkarrMaxPacket = 1000
	// PkarrMaxFutureUs: weiter in der Zukunft gilt ein Paket nicht (5 min, wie beim Record).
	PkarrMaxFutureUs = 300_000_000
	// PkarrRepublish: neu veröffentlichen nach ¾ der TTL (45 min), wie beim eigenen Record.
	PkarrRepublish = PkarrTTL * time.Second * 3 / 4
)

const z32Alphabet = "ybndrfg8ejkmcpqxot1uwisza345h769"

// Z32Encode ist z-base32 (Zimmermann) wie bei pkarr.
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

// Z32Decode liest einen Schlüssel: genau 52 Zeichen → 32 Byte; false bei fremden Zeichen
// oder Füllbits ≠ 0.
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

// PkarrName ist der Name unter pkarr: z-base32 des Ed25519-Schlüssels aus der Peer-ID.
func PkarrName(p PeerID) string { return Z32Encode(PeerIDEd25519(p)) }

// PkarrKey ist k = BLAKE2s-256(key = k_net, "pkarr" ‖ peer-id).
func PkarrKey(kNet []byte, p PeerID) []byte {
	h, err := blake2s.New256(kNet)
	if err != nil {
		panic(err)
	}
	h.Write([]byte("pkarr"))
	h.Write([]byte(p))
	return h.Sum(nil)
}

// PkarrSignable ist die BEP44-Form 3:seqi<µs>e1:v<länge>:<paket>.
func PkarrSignable(timestampUs uint64, packet []byte) []byte {
	b := []byte("3:seqi" + strconv.FormatUint(timestampUs, 10) + "e1:v" + strconv.Itoa(len(packet)) + ":")
	return append(b, packet...)
}

// base32Lower ist base32 wie in bytes.ts: klein, ohne Padding.
func base32Lower(b []byte) string { return strings.ToLower(b32.EncodeToString(b)) }

// base32Strict liest base32 ohne Padding, Groß-/Kleinschreibung egal, nur kanonisch.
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

// CreatePkarr erzeugt die Nutzlast für den Relay: signatur ‖ uint64be(µs) ‖ paket, mit dem
// Ticket aus Peer-ID und addrs (ohne static-ek; nur öffentliche Adressen wählt der Aufrufer).
func CreatePkarr(id *Identity, kNet []byte, addrs [][]byte, timestampUs uint64, nonce []byte) ([]byte, error) {
	if len(nonce) != chacha20poly1305.NonceSize {
		return nil, errors.New("wire: Nonce muss 12 Byte haben")
	}
	t, err := TicketText(Ticket{PeerID: id.PeerID, Addrs: addrs})
	if err != nil {
		return nil, err
	}
	plain, _ := base32Strict(t[len(TicketPrefix):])
	aead, _ := chacha20poly1305.New(PkarrKey(kNet, id.PeerID))
	sealed := aead.Seal(append([]byte{}, nonce...), nonce, plain, nil)
	text := []byte(base32Lower(sealed))
	var data []byte
	for i := 0; i < len(text); i += 255 {
		chunk := text[i:min(i+255, len(text))]
		data = append(append(data, byte(len(chunk))), chunk...)
	}
	packet, err := EncodeDNS(DNSMessage{Flags: 0x8400, Answers: []DNSRecord{{Name: "_alligator." + PkarrName(id.PeerID), Type: DNSTypeTXT, Cls: dnsClassIN, TTL: PkarrTTL, Data: data}}})
	if err != nil {
		return nil, err
	}
	if len(packet) > PkarrMaxPacket {
		return nil, fmt.Errorf("wire: pkarr-Paket zu groß (%d Byte)", len(packet))
	}
	sig := ed25519.Sign(id.Ed25519, PkarrSignable(timestampUs, packet))
	out := append(sig, binary.BigEndian.AppendUint64(nil, timestampUs)...)
	return append(out, packet...), nil
}

// VerifyPkarr prüft Größe und Signatur ("size", "signature") und gibt Zeitstempel und Paket.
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

// OpenPkarr prüft und öffnet eine Nutzlast. Fehler (gleiche Reihenfolge in allen Sprachen):
// size, signature, future, dns, txt, decrypt, ticket. Die Adressen filtert der Aufrufer
// wie fremde Adressen (SPEC 2).
func OpenPkarr(payload []byte, peer PeerID, kNet []byte, nowUs uint64) ([][]byte, uint64, string) {
	ts, packet, e := VerifyPkarr(payload, PeerIDEd25519(peer))
	if e != "" {
		return nil, 0, e
	}
	if ts > nowUs+PkarrMaxFutureUs {
		return nil, 0, "future"
	}
	m, ok := DecodeDNS(packet)
	if !ok {
		return nil, 0, "dns"
	}
	name := "_alligator." + PkarrName(peer)
	var rec *DNSRecord
	for i := range m.Answers {
		x := &m.Answers[i]
		if x.Type == DNSTypeTXT && x.Cls == dnsClassIN && SameName(x.Name, name) {
			rec = x
			break
		}
	}
	if rec == nil {
		return nil, 0, "txt"
	}
	var text []byte
	for i := 0; i < len(rec.Data); {
		n := int(rec.Data[i])
		if i+1+n > len(rec.Data) {
			return nil, 0, "txt"
		}
		text = append(text, rec.Data[i+1:i+1+n]...)
		i += 1 + n
	}
	sealed, ok := base32Strict(string(text))
	if !ok || len(sealed) < 12+16 {
		return nil, 0, "decrypt"
	}
	aead, _ := chacha20poly1305.New(PkarrKey(kNet, peer))
	plain, err := aead.Open(nil, sealed[:12], sealed[12:], nil)
	if err != nil {
		return nil, 0, "decrypt"
	}
	t, err := ParseTicket(TicketPrefix + base32Lower(plain))
	if err != nil || t.PeerID != peer || t.StaticEK != nil {
		return nil, 0, "ticket"
	}
	return t.Addrs, ts, ""
}

func pkarrURL(relay string, peer PeerID) string {
	return strings.TrimRight(relay, "/") + "/" + PkarrName(peer)
}

// PublishPkarr schickt die Nutzlast an einen Relay (PUT /<z32>); Fehler bei einer
// Antwort außer 2xx (409: älter als bekannt).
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
		return fmt.Errorf("wire: pkarr-Relay %s: %d", relay, r.StatusCode)
	}
	return nil
}

// FetchPkarr holt die Nutzlast vom Relay (GET /<z32>); nil ohne Fehler bei 404.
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
		return nil, fmt.Errorf("wire: pkarr-Relay %s: %d", relay, r.StatusCode)
	}
	return b, nil
}
