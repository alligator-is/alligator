package wire

import (
	"context"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"os"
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
	Admin map[string]any `json:"admin"`
}

func loadSchemaVectors(t *testing.T) schemaVectors {
	t.Helper()
	b, err := os.ReadFile("../vectors/schema.json")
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
			t.Errorf("%s: %s, erwartet %s", c.Name, got, want)
		}
	}
}

func TestSchemaAdminDescribe(t *testing.T) {
	want := loadSchemaVectors(t).Admin
	if len(want) != len(AdminDescribe) {
		t.Fatalf("%d Beschreibungen, erwartet %d", len(AdminDescribe), len(want))
	}
	for name, d := range want {
		if !sameCBOR(AdminDescribe[name], d) {
			t.Errorf("%s weicht ab", name)
		}
	}
}

// Über das Netz 403 auch mit falschen Argumenten; lokal 400 mit Pfad (wie js/src/schema.test.ts).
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
			t.Errorf("%s, erwartet %s", c[0], c[1])
		}
	}
	d, err := Describe(context.Background(), local)
	if err != nil {
		t.Fatal(err)
	}
	if !sameCBOR(d.(map[any]any)["admin.config.set"], AdminDescribe["admin.config.set"]) {
		t.Fatal("$describe ohne Schema")
	}
}
