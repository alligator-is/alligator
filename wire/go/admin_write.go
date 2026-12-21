package wire

// Admin-API, schreibender Teil (SPEC 11.1, PLANUNG 3b.2): Änderungen gehen sofort in den
// Authorizer und atomar in node.json bzw. access.datalog. admin.roots.* und
// admin.config.set stehen unter dem Übernahme-Schutz (Authorizer: AdminRemote, nur
// right("…")). Gleich wie adminWriteMethods in js/src/admin.ts.

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"sort"
	"strconv"
	"strings"
	"time"
)

// AdminWriteMethodIDs sind die IDs der schreibenden Methoden (und admin.config.get).
type AdminWriteMethodIDs struct {
	RootsLs, RootsAdd, RootsRemove, GroupsLs, GroupsSet, GroupsRemove       uint64
	TokensLs, TokensPut, TokensRemove, RevocationsPut, ConfigGet, ConfigSet uint64
}

// AdminWriteIDs sind die IDs, wenn der Aufrufer keine anderen wählt (wie in TS und Rust).
var AdminWriteIDs = AdminWriteMethodIDs{43, 44, 45, 46, 47, 48, 49, 50, 51, 52, 53, 54}

// ConfigSetKeys: Schlüssel, die admin.config.set ändern darf.
var ConfigSetKeys = []string{"mode", "listen", "limits", "metadata", "adminRemote"}

func badRequest(format string, a ...any) error {
	return NewCallError(CodeBadRequest, fmt.Sprintf(format, a...))
}

func readRawConfig(path string) (map[string]any, error) {
	data, err := os.ReadFile(path)
	if err != nil {
		return nil, NewCallError(CodeInternal, "node.json nicht lesbar")
	}
	dec := json.NewDecoder(bytes.NewReader(data))
	dec.UseNumber()
	var raw map[string]any
	if err := dec.Decode(&raw); err != nil {
		return nil, NewCallError(CodeInternal, "node.json ungültig")
	}
	return raw, nil
}

func readConfig(path string) (*NodeConfigFile, error) {
	raw, err := readRawConfig(path)
	if err != nil {
		return nil, err
	}
	cfg, _ := CheckNodeConfig(raw)
	if cfg == nil {
		return nil, NewCallError(CodeInternal, "node.json ungültig")
	}
	return cfg, nil
}

// UpdateNodeJSON ändert node.json: liest die Datei, wendet f an, prüft nach 11.4 und
// schreibt über eine temporäre Datei.
func UpdateNodeJSON(path string, f func(raw map[string]any) error) (*NodeConfigFile, error) {
	raw, err := readRawConfig(path)
	if err != nil {
		return nil, err
	}
	if err := f(raw); err != nil {
		return nil, err
	}
	cfg, issues := CheckNodeConfig(raw)
	if cfg == nil {
		msgs := make([]string, len(issues))
		for i, x := range issues {
			msgs[i] = x.Path + ": " + x.Message
		}
		return nil, badRequest("%s", strings.Join(msgs, "; "))
	}
	out, err := json.MarshalIndent(raw, "", "\t")
	if err != nil {
		return nil, err
	}
	return cfg, writeAtomic(path, append(out, '\n'))
}

// ConfigValue ist das Ergebnis von admin.config.get: die Einstellungen mit allen
// Standardwerten.
func ConfigValue(c *NodeConfigFile) map[string]any {
	limits := map[string]any{}
	for _, r := range limitRanges {
		limits[r.name] = uint64(*r.field(&c.Limits))
	}
	var access any
	if c.Access != nil {
		access = *c.Access
	}
	listen := make([]any, len(c.Listen))
	for i, x := range c.Listen {
		listen[i] = x
	}
	roots := make([]any, len(c.Roots))
	for i, x := range c.Roots {
		roots[i] = x
	}
	var announce any
	if c.Announce != nil {
		a := make([]any, len(c.Announce))
		for i, x := range c.Announce {
			a[i] = x
		}
		announce = a
	}
	pkarr := make([]any, len(c.Pkarr))
	for i, x := range c.Pkarr {
		pkarr[i] = x
	}
	return map[string]any{"profile": c.Profile, "mode": c.Mode, "listen": listen, "announce": announce, "roots": roots, "access": access, "limits": limits, "metadata": uint64(c.Metadata), "local": c.Local, "adminRemote": c.AdminRemote, "mdns": c.MDNS, "pkarr": pkarr}
}

