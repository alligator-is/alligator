package alligator

import (
	"bytes"
	"io"
	"runtime"
	"testing"
	"testing/iotest"
	"time"
)

// What a stream costs before a whole CALL has come over it (SPEC 5.6, 9.2, PLANUNG QU6a): the other side opens all it may
// and only sends the length of a message.

func TestQUICSilentStreamsCostLittle(t *testing.T) {
	n := quicTestNode(t, testService(t, nil, nil), RPCConfig{})
	used := func() (heap, stack int64, routines int) {
		runtime.GC()
		runtime.GC()
		var m runtime.MemStats
		runtime.ReadMemStats(&m)
		return int64(m.HeapAlloc), int64(m.StackInuse), runtime.NumGoroutine()
	}
	const conns = 4
	var cs []*QUICConn
	for range conns {
		cs = append(cs, rawQUIC(t, n))
	}
	time.Sleep(100 * time.Millisecond)
	heap, stack, routines := used()
	streams := 0
	for _, c := range cs {
		for range QUICStreams - 2 {
			s, err := c.conn.OpenStreamSync(quicContext(t))
			if err != nil {
				t.Fatal(err)
			}
			if _, err := s.Write([]byte{0xff, 0xff}); err != nil {
				t.Fatal(err)
			}
			streams++
		}
	}
	time.Sleep(500 * time.Millisecond)
	heap2, stack2, routines2 := used()
	heap, stack = (heap2-heap)/int64(streams), (stack2-stack)/int64(streams)
	each := float64(routines2-routines) / float64(streams)
	t.Logf("per stream: %d bytes heap, %d bytes stacks, %.2f goroutines", heap, stack, each)
	// it was 104 KB, 16 KB and two
	if heap+stack > 30_000 || each > 1.1 {
		t.Error("too much for a stream over which nothing came")
	}
	// they do not keep a call out
	if f := answerOn(t, rawCall(t, cs[0], echoCall(1, "a"))); f.Type != FrameDone || f.Value != "a" {
		t.Fatalf("DONE expected: %+v", f)
	}
}

// A message of any length comes whole, in pieces of any size, and one that is cut off gives an error.
func TestReadGrowing(t *testing.T) {
	for _, n := range []int{0, 1, readFirst - 1, readFirst, readFirst + 1, 4 * readFirst, 4*readFirst + 1, 65535} {
		all := make([]byte, n+5)
		for i := range all {
			all[i] = byte(i * 7)
		}
		got, err := readGrowing(iotest.HalfReader(bytes.NewReader(all)), n)
		if err != nil || !bytes.Equal(got, all[:n]) {
			t.Fatal(n, len(got), err)
		}
		if n > 0 {
			if _, err = readGrowing(bytes.NewReader(all[:n-1]), n); err != io.ErrUnexpectedEOF {
				t.Fatal(n, err)
			}
		}
	}
}
