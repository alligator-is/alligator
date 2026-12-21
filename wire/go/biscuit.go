package wire

// Biscuit (SPEC 8.2): Vorprüfung eines Tokens, bevor die Biscuit-Bibliothek es sieht.

import (
	"bytes"
	"errors"
	"fmt"
	"unicode/utf8"
)

// TokenLimits sind die Grenzen der Vorprüfung (SPEC 9.2).
type TokenLimits struct {
	MaxSize   int
	MaxBlocks int
}

// DefaultTokenLimits: 4 KB und 8 Blöcke.
var DefaultTokenLimits = TokenLimits{MaxSize: 4096, MaxBlocks: 8}

// BlockVersion ist die einzige erlaubte Blockversion (Datalog v3.0).
const BlockVersion = 3

// Fehler der Vorprüfung; mit errors.Is unterscheidbar.
var (
	ErrTokenSize    = errors.New("token-size")
	ErrTokenBlocks  = errors.New("token-blocks")
	ErrTokenVersion = errors.New("token-version")
	ErrTokenFormat  = errors.New("token-format")
)

type protoField struct {
	no     uint64
	varint uint64
	bytes  []byte
	isLen  bool
	wire   uint64
}

func protoFields(buf []byte) ([]protoField, error) {
	var out []protoField
	i := 0
	varint := func() (uint64, error) {
		var v uint64
		for shift := uint(0); ; shift += 7 {
			// int64 kommt mit bis zu 10 Byte.
			if i >= len(buf) || shift > 63 {
				return 0, ErrTokenFormat
			}
			b := buf[i]
			i++
			v |= uint64(b&0x7f) << shift
			if b < 0x80 {
				return v, nil
			}
		}
	}
	for i < len(buf) {
		key, err := varint()
		if err != nil {
			return nil, err
		}
		no, wt := key>>3, key&7
		if no == 0 {
			return nil, ErrTokenFormat
		}
		switch wt {
		case 0:
			v, err := varint()
			if err != nil {
				return nil, err
			}
			out = append(out, protoField{no: no, varint: v, wire: 0})
		case 2:
			n, err := varint()
			if err != nil {
				return nil, err
			}
			if n > uint64(len(buf)-i) {
				return nil, ErrTokenFormat
			}
			out = append(out, protoField{no: no, bytes: buf[i : i+int(n)], isLen: true, wire: 2})
			i += int(n)
		case 1, 5:
			n := 8
			if wt == 5 {
				n = 4
			}
			if n > len(buf)-i {
				return nil, ErrTokenFormat
			}
			out = append(out, protoField{no: no, wire: wt})
			i += n
		default:
			return nil, ErrTokenFormat
		}
	}
	return out, nil
}

// v30Rule: Wire-Typ und Unternachricht oder größter Enum-Wert (max >= 0).
type v30Rule struct {
	wire uint64
	sub  string
	max  int64
}

func lenTo(sub string) v30Rule { return v30Rule{2, sub, -1} }

var (
	vVarint = v30Rule{0, "", -1}
	vBytes  = v30Rule{2, "", -1}
	// v30 sind die erlaubten Felder je Nachricht: Datalog v3.0 wie im Schema von biscuit-go v2.2.3.
	v30 = map[string]map[uint64]v30Rule{
		"Biscuit":     {1: vVarint, 2: lenTo("SignedBlock"), 3: lenTo("SignedBlock"), 4: vBytes},
		"SignedBlock": {1: lenTo("Block"), 2: lenTo("PublicKey"), 3: vBytes},
		"PublicKey":   {1: {0, "", 0}, 2: vBytes},
		"Block":       {1: vBytes, 2: vBytes, 3: vVarint, 4: lenTo("Fact"), 5: lenTo("Rule"), 6: lenTo("Check")},
		"Fact":        {1: lenTo("Predicate")},
		"Rule":        {1: lenTo("Predicate"), 2: lenTo("Predicate"), 3: lenTo("Expression")},
		"Check":       {1: lenTo("Rule")},
		"Predicate":   {1: vVarint, 2: lenTo("Term")},
		"Term":        {1: vVarint, 2: vVarint, 3: vVarint, 4: vVarint, 5: vBytes, 6: vVarint, 7: lenTo("Set")},
		"Set":         {1: lenTo("SetTerm")},
		"SetTerm":     {1: vVarint, 2: vVarint, 3: vVarint, 4: vVarint, 5: vBytes, 6: vVarint},
		"Expression":  {1: lenTo("Op")},
		"Op":          {1: lenTo("Term"), 2: lenTo("Unary"), 3: lenTo("Binary")},
		"Unary":       {1: {0, "", 2}},
		"Binary":      {1: {0, "", 16}},
	}
)

