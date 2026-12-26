//go:build !windows

package alligator

import "time"

var clockStart = time.Now()

// shortClock is the time since any one moment, to be compared only with itself; monotonic.
func shortClock() time.Duration { return time.Since(clockStart) }
