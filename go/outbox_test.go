package alligator

import (
	"bytes"
	"testing"
)

// The list of waiting frames is used again, but never one in which frames still wait: with more than fits
// into one message, what comes in the meantime must not replace them (PLANUNG TE4).
func TestTakeMessageKeepsWaitingFrames(t *testing.T) {
	var o outbox
	var l lane
	frame := func(i int) []byte { return bytes.Repeat([]byte{byte(i)}, 20_000) } // three fit into a message
	var want, got []byte
	next := 0
	add := func(n int) {
		for range n {
			b := frame(next)
			next++
			l.frames, want = append(l.frames, b), append(want, b...)
		}
	}
	take := func() {
		msg, _, _ := takeMessage(&o, &l)
		got = append(got, msg...)
		spare := l.spare[:cap(l.spare)] // what the next frames may use must be free
		for i := range spare {
			spare[i] = []byte("overwritten")
		}
	}
	for range 5 {
		add(8) // 3 + 3 + 2
		for len(l.frames) > 0 {
			take()
		}
	}
	add(4)
	take()
	add(1)
	for len(l.frames) > 0 {
		take()
	}
	if !bytes.Equal(got, want) {
		t.Fatal("frames were lost or replaced")
	}
}
