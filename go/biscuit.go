package alligator

// Biscuit (SPEC 8.2): precheck of a token before the Biscuit library sees it.

import (
	"bytes"
	"errors"
	"fmt"
	"slices"
	"unicode/utf8"
)

// TokenLimits are the limits of the precheck (SPEC 9.2).
type TokenLimits struct {
	MaxSize   int
	MaxBlocks int
}

// DefaultTokenLimits: 4 KB and 8 blocks.
var DefaultTokenLimits = TokenLimits{MaxSize: 4096, MaxBlocks: 8}

// BlockVersion is the only allowed block version (Datalog v3.0).
const BlockVersion = 3

// Errors of the precheck; distinguishable with errors.Is.
var (
	ErrTokenSize = errors.New("token-size")
	// ErrTokenBlocks: more blocks than TokenLimits.MaxBlocks (SPEC 8.2).
	ErrTokenBlocks = errors.New("token-blocks")
	// ErrTokenVersion: a block version other than BlockVersion, or content outside Datalog v3.0.
	ErrTokenVersion = errors.New("token-version")
	// ErrTokenFormat: not a well-formed token (broken protobuf, not exactly one authority block, a
	// field of the wrong type, or one that is not a list more than once).
	ErrTokenFormat = errors.New("token-format")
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
			// int64 comes with up to 10 bytes.
			if i >= len(buf) || shift > 63 {
				return 0, ErrTokenFormat
			}
			b := buf[i]
			i++
			// The tenth byte holds only the highest bit; the libraries refuse more as well.
			if shift == 63 && b > 1 {
				return 0, ErrTokenFormat
			}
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

// v30Rule: wire type and sub-message or allowed enum values, one bit each (0 = any value).
type v30Rule struct {
	wire uint64
	sub  string
	enum uint64
}

func lenTo(sub string) v30Rule { return v30Rule{2, sub, 0} }

// binaryOps are the binary operations a token may use (SPEC 8.2): comparisons, contains, starts_with,
// ends_with, -, *, /, and, or. Not matches (8), + (9, it also joins strings), intersection (15) and
// union (16): each may take any time, and biscuit-auth counts it as one step (PLANUNG TK7).
const binaryOps = 1<<17 - 1 - 1<<8 - 1<<9 - 1<<15 - 1<<16

var (
	vVarint = v30Rule{0, "", 0}
	vBytes  = v30Rule{2, "", 0}
	// v30 are the allowed fields per message: Datalog v3.0 as in the schema of biscuit-go v2.2.3.
	v30 = map[string]map[uint64]v30Rule{
		// Without field 1, rootKeyId: no signature covers it, so anybody could write one token in many
		// ways (PLANUNG TK6).
		"Biscuit":     {2: lenTo("SignedBlock"), 3: lenTo("SignedBlock"), 4: vBytes},
		"SignedBlock": {1: lenTo("Block"), 2: lenTo("PublicKey"), 3: vBytes},
		"PublicKey":   {1: {0, "", 1}, 2: vBytes},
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
		"Unary":       {1: {0, "", 0b111}},
		"Binary":      {1: {0, "", binaryOps}},
	}
	// v30Repeated are the fields that may occur more than once. Every other field occurs at most
	// once: of a repeated one the libraries use the last, and a reader that uses the first would see
	// content that nobody signed.
	v30Repeated = map[string][]uint64{
		"Biscuit":    {3},
		"Block":      {1, 4, 5, 6},
		"Rule":       {2, 3},
		"Check":      {1},
		"Predicate":  {2},
		"Set":        {1},
		"Expression": {1},
	}
)

func checkV30(buf []byte, typ string) error {
	rules := v30[typ]
	fields, err := protoFields(buf)
	if err != nil {
		return err
	}
	if (typ == "Term" || typ == "SetTerm" || typ == "Op") && len(fields) != 1 {
		return fmt.Errorf("%w: %s needs exactly one content", ErrTokenFormat, typ)
	}
	if typ == "Set" {
		// Like biscuit-go: not empty, all elements of the same type.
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
			return fmt.Errorf("%w: set empty or with mixed types", ErrTokenVersion)
		}
	}
	seen := map[uint64]bool{}
	for _, f := range fields {
		r, ok := rules[f.no]
		if !ok {
			return fmt.Errorf("%w: %s: field %d does not belong to Datalog v3.0", ErrTokenVersion, typ, f.no)
		}
		if r.wire != f.wire {
			return fmt.Errorf("%w: %s: field %d with wrong type", ErrTokenFormat, typ, f.no)
		}
		if seen[f.no] && !slices.Contains(v30Repeated[typ], f.no) {
			return fmt.Errorf("%w: %s: field %d more than once", ErrTokenFormat, typ, f.no)
		}
		seen[f.no] = true
		if r.enum != 0 && r.enum>>f.varint&1 == 0 {
			return fmt.Errorf("%w: %s: value %d does not belong to Datalog v3.0", ErrTokenVersion, typ, f.varint)
		}
		if r.sub != "" {
			if err := checkV30(f.bytes, r.sub); err != nil {
				return err
			}
		}
	}
	return nil
}

