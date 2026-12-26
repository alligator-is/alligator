package main

// Whitespace and case of texts that somebody has copied (SPEC 2, PLANUNG IW8), the same cases for tickets
// and invitations.

import "strings"

const textComment = "Around a text only space, tab, CR and LF are ignored, and only A to Z count as upper case (PLANUNG IW8): no other whitespace, and no other letter that Unicode maps to one of a to z."

// textAliases are other forms of the text a that MUST be accepted.
func textAliases(a string) []tkAlias {
	return []tkAlias{
		{"space, tab, CR and LF on both sides", " \t\r\n" + a + " \t\r\n", a},
		{"upper case, space, tab, CR and LF on both sides", "\n\r\t " + strings.ToUpper(a) + "\n\r\t ", a},
	}
}

// textInvalid are forms of the text a that MUST be rejected.
func textInvalid(a string) []tkInvalid {
	if !strings.Contains(a, "k") {
		panic("text without a k")
	}
	return []tkInvalid{
		{"no-break space U+00A0 on both sides", "\u00a0" + a + "\u00a0"},
		{"Kelvin sign U+212A instead of a k", strings.Replace(a, "k", "\u212a", 1)},
	}
}
