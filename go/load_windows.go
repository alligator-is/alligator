//go:build windows

package alligator

// Measuring on Windows (PLANUNG L12): GetSystemTimes and GlobalMemoryStatusEx.

import (
	"unsafe"

	"golang.org/x/sys/windows"
)

var (
	kernel32             = windows.NewLazySystemDLL("kernel32.dll")
	procGetSystemTimes   = kernel32.NewProc("GetSystemTimes")
	procGlobalMemoryStat = kernel32.NewProc("GlobalMemoryStatusEx")
)

func fileTime(f windows.Filetime) uint64 {
	return uint64(f.HighDateTime)<<32 | uint64(f.LowDateTime)
}

// systemCPUTimes: idle and total time of all cores (kernel time includes the idle time).
func systemCPUTimes() (idle, total uint64, ok bool) {
	var i, k, u windows.Filetime
	r, _, _ := procGetSystemTimes.Call(uintptr(unsafe.Pointer(&i)), uintptr(unsafe.Pointer(&k)), uintptr(unsafe.Pointer(&u)))
	if r == 0 {
		return 0, 0, false
	}
	return fileTime(i), fileTime(k) + fileTime(u), true
}

type memoryStatusEx struct {
	length, memoryLoad                                 uint32
	totalPhys, availPhys, totalPageFile, availPageFile uint64
	totalVirtual, availVirtual, availExtendedVirtual   uint64
}

// systemFreeRAM: available physical memory in bytes.
func systemFreeRAM() (uint64, bool) {
	s := memoryStatusEx{length: uint32(unsafe.Sizeof(memoryStatusEx{}))}
	r, _, _ := procGlobalMemoryStat.Call(uintptr(unsafe.Pointer(&s)))
	if r == 0 {
		return 0, false
	}
	return s.availPhys, true
}
