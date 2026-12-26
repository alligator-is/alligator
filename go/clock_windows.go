//go:build windows

package alligator

// A clock for short times (PLANUNG TK4): on Windows time.Now moves in steps of 0.5 ms to 15 ms, so
// an ordinary check of 0.1 ms would now and then look like a costly one (9.2).

import (
	"time"
	"unsafe"
)

var (
	procCounter   = kernel32.NewProc("QueryPerformanceCounter")
	procFrequency = kernel32.NewProc("QueryPerformanceFrequency")
)

// shortClock is the time since any one moment, to be compared only with itself; monotonic.
func shortClock() time.Duration {
	var n, perSecond int64
	procCounter.Call(uintptr(unsafe.Pointer(&n)))
	procFrequency.Call(uintptr(unsafe.Pointer(&perSecond)))
	return time.Duration(n/perSecond)*time.Second + time.Duration(n%perSecond)*time.Second/time.Duration(perSecond)
}
