package alligator

// Fuzz targets (phase 2, step 2.7): decoders and state machine. The seed corpus is the
// test vectors in ../spec/vectors; inputs found are stored by `go test -fuzz` under
// testdata/fuzz/<target>/, normal runs of `go test` check them as well.
//
//	go test -run '^$' -fuzz '^FuzzValue$' -fuzztime 60s .
//
// Checked: no crash, no hang, and what a decoder accepts, the encoder encodes
// again to exactly the same bytes (canonical, SPEC 5.4).

import (
	"bytes"
	"encoding/hex"
	"encoding/json"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/eclipse-biscuit/biscuit-go/v2/pb"
	"golang.org/x/crypto/chacha20poly1305"
	"google.golang.org/protobuf/proto"
)

// vectorHex returns all hex fields field of the lists lists from a vector file.
func vectorHex(t testing.TB, file, field string, lists ...string) [][]byte {
	raw, err := os.ReadFile(filepath.Join("..", "spec", "vectors", file))
	if err != nil {
		t.Fatal(err)
	}
	var doc map[string]json.RawMessage
	if err := json.Unmarshal(raw, &doc); err != nil {
		t.Fatal(err)
	}
	var out [][]byte
	for _, l := range lists {
		var items []map[string]any
		if err := json.Unmarshal(doc[l], &items); err != nil {
			t.Fatal(err)
		}
		for _, it := range items {
			if s, ok := it[field].(string); ok {
				b, err := hex.DecodeString(s)
				if err != nil {
					t.Fatal(err)
				}
				out = append(out, b)
			}
		}
	}
	return out
}

func FuzzValue(f *testing.F) {
	for _, b := range vectorHex(f, "frames.json", "hex", "values", "invalid_values", "frames", "invalid_frames") {
		f.Add(b)
	}
	f.Fuzz(func(t *testing.T, b []byte) {
		v, err := DecodeValue(b)
		if err != nil {
			return
		}
		re, err := EncodeValue(v)
		if err != nil {
			t.Fatalf("accepted, but not encodable: %v", err)
		}
		if !bytes.Equal(re, b) {
			t.Fatalf("accepted non-canonical: %x → %x", b, re)
		}
	})
}

func FuzzFrames(f *testing.F) {
	for _, b := range vectorHex(f, "frames.json", "hex", "frames", "invalid_frames") {
		f.Add(b)
	}
	f.Fuzz(func(t *testing.T, b []byte) {
		fs, err := DecodeFrames(b)
		if err != nil {
			return
		}
		re, err := EncodeFrames(fs...)
		if err != nil {
			t.Fatalf("accepted, but not encodable: %v", err)
		}
		if !bytes.Equal(re, b) {
			t.Fatalf("encoded differently: %x → %x", b, re)
		}
	})
}

func FuzzHello(f *testing.F) {
	for _, b := range vectorHex(f, "hello.json", "hex", "valid", "invalid") {
		for mode := range byte(4) {
			f.Add(b, mode)
		}
	}
	f.Fuzz(func(t *testing.T, b []byte, mode byte) {
		initiator, profile := mode&1 != 0, ProfileClassic
		if mode&2 != 0 {
			profile = ProfilePQ
		}
		// The receiver ignores content and length of pad (SPEC 4): accepted bytes
		// are not unique. Checked is that the result encodes stably.
		h, err := DecodeHello(b, initiator, profile)
		if err != nil {
			return
		}
		once, err := EncodeHello(h, initiator)
		if err != nil {
			t.Fatalf("accepted, but not encodable: %v", err)
		}
		h2, err := DecodeHello(once, initiator, profile)
		if err != nil {
			t.Fatalf("own encoding rejected: %x: %v", once, err)
		}
		twice, err := EncodeHello(h2, initiator)
		if err != nil || !bytes.Equal(twice, once) {
			t.Fatalf("not encoded stably: %x → %x", once, twice)
		}
	})
}

func FuzzManifest(f *testing.F) {
	for _, b := range vectorHex(f, "manifest.json", "hex", "valid", "invalid", "wrong_hash") {
		f.Add(b)
	}
	f.Fuzz(func(t *testing.T, b []byte) {
		ms, err := DecodeManifest(b)
		if err != nil {
			return
		}
		re, err := EncodeManifest(ms)
		if err != nil {
			t.Fatalf("accepted, but not encodable: %v", err)
		}
		if !bytes.Equal(re, b) {
			t.Fatalf("encoded differently: %x → %x", b, re)
		}
	})
}

