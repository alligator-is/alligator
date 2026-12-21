//go:build !windows && !linux

package alligator

// Elsewhere CPU and RAM are not measured and are left out of load (PLANUNG L11, L12).

func systemCPUTimes() (idle, total uint64, ok bool) { return 0, 0, false }

func systemFreeRAM() (uint64, bool) { return 0, false }
