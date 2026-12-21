package alligator

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"iter"
	"os"
	"slices"
	"strconv"
	"strings"
	"sync"
	"testing"
)

// Output checks (SPEC 9.3) with vectors/output.json, like js/src/output.test.ts.

type outputCase struct {
	Name     string          `json:"name"`
	Kind     string          `json:"kind"`
	Describe json.RawMessage `json:"describe"`
	Input    json.RawMessage `json:"input"`
	Items    json.RawMessage `json:"items"`
	Result   json.RawMessage `json:"result"`
	Callee   struct {
		Received int     `json:"received"`
		Error    *uint64 `json:"error"`
		Hook     *string `json:"hook"`
	} `json:"callee"`
	Caller struct {
		Received int     `json:"received"`
		Error    *string `json:"error"`
	} `json:"caller"`
}

func loadOutputCases(t *testing.T) []outputCase {
	t.Helper()
	b, err := os.ReadFile("../spec/vectors/output.json")
	if err != nil {
		t.Fatal(err)
	}
	var v struct {
		Cases []outputCase `json:"cases"`
	}
	if err := json.Unmarshal(b, &v); err != nil {
		t.Fatal(err)
	}
	return v.Cases
}

// jsonValue converts JSON into a value of the library: integers as uint64 (int64 if
// negative), objects as map[string]any; empty = nil.
func jsonValue(t *testing.T, raw json.RawMessage) any {
	t.Helper()
	if len(raw) == 0 {
		return nil
	}
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.UseNumber()
	var v any
	if err := dec.Decode(&v); err != nil {
		t.Fatal(err)
	}
	var conv func(any) any
	conv = func(x any) any {
		switch y := x.(type) {
		case json.Number:
			if strings.ContainsAny(string(y), ".eE") {
				f, _ := y.Float64()
				return f
			}
			if strings.HasPrefix(string(y), "-") {
				n, _ := y.Int64()
				return n
			}
			n, _ := y.Int64()
			return uint64(n)
		case []any:
			for i := range y {
				y[i] = conv(y[i])
			}
		case map[string]any:
			for k := range y {
				y[k] = conv(y[k])
			}
		}
		return x
	}
	return conv(v)
}

var outputKinds = map[string]uint8{"call": KindCall, "source": KindOutput, "sink": KindInput, "duplex": KindDuplex}

// outputService has one method per case: m0, m1, … with ID 8+i; the handler sends the
// items and returns the result (sink: after reading the input).
func outputService(t *testing.T, cases []outputCase) *Service {
	t.Helper()
	var ms []ServiceMethod
	for i, cs := range cases {
		m := ServiceMethod{Name: "m" + strconv.Itoa(i), ID: uint64(8 + i), Kind: outputKinds[cs.Kind],
			Describe: jsonValue(t, cs.Describe).(map[string]any)}
		result := jsonValue(t, cs.Result)
		items, _ := jsonValue(t, cs.Items).([]any)
		if cs.Kind == "call" {
			m.Handler = func(context.Context, Request) (any, error) { return result, nil }
		} else {
			sink := cs.Kind == "sink"
			m.Stream = func(_ context.Context, _ Request, in iter.Seq2[any, error], out func(any) error) (any, error) {
				if sink {
					for _, err := range in {
						if err != nil {
							return nil, err
						}
					}
				}
				for _, x := range items {
					if err := out(x); err != nil {
						return nil, err
					}
				}
				return result, nil
			}
		}
		ms = append(ms, m)
	}
	svc, err := NewService(ms)
	if err != nil {
		t.Fatal(err)
	}
	return svc
}

type outputHook struct {
	mu   sync.Mutex
	errs map[string]error
}

func (h *outputHook) hook(method string, err error) {
	h.mu.Lock()
	defer h.mu.Unlock()
	h.errs[method] = err
}

// take returns the message of the *SchemaError the hook got for the method ("" = none)
// and forgets everything.
func (h *outputHook) take(method string) (string, int) {
	h.mu.Lock()
	defer h.mu.Unlock()
	n := len(h.errs)
	err := h.errs[method]
	h.errs = map[string]error{}
	var se *SchemaError
	if errors.As(err, &se) {
		return se.Error(), n
	}
	if err != nil {
		return "other: " + err.Error(), n
	}
	return "", n
}

func outputConn(t *testing.T, cases []outputCase, check bool) (*RPCConn, *outputHook) {
	t.Helper()
	h := &outputHook{errs: map[string]error{}}
	svc := outputService(t, cases)
	n := startNode(t, svc, RPCConfig{SkipOutputCheck: !check, OnHandlerError: h.hook}, Limits{})
	return dialNode(t, n, svc, RPCConfig{}), h
}