// FuzzMultiaddr: what MultiaddrText accepts comes back from ParseMultiaddr as the same
// bytes; DialTarget, WebSocketTarget and RelayBase never crash (SPEC 2, 3.1).
func FuzzMultiaddr(f *testing.F) {
	for _, b := range vectorHex(f, "multiaddr.json", "hex", "valid", "invalid_bytes") {
		f.Add(b)
	}
	f.Fuzz(func(t *testing.T, b []byte) {
		DialTarget(b)
		RelayBase(b)
		if w, err := WebSocketTarget(b); err == nil && !strings.HasPrefix(w.URL, "ws://") && !strings.HasPrefix(w.URL, "wss://") {
			t.Fatalf("URL %q", w.URL)
		}
		s, err := MultiaddrText(b)
		if err != nil {
			return
		}
		re, err := ParseMultiaddr(s)
		if err != nil {
			t.Fatalf("text not readable: %q: %v", s, err)
		}
		if !bytes.Equal(re, b) {
			t.Fatalf("text does not come back: %x → %q → %x", b, s, re)
		}
	})
}

func FuzzPeerID(f *testing.F) {
	for _, b := range vectorHex(f, "identity.json", "peer_id", "text_valid", "invalid_peer_ids") {
		f.Add(b)
	}
	f.Fuzz(func(t *testing.T, b []byte) {
		p, err := ParsePeerID(b)
		if err != nil {
			return
		}
		q, err := ParsePeerIDText(PeerIDText(p))
		if err != nil || q != p {
			t.Fatalf("text form does not come back: %x %v", b, err)
		}
	})
}

// FuzzToken: our own readers of a token (SPEC 8.2) against the protobuf library that biscuit-go
// uses. What the precheck accepts, both read the same way: holders, groups, symbols and signatures.
func FuzzToken(f *testing.F) {
	for _, b := range vectorHex(f, "token-precheck.json", "token", "precheck") {
		f.Add(b)
	}
	f.Fuzz(func(t *testing.T, b []byte) {
		if _, err := TokenPrecheck(b, DefaultTokenLimits); err != nil {
			return
		}
		var top pb.Biscuit
		var blk pb.Block
		if proto.Unmarshal(b, &top) != nil || proto.Unmarshal(top.Authority.Block, &blk) != nil {
			return // e.g. a required field is missing: the library refuses the token
		}
		symbol := func(n uint64) string {
			if n < uint64(len(defaultSymbols)) {
				return defaultSymbols[n]
			}
			if n >= symbolOffset && n-symbolOffset < uint64(len(blk.Symbols)) {
				return blk.Symbols[n-symbolOffset]
			}
			return ""
		}
		var holders [][]byte
		groups := []string{}
		for _, fact := range blk.FactsV2 {
			p := fact.Predicate
			if len(p.Terms) != 1 {
				continue
			}
			switch term := p.Terms[0].Content.(type) {
			case *pb.TermV2_Bytes:
				if p.GetName() == uint64(symbolOffset+slices.Index(blk.Symbols, "holder")) && slices.Contains(blk.Symbols, "holder") {
					holders = append(holders, term.Bytes)
				}
			case *pb.TermV2_String_:
				if s := symbol(term.String_); symbol(p.GetName()) == "group" && s != "" && !slices.Contains(groups, s) {
					groups = append(groups, s)
				}
			}
		}
		slices.Sort(groups)
		if got, err := TokenHolders(b); err != nil || !slices.EqualFunc(got, holders, bytes.Equal) {
			t.Fatalf("holders %x, library %x, %v: %x", got, holders, err, b)
		}
		if got, err := TokenGroups(b); err != nil || !slices.Equal(slices.DeleteFunc(got, func(s string) bool { return s == "" }), groups) {
			t.Fatalf("groups %q, library %q, %v: %x", got, groups, err, b)
		}
		var symbols []string
		var signatures [][]byte
		for _, s := range append([]*pb.SignedBlock{top.Authority}, top.Blocks...) {
			var blk pb.Block
			if proto.Unmarshal(s.Block, &blk) != nil {
				return
			}
			if blk.GetVersion() != BlockVersion {
				t.Fatalf("version %d accepted: %x", blk.GetVersion(), b)
			}
			symbols = append(symbols, blk.Symbols...)
			signatures = append(signatures, s.Signature)
		}
		if got, err := TokenRevocationIDs(b); err != nil || !slices.EqualFunc(got, signatures, bytes.Equal) {
			t.Fatalf("signatures %x, library %x, %v: %x", got, signatures, err, b)
		}
		// The order of the blocks may differ from the order in the token; only the set counts.
		got, err := TokenSymbols(b)
		slices.Sort(got)
		slices.Sort(symbols)
		if err == nil && !slices.Equal(got, symbols) {
			t.Fatalf("symbols %q, library %q: %x", got, symbols, b)
		}
	})
}

