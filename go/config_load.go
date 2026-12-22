package alligator

// Loading node.json with seed and access.datalog from the file system. Part of config.go.

import (
	"bytes"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
)

// LoadedNode is a loaded and checked configuration.
type LoadedNode struct {
	Path   string
	Config NodeConfigFile
	Seed   []byte
	Roots  [][]byte
	// Scopes of restricted roots (PLANUNG BR1), keyed by the binary root ID.
	Scopes map[string]RootScope
	Access []AccessFact
}

// ConfigError contains all findings when loading.
type ConfigError struct {
	Path   string
	Issues []ConfigIssue
}

// Error lists all findings, one per line with its path ("(file)" for the file as a whole).
func (e *ConfigError) Error() string {
	var b strings.Builder
	fmt.Fprintf(&b, "%s is invalid:", e.Path)
	for _, x := range e.Issues {
		p := x.Path
		if p == "" {
			p = "(file)"
		}
		fmt.Fprintf(&b, "\n  %s: %s", p, x.Message)
	}
	return b.String()
}

// ParseSeedFile reads a seed file: 64 hex characters, whitespace at the end allowed.
func ParseSeedFile(text []byte) ([]byte, bool) {
	t := bytes.TrimSpace(text)
	if len(t) != 64 {
		return nil, false
	}
	b, err := hex.DecodeString(string(t))
	return b, err == nil
}

// LoadNodeConfig loads node.json together with seed and access.datalog; paths relative to the file.
func LoadNodeConfig(path string) (*LoadedNode, error) {
	abs, err := filepath.Abs(path)
	if err != nil {
		return nil, err
	}
	rel := func(p string) string {
		if filepath.IsAbs(p) {
			return p
		}
		return filepath.Join(filepath.Dir(abs), p)
	}
	data, err := os.ReadFile(abs)
	if err != nil {
		return nil, &ConfigError{path, []ConfigIssue{{"", "missing", "file not readable"}}}
	}
	dec := json.NewDecoder(bytes.NewReader(data))
	dec.UseNumber()
	var raw any
	if err := dec.Decode(&raw); err != nil || dec.More() {
		return nil, &ConfigError{path, []ConfigIssue{{"", "format", "not valid JSON"}}}
	}
	cfg, issues := CheckNodeConfig(raw)
	if cfg == nil {
		return nil, &ConfigError{path, issues}
	}
	var more []ConfigIssue
	var seed []byte
	if b, err := os.ReadFile(rel(cfg.Seed)); err != nil {
		more = append(more, ConfigIssue{"seed", "missing", "seed file not readable: " + rel(cfg.Seed)})
	} else if s, ok := ParseSeedFile(b); !ok {
		more = append(more, ConfigIssue{"seed", "format", "seed file must contain exactly 64 hex characters"})
	} else {
		seed = s
	}
	access := []AccessFact{}
	if cfg.Access != nil {
		if b, err := os.ReadFile(rel(*cfg.Access)); err != nil {
			more = append(more, ConfigIssue{"access", "missing", "access.datalog not readable: " + rel(*cfg.Access)})
		} else if facts, err := ParseAccess(string(b)); err != nil {
			more = append(more, ConfigIssue{"access", "format", err.Error()})
		} else {
			access = facts
		}
	}
	if len(more) > 0 {
		return nil, &ConfigError{path, more}
	}
	roots := make([][]byte, len(cfg.Roots))
	scopes := map[string]RootScope{}
	for i, r := range cfg.Roots {
		roots[i], _ = ParseRootIDText(r.ID)
		if r.Scope != nil {
			scopes[string(roots[i])] = *r.Scope
		}
	}
	return &LoadedNode{Path: abs, Config: *cfg, Seed: seed, Roots: roots, Scopes: scopes, Access: access}, nil
}
