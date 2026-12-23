package alligator

import (
	"context"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"iter"
	"os"
	"slices"
	"testing"
	"time"
)

type schemaVectors struct {
	Cases []struct {
		Name   string `json:"name"`
		Schema any    `json:"schema"`
		Value  string `json:"value"`
		Error  *struct {
			Path    []any  `json:"path"`
			Reason  string `json:"reason"`
			Message string `json:"message"`
		} `json:"error"`
	} `json:"cases"`
	Admin      map[string]any `json:"admin"`
	Wellformed []struct {
		Name   string  `json:"name"`
		Schema any     `json:"schema"`
		Fault  *string `json:"fault"`
	} `json:"wellformed"`
	Describes []struct {
		Name     string  `json:"name"`
		Describe any     `json:"describe"`
		Fault    *string `json:"fault"`
	} `json:"describes"`
}

// Errors in the schema itself and in descriptions (7.2), like js/src/schema.test.ts.
func TestSchemaWellformedVectors(t *testing.T) {
	v := loadSchemaVectors(t)
	str := func(p *string) string {
		if p == nil {
			return ""
		}
		return *p
	}
	for _, w := range v.Wellformed {
		got := ""
		if f := SchemaFault(w.Schema); f != nil {
			got = SchemaPathText("schema", f.Path) + ": " + f.Reason
		}
		if got != str(w.Fault) {
			t.Errorf("%s: %q, expected %q", w.Name, got, str(w.Fault))
		}
	}
	for _, d := range v.Describes {
		// through CBOR: whole numbers of the JSON become integers, -0.0 stays a float
		b, err := EncodeValue(d.Describe)
		if err != nil {
			t.Fatal(d.Name, err)
		}
		v, err := DecodeValue(b)
		if err != nil {
			t.Fatal(d.Name, err)
		}
		if got := DescribeFault(v); got != str(d.Fault) {
			t.Errorf("%s: %q, expected %q", d.Name, got, str(d.Fault))
		}
	}
	for name, d := range AdminDescribe {
		if f := DescribeFault(d); f != "" {
			t.Errorf("%s: %s", name, f)
		}
	}
	_, err := NewService([]ServiceMethod{{Name: "x", ID: 8, Kind: KindCall,
		Describe: map[string]any{"args": map[string]any{"t": "tuple", "elems": []any{map[string]any{"t": "number"}}}},
		Handler:  func(context.Context, Request) (any, error) { return nil, nil }}})
	if err == nil || !errors.Is(err, ErrManifest) {
		t.Fatal("service with broken schema created:", err)
	}
}

func loadSchemaVectors(t *testing.T) schemaVectors {
	t.Helper()
	b, err := os.ReadFile("../spec/vectors/schema.json")
	if err != nil {
		t.Fatal(err)
	}
	var v schemaVectors
	if err := json.Unmarshal(b, &v); err != nil {
		t.Fatal(err)
	}
	return v
}

func TestSchemaVectors(t *testing.T) {
	for _, c := range loadSchemaVectors(t).Cases {
		raw, _ := hex.DecodeString(c.Value)
		v, err := DecodeValue(raw)
		if err != nil {
			t.Fatalf("%s: %v", c.Name, err)
		}
		e := CheckSchema(c.Schema, v)
		got, want := "ok", "ok"
		if e != nil {
			got = fmt.Sprint(e.Path, " ", e.Reason, " ", SchemaMessage(e))
		}
		if c.Error != nil {
			want = fmt.Sprint(c.Error.Path, " ", c.Error.Reason, " ", c.Error.Message)
		}
		if got != want {
			t.Errorf("%s: %s, expected %s", c.Name, got, want)
		}
	}
}

func TestSchemaAdminDescribe(t *testing.T) {
	want := loadSchemaVectors(t).Admin
	if len(want) != len(AdminDescribe) {
		t.Fatalf("%d descriptions, expected %d", len(AdminDescribe), len(want))
	}
	for name, d := range want {
		if !sameCBOR(AdminDescribe[name], d) {
			t.Errorf("%s differs", name)
		}
	}
}

// Over the network 403 even with wrong arguments; locally 400 with path (like js/src/schema.test.ts).
func TestSchemaNodeChecksArgs(t *testing.T) {
	ln := startLocalNode(t)
	remote := dialSeed(t, ln.tcp, ln.svc, seedOf(1), []TokenBundle{nodeToken(t, seedOf(2), peerOf(1), `right("admin.roots.remove");`)})
	if c := callCode(remote, "admin.roots.remove", "x"); c != CodeForbidden {
		t.Fatal(c)
	}
	local, err := dialLocal(t, ln, seedOf(5), "")
	if err != nil {
		t.Fatal(err)
	}
	msg := func(m string, args ...any) string {
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		_, err := InvokeName(ctx, local, m, args)
		var ce *CallError
		if errors.As(err, &ce) {
			return fmt.Sprint(ce.Code, " ", ce.Message)
		}
		return fmt.Sprint(err)
	}
	for _, c := range [][2]string{
		{msg("admin.roots.remove", "x"), "400 args[0]: type"},
		{msg("admin.roots.remove"), "400 args[0]: missing"},
		{msg("admin.config.set", map[any]any{"seed": "x"}), "400 args[0].seed: unknown"},
		{msg("admin.status", uint64(1)), "400 args[0]: unknown"},
	} {
		if c[0] != c[1] {
			t.Errorf("%s, expected %s", c[0], c[1])
		}
	}
	d, err := Describe(context.Background(), local)
	if err != nil {
		t.Fatal(err)
	}
	if !sameCBOR(d.(map[any]any)["admin.config.set"], AdminDescribe["admin.config.set"]) {
		t.Fatal("$describe without schema")
	}
}

// Items of the input stream against input (7.2): the first violation ends with 400 and path,
// the wrong item does not reach the handler (like js/src/schema.test.ts).
func TestSchemaInputItems(t *testing.T) {
	sawBad := make(chan bool, 4)
	svc, err := NewService([]ServiceMethod{{Name: "total", ID: 8, Kind: KindInput,
		Describe: map[string]any{"args": map[string]any{"t": "tuple", "elems": []any{}},
			"input": map[string]any{"t": "struct", "fields": map[string]any{"n": map[string]any{"t": "uint"}}}},
		Stream: func(_ context.Context, _ Request, in iter.Seq2[any, error], _ func(any) error) (any, error) {
			var sum uint64
			for v, err := range in {
				if err != nil {
					return nil, err
				}
				n, ok := v.(map[any]any)["n"].(uint64)
				if !ok {
					sawBad <- true
				}
				sum += n
			}
			return sum, nil
		}}})
	if err != nil {
		t.Fatal(err)
	}
	n := startNode(t, svc, RPCConfig{}, Limits{})
	c := dialNode(t, n, svc, RPCConfig{})
	ctx := context.Background()
	if r, err := Sink(ctx, c, "total", nil, slices.Values([]any{map[string]any{"n": 1}, map[string]any{"n": 2}})); err != nil || r != uint64(3) {
		t.Fatalf("valid: %v %v", r, err)
	}
	_, err = Sink(ctx, c, "total", nil, slices.Values([]any{map[string]any{"n": 1}, map[string]any{"n": "two"}}))
	var ce *CallError
	if !errors.As(err, &ce) || ce.Code != CodeBadRequest || ce.Message != "input.n: type" {
		t.Fatalf("wrong item: %v", err)
	}
	select {
	case <-sawBad:
		t.Fatal("wrong item reached the handler")
	default:
	}
}
