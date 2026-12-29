package alligator

// The end of a token, read from its checks (SPEC 8.10, PLANUNG RE2). Same in TS (tokenEndOf in biscuit.ts)
// and Rust (token_end.rs).

import (
	"encoding/hex"
	"math"
	"time"
)

// timeSymbol: the symbol "time" among Biscuit's fixed ones.
const timeSymbol = 5

// maxTokenEnd is the largest second TokenEndOf gives, 2^53 - 1 as everywhere.
const maxTokenEnd = 1<<53 - 1

// TokenEndOf is the second (since 1970) from which on a token certainly holds no more: the earliest of its
// checks `check if time($t), $t < …` (or `<=`), in any block, also with more conditions. A check with
// several alternatives (`or`) does not count, nor does any other form; false without one. Directly from
// the protobuf. Expects a prechecked token.
func TokenEndOf(token []byte) (int64, bool) {
	return endIn(token, false)
}

// tokenExpiry is the expiry from the authority block (check if time($t), $t < …): the end that also holds
// for a copy without the other blocks.
func tokenExpiry(token []byte) (time.Time, bool) {
	end, ok := endIn(token, true)
	if !ok {
		return time.Time{}, false
	}
	return time.Unix(end, 0).UTC(), true
}

func endIn(token []byte, authorityOnly bool) (int64, bool) {
	end := uint64(math.MaxUint64)
	top, _ := protoFields(token)
	for _, signed := range top {
		if signed.no != 2 && (signed.no != 3 || authorityOnly) {
			continue
		}
		fields, _ := protoFields(signed.bytes)
		block, _ := protoFields(firstBytes(fields, 1))
		for _, f := range block {
			if f.no != 6 {
				continue
			}
			if queries, _ := protoFields(f.bytes); len(queries) == 1 {
				end = min(end, queryEnd(queries[0].bytes))
			}
		}
	}
	if end == math.MaxUint64 {
		return 0, false
	}
	return int64(end), true
}

func queryEnd(query []byte) uint64 {
	end := uint64(math.MaxUint64)
	rule, _ := protoFields(query)
	times := map[uint64]bool{}
	for _, f := range rule {
		if f.no != 2 {
			continue
		}
		name, terms := uint64(math.MaxUint64), [][]byte{}
		pred, _ := protoFields(f.bytes)
		for _, x := range pred {
			if x.no == 1 {
				name = x.varint
			} else if x.no == 2 {
				terms = append(terms, x.bytes)
			}
		}
		if name != timeSymbol || len(terms) != 1 {
			continue
		}
		if v := onlyField(terms[0]); v.no == 1 {
			times[v.varint] = true
		}
	}
	for _, f := range rule {
		if f.no != 3 {
			continue
		}
		ops, _ := protoFields(f.bytes)
		if len(ops) != 3 {
			continue
		}
		a, b, c := onlyField(ops[0].bytes), onlyField(ops[1].bytes), onlyField(ops[2].bytes)
		if a.no != 1 || b.no != 1 || c.no != 3 {
			continue
		}
		left, right, op := onlyField(a.bytes), onlyField(b.bytes), onlyField(c.bytes).varint
		if left.no != 1 || !times[left.varint] || right.no != 4 || (op != 0 && op != 2) {
			continue
		}
		at := min(right.varint, maxTokenEnd)
		if op == 2 {
			at = min(at+1, maxTokenEnd)
		}
		end = min(end, at)
	}
	return end
}

// onlyField is the one field of a message that has just one.
func onlyField(b []byte) protoField {
	if fields, _ := protoFields(b); len(fields) > 0 {
		return fields[0]
	}
	return protoField{}
}

// tokenAdmits: does a token of the peer admit it (8.10, PLANUNG RE2)? One that has ended does not, nor one
// of a partner without a mandate that counts (8.13), nor one that holds for longer than its root may give
// (8.12).
func tokenAdmits(az *Authorizer, peer []byte, now time.Time) bool {
	az.mu.Lock()
	defer az.mu.Unlock()
	for _, t := range az.peers[hex.EncodeToString(peer)] {
		if t.ends && t.end <= now.Unix() {
			continue
		}
		if len(az.rulesFor(t, now)) > 0 {
			return true
		}
	}
	return false
}

// cacheUntil: until when an answer from these tokens may be kept, not beyond the next one that ends, or
// the next mandate (8.5, PLANUNG RE3, DK22).
func (az *Authorizer) cacheUntil(list []*storedToken, now time.Time) time.Time {
	until := now.Add(DecisionCache)
	ends := func(s int64) {
		if end := time.Unix(s, 0); end.After(now) && end.Before(until) {
			until = end
		}
	}
	for _, t := range list {
		if t.ends {
			ends(t.end)
		}
	}
	if len(list) > 0 {
		for _, h := range az.mandates {
			ends(int64(h.Until))
		}
	}
	return until
}