// GroupsValue: Gruppen für admin.groups.ls, [name, [* methode], [* präfix]] nach Namen.
func GroupsValue(facts []AccessFact) []any {
	type grp struct{ m, p []any }
	g := map[string]*grp{}
	var names []string
	for _, f := range facts {
		e, ok := g[f.Group]
		if !ok {
			e = &grp{m: []any{}, p: []any{}}
			g[f.Group] = e
			names = append(names, f.Group)
		}
		if f.Kind == "group_right" {
			e.m = append(e.m, f.Value)
		} else {
			e.p = append(e.p, f.Value)
		}
	}
	sort.Strings(names)
	out := []any{}
	for _, n := range names {
		out = append(out, []any{n, g[n].m, g[n].p})
	}
	return out
}

func nameList(v any, what string) ([]string, error) {
	a, ok := v.([]any)
	if !ok {
		return nil, badRequest("%s: Liste von Namen", what)
	}
	out := make([]string, len(a))
	for i, x := range a {
		s, ok := x.(string)
		if !ok || s == "" || !namePattern.MatchString(s) {
			return nil, badRequest("%s: Liste von Namen", what)
		}
		out[i] = s
	}
	return out, nil
}

// saveAccess schreibt access.datalog; ohne Eintrag in node.json wird er angelegt.
func saveAccess(n *NodeSetup) error {
	cfg, err := readConfig(n.Path)
	if err != nil {
		return err
	}
	name := "access.datalog"
	if cfg.Access != nil {
		name = *cfg.Access
	}
	text := ""
	if len(n.access) > 0 {
		text = AccessCode(n.access) + "\n"
	}
	file := name
	if !filepath.IsAbs(file) {
		file = filepath.Join(filepath.Dir(n.Path), name)
	}
	if err := writeAtomic(file, []byte(text)); err != nil {
		return err
	}
	if cfg.Access == nil {
		_, err = UpdateNodeJSON(n.Path, func(raw map[string]any) error { raw["access"] = name; return nil })
	}
	return err
}

// jsonOf macht aus einem CBOR-Wert einen JSON-Wert für node.json.
func jsonOf(v any) (any, error) {
	switch x := v.(type) {
	case uint64:
		return json.Number(strconv.FormatUint(x, 10)), nil
	case int64:
		return json.Number(strconv.FormatInt(x, 10)), nil
	case []any:
		out := make([]any, len(x))
		for i, e := range x {
			j, err := jsonOf(e)
			if err != nil {
				return nil, err
			}
			out[i] = j
		}
		return out, nil
	case map[any]any:
		out := map[string]any{}
		for k, e := range x {
			ks, ok := k.(string)
			if !ok {
				return nil, badRequest("Maps nur mit Text-Schlüsseln")
			}
			j, err := jsonOf(e)
			if err != nil {
				return nil, err
			}
			out[ks] = j
		}
		return out, nil
	case []byte:
		return nil, badRequest("Bytes sind nicht erlaubt")
	default:
		return x, nil
	}
}

func rootArg(v any) ([]byte, error) {
	id, ok := v.([]byte)
	if !ok {
		return nil, badRequest("root-id muss bstr sein")
	}
	if _, err := ParseRootID(id); err != nil {
		return nil, badRequest("keine gültige Root-ID")
	}
	return id, nil
}

