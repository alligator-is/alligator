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
	// RootsInfo and RootsScope: scopes of roots (PLANUNG BR10).
	RootsInfo, RootsScope uint64
}

// AdminWriteIDs are the IDs when the caller chooses no others (as in TS and Rust).
var AdminWriteIDs = AdminWriteMethodIDs{43, 44, 45, 46, 47, 48, 49, 50, 51, 52, 53, 54, 83, 84}

// ConfigSetKeys: keys that admin.config.set may change.
var ConfigSetKeys = []string{"mode", "listen", "limits", "metadata", "adminRemote", "trustGroupsFrom", "invite", "log"}

// ConfigLocalKeys: of these, the keys that only a call over the local transport may change (11.1,
// PLANUNG LF3).
var ConfigLocalKeys = []string{"log"}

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
		if x.Scope == nil {
			roots[i] = x.ID
		} else {
			roots[i] = map[string]any{"id": x.ID, "scope": scopeValue(*x.Scope)}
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
	peers := map[string]any{}
	for name, x := range c.Peers {
		peers[name] = x
	}
	forward := map[string]any{}
	for name, x := range c.Forward {
		forward[name] = x
	}
	pkarr := make([]any, len(c.Pkarr))
	for i, x := range c.Pkarr {
		pkarr[i] = x
	}
	var trust any
	if c.TrustGroupsFrom != nil {
		t := make([]any, len(c.TrustGroupsFrom))
		for i, x := range c.TrustGroupsFrom {
			t[i] = x
		}
		trust = t
	}
	use := make([]any, len(c.Relay.Use))
	for i, x := range c.Relay.Use {
		use[i] = x
	}
	nat := map[string]any{"observe": c.Nat.Observe, "dialback": c.Nat.Dialback, "punch": c.Nat.Punch}
	return map[string]any{"profile": c.Profile, "mode": c.Mode, "listen": listen, "announce": announce, "roots": roots, "access": access, "limits": limits, "metadata": uint64(c.Metadata), "local": c.Local, "adminRemote": c.AdminRemote, "trustGroupsFrom": trust, "mdns": map[string]any{"answer": c.MDNS.Answer, "ask": c.MDNS.Ask}, "connect": connectValue(c.Connect), "peers": peers, "pkarr": pkarr, "dht": dhtValue(c.DHT), "mainline": mainlineValue(c.Mainline), "log": logValue(c.Log), "load": c.Load, "nat": nat, "portMapping": c.PortMapping, "relay": map[string]any{"serve": c.Relay.Serve, "guests": c.Relay.Guests, "use": use}, "forward": forward, "hw": hwOrNil(c.Hw), "invite": inviteValue(c.Invite), "ws": wsValue(c.WS), "proxy": c.Proxy}
}

func mainlineValue(c MainlineConfig) map[string]any {
	list := make([]any, len(c.Bootstrap))
	for i, x := range c.Bootstrap {
		list[i] = x
	}
	var port any
	if c.Port != nil {
		port = uint64(*c.Port)
	}
	return map[string]any{"on": c.On, "bootstrap": list, "port": port}
}

// connectValue: false when off (VM19), otherwise the object with the kept peers.
func connectValue(c ConnectConfig) any {
	if c.Off {
		return false
	}
	keep := make([]any, len(c.Keep))
	for i, x := range c.Keep {
		keep[i] = x
	}
	return map[string]any{"pkarr": c.Pkarr, "lookup": c.Lookup, "punch": c.Punch, "quic": c.QUIC, "keep": keep}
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
	case float64:
		return nil, badRequest("floats are not allowed")
	default:
		return x, nil
	}
}

// scopeValue: a scope as CBOR value (PLANUNG BR10).
func scopeValue(s RootScope) map[string]any {
	list := func(l []string) []any {
		out := make([]any, len(l))
		for i, x := range l {
			out[i] = x
		}
		return out
	}
	return map[string]any{"prefixes": list(s.Prefixes), "groups": list(s.Groups)}
}

// scopeArg reads a scope from the admin API (PLANUNG BR10), checked like in node.json; nil =
// unrestricted.
func scopeArg(v any) (*RootScope, error) {
	if v == nil {
		return nil, nil
	}
	j, err := jsonOf(v)
	if err != nil {
		return nil, err
	}
	var msgs []string
	scope, ok := CheckRootScope(j, "scope", func(path, _, msg string) { msgs = append(msgs, path+": "+msg) })
	if !ok {
		sort.Strings(msgs)
		return nil, badRequest("%s", strings.Join(msgs, "; "))
	}
	return scope, nil
}