func checkV30(buf []byte, typ string) error {
	rules := v30[typ]
	fields, err := protoFields(buf)
	if err != nil {
		return err
	}
	if (typ == "Term" || typ == "SetTerm" || typ == "Op") && len(fields) != 1 {
		return fmt.Errorf("%w: %s braucht genau einen Inhalt", ErrTokenFormat, typ)
	}
	if typ == "Set" {
		// Wie biscuit-go: nicht leer, alle Elemente vom gleichen Typ.
		kinds := map[string]bool{}
		for _, f := range fields {
			inner, err := protoFields(f.bytes)
			if err != nil {
				return err
			}
			k := ""
			for _, x := range inner {
				k += fmt.Sprint(x.no) + ","
			}
			kinds[k] = true
		}
		if len(kinds) != 1 {
			return fmt.Errorf("%w: Menge leer oder mit gemischten Typen", ErrTokenVersion)
		}
	}
	for _, f := range fields {
		r, ok := rules[f.no]
		if !ok {
			return fmt.Errorf("%w: %s: Feld %d gehört nicht zu Datalog v3.0", ErrTokenVersion, typ, f.no)
		}
		if r.wire != f.wire {
			return fmt.Errorf("%w: %s: Feld %d mit falschem Typ", ErrTokenFormat, typ, f.no)
		}
		if r.max >= 0 && f.varint > uint64(r.max) {
			return fmt.Errorf("%w: %s: Wert %d gehört nicht zu Datalog v3.0", ErrTokenVersion, typ, f.varint)
		}
		if r.sub != "" {
			if err := checkV30(f.bytes, r.sub); err != nil {
				return err
			}
		}
	}
	return nil
}

// TokenPrecheck prüft Größe, Zahl der Blöcke und Version jedes Blocks (SPEC 8.2), ohne
// Signaturen. Gibt die Versionen zurück (Authority zuerst) oder einen der Fehler
// ErrTokenSize, ErrTokenBlocks, ErrTokenVersion, ErrTokenFormat.
func TokenPrecheck(token []byte, limits TokenLimits) ([]int, error) {
	if len(token) > limits.MaxSize {
		return nil, fmt.Errorf("%w: %d Byte, erlaubt sind %d", ErrTokenSize, len(token), limits.MaxSize)
	}
	top, err := protoFields(token)
	if err != nil {
		return nil, err
	}
	var authority, blocks []protoField
	for _, f := range top {
		if f.no == 2 || f.no == 3 {
			if !f.isLen {
				return nil, ErrTokenFormat
			}
			if f.no == 2 {
				authority = append(authority, f)
			} else {
				blocks = append(blocks, f)
			}
		}
	}
	if len(authority) != 1 {
		return nil, fmt.Errorf("%w: genau ein Authority-Block nötig", ErrTokenFormat)
	}
	if n := 1 + len(blocks); n > limits.MaxBlocks {
		return nil, fmt.Errorf("%w: %d Blöcke, erlaubt sind %d", ErrTokenBlocks, n, limits.MaxBlocks)
	}
	versions := make([]int, 0, 1+len(blocks))
	for _, s := range append(authority, blocks...) {
		inner, err := protoFields(s.bytes)
		if err != nil {
			return nil, err
		}
		var block []byte
		found := false
		for _, f := range inner {
			if f.no == 1 && f.isLen {
				block, found = f.bytes, true
				break
			}
		}
		if !found {
			return nil, fmt.Errorf("%w: SignedBlock ohne Block", ErrTokenFormat)
		}
		fields, err := protoFields(block)
		if err != nil {
			return nil, err
		}
		v := uint64(0)
		for _, f := range fields {
			if f.no == 3 && !f.isLen {
				v = f.varint
				break
			}
		}
		if v != BlockVersion {
			return nil, fmt.Errorf("%w: Block mit Version %d, erlaubt ist nur %d", ErrTokenVersion, v, BlockVersion)
		}
		versions = append(versions, int(v))
	}
	// Die Version allein reicht nicht: biscuit-auth schreibt z. B. Arrays ([…], Datalog 3.3)
	// in Blöcke mit Version 3. Darum werden alle Felder gegen v3.0 geprüft.
	if err := checkV30(token, "Biscuit"); err != nil {
		return nil, err
	}
	return versions, nil
}

