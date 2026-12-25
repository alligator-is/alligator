package alligator

import (
	"context"
	"encoding/hex"
	"encoding/json"
	"iter"
	"maps"
	"os"
	"slices"
	"strings"
	"testing"
)

// Texts of $describe in several languages (SPEC 7.2, PLANUNG MB2 to MB7), like
// js/src/describe-text.test.ts.

type textVectors struct {
	Texts []struct {
		Name string `json:"name"`
		Text any    `json:"text"`
		Lang string `json:"lang"`
		Pick string `json:"pick"`
	} `json:"texts"`
	Answers []struct {
		Name    string                    `json:"name"`
		Methods map[string]map[string]any `json:"methods"`
		Lang    string                    `json:"lang"`
		Answer  any                       `json:"answer"`
	} `json:"answers"`
	Asks []struct {
		Name string  `json:"name"`
		Args string  `json:"args"`
		Lang *string `json:"lang"`
	} `json:"asks"`
}

func loadTextVectors(t *testing.T) textVectors {
	t.Helper()
	b, err := os.ReadFile("../spec/vectors/schema.json")
	if err != nil {
		t.Fatal(err)
	}
	var v textVectors
	if err := json.Unmarshal(b, &v); err != nil {
		t.Fatal(err)
	}
	if len(v.Texts) <= 20 || len(v.Answers) <= 3 || len(v.Asks) <= 9 {
		t.Fatal("vectors missing")
	}
	return v
}

func askArgs(t *testing.T, s string) []any {
	t.Helper()
	raw, _ := hex.DecodeString(s)
	args, err := DecodeValue(raw)
	if err != nil {
		t.Fatal(err)
	}
	return args.([]any)
}

func methodsAny(m map[string]map[string]any) map[string]any {
	r := map[string]any{}
	for k, d := range m {
		r[k] = d
	}
	return r
}

func TestDescribeTextVectors(t *testing.T) {
	v := loadTextVectors(t)
	for _, x := range v.Texts {
		if got, ok := PickText(x.Text, x.Lang); !ok || got != x.Pick {
			t.Errorf("%s: %q, expected %q", x.Name, got, x.Pick)
		}
	}
	for _, x := range v.Answers {
		if !sameCBOR(DescriptionsIn(methodsAny(x.Methods), x.Lang), x.Answer) {
			t.Errorf("%s: wrong answer", x.Name)
		}
	}
	for _, x := range v.Asks {
		got, ok := DescribeLang(askArgs(t, x.Args))
		if ok != (x.Lang != nil) || (ok && got != *x.Lang) {
			t.Errorf("%s: %q %v", x.Name, got, ok)
		}
	}
	// in Go code the texts may be a map[string]string
	own := map[string]string{"en": "greets", "de": "begrüßt"}
	if got, _ := PickText(own, "de-CH"); got != "begrüßt" {
		t.Error(got)
	}
	if f := DescribeFault(map[string]any{"desc": own, "args": map[string]any{"t": "tuple", "elems": []any{map[string]any{"t": "str", "desc": own}}}}); f != "" {
		t.Error(f)
	}
	if f := DescribeFault(map[string]any{"desc": map[string]string{"de_CH": "x"}}); f != "desc.de_CH: key" {
		t.Error(f)
	}
	for _, x := range []any{5, nil, map[string]any{}} {
		if got, ok := PickText(x, "de"); ok {
			t.Errorf("%v: %q", x, got)
		}
	}
}

func TestDescribeInLanguage(t *testing.T) {
	v := loadTextVectors(t)
	i := slices.IndexFunc(v.Answers, func(x struct {
		Name    string                    `json:"name"`
		Methods map[string]map[string]any `json:"methods"`
		Lang    string                    `json:"lang"`
		Answer  any                       `json:"answer"`
	}) bool {
		return x.Lang == "de-CH"
	})
	german := v.Answers[i]
	standard := DescriptionsIn(methodsAny(german.Methods), "")
	var methods []ServiceMethod
	for n, name := range slices.Sorted(maps.Keys(german.Methods)) {
		m := ServiceMethod{Name: name, ID: uint64(8 + n), Describe: map[string]any{}}
		for k, x := range german.Methods[name] {
			// through CBOR: whole numbers of the JSON become integers
			b, err := EncodeValue(x)
			if err != nil {
				t.Fatal(err)
			}
			if m.Describe[k], err = DecodeValue(b); err != nil {
				t.Fatal(err)
			}
		}
		if _, ok := m.Describe["input"]; ok {
			m.Kind = KindDuplex
			m.Stream = func(context.Context, Request, iter.Seq2[any, error], func(any) error) (any, error) { return nil, nil }
		} else {
			m.Handler = func(context.Context, Request) (any, error) { return nil, nil }
		}
		methods = append(methods, m)
	}
	svc, err := NewService(methods)
	if err != nil {
		t.Fatal(err)
	}
	c := dialNode(t, startNode(t, svc, RPCConfig{}, Limits{}), svc, RPCConfig{})
	ctx := context.Background()
	// too long a language is refused like any by an older node: then the standard texts
	for lang, want := range map[string]any{"de": german.Answer, "": standard, "en": standard, "EN": standard, "pt": standard, strings.Repeat("x", 36): standard} {
		if got, err := DescribeIn(ctx, c, lang); err != nil || !sameCBOR(got, want) {
			t.Errorf("%q: %v %v", lang, got, err)
		}
	}
	if got, err := Describe(ctx, c); err != nil || !sameCBOR(got, standard) {
		t.Errorf("%v %v", got, err)
	}
	for _, x := range v.Asks {
		_, err := Invoke(ctx, c, MethodDescribe, askArgs(t, x.Args))
		if x.Lang != nil && err != nil {
			t.Errorf("%s: %v", x.Name, err)
		}
		if ce, _ := err.(*CallError); x.Lang == nil && (ce == nil || ce.Code != CodeBadRequest) {
			t.Errorf("%s: %v, expected 400", x.Name, err)
		}
	}
}
