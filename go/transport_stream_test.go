package alligator

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"math"
	"os"
	"testing"
	"testing/iotest"
)

type transportStreamAt struct {
	K      string
	Stream uint64 `json:",string"`
}

type transportStreamFile struct {
	Keys []struct {
		transportStreamAt
		Key string
	}
	Sequences []struct {
		transportStreamAt
		Messages []struct{ Plaintext, Message string }
	}
	Largest struct {
		transportStreamAt
		Byte          string
		Length        int
		MessageLength int    `json:"message_length"`
		MessageSHA256 string `json:"message_sha256"`
	}
	Rejected []struct {
		transportStreamAt
		Name, Message string
		Before        []string
	}
	Ends []struct {
		transportStreamAt
		Name, Bytes, End string
		Messages         int
	}
}

func transportStreamVectors(t *testing.T) (transportStreamFile, func(string) []byte) {
	t.Helper()
	raw, err := os.ReadFile("../spec/vectors/transport-stream.json")
	if err != nil {
		t.Fatal(err)
	}
	var v transportStreamFile
	if err := json.Unmarshal(raw, &v); err != nil {
		t.Fatal(err)
	}
	if len(v.Keys) < 18 || len(v.Sequences) < 4 || len(v.Rejected) < 11 || len(v.Ends) < 9 {
		t.Fatal("vectors missing")
	}
	return v, func(s string) []byte {
		b, err := hex.DecodeString(s)
		if err != nil {
			t.Fatal(err)
		}
		return b
	}
}

func TestTransportStreamVectors(t *testing.T) {
	v, un := transportStreamVectors(t)
	for _, x := range v.Keys {
		if k := TransportStreamKey([32]byte(un(x.K)), x.Stream); hex.EncodeToString(k[:]) != x.Key {
			t.Errorf("stream %d: key %x, want %s", x.Stream, k, x.Key)
		}
	}
	for _, x := range v.Sequences {
		k := [32]byte(un(x.K))
		out, in := NewTransportStreamCipher(k, x.Stream), NewTransportStreamCipher(k, x.Stream)
		for i, m := range x.Messages {
			got, err := SealStreamMessage(out, un(m.Plaintext))
			if err != nil || hex.EncodeToString(got[2:]) != m.Message || int(got[0])<<8|int(got[1]) != len(got)-2 {
				t.Errorf("stream %d, message %d: %x, %v", x.Stream, i, got, err)
			}
			if pt, err := OpenStreamMessage(in, un(m.Message)); err != nil || hex.EncodeToString(pt) != m.Plaintext {
				t.Errorf("stream %d, message %d opened: %x, %v", x.Stream, i, pt, err)
			}
		}
	}
	l := v.Largest
	c := NewTransportStreamCipher([32]byte(un(l.K)), l.Stream)
	got, err := SealStreamMessage(c, bytes.Repeat(un(l.Byte), l.Length))
	if err != nil {
		t.Fatal(err)
	}
	if h := sha256.Sum256(got[2:]); len(got)-2 != l.MessageLength || hex.EncodeToString(h[:]) != l.MessageSHA256 {
		t.Errorf("largest message: %d bytes, %x", len(got)-2, h)
	}
	if _, err := SealStreamMessage(c, make([]byte, l.Length+1)); !errors.Is(err, ErrMessageTooLarge) {
		t.Errorf("one byte more than the largest: %v", err)
	}
}

func TestTransportStreamRejects(t *testing.T) {
	v, un := transportStreamVectors(t)
	for _, x := range v.Rejected {
		c := NewTransportStreamCipher([32]byte(un(x.K)), x.Stream)
		for _, m := range x.Before {
			if _, err := OpenStreamMessage(c, un(m)); err != nil {
				t.Fatalf("%s: message before it: %v", x.Name, err)
			}
		}
		if pt, err := OpenStreamMessage(c, un(x.Message)); !errors.Is(err, ErrConnection) {
			t.Errorf("%s: %x, %v", x.Name, pt, err)
		}
		// an error is the end, also for the message that would have been right
		good := un(v.Sequences[1].Messages[len(x.Before)].Message)
		if _, err := OpenStreamMessage(c, good); !errors.Is(err, ErrConnection) {
			t.Errorf("%s: goes on after the error: %v", x.Name, err)
		}
	}
}

func TestTransportStreamEnds(t *testing.T) {
	v, un := transportStreamVectors(t)
	want := map[string]error{"clean": io.EOF, "cut": io.ErrUnexpectedEOF, "error": ErrConnection}
	for _, x := range v.Ends {
		for name, r := range map[string]io.Reader{
			"at once": bytes.NewReader(un(x.Bytes)), "byte by byte": iotest.OneByteReader(bytes.NewReader(un(x.Bytes))),
		} {
			c := NewTransportStreamCipher([32]byte(un(x.K)), x.Stream)
			n := 0
			var err error
			for {
				if _, err = ReadStreamMessage(r, c); err != nil {
					break
				}
				n++
			}
			if n != x.Messages || err != want[x.End] {
				t.Errorf("%s, %s: %d messages, then %v; want %d, %s", x.Name, name, n, err, x.Messages, x.End)
			}
		}
	}
}

func TestTransportStreamCounterEnds(t *testing.T) {
	c := NewTransportStreamCipher([32]byte{1}, 0)
	c.n = math.MaxUint64 - 1
	if _, err := SealStreamMessage(c, nil); err != nil {
		t.Fatal(err)
	}
	if _, err := SealStreamMessage(c, nil); !errors.Is(err, ErrConnection) {
		t.Errorf("counter used up: %v", err)
	}
}
