package alligator

// Messages and packets of the own DHT (SPEC 2.1, PLANUNG DH4, DH5, DH6, DH10): four requests and
// their signed answers as CBOR, encrypted with the network key and padded to one of three sizes.
// No network, no clock. Same behaviour as js/src/dht-message.ts and rust/src/dht_message.rs
// (vectors/dht.json).

import (
	"bytes"
	"crypto/ed25519"
	"errors"
	"net"
	"slices"

	"golang.org/x/crypto/blake2s"
	"golang.org/x/crypto/chacha20poly1305"
)

const (
	// DHTPacketSmall is the size of ping, its answer and the answer to store.
	DHTPacketSmall = 256
	// DHTPacketMedium is the size of find_node and find_value.
	DHTPacketMedium = 416
	// DHTPacketLarge is the size of their answers and of store: never fragmented, and at most
	// three times as large as the request.
	DHTPacketLarge = 1232
	// DHTMaxContacts: contacts in one answer.
	DHTMaxContacts = 8
	// DHTTxIDLen: bytes of a txid.
	DHTTxIDLen = 8
	// dhtAnswerBit: an answer has the type of its request plus this.
	dhtAnswerBit = 128
)

// Kinds of requests and their answers; the type in the message is the position in dhtKinds.
const (
	DHTPing      = "ping"
	DHTFindNode  = "find_node"
	DHTFindValue = "find_value"
	DHTStoreCall = "store"
)

var (
	dhtKinds = []string{DHTPing, DHTFindNode, DHTFindValue, DHTStoreCall}
	// DHTResults are the results of store; the number in the answer is the position.
	DHTResults = []string{"ok", "known", "old", "expired", "future", "invalid", "far", "full"}

	dhtPacketAAD    = []byte("alligator/2 dht")
	dhtMessageLabel = []byte("alligator/2 dht msg")
	// ErrDHTPacket: a packet of a wrong size, from another network or with wrong padding.
	ErrDHTPacket = errors.New("alligator: invalid dht packet")
	// ErrDHTMessage: bytes that are not a message of the DHT (SPEC 2.1).
	ErrDHTMessage = errors.New("alligator: invalid dht message")
)

// DHTContact names a server in an answer. It is only a hint until the server has answered itself.
type DHTContact struct {
	PeerID PeerID
	IP     net.IP // 4 or 16 bytes, IPv4 always 4
	Port   uint16 // UDP port
}

// DHTSender is what a server says about itself in its requests; a client says nothing.
type DHTSender struct {
	PeerID  PeerID
	TCPPort uint16 // 0: none
}

// DHTQuery is what a request asks for.
type DHTQuery struct {
	Kind   string    // DHTPing, DHTFindNode, DHTFindValue, DHTStoreCall
	Target []byte    // find_node, find_value: 32 bytes
	Entry  *DHTEntry // store
}

// DHTRequest is [typ, txid, t, body, ? [peer-id, tcp-port / null]].
type DHTRequest struct {
	TxID   []byte
	T      uint64 // Unix time in s
	Query  DHTQuery
	Sender *DHTSender // nil: a client
}

// DHTReply is what an answer says.
type DHTReply struct {
	Kind         string
	ObservedIP   net.IP       // ping: address the request came from
	ObservedPort uint16       // ping
	TCPPort      uint16       // ping: TCP port of the answering server, 0: none
	Entry        *DHTEntry    // find_value: found
	Contacts     []DHTContact // find_node; find_value without Entry
	Result       string       // store: one of DHTResults
}

// DHTAnswer is [typ + 128, txid, body, peer-id, sig].
type DHTAnswer struct {
	TxID   []byte
	Reply  DHTReply
	PeerID PeerID
	Sig    []byte
}

// DHTMessage is a request or an answer; the other one is nil.
type DHTMessage struct {
	Request *DHTRequest
	Answer  *DHTAnswer
}

func dhtPortValue(p uint16) any {
	if p == 0 {
		return nil
	}
	return uint64(p)
}

func dhtContactsValue(cs []DHTContact) []any {
	out := make([]any, len(cs))
	for i, c := range cs {
		out[i] = []any{[]byte(c.PeerID), []byte(c.IP), uint64(c.Port)}
	}
	return out
}

