package main

import (
	"syscall"
	"time"
	"unsafe"
)

var (
	counter   = syscall.NewLazyDLL("kernel32.dll").NewProc("QueryPerformanceCounter")
	frequency = func() (f int64) {
		syscall.NewLazyDLL("kernel32.dll").NewProc("QueryPerformanceFrequency").Call(uintptr(unsafe.Pointer(&f)))
		return f
	}()
)

// clock is a time that only grows; time.Now goes in steps of about half a millisecond under
// Windows, too coarse for one call.
func clock() time.Duration {
	var c int64
	counter.Call(uintptr(unsafe.Pointer(&c)))
	return time.Duration(float64(c) / float64(frequency) * 1e9)
}