func FuzzDHTMessage(f *testing.F) {
	for _, b := range vectorHex(f, "dht.json", "hex", "messages", "bad_signatures", "bad_messages") {
		f.Add(b)
	}
	f.Fuzz(func(t *testing.T, b []byte) {
		m, err := DecodeDHTMessage(b)
		if err != nil {
			return
		}
		var re []byte
		if m.Request != nil {
			re, err = EncodeDHTRequest(*m.Request)
		} else {
			VerifyDHTAnswer(b, *m.Answer)
			re, err = EncodeDHTAnswer(*m.Answer)
		}
		if err != nil || !bytes.Equal(re, b) {
			t.Fatalf("encoded differently: %x → %x, %v", b, re, err)
		}
		if _, err := SealDHTPacket(make([]byte, 32), b, make([]byte, 12)); err != nil {
			t.Fatalf("accepted, but fits into no packet: %x", b)
		}
	})
}

func FuzzDHTEntry(f *testing.F) {
	for _, b := range vectorHex(f, "dht.json", "hex", "entries", "opened", "bad_entries") {
		f.Add(b)
	}
	id, err := NewIdentity(bytes.Repeat([]byte{1}, 32), ProfilePQ)
	if err != nil {
		f.Fatal(err)
	}
	kNet := NetKey("x")
	f.Fuzz(func(t *testing.T, b []byte) {
		e, err := DecodeDHTEntry(b)
		if err != nil {
			return
		}
		if rec, why := OpenDHTEntry(e, kNet, id.PeerID, 20810, e.Seq); why == "" || rec != nil {
			t.Fatalf("entry of somebody else opened: %x", b)
		}
		VerifyDHTEntry(e)
		if re, err := EncodeDHTEntry(e); err != nil || !bytes.Equal(re, b) {
			t.Fatalf("encoded differently: %x → %x, %v", b, re, err)
		}
	})
}

// FuzzRenewal: what the signer of a renewal decides itself; somebody with the right to renew can send
// anything here.
func FuzzRenewal(f *testing.F) {
	for _, note := range vectorHex(f, "renewal.json", "note", "renewals") {
		if v, err := DecodeValue(note); err == nil {
			if a, ok := v.([]any); ok && len(a) > 2 {
				if payload, ok := a[2].([]byte); ok {
					f.Add(payload)
				}
			}
		}
	}
	f.Fuzz(func(t *testing.T, b []byte) {
		r, ok := ParseRenewalPayload(b)
		if !ok {
			return
		}
		keys, marks := []any{}, []any{}
		for _, k := range r.Keys {
			keys = append(keys, []any{k.ID, k.Seq, k.From})
		}
		for _, m := range r.Marks {
			how := uint64(0)
			if m.Out {
				how = 1
				if m.Own {
					how = 2
				}
			}
			marks = append(marks, []any{m.Who, m.At, how})
		}
		if re, err := EncodeValue([]any{r.Signer, r.At, keys, marks}); err != nil || !bytes.Equal(re, b) {
			t.Fatalf("encoded differently: %x → %x, %v", b, re, err)
		}
	})
}

// FuzzMainlineAnswer: a packet from the Mainline DHT, sent by anybody. The keys of a dictionary may
// come in any order, so accepted bytes are not unique; checked is that the result encodes stably.
func FuzzMainlineAnswer(f *testing.F) {
	for _, b := range vectorHex(f, "mainline.json", "hex", "requests", "answers") {
		f.Add(b)
	}
	f.Fuzz(func(t *testing.T, b []byte) {
		a, isAnswer := DecodeMainlineAnswer(b)
		v, err := DecodeBencode(b)
		if err != nil {
			if isAnswer {
				t.Fatalf("an answer that is not bencoded: %x", b)
			}
			return
		}
		if len(a.Nodes) > MainlineMaxNodes || len(a.Token) > MainlineMaxToken || (a.Entry != nil && len(a.Entry.V) > MainlineMaxValue) {
			t.Fatalf("more than allowed: %x", b)
		}
		once := EncodeBencode(v)
		again, err := DecodeBencode(once)
		if err != nil || len(once) != len(b) || !bytes.Equal(EncodeBencode(again), once) {
			t.Fatalf("not encoded stably: %x → %x, %v", b, once, err)
		}
	})
}