// rawRootID: a root entry of raw node.json as text, also inside an object.
func rawRootID(e any) string {
	if m, ok := e.(map[string]any); ok {
		e = m["id"]
	}
	s, _ := e.(string)
	return strings.ToLower(s)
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

// addNodeRoot trusts a root at run time and in node.json (admin.roots.add, own devices
// EL23): authorizer, roots/<id>.pq, revocations. A scope (PLANUNG BR1, ZB1) only for a new
// root; a known root stays as it is (BR10). false if the ID does not match the profile.
func addNodeRoot(n *NodeSetup, id, pqKey []byte, scope *RootScope) (bool, error) {
	cfg, err := readConfig(n.Path)
	if err != nil {
		return false, err
	}
	text := RootIDText(id)
	known := slices.Contains(RootIDs(cfg.Roots), text)
	if !AddRoot(n.Authorizer, id, pqKey) {
		return false, nil
	}
	if !known {
		if _, err := UpdateNodeJSON(n.Path, func(raw map[string]any) error {
			roots, _ := raw["roots"].([]any)
			if scope == nil {
				roots = append(roots, text)
			} else {
				roots = append(roots, map[string]any{"id": text, "scope": scopeValue(*scope)})
			}
			raw["roots"] = roots
			return nil
		}); err != nil {
			return false, err
		}
		if scope != nil {
			SetRootScope(n.Authorizer, id, scope)
		}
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
		raw["roots"] = slices.DeleteFunc(roots, func(r any) bool { return rawRootID(r) == text })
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

// AdminWriteMethods are the writing methods of the admin API for a node from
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
				id, _ := ParseRootIDText(t.ID)
				out = append(out, id)
			}
			return out, nil
		}),
		call("admin.roots.info", ids.RootsInfo, 0, "[]", func([]any) (any, error) {
			cfg, err := readConfig(n.Path)
			if err != nil {
				return nil, err
			}
			roots := slices.Clone(cfg.Roots)
			slices.SortFunc(roots, func(a, b RootEntry) int { return strings.Compare(a.ID, b.ID) })
			out := []any{}
			for _, r := range roots {
				id, _ := ParseRootIDText(r.ID)
				info := map[string]any{"id": id}
				if r.Scope != nil {
					info["scope"] = scopeValue(*r.Scope)
				}
				out = append(out, info)
			}
			return out, nil
		}),
		call("admin.roots.scope", ids.RootsScope, 2, "[root-id, scope / null]", func(a []any) (any, error) {
			id, err := rootArg(a[0])
			if err != nil {
				return nil, err
			}
			scope, err := scopeArg(a[1])
			if err != nil {
				return nil, err
			}
			cfg, err := readConfig(n.Path)
			if err != nil {
				return nil, err
			}
			text := RootIDText(id)
			if !slices.Contains(RootIDs(cfg.Roots), text) {
				return nil, NewCallError(CodeNotFound, "root not in node.json")
			}
			if _, err := UpdateNodeJSON(n.Path, func(raw map[string]any) error {
				roots, _ := raw["roots"].([]any)
				for i, r := range roots {
					if rawRootID(r) == text {
						if scope == nil {
							roots[i] = text
						} else {
							roots[i] = map[string]any{"id": text, "scope": scopeValue(*scope)}
						}
					}
				}
				raw["roots"] = roots
				return nil
			}); err != nil {
				return nil, err
			}
			SetRootScope(az, id, scope)
			return nil, nil
		}),
		call("admin.roots.add", ids.RootsAdd, -1, "[root-id, ? root-pq-key, ? scope]", func(a []any) (any, error) {
			if len(a) < 1 || len(a) > 3 {
				return nil, badRequest("[root-id, ? root-pq-key, ? scope]")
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
			var scope *RootScope
			if len(a) == 3 {
				if scope, err = scopeArg(a[2]); err != nil {
					return nil, err
				}
			}
			// PLANUNG BR10: a scope only for a new root; an existing one stays as it is.
			ok, err := addNodeRoot(n, id, pqKey, scope)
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
				// Present at once on the open connections, not only on the next one (PLANUNG 4e.6),
				// where it belongs to the own tokens for that peer (HeldFor, PLANUNG EL26), and not to
				// strangers (GZ14).
				if n.Conns != nil {
					for _, c := range n.Conns() {
						if !slices.ContainsFunc(heldFor(n, c.Peer), func(x TokenBundle) bool { return bytes.Equal(TokenRef(x.Token), ref) }) {
							continue
						}
						go func() {
							if !showsTokens(c) {
								return
							}
							ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
							defer cancel()
							_ = PresentTokens(ctx, c, []TokenBundle{b})
						}()
					}
				}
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
		guardLocalKeys(call("admin.config.set", ids.ConfigSet, 1, "[{* tstr => any}]", func(a []any) (any, error) {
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
			cfg, err := UpdateNodeJSON(n.Path, func(raw map[string]any) error {
				for k, v := range set {
					// limits, invite and log: the given keys change, the others stay (invite since BA8)
					if lm, ok := v.(map[string]any); ok && (k == "limits" || k == "invite" || k == "log") {
						old, _ := raw[k].(map[string]any)
						merged := map[string]any{}
						for x, y := range old {
							merged[x] = y
						}
						for x, y := range lm {
							merged[x] = y
						}
						raw[k] = merged
					} else {
						raw[k] = v
					}
				}
				return nil
			})
			// trustGroupsFrom takes effect at once (PLANUNG GZ6), the other keys after a restart.
			if _, ok := set["trustGroupsFrom"]; ok && err == nil && n.RPC.Access != nil {
				SetTrustGroupsFrom(n.RPC.Access, rootIDsOf(cfg.TrustGroupsFrom))
			}
			return nil, err
		})),
	}
}

// guardLocalKeys: admin.config.set changes ConfigLocalKeys only for a call over the local
// transport, which has no access check: whoever takes over a node from far away must not delete
// the traces (LF3). A refused call changes nothing at all.
func guardLocalKeys(m ServiceMethod) ServiceMethod {
	next := m.Handler
	m.Handler = func(ctx context.Context, r Request) (any, error) {
		if len(r.Args) == 1 && r.Conn != nil && r.Conn.cfg.Access != nil {
			set, _ := r.Args[0].(map[any]any)
			for _, k := range ConfigLocalKeys {
				if _, ok := set[k]; ok {
					auditConn(r.Conn, "forbidden", "admin.config.set")
					return nil, NewCallError(CodeForbidden, "\""+k+"\" can only be changed at the node itself")
				}
			}
		}
		return next(ctx, r)
	}
	return m
}