// EncodeDHTRequest returns the bytes of a request; an error if DecodeDHTMessage would reject them.
func EncodeDHTRequest(r DHTRequest) ([]byte, error) {
	var body []any
	switch r.Query.Kind {
	case DHTPing:
		body = []any{}
	case DHTFindNode, DHTFindValue:
		body = []any{r.Query.Target}
	case DHTStoreCall:
		if r.Query.Entry == nil {
			return nil, ErrDHTMessage
		}
		body = []any{r.Query.Entry.value()}
	}
	m := []any{uint64(max(slices.Index(dhtKinds, r.Query.Kind), 0)), r.TxID, r.T, body}
	if r.Sender != nil {
		m = append(m, []any{[]byte(r.Sender.PeerID), dhtPortValue(r.Sender.TCPPort)})
	}
	return dhtChecked(m)
}

// dhtAnswerPart is [typ + 128, txid, body], the first part of an answer.
func dhtAnswerPart(txid []byte, r DHTReply) ([]any, error) {
	var body []any
	switch r.Kind {
	case DHTPing:
		body = []any{[]any{[]byte(r.ObservedIP), uint64(r.ObservedPort)}, dhtPortValue(r.TCPPort)}
	case DHTFindNode:
		body = []any{dhtContactsValue(r.Contacts)}
	case DHTFindValue:
		if r.Entry != nil {
			body = []any{uint64(1), r.Entry.value()}
		} else {
			body = []any{uint64(0), dhtContactsValue(r.Contacts)}
		}
	case DHTStoreCall:
		i := slices.Index(DHTResults, r.Result)
		if i < 0 {
			return nil, ErrDHTMessage
		}
		body = []any{uint64(i)}
	default:
		return nil, ErrDHTMessage
	}
	return []any{uint64(slices.Index(dhtKinds, r.Kind)) + dhtAnswerBit, txid, body}, nil
}

// dhtAnswerTBS is what the signature of an answer covers: also the whole request, as its hash.
// Otherwise somebody in between could pass on the honest answer to another question.
func dhtAnswerTBS(request []byte, part []any) ([]byte, error) {
	h := blake2s.Sum256(request)
	b, err := EncodeValue(append(slices.Clone(part), h[:]))
	return append(bytes.Clone(dhtMessageLabel), b...), err
}

// EncodeDHTAnswer returns the bytes of a signed answer.
func EncodeDHTAnswer(a DHTAnswer) ([]byte, error) {
	part, err := dhtAnswerPart(a.TxID, a.Reply)
	if err != nil {
		return nil, err
	}
	return dhtChecked(append(part, []byte(a.PeerID), a.Sig))
}

// CreateDHTAnswer signs an answer to request, the message from its packet; txid is the one in it.
// The signature is fresh because the asking node has chosen the txid.
func CreateDHTAnswer(id Identity, request, txid []byte, r DHTReply) (DHTAnswer, error) {
	part, err := dhtAnswerPart(txid, r)
	if err != nil {
		return DHTAnswer{}, err
	}
	tbs, err := dhtAnswerTBS(request, part)
	if err != nil {
		return DHTAnswer{}, err
	}
	return DHTAnswer{TxID: txid, Reply: r, PeerID: id.PeerID, Sig: ed25519.Sign(id.Ed25519, tbs)}, nil
}

// VerifyDHTAnswer checks the signature of an answer to request with the key from the peer ID in it
// (strictly, SPEC 1). It costs more than everything before it: only for an answer to an own open
// txid.
func VerifyDHTAnswer(request []byte, a DHTAnswer) bool {
	part, err := dhtAnswerPart(a.TxID, a.Reply)
	if err != nil {
		return false
	}
	tbs, err := dhtAnswerTBS(request, part)
	return err == nil && VerifyEd25519(a.Sig, tbs, PeerIDEd25519(a.PeerID))
}

// dhtChecked encodes a message and reads it again, so that nothing goes out that others reject.
func dhtChecked(m []any) ([]byte, error) {
	b, err := EncodeValue(m)
	if err != nil {
		return nil, ErrDHTMessage
	}
	if _, err := DecodeDHTMessage(b); err != nil {
		return nil, err
	}
	return b, nil
}

// dhtIP: 4 or 16 bytes; IPv4 in IPv6 (::ffff:a.b.c.d) is not allowed, it has 4 bytes.
func dhtIP(v any) (net.IP, bool) {
	b, ok := v.([]byte)
	if !ok || (len(b) != net.IPv4len && len(b) != net.IPv6len) {
		return nil, false
	}
	return net.IP(b), len(b) == net.IPv4len || net.IP(b).To4() == nil
}

