package alligator

import (
	"bytes"
	"encoding/hex"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
)

type configVectors struct {
	Node []struct {
		Name   string          `json:"name"`
		Input  json.RawMessage `json:"input"`
		JSON   string          `json:"json"`
		Config json.RawMessage `json:"config"`
		Issues [][2]string     `json:"issues"`
	} `json:"node"`
	AppKeyFile []struct {
		Name    string     `json:"name"`
		Text    string     `json:"text"`
		Hex     string     `json:"hex"`
		Missing bool       `json:"missing"`
		Key     string     `json:"key"`
		Issue   *[2]string `json:"issue"`
	} `json:"appKeyFile"`
	Access []struct {
		Name      string      `json:"name"`
		Input     string      `json:"input"`
		Facts     [][3]string `json:"facts"`
		Code      string      `json:"code"`
		ErrorLine int         `json:"error_line"`
	} `json:"access"`
}

func decodeNumber(t *testing.T, b []byte) any {
	t.Helper()
	dec := json.NewDecoder(bytes.NewReader(b))
	dec.UseNumber()
	var v any
	if err := dec.Decode(&v); err != nil {
		t.Fatal(err)
	}
	return v
}

func TestConfigVectors(t *testing.T) {
	var v configVectors
	readJSON(t, "../spec/vectors/config.json", &v)
	for _, c := range v.Node {
		in := []byte(c.Input)
		if c.JSON != "" {
			in = []byte(c.JSON)
		}
		cfg, issues := CheckNodeConfig(decodeNumber(t, in))
		if c.Issues != nil {
			got := make([][2]string, len(issues))
			for i, x := range issues {
				got[i] = [2]string{x.Path, x.Code}
			}
			if !reflect.DeepEqual(got, c.Issues) {
				t.Errorf("%s: %v, expected %v", c.Name, got, c.Issues)
			}
			continue
		}
		if cfg == nil {
			t.Errorf("%s: %v", c.Name, issues)
			continue
		}
		got, _ := json.Marshal(cfg)
		if !reflect.DeepEqual(decodeNumber(t, got), decodeNumber(t, c.Config)) {
			t.Errorf("%s:\n%s\nexpected\n%s", c.Name, got, c.Config)
		}
	}
	for _, c := range v.Access {
		facts, err := ParseAccess(c.Input)
		if c.ErrorLine != 0 {
			var ae *AccessError
			if !errors.As(err, &ae) || ae.Line != c.ErrorLine {
				t.Errorf("%s: %v, expected line %d", c.Name, err, c.ErrorLine)
			}
			continue
		}
		if err != nil {
			t.Errorf("%s: %v", c.Name, err)
			continue
		}
		got := make([][3]string, len(facts))
		for i, f := range facts {
			got[i] = [3]string{f.Kind, f.Group, f.Value}
		}
		if len(got) != len(c.Facts) || (len(got) > 0 && !reflect.DeepEqual(got, c.Facts)) || AccessCode(facts) != c.Code {
			t.Errorf("%s: %v %q", c.Name, got, AccessCode(facts))
		}
	}
}

func TestAppKeyFileVectors(t *testing.T) {
	var v configVectors
	readJSON(t, "../spec/vectors/config.json", &v)
	if len(v.AppKeyFile) == 0 {
		t.Fatal("no vectors")
	}
	dir := t.TempDir()
	write := func(name string, b []byte) {
		if err := os.WriteFile(filepath.Join(dir, name), b, 0o600); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.Mkdir(filepath.Join(dir, "net"), 0o700); err != nil {
		t.Fatal(err)
	}
	path, file := filepath.Join(dir, "node.json"), filepath.Join("net", "app.key")
	write("node.json", []byte(`{"v": 1, "seed": "node.seed", "appKeyFile": "net/app.key"}`))
	write("node.seed", []byte(strings.Repeat("07", 32)))
	for _, c := range v.AppKeyFile {
		if c.Missing {
			os.Remove(filepath.Join(dir, file))
		} else if c.Hex != "" {
			b, _ := hex.DecodeString(c.Hex)
			write(file, b)
		} else {
			write(file, []byte(c.Text))
		}
		n, err := LoadNodeConfig(path)
		if c.Issue != nil {
			var ce *ConfigError
			if !errors.As(err, &ce) || len(ce.Issues) != 1 || ce.Issues[0].Path != c.Issue[0] || ce.Issues[0].Code != c.Issue[1] {
				t.Errorf("%s: %v, expected %v", c.Name, err, *c.Issue)
			}
		} else if err != nil || n.Config.AppKey != c.Key || *n.Config.AppKeyFile != "net/app.key" {
			t.Errorf("%s: %v", c.Name, err)
		}
	}
	// a start creates a missing seed, but never an app key: the first would be a new network
	os.Remove(filepath.Join(dir, "node.seed"))
	os.Remove(filepath.Join(dir, file))
	var ce *ConfigError
	if _, err := loadNodeConfig(path, true); !errors.As(err, &ce) || len(ce.Issues) != 1 || ce.Issues[0].Path != "appKeyFile" {
		t.Errorf("%v", err)
	}
	for _, name := range []string{"node.seed", file} {
		if _, err := os.Stat(filepath.Join(dir, name)); err == nil {
			t.Errorf("%s was created", name)
		}
	}
}

func TestLoadNodeConfig(t *testing.T) {
	dir := t.TempDir()
	write := func(name, s string) {
		if err := os.WriteFile(filepath.Join(dir, name), []byte(s), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	write("node.seed", strings.Repeat("07", 32)+"\n")
	write("access.datalog", `group_prefix("admins", "contacts.");`)
	write("node.json", `{"v": 1, "seed": "node.seed", "appKey": "network", "access": "access.datalog", "listen": ["/ip4/127.0.0.1/tcp/0"]}`)
	n, err := LoadNodeConfig(filepath.Join(dir, "node.json"))
	if err != nil {
		t.Fatal(err)
	}
	if n.Seed[0] != 7 || len(n.Access) != 1 || n.Config.Profile != "pq" || n.Config.Limits.DatalogTimeMs != 5 {
		t.Fatalf("%+v", n)
	}
	write("node.seed", "too short")
	write("access.datalog", `right("x");`)
	_, err = LoadNodeConfig(filepath.Join(dir, "node.json"))
	var ce *ConfigError
	if !errors.As(err, &ce) || len(ce.Issues) != 2 || ce.Issues[0].Path != "seed" || ce.Issues[1].Path != "access" {
		t.Fatalf("%v", err)
	}
	write("node.json", `{"v": 1} {}`)
	if _, err := LoadNodeConfig(filepath.Join(dir, "node.json")); !errors.As(err, &ce) || ce.Issues[0].Code != "format" {
		t.Fatalf("%v", err)
	}
}
