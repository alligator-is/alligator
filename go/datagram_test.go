package alligator

import (
	"encoding/hex"
	"encoding/json"
	"math"
	"os"
	"strconv"
	"testing"
)

type datagramFile struct {
	Keys      []struct{ K, Key string }
	Datagrams []struct {
		K, Plaintext, Datagram string
		N                      uint64 `json:",string"`
	}
	Rejected []struct{ Name, K, Datagram string }
	Windows  []struct {
		Name     string
		Counters []string
		Accepted []bool
	}
	Contents []struct {
		Name, Plaintext string
		OK              bool
	}
}

func TestDatagramVectors(t *testing.T) {
	raw, err := os.ReadFile("../spec/vectors/datagram.json")
	if err != nil {
		t.Fatal(err)
	}
	var v datagramFile
	if err := json.Unmarshal(raw, &v); err != nil {
		t.Fatal(err)
	}
	if len(v.Keys) < 3 || len(v.Datagrams) < 5 || len(v.Rejected) < 11 || len(v.Windows) < 10 || len(v.Contents) < 14 {
		t.Fatal("vectors missing")
	}
	un := func(s string) []byte {
		b, err := hex.DecodeString(s)
		if err != nil {
			t.Fatal(err)
		}
		return b
	}
	for _, x := range v.Keys {
		if k := DatagramKey([32]byte(un(x.K))); hex.EncodeToString(k[:]) != x.Key {
			t.Errorf("key %x, want %s", k, x.Key)
		}
	}
	for _, x := range v.Datagrams {
		s := NewDatagramSealer([32]byte(un(x.K)))
		s.n = x.N
		if b, err := SealDatagram(s, un(x.Plaintext)); err != nil || hex.EncodeToString(b) != x.Datagram {
			t.Errorf("n = %d: %x, %v", x.N, b, err)
		}
		pt, n, ok := OpenDatagram(NewDatagramOpener([32]byte(un(x.K))), un(x.Datagram))
		if !ok || n != x.N || hex.EncodeToString(pt) != x.Plaintext {
			t.Errorf("n = %d: opened %x, %d, %v", x.N, pt, n, ok)
		}
	}
	for _, x := range v.Rejected {
		if _, _, ok := OpenDatagram(NewDatagramOpener([32]byte(un(x.K))), un(x.Datagram)); ok {
			t.Errorf("%s: accepted", x.Name)
		}
	}
	for _, x := range v.Windows {
		o, s := NewDatagramOpener([32]byte{1}), NewDatagramSealer([32]byte{1})
		for i, text := range x.Counters {
			s.n, _ = strconv.ParseUint(text, 10, 64)
			b, err := SealDatagram(s, []byte{1})
			if err != nil {
				t.Fatal(err)
			}
			forged := append([]byte{}, b...)
			forged[len(forged)-1] ^= 1 // takes no place
			if _, _, ok := OpenDatagram(o, forged); ok {
				t.Fatalf("%s: forged one accepted", x.Name)
			}
			if _, _, ok := OpenDatagram(o, b); ok != x.Accepted[i] {
				t.Errorf("%s: counter %s at %d: %v", x.Name, text, i, ok)
			}
		}
	}
	for _, x := range v.Contents {
		if _, ok := datagramFrame(un(x.Plaintext)); ok != x.OK {
			t.Errorf("%s: %v", x.Name, ok)
		}
	}
}

func TestDatagramCounterEnds(t *testing.T) {
	s := NewDatagramSealer([32]byte{1})
	s.n = math.MaxUint64
	if _, err := SealDatagram(s, nil); err != ErrConnection {
		t.Fatalf("got %v", err)
	}
}