func dhtPort(v any) (uint16, bool) {
	n, ok := v.(uint64)
	return uint16(n), ok && n >= 1 && n <= 65535
}

// dhtOptPort: a port or null (0).
func dhtOptPort(v any) (uint16, bool) {
	if v == nil {
		return 0, true
	}
	return dhtPort(v)
}

func dhtPeer(v any) (PeerID, bool) {
	b, ok := v.([]byte)
	if !ok {
		return "", false
	}
	p, err := ParsePeerID(b)
	return p, err == nil
}

// dhtList: an array with exactly n parts; nil otherwise.
func dhtList(v any, n int) []any {
	a, ok := v.([]any)
	if !ok || len(a) != n {
		return nil
	}
	return a
}

func dhtContactsOf(v any) ([]DHTContact, bool) {
	list, ok := v.([]any)
	if !ok || len(list) > DHTMaxContacts {
		return nil, false
	}
	out := make([]DHTContact, len(list))
	for i, x := range list {
		a := dhtList(x, 3)
		if a == nil {
			return nil, false
		}
		peer, ok1 := dhtPeer(a[0])
		ip, ok2 := dhtIP(a[1])
		port, ok3 := dhtPort(a[2])
		if !ok1 || !ok2 || !ok3 {
			return nil, false
		}
		out[i] = DHTContact{peer, ip, port}
	}
	return out, true
}

func dhtQueryOf(kind string, body any) (DHTQuery, bool) {
	q := DHTQuery{Kind: kind}
	if kind == DHTPing {
		a, ok := body.([]any)
		return q, ok && len(a) == 0
	}
	a := dhtList(body, 1)
	if a == nil {
		return q, false
	}
	if kind == DHTStoreCall {
		e, ok := dhtEntryOf(a[0])
		q.Entry = &e
		return q, ok
	}
	t, ok := a[0].([]byte)
	q.Target = t
	return q, ok && len(t) == 32
}

func dhtReplyOf(kind string, body any) (DHTReply, bool) {
	r := DHTReply{Kind: kind}
	switch kind {
	case DHTPing:
		a := dhtList(body, 2)
		if a == nil {
			return r, false
		}
		o := dhtList(a[0], 2)
		if o == nil {
			return r, false
		}
		var ok1, ok2, ok3 bool
		r.ObservedIP, ok1 = dhtIP(o[0])
		r.ObservedPort, ok2 = dhtPort(o[1])
		r.TCPPort, ok3 = dhtOptPort(a[1])
		return r, ok1 && ok2 && ok3
	case DHTFindNode:
		a := dhtList(body, 1)
		if a == nil {
			return r, false
		}
		var ok bool
		r.Contacts, ok = dhtContactsOf(a[0])
		return r, ok
	case DHTFindValue:
		a := dhtList(body, 2)
		if a == nil {
			return r, false
		}
		switch a[0] {
		case uint64(0):
			var ok bool
			r.Contacts, ok = dhtContactsOf(a[1])
			return r, ok
		case uint64(1):
			e, ok := dhtEntryOf(a[1])
			r.Entry = &e
			return r, ok
		}
		return r, false
	}
	a := dhtList(body, 1)
	if a == nil {
		return r, false
	}
	n, ok := a[0].(uint64)
	if !ok || n >= uint64(len(DHTResults)) {
		return r, false
	}
	r.Result = DHTResults[n]
	return r, true
}

