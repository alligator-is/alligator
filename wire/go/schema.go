package wire

// Argument-Schemas (SPEC 7.2, 9.3, PLANUNG 3b.4): prüft einen Wert gegen ein Schema und
// meldet den ersten Verstoß mit Pfad und Grund. Gleich wie js/src/schema.ts, geprüft mit
// vectors/schema.json.
//
// Reihenfolge: an jeder Stelle erst der Typ, dann enum, dann min/max, dann die Kinder.
// Arrays und Tupel nach Index; Maps und Structs nach ihren Schlüsseln in der Reihenfolge
// von W5 (bytewise nach der CBOR-Codierung), bei Structs die Schlüssel aus Schema und
// Wert zusammen. Gründe: type, enum, min, max, missing, unknown.

import (
	"bytes"
	"fmt"
	"math"
	"math/big"
	"sort"
	"strings"
)

// SchemaError ist der erste Verstoß: Pfad (Indizes als int, Schlüssel wie im Wert) und Grund.
type SchemaError struct {
	Path   []any
	Reason string
}

func (e *SchemaError) Error() string { return SchemaMessage(e) }

// schemaGet liest einen Schlüssel eines Schemas (Go-Literal oder dekodiert).
func schemaGet(s any, k string) (any, bool) {
	switch m := s.(type) {
	case map[string]any:
		v, ok := m[k]
		return v, ok
	case map[any]any:
		v, ok := m[k]
		return v, ok
	}
	return nil, false
}

// schemaMap: Map eines Werts oder Schemas als Schlüssel-Wert-Paare.
func schemaMap(v any) (map[any]any, bool) {
	switch m := v.(type) {
	case map[any]any:
		return m, true
	case map[string]any:
		r := make(map[any]any, len(m))
		for k, x := range m {
			r[k] = x
		}
		return r, true
	}
	return nil, false
}

// w5Keys: Schlüssel in der Reihenfolge von W5.
func w5Keys(keys []any) []any {
	enc := make([][]byte, len(keys))
	for i, k := range keys {
		enc[i], _ = EncodeValue(k)
	}
	idx := make([]int, len(keys))
	for i := range idx {
		idx[i] = i
	}
	sort.Slice(idx, func(a, b int) bool { return bytes.Compare(enc[idx[a]], enc[idx[b]]) < 0 })
	out := make([]any, len(keys))
	for i, j := range idx {
		out[i] = keys[j]
	}
	return out
}

func schemaInt(v any) bool {
	switch v.(type) {
	case uint64, int64, int, uint, int32, uint32, int16, uint16, int8, uint8:
		return true
	}
	return false
}

// bigNum: Zahl als big.Float (exakt für int64, uint64 und float64); nil für NaN oder keine Zahl.
func bigNum(v any) *big.Float {
	f := new(big.Float).SetPrec(128)
	switch x := v.(type) {
	case uint64:
		return f.SetUint64(x)
	case uint:
		return f.SetUint64(uint64(x))
	case uint32:
		return f.SetUint64(uint64(x))
	case uint16:
		return f.SetUint64(uint64(x))
	case uint8:
		return f.SetUint64(uint64(x))
	case int64:
		return f.SetInt64(x)
	case int:
		return f.SetInt64(int64(x))
	case int32:
		return f.SetInt64(int64(x))
	case int16:
		return f.SetInt64(int64(x))
	case int8:
		return f.SetInt64(int64(x))
	case float64:
		if math.IsNaN(x) {
			return nil
		}
		return f.SetFloat64(x)
	case float32:
		if math.IsNaN(float64(x)) {
			return nil
		}
		return f.SetFloat64(float64(x))
	}
	return nil
}

func schemaTypeOK(t string, v any) bool {
	switch t {
	case "any", "enum":
		return true
	case "str":
		_, ok := v.(string)
		return ok
	case "bytes":
		_, ok := v.([]byte)
		return ok
	case "int":
		return schemaInt(v)
	case "uint":
		return schemaInt(v) && bigNum(v).Sign() >= 0
	case "float":
		_, f := v.(float64)
		_, f32 := v.(float32)
		return f || f32 || schemaInt(v)
	case "bool":
		_, ok := v.(bool)
		return ok
	case "null":
		return v == nil
	case "array", "tuple":
		_, ok := v.([]any)
		return ok
	case "map":
		_, ok := schemaMap(v)
		return ok
	case "struct":
		m, ok := schemaMap(v)
		if !ok {
			return false
		}
		for k := range m {
			if _, s := k.(string); !s {
				return false
			}
		}
		return true
	case "peer-id":
		b, ok := v.([]byte)
		if !ok {
			return false
		}
		_, err := ParsePeerID(b)
		return err == nil
	}
	return false // unbekannter Typ: nichts passt
}

