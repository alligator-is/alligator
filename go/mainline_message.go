package alligator

// Messages between a node and the Mainline DHT (SPEC 2.5, PLANUNG DH23), after BEP 5 (ping,
// find_node), BEP 44 (get, put) and BEP 43 (ro): the node only asks, says so in every request and
// reads nothing but answers. Same as js/src/mainline-message.ts and rust/src/mainline_message.rs,
// checked with vectors/mainline.json.

import (
	"bytes"
	"encoding/binary"
	"net"
)

const (
	// MainlineIDLength is the length of an ID and of a target in Mainline.
	MainlineIDLength = 20
	// MainlineMaxValue is the longest V of an entry that is read: with its length in front these
	// are 1000 bytes, the most that BEP 44 allows.
	MainlineMaxValue = 996
	// MainlineMaxNodes: nodes in one answer that count.
	MainlineMaxNodes = 8
	// MainlineMaxToken is the longest token for put that counts.
	MainlineMaxToken = 128
)

// The kinds of a request.
const (
	MainlinePing     = "ping"
	MainlineFindNode = "find_node"
	MainlineGet      = "get"
	MainlinePut      = "put"
)

// MainlineEntry is an entry as BEP 44 has it, without salt: key, number, signature and value.
type MainlineEntry struct {
	K   []byte
	Seq uint64
	Sig []byte
	V   []byte
}

// MainlineQuery is what the node asks: Target for find_node and get, Token (from the answer of the
// same node to get) and Entry for put.
type MainlineQuery struct {
	Kind          string
	Target, Token []byte
	Entry         *MainlineEntry
}

// MainlineContact is a node that an answer names.
type MainlineContact struct {
	ID   []byte
	IP   net.IP // 4 bytes
	Port uint16
}

// MainlineAnswer is the content of an answer. Refused: the other side reports an error, or its
// answer is not what it should be; then only TxID counts.
type MainlineAnswer struct {
	TxID    []byte
	Refused bool
	ID      []byte
	Nodes   []MainlineContact
	Token   []byte         // nil = none
	Entry   *MainlineEntry // not checked yet (OpenMainlineEntry); nil = none
}

// EncodeMainlineQuery encodes a request: id is the ID of the node, txid comes back in the answer.
// A put also names the target, which follows from the key: BEP 44 does not have it there, but the
// library mainline, which many nodes use, drops a put without it. The others ignore it.
func EncodeMainlineQuery(txid, id []byte, q MainlineQuery) []byte {
	a := map[string]any{"id": id}
	if q.Target != nil {
		a["target"] = q.Target
	}
	if e := q.Entry; e != nil {
		a["target"], a["token"] = MainlineTarget(e.K), q.Token
		a["k"], a["seq"], a["sig"], a["v"] = e.K, int64(e.Seq), e.Sig, e.V
	}
	return EncodeBencode(map[string]any{"a": a, "q": []byte(q.Kind), "ro": int64(1), "t": txid, "y": []byte("q")})
}

// DecodeMainlineAnswer reads a packet. False: it is no answer (or none that can be read), nothing
// happens.
func DecodeMainlineAnswer(packet []byte) (MainlineAnswer, bool) {
	v, err := DecodeBencode(packet)
	m, isDict := v.(map[string]any)
	if err != nil || !isDict {
		return MainlineAnswer{}, false
	}
	txid, ok1 := m["t"].([]byte)
	y, ok2 := m["y"].([]byte)
	if !ok1 || !ok2 || (string(y) != "r" && string(y) != "e") {
		return MainlineAnswer{}, false
	}
	refused := MainlineAnswer{TxID: txid, Refused: true}
	r, isDict := m["r"].(map[string]any)
	if string(y) == "e" || !isDict {
		return refused, true
	}
	sized := func(key string, n int) ([]byte, bool) {
		b, ok := r[key].([]byte)
		return b, ok && len(b) == n
	}
	id, ok := sized("id", MainlineIDLength)
	if !ok {
		return refused, true
	}
	a := MainlineAnswer{TxID: txid, ID: id}
	if x, given := r["nodes"]; given {
		list, ok := x.([]byte)
		if !ok || len(list)%26 != 0 {
			return refused, true
		}
		for ; len(list) > 0 && len(a.Nodes) < MainlineMaxNodes; list = list[26:] {
			a.Nodes = append(a.Nodes, MainlineContact{ID: bytes.Clone(list[:20]), IP: bytes.Clone(list[20:24]), Port: binary.BigEndian.Uint16(list[24:26])})
		}
	}
	if t, ok := r["token"].([]byte); ok && len(t) > 0 && len(t) <= MainlineMaxToken {
		a.Token = t
	}
	if _, given := r["v"]; !given {
		return a, true
	}
	k, ok1 := sized("k", 32)
	seq, ok2 := r["seq"].(int64)
	sig, ok3 := sized("sig", 64)
	value, ok4 := r["v"].([]byte)
	if !ok1 || !ok2 || seq < 0 || !ok3 || !ok4 || len(value) > MainlineMaxValue {
		return refused, true
	}
	a.Entry = &MainlineEntry{K: k, Seq: uint64(seq), Sig: sig, V: value}
	return a, true
}
