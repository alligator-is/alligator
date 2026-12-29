package alligator

// maxDays of a root with a scope (SPEC 8.12, PLANUNG MD1): its tokens count only if they end within so
// many days. Same in TS (rulesFor in authorizer-partner.ts) and Rust (authorizer_partner.rs).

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

// inDays: does a token end within so many days, by what its root has signed (tokenExpiry)? A block the
// holder has added does not count: with it a token for a year would be one for a few days that begins anew
// each day. The node looks at this end itself: a token may name a time of its own, and with that its check
// always holds (PLANUNG DK35).
func (t *storedToken) inDays(days int, now time.Time) bool {
	return t.rootEnds && now.Unix() < t.rootEnd && t.rootEnd <= now.Unix()+int64(days)*86_400+int64(MaxDaysGrace/time.Second)
}

// runGroups is run for the question whether a token of peer holds here by this entry, whatever it is for;
// facts are those of groupFacts.
func (az *Authorizer) runGroups(t *storedToken, root *azRoot, facts *biscuit.ParsedBlock, full bool) string {
	if facts == nil {
		return "deny"
	}
	return az.run(t, underMandate(*facts, root), groupPolicy, 0, full)
}

// groupFacts are parsed once for all tokens of peer; nil if that fails.
func (az *Authorizer) groupFacts(peer []byte, now time.Time) *biscuit.ParsedBlock {
	facts, err := parseFacts(fmt.Sprintf("peer(hex:%x);\nnode(hex:%x);\ntime(%s);", peer, az.node, now.UTC().Truncate(time.Second).Format(time.RFC3339)))
	if err != nil {
		return nil
	}
	return &facts
}
