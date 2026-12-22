package alligator

// Admin API, writing part (SPEC 11.1, PLANUNG 3b.2): changes go immediately into the
// authorizer and atomically into node.json or access.datalog. admin.roots.* and
// admin.config.set are under takeover protection (authorizer: AdminRemote, only
// right("…")). Same as adminWriteMethods in js/src/admin.ts.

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

// AdminWriteMethodIDs are the IDs of the writing methods (and admin.config.get).
type AdminWriteMethodIDs struct {
	RootsLs, RootsAdd, RootsRemove, GroupsLs, GroupsSet, GroupsRemove       uint64
	TokensLs, TokensPut, TokensRemove, RevocationsPut, ConfigGet, ConfigSet uint64
}

// AdminWriteIDs are the IDs when the caller chooses no others (as in TS and Rust).
var AdminWriteIDs = AdminWriteMethodIDs{43, 44, 45, 46, 47, 48, 49, 50, 51, 52, 53, 54}

// ConfigSetKeys: keys that admin.config.set may change.
var ConfigSetKeys = []string{"mode", "listen", "limits", "metadata", "adminRemote"}

func badRequest(format string, a ...any) error {
	return NewCallError(CodeBadRequest, fmt.Sprintf(format, a...))
}

func readRawConfig(path string) (map[string]any, error) {
	data, err := os.ReadFile(path)
	if err != nil {
		return nil, NewCallError(CodeInternal, "node.json not readable")
	}
	dec := json.NewDecoder(bytes.NewReader(data))
	dec.UseNumber()
	var raw map[string]any
	if err := dec.Decode(&raw); err != nil {
		return nil, NewCallError(CodeInternal, "node.json invalid")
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
		return nil, NewCallError(CodeInternal, "node.json invalid")
	}
	return cfg, nil
}

// UpdateNodeJSON changes node.json: reads the file, applies f, checks according to 11.4 and
// writes via a temporary file.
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

// ConfigValue is the result of admin.config.get: the settings with all
// default values.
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
		roots[i] = x.ID
		if x.Groups != nil {
			groups := make([]any, len(x.Groups))
			for j, g := range x.Groups {
				groups[j] = g
			}
			roots[i] = map[string]any{"id": x.ID, "groups": groups}
		}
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
	return map[string]any{"profile": c.Profile, "mode": c.Mode, "listen": listen, "announce": announce, "roots": roots, "access": access, "limits": limits, "metadata": uint64(c.Metadata), "local": c.Local, "adminRemote": c.AdminRemote, "mdns": c.MDNS, "pkarr": pkarr, "load": c.Load, "hw": hwOrNil(c.Hw), "invite": inviteValue(c.Invite), "ws": wsValue(c.WS), "proxy": c.Proxy}
}

func wsValue(w WSConfig) map[string]any {
	origins := make([]any, len(w.Origins))
	for i, x := range w.Origins {
		origins[i] = x
	}
	proxies := make([]any, len(w.TrustedProxies))
	for i, x := range w.TrustedProxies {
		proxies[i] = x
	}
	var tls any
	if w.TLS != nil {
		tls = map[string]any{"cert": w.TLS.Cert, "key": w.TLS.Key}
	}
	return map[string]any{"origins": origins, "trustedProxies": proxies, "tls": tls}
}

func hwOrNil(h *Hw) any {
	if h == nil {
		return nil
	}
	return HwValue(h)
}

// GroupsValue: groups for admin.groups.ls, [name, [* method], [* prefix]] by name.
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
		return nil, badRequest("%s: list of names", what)
	}
	out := make([]string, len(a))
	for i, x := range a {
		s, ok := x.(string)
		if !ok || s == "" || !namePattern.MatchString(s) {
			return nil, badRequest("%s: list of names", what)
		}
		out[i] = s
	}
	return out, nil
}

// saveAccess writes access.datalog; without an entry in node.json one is created.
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

// jsonOf turns a CBOR value into a JSON value for node.json.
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
				return nil, badRequest("maps only with text keys")
			}
			j, err := jsonOf(e)
			if err != nil {
				return nil, err
			}
			out[ks] = j
		}
		return out, nil
	case []byte:
		return nil, badRequest("bytes are not allowed")
	default:
		return x, nil
	}
}

