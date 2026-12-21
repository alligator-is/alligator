package wire

import "math/bits"

// Bündelung und Padding der Datenphase (SPEC 5 und 5.3).

// MinPaddedSize ist die kleinste Zielgröße in Metadaten-Stufe 1.
const MinPaddedSize = 64

// Padme rundet n nach Padmé (SPEC 5.3) auf. Für n < 2 bleibt n unverändert.
func Padme(n int) int {
	if n < 2 {
		return n
	}
	e := bits.Len(uint(n)) - 1 // floor(log2 n)
	s := bits.Len(uint(e))     // floor(log2 E) + 1
	m := 1<<(e-s) - 1
	return (n + m) &^ m
}

// PadTarget ist die Zielgröße Z für L Byte Frames: min(65519, max(64, Padmé(L + 3))).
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

// onePad gibt einen PAD-Frame zurück, der codiert genau d Byte lang ist.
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

// PadFrames gibt PAD-Frames mit zusammen genau d Byte zurück (d ≥ 3). Passt ein einzelner
// nicht genau (d = 27 oder 260), kommt zuerst ein leerer PAD (3 Byte), dann einer mit d − 3.
func PadFrames(d int) []byte {
	if b, ok := onePad(d); ok {
		return b
	}
	a, _ := onePad(3)
	b, _ := onePad(d - 3)
	return append(a, b...)
}

// PadMessage füllt den Klartext einer Nachricht nach der Metadaten-Stufe auf. Stufe 0:
// unverändert; sonst auf PadTarget, außer es fehlen weniger als 3 Byte.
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

// Bundle fasst codierte Frames der Reihe nach zu Nachrichten mit höchstens 65519 Byte
// zusammen. Jeder einzelne Frame muss schon für sich passen.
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
