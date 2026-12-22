package main

import (
	"encoding/hex"

	alligator "alligator.is/go"
)

type padmeVec struct {
	N      int `json:"n"`
	Padme  int `json:"padme"`
	Target int `json:"target"` // PadTarget(n): target size for n bytes of frames
}

type paddedVec struct {
	Name string `json:"name"`
	// Content of the message: DONE with ID 1 and done_bytes zero bytes as result.
	DoneBytes int    `json:"done_bytes"`
	Level     int    `json:"level"`
	Length    int    `json:"length"` // length of the content (L)
	Size      int    `json:"size"`   // length of the plaintext after padding
	Padding   string `json:"padding"`
}

type paddingFile struct {
	Comment []string    `json:"comment"`
	Padme   []padmeVec  `json:"padme"`
	Padded  []paddedVec `json:"padded"`
}

func doneMsg(k int) []byte {
	b, err := alligator.EncodeFrames(alligator.Frame{Type: alligator.FrameDone, ID: 1, Value: make([]byte, k), HasValue: true})
	must(err)
	return b
}

func paddedCase(name string, k, level int) paddedVec {
	msg := doneMsg(k)
	out := alligator.PadMessage(append([]byte(nil), msg...), level)
	return paddedVec{Name: name, DoneBytes: k, Level: level, Length: len(msg), Size: len(out), Padding: hex.EncodeToString(out[len(msg):])}
}

// findK finds the smallest k from from on for which the content satisfies the condition.
func findK(from int, ok func(l int) bool) int {
	for k := from; k < 70000; k++ {
		if ok(len(doneMsg(k))) {
			return k
		}
	}
	panic("no k found")
}

func paddingVectors() paddingFile {
	f := paddingFile{Comment: []string{
		"Padding of the data phase per SPEC 5.3, metadata level 1.",
		"padme: Padmé(n) and target size Z = min(65519, max(64, Padmé(n + 3))) for n bytes of frames.",
		"padded: content = DONE [3, 1, h'00…'] with done_bytes zero bytes; padding = appended PAD frames (hex).",
		"One PAD frame if it fits exactly; otherwise first an empty PAD (3 bytes), then one with the rest.",
		"If fewer than 3 bytes are missing up to Z, padding is omitted.",
	}}
	for _, n := range []int{2, 3, 7, 8, 9, 11, 61, 64, 65, 100, 255, 1000, 1025, 4096, 5000, 9000, 40000, 65516, 65519, 65520, 70000} {
		f.Padme = append(f.Padme, padmeVec{N: n, Padme: alligator.Padme(n), Target: alligator.PadTarget(n)})
	}
	diff := func(l int) int { return alligator.PadTarget(l) - l }
	f.Padded = []paddedVec{
		paddedCase("level 0: unchanged", 2, 0),
		paddedCase("empty result to 64", 0, 1),
		paddedCase("one PAD with 24 bytes of content", findK(0, func(l int) bool { return diff(l) == 26 }), 1),
		paddedCase("two PADs (27 bytes)", findK(0, func(l int) bool { return diff(l) == 27 }), 1),
		paddedCase("one PAD (28 bytes)", findK(0, func(l int) bool { return diff(l) == 28 }), 1),
		paddedCase("61 bytes to 64", findK(0, func(l int) bool { return l == 61 }), 1),
		paddedCase("above 64", 100, 1),
		paddedCase("two PADs (260 bytes)", findK(1000, func(l int) bool { return diff(l) == 260 }), 1),
		paddedCase("PAD with 3-byte length", findK(8000, func(l int) bool { return diff(l) > 300 }), 1),
		paddedCase("exactly 3 bytes missing", findK(1000, func(l int) bool { return diff(l) == 3 }), 1),
		paddedCase("near maximum: Z = 65519", findK(60000, func(l int) bool { return diff(l) >= 3 && alligator.PadTarget(l) == alligator.MaxPlaintext }), 1),
		paddedCase("fewer than 3 bytes: no padding", findK(60000, func(l int) bool { return l == alligator.MaxPlaintext-2 }), 1),
		paddedCase("maximum without padding", findK(60000, func(l int) bool { return l == alligator.MaxPlaintext }), 1),
	}
	return f
}