// schemaMeasure: Länge bzw. Wert, an dem min/max gemessen werden; nil = keine Grenze.
func schemaMeasure(t string, v any) *big.Float {
	l := func(n int) *big.Float { return new(big.Float).SetInt64(int64(n)) }
	switch t {
	case "str":
		return l(len(v.(string))) // Länge in UTF-8-Bytes
	case "bytes", "peer-id":
		return l(len(v.([]byte)))
	case "array":
		return l(len(v.([]any)))
	case "map", "struct":
		m, _ := schemaMap(v)
		return l(len(m))
	case "int", "uint", "float":
		if n := bigNum(v); n != nil {
			return n
		}
		return new(big.Float) // NaN: erfüllt keine Grenze (siehe unten)
	}
	return nil
}

func sameCBOR(a, b any) bool {
	x, err1 := EncodeValue(a)
	y, err2 := EncodeValue(b)
	return err1 == nil && err2 == nil && bytes.Equal(x, y)
}

func withPath(p []any, k any) []any {
	return append(append([]any{}, p...), k)
}

// CheckSchema liefert den ersten Verstoß von v gegen schema, sonst nil.
func CheckSchema(schema, v any) *SchemaError {
	return checkSchemaAt(schema, v, []any{})
}

func checkSchemaAt(schema, v any, path []any) *SchemaError {
	tv, _ := schemaGet(schema, "t")
	t, ok := tv.(string)
	if !ok || !schemaTypeOK(t, v) {
		return &SchemaError{path, "type"}
	}
	if en, ok := schemaGet(schema, "enum"); ok {
		if list, ok := en.([]any); ok {
			found := false
			for _, x := range list {
				found = found || sameCBOR(x, v)
			}
			if !found {
				return &SchemaError{path, "enum"}
			}
		}
	}
	if n := schemaMeasure(t, v); n != nil {
		nan := false
		if f, ok := v.(float64); ok && math.IsNaN(f) {
			nan = true
		}
		if mv, ok := schemaGet(schema, "min"); ok {
			if m := bigNum(mv); m != nil && (nan || n.Cmp(m) < 0) {
				return &SchemaError{path, "min"}
			}
		}
		if mv, ok := schemaGet(schema, "max"); ok {
			if m := bigNum(mv); m != nil && (nan || n.Cmp(m) > 0) {
				return &SchemaError{path, "max"}
			}
		}
	}
	switch t {
	case "array":
		if items, ok := schemaGet(schema, "items"); ok {
			for i, x := range v.([]any) {
				if e := checkSchemaAt(items, x, withPath(path, i)); e != nil {
					return e
				}
			}
		}
	case "tuple":
		ev, _ := schemaGet(schema, "elems")
		elems, _ := ev.([]any)
		a := v.([]any)
		for i := 0; i < max(len(a), len(elems)); i++ {
			if i >= len(elems) {
				return &SchemaError{withPath(path, i), "unknown"}
			}
			if i >= len(a) {
				if o, _ := schemaGet(elems[i], "opt"); o == true {
					continue
				}
				return &SchemaError{withPath(path, i), "missing"}
			}
			if e := checkSchemaAt(elems[i], a[i], withPath(path, i)); e != nil {
				return e
			}
		}
	case "map":
		if values, ok := schemaGet(schema, "values"); ok {
			m, _ := schemaMap(v)
			keys := make([]any, 0, len(m))
			for k := range m {
				keys = append(keys, k)
			}
			for _, k := range w5Keys(keys) {
				if e := checkSchemaAt(values, m[k], withPath(path, k)); e != nil {
					return e
				}
			}
		}
	case "struct":
		fv, _ := schemaGet(schema, "fields")
		fields, _ := schemaMap(fv)
		m, _ := schemaMap(v)
		seen := map[string]bool{}
		var keys []any
		for _, src := range []map[any]any{fields, m} {
			for k := range src {
				if s, ok := k.(string); ok && !seen[s] {
					seen[s] = true
					keys = append(keys, s)
				}
			}
		}
		for _, k := range w5Keys(keys) {
			f, inSchema := fields[k]
			x, inValue := m[k]
			switch {
			case !inSchema:
				return &SchemaError{withPath(path, k), "unknown"}
			case !inValue:
				if o, _ := schemaGet(f, "opt"); o == true {
					continue
				}
				return &SchemaError{withPath(path, k), "missing"}
			}
			if e := checkSchemaAt(f, x, withPath(path, k)); e != nil {
				return e
			}
		}
	}
	return nil
}

// SchemaPathText: Pfad als Text, z. B. args[0].limits (Index in Klammern, Schlüssel mit Punkt).
func SchemaPathText(root string, path []any) string {
	var b strings.Builder
	b.WriteString(root)
	for _, p := range path {
		switch x := p.(type) {
		case string:
			b.WriteString("." + x)
		default:
			fmt.Fprintf(&b, "[%v]", x)
		}
	}
	return b.String()
}

