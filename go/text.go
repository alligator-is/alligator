package alligator

import "strings"

// lowerText lowers A to Z and nothing else, so that every language reads the same (2, PLANUNG IW8).
func lowerText(s string) string {
	return strings.Map(func(r rune) rune {
		if r >= 'A' && r <= 'Z' {
			return r + 'a' - 'A'
		}
		return r
	}, s)
}

// trimText removes spaces, tabs, CR and LF around a text that somebody has copied, and nothing else.
func trimText(s string) string { return strings.Trim(s, " \t\r\n") }
