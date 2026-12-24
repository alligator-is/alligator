package alligator

// Texts of $describe in several languages (SPEC 7.2, PLANUNG MB2 to MB7): desc and usage of a
// method and desc in its schemas are a text or a map from language to text. The answer carries
// one text at each place, in the language the caller asked for. Same as js/src/describe-text.ts,
// checked with vectors/schema.json.

import (
	"maps"
	"regexp"
	"slices"
	"strings"
)

// LangMax is the longest language a caller may ask for with $describe, in bytes (SPEC 7.2).
const LangMax = 35

// standardLang is the language of the standard text: what a caller gets who names none, or one
// the node has not.
const standardLang = "en"

// langForm is a language in the form of BCP 47, whether it exists or not: de, de-CH, zh-Hant-TW.
var langForm = regexp.MustCompile(`^[A-Za-z]{2,8}(?:-[A-Za-z0-9]{1,8})*$`)

// isLang: may s be a key of a map language → text?
func isLang(s string) bool { return len(s) <= LangMax && langForm.MatchString(s) }

// DescribeLang returns the language a call of $describe asks for: [] is the standard text (""),
// [language] has at most LangMax bytes. false for any other arguments (ERROR 400, SPEC 7.1). A
// language the node has not, or none at all like "?", is no error: the standard text.
func DescribeLang(args []any) (string, bool) {
	if len(args) == 0 {
		return "", true
	}
	lang, ok := args[0].(string)
	return lang, ok && len(args) == 1 && len(lang) <= LangMax
}

// lowerLang: languages compare without case, but only in ASCII, so that all three languages agree.
func lowerLang(s string) string {
	b := []byte(s)
	for i, c := range b {
		if c >= 'A' && c <= 'Z' {
			b[i] = c + 'a' - 'A'
		}
	}
	return string(b)
}

// textMap: a map language → text as key-value pairs; in Go code it may be a map[string]string.
func textMap(v any) (map[any]any, bool) {
	m, ok := v.(map[string]string)
	if !ok {
		return schemaMap(v)
	}
	r := make(map[any]any, len(m))
	for k, x := range m {
		r[k] = x
	}
	return r, true
}

// PickText returns the text of a map language → text for lang (BCP 47, e.g. de-CH): exactly this
// language, then without its last parts (de), then the standard text: en, otherwise the first
// language in the alphabet. Case does not matter. A plain text is the same in every language;
// false if text is neither.
func PickText(text any, lang string) (string, bool) {
	if s, ok := text.(string); ok {
		return s, true
	}
	m, _ := textMap(text)
	texts := map[string]string{}
	for k, v := range m {
		ks, isLang := k.(string)
		vs, isText := v.(string)
		if isLang && isText {
			texts[lowerLang(ks)] = vs
		}
	}
	for l := lowerLang(lang); l != ""; l = l[:max(0, strings.LastIndex(l, "-"))] {
		if t, ok := texts[l]; ok {
			return t, true
		}
	}
	if t, ok := texts[standardLang]; ok {
		return t, true
	}
	if len(texts) == 0 {
		return "", false
	}
	return texts[slices.Min(slices.Collect(maps.Keys(texts)))], true
}

// mapped is a copy of the map m with f over its entries; anything else stays as it is.
func mapped(m any, f func(k string, v any) any) any {
	in, ok := schemaMap(m)
	if !ok {
		return m
	}
	out := make(map[any]any, len(in))
	for k, v := range in {
		name, _ := k.(string)
		out[k] = f(name, v)
	}
	return out
}

func textIn(text any, lang string) any {
	if t, ok := PickText(text, lang); ok {
		return t
	}
	return text
}

// schemaIn is a schema with one text per desc. A field may be called desc too: only the places
// where 7.2 has a text count.
func schemaIn(schema any, lang string) any {
	return mapped(schema, func(k string, v any) any {
		switch k {
		case "desc":
			return textIn(v, lang)
		case "items", "values":
			return schemaIn(v, lang)
		case "fields":
			return mapped(v, func(_ string, f any) any { return schemaIn(f, lang) })
		case "elems":
			if l, ok := v.([]any); ok {
				out := make([]any, len(l))
				for i, e := range l {
					out[i] = schemaIn(e, lang)
				}
				return out
			}
		}
		return v
	})
}

// DescriptionsIn returns the descriptions of a service (method name → description, SPEC 7.2)
// with one text at each place, in lang where there is one, chosen like PickText.
func DescriptionsIn(all any, lang string) any {
	return mapped(all, func(_ string, d any) any {
		return mapped(d, func(k string, v any) any {
			switch k {
			case "desc", "usage":
				return textIn(v, lang)
			case "args", "item", "input", "result":
				return schemaIn(v, lang)
			}
			return v
		})
	})
}
