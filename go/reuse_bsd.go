//go:build darwin || freebsd || netbsd || openbsd || dragonfly || (linux && (mips || mipsle || mips64 || mips64le || sparc64))

package alligator

const soReusePortValue = 0x200
