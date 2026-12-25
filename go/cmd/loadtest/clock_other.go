//go:build !windows

package main

import "time"

var started = time.Now()

// clock is a time that only grows.
func clock() time.Duration { return time.Since(started) }