// DecodeDHTMessage reads a request or an answer strictly: known type, exact form, deterministic
// CBOR, nothing after it. It checks no signature: neither that of an answer (VerifyDHTAnswer)
// nor that of an entry (VerifyDHTEntry), and not the time t.
func DecodeDHTMessage(b []byte) (DHTMessage, error) {
	v, err := DecodeValue(b)
	a, ok := v.([]any)
	if err != nil || !ok || (len(a) != 4 && len(a) != 5) {
		return DHTMessage{}, ErrDHTMessage
	}
	typ, ok1 := a[0].(uint64)
	txid, ok2 := a[1].([]byte)
	if !ok1 || !ok2 || len(txid) != DHTTxIDLen {
		return DHTMessage{}, ErrDHTMessage
	}
	if typ >= dhtAnswerBit {
		if typ -= dhtAnswerBit; typ >= uint64(len(dhtKinds)) || len(a) != 5 {
			return DHTMessage{}, ErrDHTMessage
		}
		r, ok1 := dhtReplyOf(dhtKinds[typ], a[2])
		peer, ok2 := dhtPeer(a[3])
		sig, ok3 := a[4].([]byte)
		if !ok1 || !ok2 || !ok3 || len(sig) != ed25519.SignatureSize {
			return DHTMessage{}, ErrDHTMessage
		}
		return DHTMessage{Answer: &DHTAnswer{TxID: txid, Reply: r, PeerID: peer, Sig: sig}}, nil
	}
	t, ok := a[2].(uint64)
	if !ok || t > maxSafeInt || typ >= uint64(len(dhtKinds)) {
		return DHTMessage{}, ErrDHTMessage
	}
	q, ok := dhtQueryOf(dhtKinds[typ], a[3])
	if !ok {
		return DHTMessage{}, ErrDHTMessage
	}
	r := DHTRequest{TxID: txid, T: t, Query: q}
	if len(a) == 5 {
		s := dhtList(a[4], 2)
		if s == nil {
			return DHTMessage{}, ErrDHTMessage
		}
		peer, ok1 := dhtPeer(s[0])
		port, ok2 := dhtOptPort(s[1])
		if !ok1 || !ok2 {
			return DHTMessage{}, ErrDHTMessage
		}
		r.Sender = &DHTSender{peer, port}
	}
	return DHTMessage{Request: &r}, nil
}

// DHTPacketSize is the size of the packet for a message, by its type; 0 for an unknown one.
func DHTPacketSize(message []byte) int {
	if len(message) < 3 {
		return 0
	}
	switch message[1] { // behind the head of the array
	case 0:
		return DHTPacketSmall
	case 1, 2:
		return DHTPacketMedium
	case 3:
		return DHTPacketLarge
	case 0x18:
		switch message[2] {
		case dhtAnswerBit, dhtAnswerBit + 3:
			return DHTPacketSmall
		case dhtAnswerBit + 1, dhtAnswerBit + 2:
			return DHTPacketLarge
		}
	}
	return 0
}

const dhtPacketHead = chacha20poly1305.NonceSize + chacha20poly1305.Overhead

// dhtPacketNonce is the nonce of a packet that is sent: 12 random bytes, the two highest bits 0, so
// that other protocols can share the UDP port (SPEC 2.1). Whoever receives accepts any nonce.
func dhtPacketNonce() []byte {
	nonce := dhtRandom(chacha20poly1305.NonceSize)
	nonce[0] &= 0x3f
	return nonce
}

// SealDHTPacket makes the packet: nonce ‖ ChaCha20-Poly1305(k_dht, nonce, uint16be(n) ‖ message ‖
// zero bytes, "alligator/2 dht"), padded to the size of its type. nonce: see dhtPacketNonce.
func SealDHTPacket(kDHT, message, nonce []byte) ([]byte, error) {
	size := DHTPacketSize(message)
	if size == 0 || len(message) > size-dhtPacketHead-2 || len(nonce) != chacha20poly1305.NonceSize {
		return nil, ErrDHTPacket
	}
	aead, err := chacha20poly1305.New(kDHT)
	if err != nil {
		return nil, err
	}
	return aead.Seal(bytes.Clone(nonce), nonce, dhtPad(message, size-dhtPacketHead), dhtPacketAAD), nil
}

// OpenDHTPacket decrypts a packet and returns the message in it (for DecodeDHTMessage). An error
// if the size is none of the three or not that of the type, if it comes from another network or
// if the padding is not zero; there is never an answer to such a packet.
func OpenDHTPacket(kDHT, packet []byte) ([]byte, error) {
	if len(packet) != DHTPacketSmall && len(packet) != DHTPacketMedium && len(packet) != DHTPacketLarge {
		return nil, ErrDHTPacket
	}
	aead, err := chacha20poly1305.New(kDHT)
	if err != nil {
		return nil, err
	}
	plain, err := aead.Open(nil, packet[:chacha20poly1305.NonceSize], packet[chacha20poly1305.NonceSize:], dhtPacketAAD)
	if err != nil {
		return nil, ErrDHTPacket
	}
	message, ok := dhtUnpad(plain)
	if !ok || DHTPacketSize(message) != len(packet) {
		return nil, ErrDHTPacket
	}
	return message, nil
}
