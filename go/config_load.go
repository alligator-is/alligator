package alligator

// Loading node.json with seed and access.datalog from the file system. Part of config.go.

import (
	"bytes"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"strings"
	"unicode/utf8"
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
	// Ring is the appKey with its renewals from renewals.key (2.6); it is never changed.
	Ring *KeyRing
	// NewKey: the seed file was missing and has just been created (RunNode, SPEC 11.4).
	NewKey bool
	// SeedReadable: other users of this computer may read the seed file (SPEC 11.4); always false
	// under Windows.
	SeedReadable bool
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

// ParseAppKeyFile reads an app key file (appKeyFile): the key in one line, UTF-8 and 1 to 256 bytes.
// One line end at the end does not belong to it. Control characters, and at the edges a space or a
// byte order mark, are errors: nobody sees them, and the node would silently be in another network.
func ParseAppKeyFile(content []byte) (string, bool) {
	if s, ok := bytes.CutSuffix(content, []byte("\n")); ok {
		content = bytes.TrimSuffix(s, []byte("\r"))
	}
	t := string(content)
	control := strings.ContainsFunc(t, func(r rune) bool { return r < 0x20 || r == 0x7f })
	if t == "" || len(t) > maxAppKey || !utf8.ValidString(t) || control || strings.Trim(t, " ") != t || strings.HasPrefix(t, "\ufeff") {
		return "", false
	}
	return t, true
}

// LoadNodeConfig loads node.json together with seed, app key file and access.datalog; paths relative
// to the file. A missing app key file is never created: a new key is another network.
func LoadNodeConfig(path string) (*LoadedNode, error) { return loadNodeConfig(path, false) }

// othersMayRead tells whether a file with this mode can be read by other users: by everyone, or by
// the group if the file belongs to this user. A file of somebody else that this user reads through
// its group is meant to be so, e.g. a secret in Kubernetes. Same in TS and Rust.
func othersMayRead(mode fs.FileMode, own bool) bool {
	return mode&0o004 != 0 || own && mode&0o040 != 0
}

// createSeedFile creates a seed file (0600) and never overwrites one: if another start was
// faster, its seed counts.
func createSeedFile(path string) (seed []byte, created bool, err error) {
	seed = make([]byte, 32)
	rand.Read(seed)
	f, err := os.OpenFile(path, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
	if errors.Is(err, fs.ErrExist) {
		b, err := os.ReadFile(path)
		s, _ := ParseSeedFile(b)
		return s, false, err
	}
	if err != nil {
		return nil, false, err
	}
	_, err = f.WriteString(hex.EncodeToString(seed) + "\n")
	return seed, true, errors.Join(err, f.Close())
}

// loadNodeConfig is LoadNodeConfig; with createSeed (RunNode) a missing seed file is created
// once everything else is valid, and NewKey says so.
func loadNodeConfig(path string, createSeed bool) (*LoadedNode, error) {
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
	newKey := false
	badSeed := ConfigIssue{"seed", "format", "seed file must contain exactly 64 hex characters"}
	if b, err := os.ReadFile(rel(cfg.Seed)); err != nil {
		missing := errors.Is(err, fs.ErrNotExist)
		newKey = missing && createSeed
		if !newKey && missing {
			more = append(more, ConfigIssue{"seed", "missing", "seed file missing: " + rel(cfg.Seed) + " (the node creates it at its first start)"})
		} else if !newKey {
			more = append(more, ConfigIssue{"seed", "missing", "seed file not readable: " + rel(cfg.Seed)})
		}
	} else if s, ok := ParseSeedFile(b); !ok {
		more = append(more, badSeed)
	} else {
		seed = s
	}
	if cfg.AppKeyFile != nil {
		file := rel(*cfg.AppKeyFile)
		if b, err := os.ReadFile(file); errors.Is(err, fs.ErrNotExist) {
			more = append(more, ConfigIssue{"appKeyFile", "missing", "app key file missing: " + file + " (copy it from another node of this network; a new key would be another network)"})
		} else if err != nil {
			more = append(more, ConfigIssue{"appKeyFile", "missing", "app key file not readable: " + file})
		} else if key, ok := ParseAppKeyFile(b); !ok {
			more = append(more, ConfigIssue{"appKeyFile", "format", "app key file must contain the app key in one line: UTF-8, 1 to 256 bytes, no space before or after it"})
		} else {
			cfg.AppKey = key
		}
	}
	ring := CreateKeyRing(cfg.AppKey)
	if cfg.AppKey != "" {
		if r, err := LoadKeyRing(filepath.Join(filepath.Dir(abs), RenewalsFile), cfg.AppKey); errors.Is(err, ErrRenewalsFile) {
			more = append(more, ConfigIssue{RenewalsFile, "format", RenewalsFile + " is broken: copy it from another node of this network, or delete it and get a new invitation"})
		} else if err != nil {
			more = append(more, ConfigIssue{RenewalsFile, "missing", RenewalsFile + " not readable"})
		} else {
			ring = r
		}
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
	if newKey {
		if seed, newKey, err = createSeedFile(rel(cfg.Seed)); err != nil {
			return nil, &ConfigError{path, []ConfigIssue{{"seed", "missing", fmt.Sprintf("seed file missing and not creatable: %s (%v)", rel(cfg.Seed), err)}}}
		} else if seed == nil {
			return nil, &ConfigError{path, []ConfigIssue{badSeed}}
		}
	}
	roots := make([][]byte, len(cfg.Roots))
	scopes := map[string]RootScope{}
	for i, r := range cfg.Roots {
		roots[i], _ = ParseRootIDText(r.ID)
		if r.Scope != nil {
			scopes[string(roots[i])] = *r.Scope
		}
	}
	return &LoadedNode{Path: abs, Config: *cfg, Seed: seed, Roots: roots, Scopes: scopes, Access: access, Ring: ring, NewKey: newKey, SeedReadable: readableByOthers(rel(cfg.Seed))}, nil
}