// TokenSymbols liefert die Symbole aller Blöcke (Feld symbols im Block-Protobuf), z. B. um zu
// sehen, ob ein Token das Prädikat arg verwendet (SPEC 8.5, Cache). Erwartet ein vorgeprüftes
// Token.
func TokenSymbols(token []byte) ([]string, error) {
	top, err := protoFields(token)
	if err != nil {
		return nil, err
	}
	var out []string
	for _, s := range top {
		if (s.no != 2 && s.no != 3) || !s.isLen {
			continue
		}
		inner, err := protoFields(s.bytes)
		if err != nil {
			return nil, err
		}
		var block []byte
		for _, f := range inner {
			if f.no == 1 && f.isLen {
				block = f.bytes
				break
			}
		}
		if block == nil {
			return nil, ErrTokenFormat
		}
		fields, err := protoFields(block)
		if err != nil {
			return nil, err
		}
		for _, f := range fields {
			if f.no != 1 {
				continue
			}
			if !f.isLen || !utf8.Valid(f.bytes) {
				return nil, ErrTokenFormat
			}
			out = append(out, string(f.bytes))
		}
	}
	return out, nil
}

// symbolOffset: erstes Symbol eines Blocks; 0–27 sind die festen Symbole von Biscuit.
const symbolOffset = 1024

func firstBytes(fields []protoField, no uint64) []byte {
	for _, f := range fields {
		if f.no == no && f.isLen {
			return f.bytes
		}
	}
	return nil
}

// TokenHolders liefert die Peer-IDs aus den Facts holder(hex:…) des Authority-Blocks
// (SPEC 8.3, 8.10), direkt aus dem Protobuf. Erwartet ein vorgeprüftes Token.
func TokenHolders(token []byte) ([][]byte, error) {
	top, err := protoFields(token)
	if err != nil {
		return nil, err
	}
	signed, err := protoFields(firstBytes(top, 2))
	if err != nil {
		return nil, err
	}
	fields, err := protoFields(firstBytes(signed, 1))
	if err != nil {
		return nil, err
	}
	idx := -1
	n := 0
	for _, f := range fields {
		if f.no == 1 && f.isLen {
			if string(f.bytes) == "holder" {
				idx = n
				break
			}
			n++
		}
	}
	if idx < 0 {
		return nil, nil
	}
	var out [][]byte
	for _, f := range fields {
		if f.no != 4 || !f.isLen {
			continue
		}
		fact, err := protoFields(f.bytes)
		if err != nil {
			return nil, err
		}
		pred, err := protoFields(firstBytes(fact, 1))
		if err != nil {
			return nil, err
		}
		var name uint64
		var terms [][]byte
		for _, x := range pred {
			if x.no == 1 && !x.isLen {
				name = x.varint
			} else if x.no == 2 && x.isLen {
				terms = append(terms, x.bytes)
			}
		}
		if name != uint64(symbolOffset+idx) || len(terms) != 1 {
			continue
		}
		term, err := protoFields(terms[0])
		if err != nil {
			return nil, err
		}
		if v := firstBytes(term, 5); v != nil {
			out = append(out, bytes.Clone(v))
		}
	}
	return out, nil
}
