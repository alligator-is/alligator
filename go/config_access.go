package alligator

// access.datalog (SPEC 8.4, 8.9): local group rights. Part of config.go.

import (
	"fmt"
	"strings"
)

// AccessFact is a local group right (SPEC 8.4): group_right or group_prefix.
type AccessFact struct {
	Kind, Group, Value string
}

// MaxAccessFacts is the maximum number of facts in access.datalog.
const MaxAccessFacts = 10_000

// AccessError names the line of the first error in access.datalog.
type AccessError struct {
	Line int
	Msg  string
}

// Error returns "access.datalog, line N: <reason>".
func (e *AccessError) Error() string {
	return fmt.Sprintf("access.datalog, line %d: %s", e.Line, e.Msg)
}

// ParseAccess reads access.datalog: only group_right("g", "m"); and group_prefix("g", "p");
// with names according to SPEC 8.3 as well as comments // ….
func ParseAccess(text string) ([]AccessFact, error) {
	facts := []AccessFact{}
	i, line := 0, 1
	fail := func(msg string) error { return &AccessError{line, msg} }
	skip := func() {
		for i < len(text) {
			switch c := text[i]; {
			case c == '\n':
				line++
				i++
			case c == ' ' || c == '\t' || c == '\r':
				i++
			case c == '/' && i+1 < len(text) && text[i+1] == '/':
				for i < len(text) && text[i] != '\n' {
					i++
				}
			default:
				return
			}
		}
	}
	expect := func(ch byte) error {
		skip()
		if i >= len(text) || text[i] != ch {
			return fail(fmt.Sprintf("\"%c\" expected", ch))
		}
		i++
		return nil
	}
	str := func() (string, error) {
		skip()
		if i >= len(text) || text[i] != '"' {
			return "", fail("string expected")
		}
		end := strings.IndexByte(text[i+1:], '"')
		nl := strings.IndexByte(text[i+1:], '\n')
		if end < 0 || (nl >= 0 && nl < end) {
			return "", fail("string not terminated")
		}
		s := text[i+1 : i+1+end]
		if !namePattern.MatchString(s) {
			return "", fail(fmt.Sprintf("name not allowed: %q (only A–Z, a–z, 0–9 and _ . : / -, at most 128 bytes)", s))
		}
		i += end + 2
		return s, nil
	}
	for {
		skip()
		if i >= len(text) {
			return facts, nil
		}
		j := i
		for j < len(text) && j-i < 32 && (text[j] == '_' || (text[j] >= 'a' && text[j] <= 'z')) {
			j++
		}
		if j == i {
			return nil, fail("fact expected (group_right or group_prefix)")
		}
		kind := text[i:j]
		i = j
		if kind != "group_right" && kind != "group_prefix" {
			return nil, fail(fmt.Sprintf("unknown fact \"%s\"; allowed are group_right and group_prefix", kind))
		}
		if err := expect('('); err != nil {
			return nil, err
		}
		group, err := str()
		if err != nil {
			return nil, err
		}
		if group == "" {
			return nil, fail("group name is empty")
		}
		if err := expect(','); err != nil {
			return nil, err
		}
		value, err := str()
		if err != nil {
			return nil, err
		}
		if value == "" && kind == "group_right" {
			return nil, fail("method name is empty")
		}
		if err := expect(')'); err != nil {
			return nil, err
		}
		if err := expect(';'); err != nil {
			return nil, err
		}
		if len(facts) >= MaxAccessFacts {
			return nil, fail(fmt.Sprintf("more than %d facts", MaxAccessFacts))
		}
		facts = append(facts, AccessFact{kind, group, value})
	}
}

// AccessCode is the canonical Datalog text for the authorizer: one fact per line.
func AccessCode(facts []AccessFact) string {
	lines := make([]string, len(facts))
	for i, f := range facts {
		lines[i] = fmt.Sprintf("%s(%q, %q);", f.Kind, f.Group, f.Value)
	}
	return strings.Join(lines, "\n")
}
