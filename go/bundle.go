package alligator

import "math/bits"

// Bundling and padding of the data phase (SPEC 5 and 5.3).

// MinPaddedSize is the smallest target size in metadata level 1.
const MinPaddedSize = 64

// Padme rounds n up according to Padmé (SPEC 5.3). For n < 2, n stays unchanged.
func Padme(n int) int {
	if n < 2 {
		return n
	}
	e := bits.Len(uint(n)) - 1 // floor(log2 n)
	s := bits.Len(uint(e))     // floor(log2 E) + 1
	m := 1<<(e-s) - 1
	return (n + m) &^ m
}

// PadTarget is the target size Z for L bytes of frames: min(65519, max(64, Padmé(L + 3))).
func PadTarget(l int) int {
	return min(MaxPlaintext, max(MinPaddedSize, Padme(l+3)))
}

func bstrHeaderLen(k int) int {
	switch {
	case k < 24:
		return 1
	case k < 256:
		return 2
	default:
		return 3
	}
}

// onePad returns a PAD frame that is exactly d bytes long when encoded.
func onePad(d int) ([]byte, bool) {
	for h := 1; h <= 3; h++ {
		k := d - 2 - h
		if k >= 0 && bstrHeaderLen(k) == h {
			b, err := EncodeFrames(Frame{Type: FramePad, Pad: make([]byte, k)})
			return b, err == nil
		}
	}
	return nil, false
}

// PadFrames returns PAD frames with exactly d bytes together (d ≥ 3). If a single one
// does not fit exactly (d = 27 or 260), first an empty PAD (3 bytes) comes, then one with d − 3.
func PadFrames(d int) []byte {
	if b, ok := onePad(d); ok {
		return b
	}
	a, _ := onePad(3)
	b, _ := onePad(d - 3)
	return append(a, b...)
}

// PadMessage pads the plaintext of a message according to the metadata level. Level 0:
// unchanged; otherwise to PadTarget, unless fewer than 3 bytes are missing.
func PadMessage(msg []byte, level int) []byte {
	if level == 0 {
		return msg
	}
	z := PadTarget(len(msg))
	if z-len(msg) < 3 {
		return msg
	}
	return append(msg, PadFrames(z-len(msg))...)
}

// Bundle combines encoded frames in order into messages with at most 65519 bytes.
// Every single frame must already fit on its own.
func Bundle(frames [][]byte) [][]byte {
	var out [][]byte
	var cur []byte
	for _, f := range frames {
		if len(cur) > 0 && len(cur)+len(f) > MaxPlaintext {
			out = append(out, cur)
			cur = nil
		}
		cur = append(cur, f...)
	}
	if len(cur) > 0 {
		out = append(out, cur)
	}
	return out
}