func rootArg(v any) ([]byte, error) {
	id, ok := v.([]byte)
	if !ok {
		return nil, badRequest("root-id must be bstr")
	}
	if _, err := ParseRootID(id); err != nil {
		return nil, badRequest("not a valid root ID")
	}
	return id, nil
}

// inviteValue is "invite" in admin.config.get (EL4): null or {"groups", "confirm"}.
func inviteValue(c *InviteConfig) any {
	if c == nil {
		return nil
	}
	groups := make([]any, len(c.Groups))
	for i, g := range c.Groups {
		groups[i] = g
	}
	return map[string]any{"groups": groups, "confirm": c.Confirm}
}

// rootEntryText is the root ID of an entry of roots in node.json as written there
// (lowercase), or "".
func rootEntryText(r any) string {
	if m, ok := r.(map[string]any); ok {
		r = m["id"]
	}
	s, _ := r.(string)
	return strings.ToLower(s)
}

// rootGroupsArg checks the groups of a root's scope from admin.roots.add (EL3): 1 to 16
// distinct group names (8.3).
func rootGroupsArg(v any) ([]string, error) {
	arr, ok := v.([]any)
	if !ok || len(arr) == 0 || len(arr) > MaxRootGroups {
		return nil, badRequest("args[2]: 1 to %d groups", MaxRootGroups)
	}
	out := make([]string, 0, len(arr))
	for j, g := range arr {
		s, ok := g.(string)
		if !ok || s == "" || !namePattern.MatchString(s) {
			return nil, badRequest("args[2][%d]: not a valid group name", j)
		}
		if slices.Contains(out, s) {
			return nil, badRequest("args[2][%d]: group appears twice", j)
		}
		out = append(out, s)
	}
	return out, nil
}

// AdminWriteMethods are the writing methods of the admin API for a node from
// node.json.
// addNodeRoot trusts a root at run time and in node.json (admin.roots.add, own devices
// EL23): authorizer, roots/<id>.pq, revocations. false if the ID does not match the profile.
func addNodeRoot(n *NodeSetup, id, pqKey []byte, groups []string) (bool, error) {
	if !AddRoot(n.Authorizer, id, pqKey, groups) {
		return false, nil
	}
	text := RootIDText(id)
	if _, err := UpdateNodeJSON(n.Path, func(raw map[string]any) error {
		roots, _ := raw["roots"].([]any)
		var entry any = text
		if groups != nil {
			g := make([]any, len(groups))
			for i, x := range groups {
				g[i] = x
			}
			entry = map[string]any{"id": text, "groups": g}
		}
		if i := slices.IndexFunc(roots, func(r any) bool { return rootEntryText(r) == text }); i < 0 {
			roots = append(roots, entry)
		} else if groups != nil {
			roots[i] = entry
		}
		raw["roots"] = roots
		return nil
	}); err != nil {
		return false, err
	}
	if pqKey != nil {
		if err := writeAtomic(filepath.Join(filepath.Dir(n.Path), "roots", fmt.Sprintf("%x.pq", id)), pqKey); err != nil {
			return false, err
		}
	}
	if store := n.RPC.Revocations; store != nil {
		Revoke(n.Authorizer, AddRevocationRoot(store, RevocationRootConfig{RootID: id, RootPQKey: pqKey}, time.Now()))
	}
	if !slices.ContainsFunc(n.Roots, func(r []byte) bool { return bytes.Equal(r, id) }) {
		n.Roots = append(n.Roots, bytes.Clone(id))
	}
	return true, nil
}