type outputGot struct {
	received int
	code     uint64 // ERROR code (500 without text expected), 0 = none
	schema   string // message of the local *SchemaError, "" = none
	result   any
}

// runOutputCase calls case i and returns how many items came and how it ended.
func runOutputCase(t *testing.T, c *RPCConn, cases []outputCase, i int, validate bool) outputGot {
	t.Helper()
	cs := cases[i]
	ctx := context.Background()
	if validate {
		ctx = WithValidate(ctx)
	}
	name := "m" + strconv.Itoa(i)
	var got outputGot
	var err error
	switch cs.Kind {
	case "call":
		got.result, err = Call(ctx, c, name)
	case "sink":
		input, _ := jsonValue(t, cs.Input).([]any)
		got.result, err = Sink(ctx, c, name, nil, slices.Values(input))
	default:
		var s *Stream
		if cs.Kind == "source" {
			s, err = Source(ctx, c, name)
		} else {
			s, err = Duplex(ctx, c, name)
		}
		if err == nil {
			for _, e := range Items(ctx, s) {
				if e != nil {
					err = e
					break
				}
				got.received++
			}
		}
		if err == nil {
			got.result, err = StreamResult(ctx, s)
		}
	}
	var ce *CallError
	var se *SchemaError
	switch {
	case err == nil:
	case errors.As(err, &ce):
		if ce.Message != "" {
			t.Errorf("%s: 500 without text, got %q", cs.Name, ce.Message)
		}
		got.code = ce.Code
	case errors.As(err, &se):
		got.schema = se.Error()
	default:
		t.Fatalf("%s: %v", cs.Name, err)
	}
	return got
}

func sameOutputValue(t *testing.T, got, want any) bool {
	t.Helper()
	a, err1 := EncodeValue(got)
	b, err2 := EncodeValue(want)
	return err1 == nil && err2 == nil && bytes.Equal(a, b)
}

func TestOutputCheckByCallee(t *testing.T) {
	cases := loadOutputCases(t)
	c, h := outputConn(t, cases, true)
	for i, cs := range cases {
		got := runOutputCase(t, c, cases, i, false)
		want := uint64(0)
		if cs.Callee.Error != nil {
			want = *cs.Callee.Error
		}
		if got.received != cs.Callee.Received || got.code != want || got.schema != "" {
			t.Errorf("%s: received %d, code %d, schema %q; expected %d, %d", cs.Name, got.received, got.code, got.schema, cs.Callee.Received, want)
		}
		if want == 0 && !sameOutputValue(t, got.result, jsonValue(t, cs.Result)) {
			t.Errorf("%s: result %v", cs.Name, got.result)
		}
		hook, _ := h.take("m" + strconv.Itoa(i))
		wantHook := ""
		if cs.Callee.Hook != nil {
			wantHook = *cs.Callee.Hook
		}
		if hook != wantHook {
			t.Errorf("%s: hook %q, expected %q", cs.Name, hook, wantHook)
		}
	}
}

func TestOutputCheckByCallerWithValidate(t *testing.T) {
	cases := loadOutputCases(t)
	c, h := outputConn(t, cases, false)
	for i, cs := range cases {
		got := runOutputCase(t, c, cases, i, true)
		want := ""
		if cs.Caller.Error != nil {
			want = *cs.Caller.Error
		}
		if got.received != cs.Caller.Received || got.schema != want || got.code != 0 {
			t.Errorf("%s: received %d, schema %q, code %d; expected %d, %q", cs.Name, got.received, got.schema, got.code, cs.Caller.Received, want)
		}
		if want == "" && !sameOutputValue(t, got.result, jsonValue(t, cs.Result)) {
			t.Errorf("%s: result %v", cs.Name, got.result)
		}
	}
	if _, n := h.take(""); n != 0 {
		t.Errorf("the callee checks nothing, but the hook was called %d times", n)
	}
	// without validate the caller takes everything as it comes
	wrong := slices.IndexFunc(cases, func(cs outputCase) bool { return cs.Name == "call: result of the wrong type" })
	if got := runOutputCase(t, c, cases, wrong, false); got.result != "five" {
		t.Errorf("without validate: %v", got.result)
	}
	// by ID the description comes via the manifest
	_, err := Call(WithValidate(context.Background()), c, uint64(8+wrong))
	var se *SchemaError
	if !errors.As(err, &se) || se.Error() != "result: type" {
		t.Errorf("by ID: %v", err)
	}
}