// AdminWriteMethods sind die schreibenden Methoden der Admin-API für einen Knoten aus
// node.json.
func AdminWriteMethods(n *NodeSetup, ids AdminWriteMethodIDs) []ServiceMethod {
	az := n.Authorizer
	store := n.RPC.Revocations
	call := func(name string, id uint64, argc int, usage string, f func(args []any) (any, error)) ServiceMethod {
		return ServiceMethod{Name: name, ID: id, Describe: AdminDescribe[name], Handler: func(_ context.Context, r Request) (any, error) {
			if argc >= 0 && len(r.Args) != argc {
				return nil, badRequest("%s", usage)
			}
			n.mu.Lock()
			defer n.mu.Unlock()
			return f(r.Args)
		}}
	}
	setGroups := func(facts []AccessFact) (any, error) {
		old := n.access
		n.access = facts
		if err := saveAccess(n); err != nil {
			n.access = old
			return nil, err
		}
		return nil, SetAccess(az, facts)
	}
	return []ServiceMethod{
		call("admin.roots.ls", ids.RootsLs, 0, "[]", func([]any) (any, error) {
			cfg, err := readConfig(n.Path)
			if err != nil {
				return nil, err
			}
			out := []any{}
			for _, t := range cfg.Roots {
				id, _ := ParseRootIDText(t)
				out = append(out, id)
			}
			return out, nil
		}),
		call("admin.roots.add", ids.RootsAdd, -1, "[root-id, ? root-pq-key]", func(a []any) (any, error) {
			if len(a) < 1 || len(a) > 2 {
				return nil, badRequest("[root-id, ? root-pq-key]")
			}
			id, err := rootArg(a[0])
			if err != nil {
				return nil, err
			}
			var pqKey []byte
			if len(a) == 2 {
				if pqKey, _ = a[1].([]byte); pqKey == nil {
					return nil, badRequest("root-pq-key muss bstr sein")
				}
			}
			if !AddRoot(az, id, pqKey) {
				return nil, badRequest("Root passt nicht zum Profil")
			}
			text := RootIDText(id)
			if _, err := UpdateNodeJSON(n.Path, func(raw map[string]any) error {
				roots, _ := raw["roots"].([]any)
				if !slices.ContainsFunc(roots, func(r any) bool { s, _ := r.(string); return strings.ToLower(s) == text }) {
					roots = append(roots, text)
				}
				raw["roots"] = roots
				return nil
			}); err != nil {
				return nil, err
			}
			if pqKey != nil {
				if err := writeAtomic(filepath.Join(filepath.Dir(n.Path), "roots", fmt.Sprintf("%x.pq", id)), pqKey); err != nil {
					return nil, err
				}
			}
			if store != nil {
				Revoke(az, AddRevocationRoot(store, RevocationRootConfig{RootID: id, RootPQKey: pqKey}, time.Now()))
			}
			if !slices.ContainsFunc(n.Roots, func(r []byte) bool { return bytes.Equal(r, id) }) {
				n.Roots = append(n.Roots, bytes.Clone(id))
			}
			return nil, nil
		}),
		call("admin.roots.remove", ids.RootsRemove, 1, "[root-id]", func(a []any) (any, error) {
			id, err := rootArg(a[0])
			if err != nil {
				return nil, err
			}
			cfg, err := readConfig(n.Path)
			if err != nil {
				return nil, err
			}
			text := RootIDText(id)
			if !slices.Contains(cfg.Roots, text) {
				return nil, NewCallError(CodeNotFound, "Root nicht in node.json")
			}
			if _, err := UpdateNodeJSON(n.Path, func(raw map[string]any) error {
				roots, _ := raw["roots"].([]any)
				raw["roots"] = slices.DeleteFunc(roots, func(r any) bool { s, _ := r.(string); return strings.ToLower(s) == text })
				return nil
			}); err != nil {
				return nil, err
			}
			RemoveRoot(az, id)
			if store != nil {
				RemoveRevocationRoot(store, id)
			}
			n.Roots = slices.DeleteFunc(n.Roots, func(r []byte) bool { return bytes.Equal(r, id) })
			return nil, nil
		}),
		call("admin.groups.ls", ids.GroupsLs, 0, "[]", func([]any) (any, error) {
			return GroupsValue(n.access), nil
		}),
		call("admin.groups.set", ids.GroupsSet, 3, "[name, [* methode], [* präfix]]", func(a []any) (any, error) {
			names, err := nameList([]any{a[0]}, "name")
			if err != nil {
				return nil, err
			}
			methods, err := nameList(a[1], "Methoden")
			if err != nil {
				return nil, err
			}
			prefixes, err := nameList(a[2], "Präfixe")
			if err != nil {
				return nil, err
			}
			if len(methods)+len(prefixes) == 0 {
				return nil, badRequest("Gruppe ohne Rechte; zum Löschen admin.groups.remove")
			}
			g := names[0]
			facts := slices.DeleteFunc(slices.Clone(n.access), func(f AccessFact) bool { return f.Group == g })
			for _, m := range methods {
				facts = append(facts, AccessFact{"group_right", g, m})
			}
			for _, p := range prefixes {
				facts = append(facts, AccessFact{"group_prefix", g, p})
			}
			return setGroups(facts)
		}),
		call("admin.groups.remove", ids.GroupsRemove, 1, "[name]", func(a []any) (any, error) {
			g, _ := a[0].(string)
			if !slices.ContainsFunc(n.access, func(f AccessFact) bool { return f.Group == g }) {
				return nil, NewCallError(CodeNotFound, "Gruppe unbekannt")
			}
			return setGroups(slices.DeleteFunc(slices.Clone(n.access), func(f AccessFact) bool { return f.Group == g }))
		}),
		call("admin.tokens.ls", ids.TokensLs, 0, "[]", func([]any) (any, error) {
			refs := make([][]byte, len(n.held))
			for i, b := range n.held {
				refs[i] = TokenRef(b.Token)
			}
			slices.SortFunc(refs, bytes.Compare)
			out := []any{}
			for _, r := range refs {
				out = append(out, r)
			}
			return out, nil
		}),
		call("admin.tokens.put", ids.TokensPut, 1, "[token-text]", func(a []any) (any, error) {
			text, ok := a[0].(string)
			if !ok {
				return nil, badRequest("token-text muss tstr sein")
			}
			b, err := ParseTokenText(text)
			if err != nil {
				return nil, badRequest("Textform des Tokens ungültig")
			}
			if r := CheckToken(az, []byte(n.Identity.PeerID), b); r != "ok" {
				return nil, badRequest("Token abgelehnt: %s", r)
			}
			ref := TokenRef(b.Token)
			if !slices.ContainsFunc(n.held, func(x TokenBundle) bool { return bytes.Equal(TokenRef(x.Token), ref) }) {
				if err := saveHeld(HeldDir(n.Path), b); err != nil {
					return nil, err
				}
				n.held = append(n.held, b)
			}
			return ref, nil
		}),
		call("admin.tokens.remove", ids.TokensRemove, 1, "[token-ref]", func(a []any) (any, error) {
			ref, ok := a[0].([]byte)
			if !ok {
				return nil, badRequest("token-ref muss bstr sein")
			}
			i := slices.IndexFunc(n.held, func(x TokenBundle) bool { return bytes.Equal(TokenRef(x.Token), ref) })
			if i < 0 {
				return nil, NewCallError(CodeNotFound, "Token unbekannt")
			}
			n.held = slices.Delete(slices.Clone(n.held), i, i+1)
			os.Remove(filepath.Join(HeldDir(n.Path), fmt.Sprintf("%x", ref)))
			return nil, nil
		}),
		call("admin.revocations.put", ids.RevocationsPut, 1, "[eintrag]", func(a []any) (any, error) {
			entry, ok := a[0].([]byte)
			if !ok {
				return nil, badRequest("eintrag muss bstr sein")
			}
			if store == nil {
				return nil, NewCallError(CodeInternal, "kein Widerrufs-Speicher")
			}
			switch r, rev := AddRevocation(store, entry, time.Now()); r {
			case "ok":
				Revoke(az, [][]byte{rev.RevocationID})
			case "known":
			default:
				return nil, badRequest("Widerruf abgelehnt: %s", r)
			}
			return nil, nil
		}),
		call("admin.config.get", ids.ConfigGet, 0, "[]", func([]any) (any, error) {
			cfg, err := readConfig(n.Path)
			if err != nil {
				return nil, err
			}
			return ConfigValue(cfg), nil
		}),
		call("admin.config.set", ids.ConfigSet, 1, "[{* tstr => any}]", func(a []any) (any, error) {
			m, ok := a[0].(map[any]any)
			if !ok {
				return nil, badRequest("Argument muss eine Map sein")
			}
			set := map[string]any{}
			for k, v := range m {
				ks, ok := k.(string)
				if !ok || !slices.Contains(ConfigSetKeys, ks) {
					return nil, badRequest("„%v“ lässt sich hier nicht ändern", k)
				}
				j, err := jsonOf(v)
				if err != nil {
					return nil, err
				}
				set[ks] = j
			}
			_, err := UpdateNodeJSON(n.Path, func(raw map[string]any) error {
				for k, v := range set {
					if lm, ok := v.(map[string]any); ok && k == "limits" {
						old, _ := raw["limits"].(map[string]any)
						merged := map[string]any{}
						for x, y := range old {
							merged[x] = y
						}
						for x, y := range lm {
							merged[x] = y
						}
						raw["limits"] = merged
					} else {
						raw[k] = v
					}
				}
				return nil
			})
			return nil, err
		}),
	}
}