// removeNodeRoot stops trusting a root (admin.roots.remove, lost device EL25): its tokens go
// at once.
func removeNodeRoot(n *NodeSetup, id []byte) error {
	text := RootIDText(id)
	if _, err := UpdateNodeJSON(n.Path, func(raw map[string]any) error {
		roots, _ := raw["roots"].([]any)
		raw["roots"] = slices.DeleteFunc(roots, func(r any) bool { return rootEntryText(r) == text })
		return nil
	}); err != nil {
		return err
	}
	RemoveRoot(n.Authorizer, id)
	if store := n.RPC.Revocations; store != nil {
		RemoveRevocationRoot(store, id)
	}
	n.Roots = slices.DeleteFunc(n.Roots, func(r []byte) bool { return bytes.Equal(r, id) })
	return nil
}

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
				id, _ := ParseRootIDText(t.ID)
				if t.Groups == nil {
					out = append(out, id)
					continue
				}
				groups := make([]any, len(t.Groups))
				for i, g := range t.Groups {
					groups[i] = g
				}
				out = append(out, map[string]any{"id": id, "groups": groups})
			}
			return out, nil
		}),
		call("admin.roots.add", ids.RootsAdd, -1, "[root-id, ? root-pq-key, ? groups]", func(a []any) (any, error) {
			if len(a) < 1 || len(a) > 3 {
				return nil, badRequest("[root-id, ? root-pq-key, ? groups]")
			}
			id, err := rootArg(a[0])
			if err != nil {
				return nil, err
			}
			var pqKey []byte
			if len(a) >= 2 && a[1] != nil {
				if pqKey, _ = a[1].([]byte); pqKey == nil {
					return nil, badRequest("root-pq-key must be bstr")
				}
			}
			var groups []string
			if len(a) == 3 {
				if groups, err = rootGroupsArg(a[2]); err != nil {
					return nil, err
				}
			}
			ok, err := addNodeRoot(n, id, pqKey, groups)
			if err != nil {
				return nil, err
			}
			if !ok {
				return nil, badRequest("root does not match the profile")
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
			if !slices.ContainsFunc(cfg.Roots, func(e RootEntry) bool { return e.ID == text }) {
				return nil, NewCallError(CodeNotFound, "root not in node.json")
			}
			if err := removeNodeRoot(n, id); err != nil {
				return nil, err
			}
			return nil, nil
		}),
		call("admin.groups.ls", ids.GroupsLs, 0, "[]", func([]any) (any, error) {
			return GroupsValue(n.access), nil
		}),
		call("admin.groups.set", ids.GroupsSet, 3, "[name, [* method], [* prefix]]", func(a []any) (any, error) {
			names, err := nameList([]any{a[0]}, "name")
			if err != nil {
				return nil, err
			}
			methods, err := nameList(a[1], "methods")
			if err != nil {
				return nil, err
			}
			prefixes, err := nameList(a[2], "prefixes")
			if err != nil {
				return nil, err
			}
			if len(methods)+len(prefixes) == 0 {
				return nil, badRequest("group without rights; to delete use admin.groups.remove")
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
				return nil, NewCallError(CodeNotFound, "group unknown")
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
		call("admin.tokens.put", ids.TokensPut, -1, "[token-text, ? root-id]", func(a []any) (any, error) {
			if len(a) < 1 || len(a) > 2 {
				return nil, badRequest("[token-text, ? root-id]")
			}
			text, ok := a[0].(string)
			if !ok {
				return nil, badRequest("token-text must be tstr")
			}
			b, err := ParseTokenText(text)
			if err != nil {
				return nil, badRequest("text form of the token invalid")
			}
			if len(a) == 2 {
				// a token of a root this node does not trust (PLANUNG EL16)
				rootID, err := rootArg(a[1])
				if err != nil {
					return nil, err
				}
				if r := CheckForeignToken(az, rootID, []byte(n.Identity.PeerID), b); r != "ok" {
					return nil, badRequest("token rejected: %s", r)
				}
				return keepForeignToken(n, rootID, b)
			}
			if r := CheckToken(az, []byte(n.Identity.PeerID), b); r != "ok" {
				return nil, badRequest("token rejected: %s", r)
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
				return nil, badRequest("token-ref must be bstr")
			}
			i := slices.IndexFunc(n.held, func(x TokenBundle) bool { return bytes.Equal(TokenRef(x.Token), ref) })
			if i < 0 {
				return nil, NewCallError(CodeNotFound, "token unknown")
			}
			removeHeld(n, ref)
			return nil, nil
		}),
		call("admin.revocations.put", ids.RevocationsPut, 1, "[entry]", func(a []any) (any, error) {
			entry, ok := a[0].([]byte)
			if !ok {
				return nil, badRequest("entry must be bstr")
			}
			if store == nil {
				return nil, NewCallError(CodeInternal, "no revocation store")
			}
			switch r, rev := AddRevocation(store, entry, time.Now()); r {
			case "ok":
				Revoke(az, [][]byte{rev.RevocationID})
			case "known":
			default:
				return nil, badRequest("revocation rejected: %s", r)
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
				return nil, badRequest("argument must be a map")
			}
			set := map[string]any{}
			for k, v := range m {
				ks, ok := k.(string)
				if !ok || !slices.Contains(ConfigSetKeys, ks) {
					return nil, badRequest("\"%v\" cannot be changed here", k)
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
