package alligator

// Argument schemas (SPEC 7.2, 9.3, PLANUNG 3b.4): checks a value against a schema and
// reports the first violation with path and reason. Same as js/src/schema.ts, checked with
// vectors/schema.json.
//
// Order: at every position first the type, then enum, then min/max, then the children.
// Arrays and tuples by index; maps and structs by their keys in the order
// of W5 (bytewise by the CBOR encoding), for structs the keys from schema and
// value together. Reasons: type, enum, min, max, missing, unknown.

import (
	"bytes"
	"fmt"
	"maps"
	"math"
	"math/big"
	"slices"
	"sort"
	"strings"
)

// SchemaError is the first violation: path (indices as int, keys as in the value) and reason.
// Root is where the path starts in the message: empty for args, or input, item, result.
// The output checks (9.3) report it with root item or result: to OnHandlerError at the
// callee, as the error of the call at the caller with WithValidate.
type SchemaError struct {
	Path   []any
	Reason string
	Root   string
}

// Error returns the message of SchemaMessage, e.g. "args[0].x: unknown".
func (e *SchemaError) Error() string { return SchemaMessage(e) }

// schemaGet reads a key of a schema (Go literal or decoded).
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

// schemaMap: map of a value or schema as key-value pairs.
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

// w5Keys: keys in the order of W5.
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

// intValue: an integer of any Go type as int64 (false: no integer or too large).
func intValue(v any) (int64, bool) {
	if !schemaInt(v) {
		return 0, false
	}
	n, acc := bigNum(v).Int64()
	return n, acc == big.Exact
}

func schemaInt(v any) bool {
	switch v.(type) {
	case uint64, int64, int, uint, int32, uint32, int16, uint16, int8, uint8:
		return true
	}
	return false
}

// bigNum: number as big.Float (exact for int64, uint64 and float64); nil for NaN or not a number.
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
	return false // unknown type: nothing matches
}

// schemaMeasure: length or value against which min/max are measured; nil = no limit.
func schemaMeasure(t string, v any) *big.Float {
	l := func(n int) *big.Float { return new(big.Float).SetInt64(int64(n)) }
	switch t {
	case "str":
		return l(len(v.(string))) // length in UTF-8 bytes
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
		return new(big.Float) // NaN: satisfies no limit (see below)
	}
	return nil
}

// MaxSchemaSteps is the most steps of one check (9.2). With WithValidate the other side chooses the schema and
// the value, and many forms of a union times many elements would hold up the program for a long time.
const MaxSchemaSteps = 1_000_000

// schemaCheck is one check: the steps so far, and the values of each enum as encoded bytes, for a quick look-up.
type schemaCheck struct {
	steps int
	enums map[*any]map[string]bool
}

// inEnum: does the schema have no enum, or is v in it? Every 64 bytes of v cost a step.
func inEnum(c *schemaCheck, schema, v any) bool {
	en, _ := schemaGet(schema, "enum")
	list, ok := en.([]any)
	if !ok || len(list) == 0 {
		return !ok
	}
	keys := c.enums[&list[0]]
	if keys == nil {
		keys = make(map[string]bool, len(list))
		for _, x := range list {
			if b, err := EncodeValue(x); err == nil {
				keys[string(b)] = true
			}
		}
		if c.enums == nil {
			c.enums = map[*any]map[string]bool{}
		}
		c.enums[&list[0]] = keys
	}
	b, err := EncodeValue(v)
	c.steps += len(b) >> 6
	return err == nil && keys[string(b)]
}

// entryCount: entries of a map, 0 for anything else.
func entryCount(v any) int {
	switch m := v.(type) {
	case map[any]any:
		return len(m)
	case map[string]any:
		return len(m)
	}
	return 0
}

func withPath(p []any, k any) []any {
	return append(append([]any{}, p...), k)
}

// CheckSchema returns the first violation of v against schema, otherwise nil. Reason work: more than
// MaxSchemaSteps steps.
func CheckSchema(schema, v any) *SchemaError {
	return checkSchemaAt(&schemaCheck{}, schema, v, []any{})
}

