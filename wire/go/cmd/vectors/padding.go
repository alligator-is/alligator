package main

import (
	"encoding/hex"

	wire "alligator-wire"
)

type padmeVec struct {
	N      int `json:"n"`
	Padme  int `json:"padme"`
	Target int `json:"target"` // PadTarget(n): Zielgröße für n Byte Frames
}

type paddedVec struct {
	Name string `json:"name"`
	// Inhalt der Nachricht: DONE mit ID 1 und done_bytes Null-Bytes als Ergebnis.
	DoneBytes int    `json:"done_bytes"`
	Level     int    `json:"level"`
	Length    int    `json:"length"` // Länge des Inhalts (L)
	Size      int    `json:"size"`   // Länge des Klartexts nach dem Padding
	Padding   string `json:"padding"`
}

type paddingFile struct {
	Comment []string    `json:"comment"`
	Padme   []padmeVec  `json:"padme"`
	Padded  []paddedVec `json:"padded"`
}

func doneMsg(k int) []byte {
	b, err := wire.EncodeFrames(wire.Frame{Type: wire.FrameDone, ID: 1, Value: make([]byte, k), HasValue: true})
	must(err)
	return b
}

func paddedCase(name string, k, level int) paddedVec {
	msg := doneMsg(k)
	out := wire.PadMessage(append([]byte(nil), msg...), level)
	return paddedVec{Name: name, DoneBytes: k, Level: level, Length: len(msg), Size: len(out), Padding: hex.EncodeToString(out[len(msg):])}
}

// findK sucht das kleinste k ab from, bei dem der Inhalt die Bedingung erfüllt.
func findK(from int, ok func(l int) bool) int {
	for k := from; k < 70000; k++ {
		if ok(len(doneMsg(k))) {
			return k
		}
	}
	panic("kein k gefunden")
}

func paddingVectors() paddingFile {
	f := paddingFile{Comment: []string{
		"Padding der Datenphase nach SPEC 5.3, Metadaten-Stufe 1.",
		"padme: Padmé(n) und Zielgröße Z = min(65519, max(64, Padmé(n + 3))) für n Byte Frames.",
		"padded: Inhalt = DONE [3, 1, h'00…'] mit done_bytes Null-Bytes; padding = angehängte PAD-Frames (hex).",
		"Ein PAD-Frame, wenn er genau passt; sonst zuerst ein leerer PAD (3 Byte), dann einer mit dem Rest.",
		"Fehlen weniger als 3 Byte bis Z, entfällt das Padding.",
	}}
	for _, n := range []int{2, 3, 7, 8, 9, 11, 61, 64, 65, 100, 255, 1000, 1025, 4096, 5000, 9000, 40000, 65516, 65519, 65520, 70000} {
		f.Padme = append(f.Padme, padmeVec{N: n, Padme: wire.Padme(n), Target: wire.PadTarget(n)})
	}
	diff := func(l int) int { return wire.PadTarget(l) - l }
	f.Padded = []paddedVec{
		paddedCase("Stufe 0: unverändert", 2, 0),
		paddedCase("leeres Ergebnis auf 64", 0, 1),
		paddedCase("ein PAD mit 24 Byte Inhalt", findK(0, func(l int) bool { return diff(l) == 26 }), 1),
		paddedCase("zwei PADs (27 Byte)", findK(0, func(l int) bool { return diff(l) == 27 }), 1),
		paddedCase("ein PAD (28 Byte)", findK(0, func(l int) bool { return diff(l) == 28 }), 1),
		paddedCase("61 Byte auf 64", findK(0, func(l int) bool { return l == 61 }), 1),
		paddedCase("über 64", 100, 1),
		paddedCase("zwei PADs (260 Byte)", findK(1000, func(l int) bool { return diff(l) == 260 }), 1),
		paddedCase("PAD mit 3-Byte-Länge", findK(8000, func(l int) bool { return diff(l) > 300 }), 1),
		paddedCase("genau 3 Byte fehlen", findK(1000, func(l int) bool { return diff(l) == 3 }), 1),
		paddedCase("nahe Maximum: Z = 65519", findK(60000, func(l int) bool { return diff(l) >= 3 && wire.PadTarget(l) == wire.MaxPlaintext }), 1),
		paddedCase("weniger als 3 Byte: kein Padding", findK(60000, func(l int) bool { return l == wire.MaxPlaintext-2 }), 1),
		paddedCase("Maximum ohne Padding", findK(60000, func(l int) bool { return l == wire.MaxPlaintext }), 1),
	}
	return f
}
