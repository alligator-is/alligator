package alligator

// maxDays of a root with a scope (SPEC 8.12, PLANUNG MD1): its tokens count only if they end within so
// many days. Same in TS (runWithin in authorizer.ts) and Rust (max_days.rs).

import (
	"fmt"
	"time"

	"github.com/eclipse-biscuit/biscuit-go/v2"
)

// MaxDaysGrace: this much longer than MaxDays a token may hold: the clocks of the issuer and the node
// differ.
const MaxDaysGrace = 5 * time.Minute

// MaxScopeDays: most days in maxDays of a scope.
const MaxScopeDays = 365

// runWithin is run at now, and for a token of a root with MaxDays once more for the time after these
// days: a token that still holds then is valid for too long and counts for nothing. Asking about a later
// time instead of reading the expiry: any form of it counts, also in an added block.
func (az *Authorizer) runWithin(t *storedToken, facts func(time.Time) (biscuit.ParsedBlock, error), local biscuit.ParsedAuthorizer, now time.Time, full bool) string {
	at := func(now time.Time) string {
		f, err := facts(now)
		if err != nil {
			return "deny"
		}
		return az.run(t, f, local, 0, full)
	}
	o := at(now)
	if o != "allow" || t.root.scope == nil || t.root.scope.MaxDays == 0 {
		return o
	}
	switch later := at(now.Add(time.Duration(t.root.scope.MaxDays)*24*time.Hour + MaxDaysGrace)); later {
	case "allow":
		return "deny"
	case "deny":
		return "allow"
	default:
		return later
	}
}

// groupFacts are the facts for the question whether a token of peer holds here, whatever it is for; those
// for now are parsed once, for all its tokens.
func (az *Authorizer) groupFacts(peer []byte, now time.Time) func(time.Time) (biscuit.ParsedBlock, error) {
	parse := func(at time.Time) (biscuit.ParsedBlock, error) {
		return parseFacts(fmt.Sprintf("peer(hex:%x);\nnode(hex:%x);\ntime(%s);", peer, az.node, at.UTC().Truncate(time.Second).Format(time.RFC3339)))
	}
	facts, err := parse(now)
	return func(at time.Time) (biscuit.ParsedBlock, error) {
		if at.Equal(now) {
			return facts, err
		}
		return parse(at)
	}
}