// SchemaMessage ist die Meldung für ERROR 400 (9.3): "args[0].x: unknown".
func SchemaMessage(e *SchemaError) string {
	return SchemaPathText("args", e.Path) + ": " + e.Reason
}

var schemaTypes = map[string]bool{"str": true, "bytes": true, "int": true, "uint": true, "float": true, "bool": true,
	"null": true, "any": true, "array": true, "map": true, "struct": true, "tuple": true, "enum": true, "peer-id": true}

// SchemaFault ist ein Fehler im Schema selbst (7.2), der erste in dieser Reihenfolge: kein
// Map (schema), t fehlt oder unbekannt (t), dann die Schlüssel nach W5: unbekannt oder für
// diesen Typ nicht erlaubt (key), falscher Wert (value), Kind-Schemas rekursiv, im Tupel
// ein Pflichtelement nach einem optionalen (opt); zuletzt enum ohne Liste (missing). Gleich
// wie schemaFault in js/src/schema.ts.
func SchemaFault(schema any) *SchemaError {
	return schemaFaultAt(schema, []any{})
}

func schemaFaultAt(schema any, path []any) *SchemaError {
	m, ok := schemaMap(schema)
	if !ok {
		return &SchemaError{path, "schema"}
	}
	tv, _ := schemaGet(schema, "t")
	t, ok := tv.(string)
	if !ok || !schemaTypes[t] {
		return &SchemaError{withPath(path, "t"), "t"}
	}
	keys := make([]any, 0, len(m))
	for k := range m {
		keys = append(keys, k)
	}
	child := map[string]string{"items": "array", "values": "map", "fields": "struct", "elems": "tuple"}
	for _, k := range w5Keys(keys) {
		ks, ok := k.(string)
		if !ok {
			return &SchemaError{path, "key"}
		}
		v, p := m[k], withPath(path, ks)
		switch ks {
		case "t":
		case "opt":
			if _, ok := v.(bool); !ok {
				return &SchemaError{p, "value"}
			}
		case "min", "max":
			if bigNum(v) == nil {
				return &SchemaError{p, "value"}
			}
		case "desc":
			if _, ok := v.(string); !ok {
				return &SchemaError{p, "value"}
			}
		case "enum":
			if _, ok := v.([]any); !ok {
				return &SchemaError{p, "value"}
			}
		case "items", "values":
			if t != child[ks] {
				return &SchemaError{p, "key"}
			}
			if f := schemaFaultAt(v, p); f != nil {
				return f
			}
		case "fields":
			if t != "struct" {
				return &SchemaError{p, "key"}
			}
			fm, ok := schemaMap(v)
			if !ok {
				return &SchemaError{p, "value"}
			}
			fkeys := make([]any, 0, len(fm))
			for fk := range fm {
				fkeys = append(fkeys, fk)
			}
			for _, fk := range w5Keys(fkeys) {
				fs, ok := fk.(string)
				if !ok {
					return &SchemaError{p, "value"}
				}
				if f := schemaFaultAt(fm[fk], withPath(p, fs)); f != nil {
					return f
				}
			}
		case "elems":
			if t != "tuple" {
				return &SchemaError{p, "key"}
			}
			list, ok := v.([]any)
			if !ok {
				return &SchemaError{p, "value"}
			}
			opt := false
			for i, el := range list {
				if f := schemaFaultAt(el, withPath(p, i)); f != nil {
					return f
				}
				if o, _ := schemaGet(el, "opt"); o == true {
					opt = true
				} else if opt {
					return &SchemaError{withPath(p, i), "opt"}
				}
			}
		default:
			return &SchemaError{p, "key"}
		}
	}
	if _, ok := schemaGet(schema, "enum"); t == "enum" && !ok {
		return &SchemaError{withPath(path, "enum"), "missing"}
	}
	return nil
}

// DescribeFault prüft die Beschreibung einer Methode für $describe (7.2): args (ein
// Tupel), item, input und result müssen gültige Schemas sein. Ergebnis: der erste Fehler
// als Text, z. B. "args.elems[1]: opt", sonst "".
func DescribeFault(d any) string {
	if _, ok := schemaMap(d); !ok {
		return "beschreibung: schema"
	}
	for _, k := range []string{"args", "item", "input", "result"} {
		s, ok := schemaGet(d, k)
		if !ok {
			continue
		}
		if f := SchemaFault(s); f != nil {
			return SchemaPathText(k, f.Path) + ": " + f.Reason
		}
		if t, _ := schemaGet(s, "t"); k == "args" && t != "tuple" {
			return "args.t: t"
		}
	}
	return ""
}
