package alligator

// Tokens that are bound to a mandate (SPEC 8.13, PLANUNG DK33): one counts only under a mandate of the issuers
// it names, so not at the nodes of the partner that has signed it. Same in TS (tokenMandateFrom in biscuit.ts,
// countsUnder in authorizer-partner.ts) and Rust.

import (
	"bytes"
	"slices"

	"github.com/eclipse-biscuit/biscuit-go/v2"
)

// tokenMandateFrom are the issuers a token is bound to: the root IDs from the check
// `check if mandate(hex:…)` of the authority block, also with several alternatives (`or`). It counts only
// under a mandate of one of them; with several such checks each has to name it. nil: no check of this form.
// Directly from the protobuf: so a node knows it before it asks the library, also when it admits a peer.
// Expects a prechecked token.
func tokenMandateFrom(token []byte) [][]byte {
	top, _ := protoFields(token)
	signed, _ := protoFields(firstBytes(top, 2))
	block, _ := protoFields(firstBytes(signed, 1))
	symbols := slices.DeleteFunc(slices.Clone(block), func(f protoField) bool { return f.no != 1 })
	idx := slices.IndexFunc(symbols, func(f protoField) bool { return string(f.bytes) == "mandate" })
	if idx < 0 {
		return nil
	}
	var out [][]byte
	for _, f := range block {
		if f.no != 6 {
			continue
		}
		named, ok := mandatesIn(f.bytes, uint64(symbolOffset+idx))
		switch {
		case !ok:
		case out == nil:
			out = named
		default:
			out = slices.DeleteFunc(out, func(id []byte) bool { return !hasID(named, id) })
		}
	}
	return out
}

// mandatesIn are the IDs of a check whose alternatives are all only mandate(hex:…).
func mandatesIn(check []byte, symbol uint64) ([][]byte, bool) {
	queries, _ := protoFields(check)
	out := make([][]byte, len(queries))
	for i, q := range queries {
		id, ok := mandateIn(q.bytes, symbol)
		if !ok {
			return nil, false
		}
		out[i] = id
	}
	return out, true
}

func mandateIn(query []byte, symbol uint64) ([]byte, bool) {
	var body [][]byte
	rule, _ := protoFields(query)
	for _, f := range rule {
		switch f.no {
		case 2:
			body = append(body, f.bytes)
		case 3:
			return nil, false
		}
	}
	if len(body) != 1 {
		return nil, false
	}
	var name uint64
	var terms [][]byte
	pred, _ := protoFields(body[0])
	for _, x := range pred {
		if x.no == 1 {
			name = x.varint
		} else if x.no == 2 {
			terms = append(terms, x.bytes)
		}
	}
	if name != symbol || len(terms) != 1 {
		return nil, false
	}
	v := onlyField(terms[0])
	return bytes.Clone(v.bytes), v.no == 5
}

// countsUnder: does a token count under this entry? One that is bound to mandates only under those of the
// issuers it names.
func (t *storedToken) countsUnder(r *azRoot) bool {
	return t.mandateFrom == nil || r.issuer != nil && hasID(t.mandateFrom, r.issuer)
}

// underMandate adds the fact mandate(hex:…), under whose mandate a token is asked; nothing for a token of a
// root in roots. The facts themselves stay as they are.
func underMandate(facts biscuit.ParsedBlock, r *azRoot) biscuit.ParsedBlock {
	if r.issuer != nil {
		facts.Facts = append(slices.Clip(facts.Facts), biscuit.Fact{Predicate: biscuit.Predicate{Name: "mandate", IDs: []biscuit.Term{biscuit.Bytes(r.issuer)}}})
	}
	return facts
}
