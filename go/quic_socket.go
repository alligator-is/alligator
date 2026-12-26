package alligator

import (
	"errors"
	"net"
	"runtime"
	"slices"
	"syscall"
)

// quicSocket is the UDP socket of an endpoint. quic-go ends a connection as soon as a packet cannot be
// sent. While the network changes, there is no way to the other side for some seconds; such a packet is
// lost on the way like any other, and the connection goes on afterwards (PLANUNG QU4j).
type quicSocket struct{ *net.UDPConn }

// noWay are the errors of the system for that. The numbers of Windows are missing in syscall, which has
// others under the same names.
var noWay = func() []syscall.Errno {
	if runtime.GOOS == "windows" { // WSAEADDRNOTAVAIL, WSAENETDOWN, WSAENETUNREACH, WSAEHOSTUNREACH
		return []syscall.Errno{10049, 10050, 10051, 10065}
	}
	return []syscall.Errno{syscall.EADDRNOTAVAIL, syscall.ENETDOWN, syscall.ENETUNREACH, syscall.EHOSTUNREACH}
}()

func isNoWay(err error) bool {
	var e syscall.Errno
	return errors.As(err, &e) && slices.Contains(noWay, e)
}

func (s quicSocket) WriteMsgUDP(b, oob []byte, to *net.UDPAddr) (n, oobn int, err error) {
	if n, oobn, err = s.UDPConn.WriteMsgUDP(b, oob, to); isNoWay(err) {
		return len(b), len(oob), nil
	}
	return n, oobn, err
}

func (s quicSocket) WriteTo(b []byte, to net.Addr) (int, error) {
	n, err := s.UDPConn.WriteTo(b, to)
	if isNoWay(err) {
		return len(b), nil
	}
	return n, err
}
