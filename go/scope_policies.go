package alligator

// Policies for the tokens of a root with a scope (SPEC 8.12, PLANUNG BR1 to BR9, ZB1, TK1): which rules
// apply to a method is decided here, before the token is evaluated. Same behaviour as
// scopePolicies and scopeRules in js/src/authorizer.ts and rust/src.

import (
	"fmt"
	"slices"
	"strings"

	"github.com/eclipse-biscuit/biscuit-go/v2"
	"github.com/eclipse-biscuit/biscuit-go/v2/parser"
)

// ScopePolicies returns the policies for tokens of a root with a scope (8.12, PLANUNG BR5, TK1): with
// direct the rules for right and right_prefix, and one rule for each of groups, the groups of the
// scope that give the method of this call. The policy names neither the method nor the rights of a
// group: facts of the authority block count like those of the authorizer, so a restricted root
// could write them into its own token. Which groups those are is decided in code before
// (ScopeRules).
func ScopePolicies(direct bool, groups []string) string {
	lines := []string{}
	if direct {
		lines = append(lines,
			"allow if peer($p), holder($p), method($m), right($m);",
			"allow if peer($p), holder($p), method($m), right_prefix($x), $m.starts_with($x);")
	}
	for _, g := range groups {
		lines = append(lines, fmt.Sprintf(`allow if peer($p), holder($p), group("%s");`, g))
	}
	lines = append(lines, "deny if true;")
	return strings.Join(lines, "\n")
}

// GroupRights are the rights of a group from access.datalog (8.4), looked up in code for roots with
// a scope (8.12).
type GroupRights struct {
	methods  map[string]bool
	prefixes []string
}

func groupRights(facts []AccessFact) map[string]GroupRights {
	out := map[string]GroupRights{}
	for _, f := range facts {
		r, ok := out[f.Group]
		if !ok {
			r.methods = map[string]bool{}
		}
		if f.Kind == "group_right" {
			r.methods[f.Value] = true
		} else {
			r.prefixes = append(r.prefixes, f.Value)
		}
		out[f.Group] = r
	}
	return out
}

// ScopeRules reports which rules of a restricted root apply to a method (PLANUNG ZB1, SPEC
// 8.12): direct rights only under a prefix of the scope (for admin.* only a prefix that itself
// begins with "admin."), group rights for every method except admin.* and only for the groups of
// the scope to which access.datalog gives the method, never the takeover methods.
func ScopeRules(scope RootScope, method string, rights map[string]GroupRights) (direct bool, groups []string) {
	if IsTakeoverMethod(method) {
		return false, nil
	}
	admin := strings.HasPrefix(method, "admin.")
	direct = slices.ContainsFunc(scope.Prefixes, func(p string) bool {
		return strings.HasPrefix(method, p) && (!admin || strings.HasPrefix(p, "admin."))
	})
	if admin {
		return direct, nil
	}
	for _, g := range scope.Groups {
		r := rights[g]
		if r.methods[method] || slices.ContainsFunc(r.prefixes, func(p string) bool { return strings.HasPrefix(method, p) }) {
			groups = append(groups, g)
		}
	}
	return direct, groups
}

// maxScoped: so many parsed policies are kept; above this they are forgotten and parsed again.
const maxScoped = 256

// scopedPolicies are the local facts with the policies of ScopePolicies. The parsed policies are kept
// by their text: parsing costs more than evaluating, and there are only as many as sets of groups that
// some method has. The caller holds az.mu.
func (az *Authorizer) scopedPolicies(direct bool, groups []string) (biscuit.ParsedAuthorizer, error) {
	text := ScopePolicies(direct, groups)
	p, ok := az.scoped[text]
	if !ok {
		a, err := guarded(func() (biscuit.ParsedAuthorizer, error) { return parser.FromStringAuthorizer(text) })
		if err != nil {
			return a, err
		}
		if len(az.scoped) >= maxScoped {
			clear(az.scoped)
		}
		p = a.Policies
		az.scoped[text] = p
	}
	return biscuit.ParsedAuthorizer{Block: az.local.Block, Policies: p}, nil
}