// checkSchemaAt counts steps, the same in all languages: one for each value against each schema, and more where
// that looks at more: one for each entry of a map, for each of the fields and elems of the schema (of a union
// they count themselves), for every 8 keys of the schema, and with enum for every 64 bytes of the encoded value.
func checkSchemaAt(c *schemaCheck, schema, v any, path []any) *SchemaError {
	tv, _ := schemaGet(schema, "t")
	t, ok := tv.(string)
	c.steps += 1 + entryCount(v) + entryCount(schema)>>3
	if t != "union" {
		for _, k := range []string{"fields", "elems"} {
			x, _ := schemaGet(schema, k)
			list, _ := x.([]any)
			c.steps += entryCount(x) + len(list)
		}
	}
	if c.steps > MaxSchemaSteps {
		return &SchemaError{Path: path, Reason: "work"}
	}
	if ok && t == "union" {
		// one of the forms must match (SPEC 0.62); then only enum of the union itself
		fits := false
		if alts, ok := schemaGet(schema, "elems"); ok {
			if list, ok := alts.([]any); ok {
				for _, a := range list {
					e := checkSchemaAt(c, a, v, path)
					if e != nil && e.Reason == "work" {
						return e
					}
					if fits = e == nil; fits {
						break
					}
				}
			}
		}
		if !fits {
			return &SchemaError{Path: path, Reason: "type"}
		}
		if !inEnum(c, schema, v) {
			return &SchemaError{Path: path, Reason: "enum"}
		}
		return nil
	}
	if !ok || !schemaTypeOK(t, v) {
		return &SchemaError{Path: path, Reason: "type"}
	}
	if !inEnum(c, schema, v) {
		return &SchemaError{Path: path, Reason: "enum"}
	}
	if n := schemaMeasure(t, v); n != nil {
		nan := false
		if f, ok := v.(float64); ok && math.IsNaN(f) {
			nan = true
		}
		if mv, ok := schemaGet(schema, "min"); ok {
			if m := bigNum(mv); m != nil && (nan || n.Cmp(m) < 0) {
				return &SchemaError{Path: path, Reason: "min"}
			}
		}
		if mv, ok := schemaGet(schema, "max"); ok {
			if m := bigNum(mv); m != nil && (nan || n.Cmp(m) > 0) {
				return &SchemaError{Path: path, Reason: "max"}
			}
		}
	}
	switch t {
	case "array":
		if items, ok := schemaGet(schema, "items"); ok {
			for i, x := range v.([]any) {
				if e := checkSchemaAt(c, items, x, withPath(path, i)); e != nil {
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
				return &SchemaError{Path: withPath(path, i), Reason: "unknown"}
			}
			if i >= len(a) {
				if o, _ := schemaGet(elems[i], "opt"); o == true {
					continue
				}
				return &SchemaError{Path: withPath(path, i), Reason: "missing"}
			}
			if e := checkSchemaAt(c, elems[i], a[i], withPath(path, i)); e != nil {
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
				if e := checkSchemaAt(c, values, m[k], withPath(path, k)); e != nil {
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
				return &SchemaError{Path: withPath(path, k), Reason: "unknown"}
			case !inValue:
				if o, _ := schemaGet(f, "opt"); o == true {
					continue
				}
				return &SchemaError{Path: withPath(path, k), Reason: "missing"}
			}
			if e := checkSchemaAt(c, f, x, withPath(path, k)); e != nil {
				return e
			}
		}
	}
	return nil
}

// SchemaPathText: path as text, e.g. args[0].limits (index in brackets, key with dot).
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

// SchemaMessage is the message for ERROR 400 (9.3): "args[0].x: unknown"; with Root
// e.g. "result.total: type".
func SchemaMessage(e *SchemaError) string {
	root := e.Root
	if root == "" {
		root = "args"
	}
	return SchemaPathText(root, e.Path) + ": " + e.Reason
}

var schemaTypes = map[string]bool{"str": true, "bytes": true, "int": true, "uint": true, "float": true, "bool": true,
	"null": true, "any": true, "array": true, "map": true, "struct": true, "tuple": true, "enum": true, "peer-id": true, "union": true}

// mediaOK: a media type for media (RFC 6838, the subtype may be *): image/png, image/*.
func mediaOK(m string) bool {
	part := func(s string) bool {
		if s == "" || !(s[0] >= 'a' && s[0] <= 'z' || s[0] >= '0' && s[0] <= '9') {
			return false
		}
		for _, c := range s {
			if !(c >= 'a' && c <= 'z' || c >= '0' && c <= '9' || strings.ContainsRune("!#$&^_.+-", c)) {
				return false
			}
		}
		return true
	}
	a, b, ok := strings.Cut(m, "/")
	return ok && part(a) && (b == "*" || part(b))
}

// SchemaFault is an error in the schema itself (7.2), the first in this order: not a
// map (schema), t missing or unknown (t), then the keys per W5: unknown or not allowed
// for this type (key), wrong value (value), child schemas recursively, in a tuple
// a required element after an optional one (opt); finally enum without list and union
// without forms (missing). media only for bytes: a media type or a list of them. Same
// as schemaFault in js/src/schema.ts.
func SchemaFault(schema any) *SchemaError {
	return schemaFaultAt(schema, []any{})
}

func schemaFaultAt(schema any, path []any) *SchemaError {
	m, ok := schemaMap(schema)
	if !ok {
		return &SchemaError{Path: path, Reason: "schema"}
	}
	tv, _ := schemaGet(schema, "t")
	t, ok := tv.(string)
	if !ok || !schemaTypes[t] {
		return &SchemaError{Path: withPath(path, "t"), Reason: "t"}
	}
	keys := make([]any, 0, len(m))
	for k := range m {
		keys = append(keys, k)
	}
	child := map[string]string{"items": "array", "values": "map", "fields": "struct", "elems": "tuple"}
	for _, k := range w5Keys(keys) {
		ks, ok := k.(string)
		if !ok {
			return &SchemaError{Path: path, Reason: "key"}
		}
		v, p := m[k], withPath(path, ks)
		switch ks {
		case "t":
		case "opt":
			if _, ok := v.(bool); !ok {
				return &SchemaError{Path: p, Reason: "value"}
			}
		case "min", "max":
			if bigNum(v) == nil {
				return &SchemaError{Path: p, Reason: "value"}
			}
		case "desc":
			if f := textFault(v, p); f != nil {
				return f
			}
		case "enum":
			if _, ok := v.([]any); !ok {
				return &SchemaError{Path: p, Reason: "value"}
			}
		case "media":
			if t != "bytes" {
				return &SchemaError{Path: p, Reason: "key"}
			}
			good := false
			switch m := v.(type) {
			case string:
				good = mediaOK(m)
			case []any:
				good = len(m) > 0
				for _, x := range m {
					s, ok := x.(string)
					good = good && ok && mediaOK(s)
				}
			}
			if !good {
				return &SchemaError{Path: p, Reason: "value"}
			}
		case "items", "values":
			if t != child[ks] {
				return &SchemaError{Path: p, Reason: "key"}
			}
			if f := schemaFaultAt(v, p); f != nil {
				return f
			}
		case "fields":
			if t != "struct" {
				return &SchemaError{Path: p, Reason: "key"}
			}
			fm, ok := schemaMap(v)
			if !ok {
				return &SchemaError{Path: p, Reason: "value"}
			}
			fkeys := make([]any, 0, len(fm))
			for fk := range fm {
				fkeys = append(fkeys, fk)
			}
			for _, fk := range w5Keys(fkeys) {
				fs, ok := fk.(string)
				if !ok {
					return &SchemaError{Path: p, Reason: "value"}
				}
				if f := schemaFaultAt(fm[fk], withPath(p, fs)); f != nil {
					return f
				}
			}
		case "elems":
			if t != "tuple" && t != "union" {
				return &SchemaError{Path: p, Reason: "key"}
			}
			list, ok := v.([]any)
			if !ok {
				return &SchemaError{Path: p, Reason: "value"}
			}
			opt := false
			for i, el := range list {
				if f := schemaFaultAt(el, withPath(p, i)); f != nil {
					return f
				}
				if t != "tuple" {
					continue
				}
				if o, _ := schemaGet(el, "opt"); o == true {
					opt = true
				} else if opt {
					return &SchemaError{Path: withPath(p, i), Reason: "opt"}
				}
			}
		default:
			return &SchemaError{Path: p, Reason: "key"}
		}
	}
	if _, ok := schemaGet(schema, "enum"); t == "enum" && !ok {
		return &SchemaError{Path: withPath(path, "enum"), Reason: "missing"}
	}
	if t == "union" {
		if l, _ := m["elems"].([]any); len(l) == 0 {
			return &SchemaError{Path: withPath(path, "elems"), Reason: "missing"}
		}
	}
	return nil
}

// textFault is the error in a desc or usage (7.2): neither a text nor a map with at least one
// language, or a language without a text ("value"); a key that is no language, or twice if case
// does not count ("key").
func textFault(text any, path []any) *SchemaError {
	if _, ok := text.(string); ok {
		return nil
	}
	m, _ := textMap(text)
	if len(m) == 0 {
		return &SchemaError{Path: path, Reason: "value"}
	}
	seen := map[string]bool{}
	for _, k := range w5Keys(slices.Collect(maps.Keys(m))) {
		lang, ok := k.(string)
		if !ok {
			return &SchemaError{Path: path, Reason: "key"}
		}
		if !isLang(lang) || seen[lowerLang(lang)] {
			return &SchemaError{Path: withPath(path, lang), Reason: "key"}
		}
		seen[lowerLang(lang)] = true
		if _, ok := m[k].(string); !ok {
			return &SchemaError{Path: withPath(path, lang), Reason: "value"}
		}
	}
	return nil
}

// DescribeFault checks the description of a method for $describe (7.2): desc and usage must be a
// text or a map language → text, args (a tuple), item, input and result valid schemas. Result: the
// first error as text, e.g. "args.elems[1]: opt" or "desc.de: value", otherwise "".
func DescribeFault(d any) string {
	if _, ok := schemaMap(d); !ok {
		return "description: schema"
	}
	// maximum duration of the handler in seconds (SPEC 4, 7.2), 0 = none
	if t, ok := schemaGet(d, "timeoutS"); ok {
		if n, isInt := intValue(t); !isInt || n < 0 || n > 86_400 {
			return "timeoutS: range"
		}
	}
	if v, ok := schemaGet(d, "delivery"); ok && v != DeliveryFast {
		return "delivery: value"
	}
	if v, ok := schemaGet(d, "queue"); ok {
		if n, isInt := intValue(v); !isInt || n < 1 || n > MaxFastQueue {
			return "queue: range"
		}
		if _, ok := schemaGet(d, "delivery"); !ok {
			return "queue: delivery"
		}
	}
	if v, ok := schemaGet(d, "ordered"); ok {
		if _, isBool := v.(bool); !isBool {
			return "ordered: value"
		}
		if _, ok := schemaGet(d, "delivery"); !ok {
			return "ordered: delivery"
		}
	}
	if v, ok := schemaGet(d, "deprecated"); ok {
		if _, isBool := v.(bool); !isBool {
			return "deprecated: value"
		}
	}
	// tools show the name, so nothing in it can hide or look like something else (SPEC 7.3)
	if v, ok := schemaGet(d, "replacedBy"); ok {
		if name, isText := v.(string); !isText || !GroupName.MatchString(name) {
			return "replacedBy: value"
		}
	}
	for _, k := range []string{"desc", "usage"} {
		if text, ok := schemaGet(d, k); ok {
			if f := textFault(text, nil); f != nil {
				return SchemaPathText(k, f.Path) + ": " + f.Reason
			}
		}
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