// TokenPrecheck checks size, number of blocks and version of each block (SPEC 8.2), without
// signatures. Returns the versions (authority first) or one of the errors
// ErrTokenSize, ErrTokenBlocks, ErrTokenVersion, ErrTokenFormat.
func TokenPrecheck(token []byte, limits TokenLimits) ([]int, error) {
	if len(token) > limits.MaxSize {
		return nil, fmt.Errorf("%w: %d bytes, allowed are %d", ErrTokenSize, len(token), limits.MaxSize)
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
		return nil, fmt.Errorf("%w: exactly one authority block needed", ErrTokenFormat)
	}
	if n := 1 + len(blocks); n > limits.MaxBlocks {
		return nil, fmt.Errorf("%w: %d blocks, allowed are %d", ErrTokenBlocks, n, limits.MaxBlocks)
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
			return nil, fmt.Errorf("%w: SignedBlock without block", ErrTokenFormat)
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
			return nil, fmt.Errorf("%w: block with version %d, only %d is allowed", ErrTokenVersion, v, BlockVersion)
		}
		versions = append(versions, int(v))
	}
	// The version alone is not enough: biscuit-auth writes e.g. arrays ([…], Datalog 3.3)
	// into blocks with version 3. Therefore all fields are checked against v3.0.
	if err := checkV30(token, "Biscuit"); err != nil {
		return nil, err
	}
	return versions, nil
}

// TokenSymbols returns the symbols of all blocks (field symbols in the block protobuf), e.g. to
// see whether a token uses the predicate arg (SPEC 8.5, cache). Expects a prechecked
// token.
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

// symbolOffset: first symbol of a block; 0–27 are the fixed symbols of Biscuit.
const symbolOffset = 1024

func firstBytes(fields []protoField, no uint64) []byte {
	for _, f := range fields {
		if f.no == no && f.isLen {
			return f.bytes
		}
	}
	return nil
}

// TokenHolders returns the peer IDs from the facts holder(hex:…) of the authority block
// (SPEC 8.3, 8.10), directly from the protobuf. Expects a prechecked token.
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

// defaultSymbols: the fixed symbols 0–27 of Biscuit v3; they are not in the symbol table of the block.
var defaultSymbols = []string{"read", "write", "resource", "operation", "right", "time", "role", "owner", "tenant", "namespace", "user", "team", "service", "admin", "email", "group", "member", "ip_address", "client", "client_ip", "domain", "path", "version", "cluster", "node", "hostname", "nonce", "query"}

// TokenGroups returns the group names from the facts group("…") of the authority block
// (SPEC 8.3, PLANUNG GZ3), directly from the protobuf, sorted and without duplicates. Rules,
// other blocks and facts with other terms do not count. Expects a prechecked token.
func TokenGroups(token []byte) ([]string, error) {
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
	var own []string
	for _, f := range fields {
		if f.no == 1 && f.isLen {
			own = append(own, string(f.bytes))
		}
	}
	symbol := func(n uint64) (string, bool) {
		if n < symbolOffset {
			if n < uint64(len(defaultSymbols)) {
				return defaultSymbols[n], true
			}
			return "", false
		}
		if n-symbolOffset < uint64(len(own)) {
			return own[n-symbolOffset], true
		}
		return "", false
	}
	out := []string{}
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
		hasName := false
		var terms [][]byte
		for _, x := range pred {
			if x.no == 1 && !x.isLen {
				name, hasName = x.varint, true
			} else if x.no == 2 && x.isLen {
				terms = append(terms, x.bytes)
			}
		}
		if s, ok := symbol(name); !hasName || !ok || s != "group" || len(terms) != 1 {
			continue
		}
		term, err := protoFields(terms[0])
		if err != nil {
			return nil, err
		}
		for _, x := range term {
			if x.no == 3 && !x.isLen {
				if s, ok := symbol(x.varint); ok && !slices.Contains(out, s) {
					out = append(out, s)
				}
			}
		}
	}
	slices.Sort(out)
	return out, nil
}