// FuzzDHTPacket: the input is what a packet carries, filled up with zero bytes to the next size.
// Without the key nobody gets this far, but the other nodes of the network do. What
// OpenDHTPacket accepts, SealDHTPacket makes again.
func FuzzDHTPacket(f *testing.F) {
	for _, b := range vectorHex(f, "dht.json", "hex", "messages", "bad_messages") {
		f.Add(dhtPad(b, 2+len(b)))
		f.Add(b)
	}
	key, nonce := bytes.Repeat([]byte{3}, 32), make([]byte, 12)
	aead, err := chacha20poly1305.New(key)
	if err != nil {
		f.Fatal(err)
	}
	f.Fuzz(func(t *testing.T, b []byte) {
		if _, err := OpenDHTPacket(key, b); err == nil {
			t.Fatalf("packet without the key: %x", b)
		}
		for _, size := range []int{DHTPacketSmall, DHTPacketMedium, DHTPacketLarge} {
			plain := make([]byte, size-28)
			if copy(plain, b) < len(b) {
				continue
			}
			p := aead.Seal(bytes.Clone(nonce), nonce, plain, []byte("alligator/2 dht"))
			m, err := OpenDHTPacket(key, p)
			if err != nil {
				continue
			}
			if re, err := SealDHTPacket(key, m, nonce); err != nil || !bytes.Equal(re, p) {
				t.Fatalf("sealed differently: %x, %v", m, err)
			}
		}
	})
}

// FuzzCallState plays event sequences on the state machine (Appendix E). Events of the
// other side are arbitrary, those of the application as a library produces them.
// Invariants: never more ITEMs arrive at the application than credits were
// granted; never more ITEMs go out than credits were there; CLOSED stays CLOSED and sends
// nothing more; all frames carry the ID of the call; the receive window stays
// at 16 and what it was widened by.
func FuzzCallState(f *testing.F) {
	f.Add([]byte{0x03, 0, 1, 2, 1, 7, 1, 2, 0, 9, 0})
	f.Add([]byte{0x13, 0, 0, 0, 0, 3, 3, 4, 0, 10, 0})
	f.Add([]byte{0x02, 2, 0, 2, 0, 7, 0, 7, 0, 4, 0})
	f.Fuzz(func(t *testing.T, data []byte) {
		if len(data) == 0 {
			return
		}
		callee, kind := data[0]&0x10 != 0, data[0]&3
		s := NewCallState(callee, kind, 42)
		granted, sendable := s.In, s.Out // credits for receiving and sending
		window := uint64(StreamWindow)
		var delivered, consumed, sent uint64
		for i := 1; i+1 < len(data); i += 2 {
			ev := CallEvent{Type: CallEventType(data[i] % 12), N: uint64(data[i+1])}
			switch ev.Type {
			case EvSendItem, EvRecvItem, EvRecvDone, EvFinish:
				ev.Value = uint64(i)
			case EvConsumed:
				if consumed >= delivered {
					continue // the application only reports what it has received
				}
			case EvRecvCredit:
				if data[i+1] == 255 {
					ev.N = MaxFrameUint // very large credits
				}
			}
			before := s
			var r CallStep
			s, r = StepCall(s, ev)
			if before.Phase == PhaseClosed && (s.Phase != PhaseClosed || len(r.Send) > 0) {
				t.Fatalf("CLOSED left or sent: %v → %+v %+v", ev, s, r)
			}
			if ev.Type == EvRecvCredit && s.Out > before.Out {
				sendable = addCredit(sendable, s.Out-before.Out)
			}
			for _, fr := range r.Send {
				if fr.ID != s.ID {
					t.Fatalf("wrong ID: %+v", fr)
				}
				switch fr.Type {
				case FrameItem:
					sent++
				case FrameCredit:
					granted += fr.N
				}
			}
			switch r.App.Type {
			case AppItem:
				delivered++
			}
			if ev.Type == EvConsumed {
				consumed++
			}
			if ev.Type == EvWiden {
				window += ev.N
			}
			if delivered > granted {
				t.Fatalf("more ITEMs accepted (%d) than credits granted (%d)", delivered, granted)
			}
			if sent > sendable {
				t.Fatalf("more ITEMs sent (%d) than credits were there (%d)", sent, sendable)
			}
			if s.In > window {
				t.Fatalf("receive window %d > %d", s.In, window)
			}
		}
	})
}

// hugeLengths claim huge lengths or indefinite length; they must be rejected immediately and
// without much memory ("memory bounded", 2.7).
var hugeLengths = []string{"9b000000ffffffffff00", "5b000000ffffffffff00", "bb000000ffffffffff00", "7b000000ffffffffff00", "9a7fffffff00", "84019a7fffffff", "9f00ff", "5f00ff"}

func TestHugeLengths(t *testing.T) {
	for _, h := range hugeLengths {
		b, _ := hex.DecodeString(h)
		var before, after runtime.MemStats
		runtime.ReadMemStats(&before)
		start := time.Now()
		_, errV := DecodeValue(b)
		_, errF := DecodeFrames(b)
		runtime.ReadMemStats(&after)
		if errV == nil || errF == nil {
			t.Fatalf("%s accepted", h)
		}
		if d := time.Since(start); d > 100*time.Millisecond {
			t.Fatalf("%s: %v", h, d)
		}
		if n := after.TotalAlloc - before.TotalAlloc; n > 1<<20 {
			t.Fatalf("%s: %d bytes allocated", h, n)
		}
	}
}
