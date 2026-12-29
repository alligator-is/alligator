//go:build linux

package alligator

// A connection over TCP whose other side is gone ends with a reset (PLANUNG CI32). With an ordinary
// close the system goes on for minutes: it repeats what was never acknowledged, and a new Linux (seen
// with 7.3, not with 6.6) keeps the FIN back until then. The router of the other side sees no end and
// holds the port for the old address for 5 more minutes; hole punching from this port fails that long.
//
// Same in Rust (reset.rs). TS never dials from its listening port and cannot ask the system.

import (
	"net"

	"golang.org/x/sys/unix"
)

// resetAfterRetries: that many repetitions in a row without an answer. The system waits longer before
// each one and measures the way for it, so a slow other side gets there later than a fast one.
const resetAfterRetries = 3

// resetIfGone lets the coming Close end the connection with a reset if the other side acknowledges
// nothing any more. One that is only slow still gets everything, as after any other Close.
func resetIfGone(c net.Conn) {
	t, ok := c.(*net.TCPConn)
	if !ok {
		return
	}
	raw, err := t.SyscallConn()
	if err != nil {
		return
	}
	gone := false
	raw.Control(func(fd uintptr) {
		info, err := unix.GetsockoptTCPInfo(int(fd), unix.IPPROTO_TCP, unix.TCP_INFO)
		gone = err == nil && info.Retransmits >= resetAfterRetries
	})
	if gone {
		t.SetLinger(0)
	}
}
