//go:build windows

package alligator

// Local transport on Windows (SPEC 11.1, PLANUNG 3b.3): named pipe with overlapped
// I/O via golang.org/x/sys/windows. The pipe only admits the user of the node
// (access list with its SID), no clients over the network
// (PIPE_REJECT_REMOTE_CLIENTS), and the first instance fails if another process
// already occupies the name (FILE_FLAG_FIRST_PIPE_INSTANCE).

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net"
	"os"
	"sync"
	"time"
	"unsafe"

	"golang.org/x/sys/windows"
)

// LocalPath is the default address of the local transport: on Windows
// \\.\pipe\alligator-<peer-id>, otherwise node.sock in the directory of node.json.
func LocalPath(peer PeerID, dir string) string {
	return LocalPipePrefix + PeerIDText(peer)
}

// ConfigLocalPath is the address according to `local` in node.json (11.4): nil = default address,
// false = disabled (""), otherwise the path; on Windows it must be a named pipe.
func ConfigLocalPath(local any, peer PeerID, dir string) (string, error) {
	switch v := local.(type) {
	case string:
		if !isPipePath(v) {
			return "", fmt.Errorf(`local: on Windows a named pipe (\\.\pipe\…), not %s`, v)
		}
		return v, nil
	case bool:
		return "", nil
	}
	return LocalPath(peer, dir), nil
}

var errNoPipe = errors.New(`local: on Windows only a named pipe of this machine (\\.\pipe\…)`)

type pipeAddr string

func (a pipeAddr) Network() string { return "pipe" }
func (a pipeAddr) String() string  { return string(a) }

type pipeConn struct {
	h          windows.Handle
	addr       pipeAddr
	mu         sync.Mutex
	closed     bool
	rdl, wdl   time.Time
	closeOnce  sync.Once
	serverSide bool
}

// pipeIO runs ReadFile/WriteFile or ConnectNamedPipe and waits until the deadline.
func pipeIO(h windows.Handle, deadline time.Time, op func(ov *windows.Overlapped, n *uint32) error) (int, error) {
	ev, err := windows.CreateEvent(nil, 1, 0, nil)
	if err != nil {
		return 0, err
	}
	defer windows.CloseHandle(ev)
	ov := windows.Overlapped{HEvent: ev}
	var n uint32
	err = op(&ov, &n)
	if err == windows.ERROR_IO_PENDING {
		wait := uint32(windows.INFINITE)
		if !deadline.IsZero() {
			d := time.Until(deadline)
			if d < 0 {
				d = 0
			}
			wait = uint32(d / time.Millisecond)
		}
		if r, _ := windows.WaitForSingleObject(ev, wait); r == uint32(windows.WAIT_TIMEOUT) {
			windows.CancelIoEx(h, &ov)
			windows.GetOverlappedResult(h, &ov, &n, true)
			return int(n), os.ErrDeadlineExceeded
		}
		err = windows.GetOverlappedResult(h, &ov, &n, true)
	}
	return int(n), err
}

func (c *pipeConn) state() (bool, time.Time, time.Time) {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.closed, c.rdl, c.wdl
}

func (c *pipeConn) Read(b []byte) (int, error) {
	closed, rdl, _ := c.state()
	if closed {
		return 0, net.ErrClosed
	}
	if len(b) == 0 {
		return 0, nil
	}
	n, err := pipeIO(c.h, rdl, func(ov *windows.Overlapped, n *uint32) error { return windows.ReadFile(c.h, b, n, ov) })
	return n, c.ioErr(err, n == 0)
}

func (c *pipeConn) Write(b []byte) (int, error) {
	total := 0
	for total < len(b) {
		closed, _, wdl := c.state()
		if closed {
			return total, net.ErrClosed
		}
		n, err := pipeIO(c.h, wdl, func(ov *windows.Overlapped, n *uint32) error { return windows.WriteFile(c.h, b[total:], n, ov) })
		total += n
		if err != nil {
			return total, c.ioErr(err, false)
		}
	}
	return total, nil
}

// ioErr translates errors of the pipe into those of net.Conn: end of the other side = io.EOF.
func (c *pipeConn) ioErr(err error, empty bool) error {
	switch {
	case err == nil && empty:
		return io.EOF
	case err == nil:
		return nil
	case errors.Is(err, os.ErrDeadlineExceeded):
		return err
	case err == windows.ERROR_BROKEN_PIPE, err == windows.ERROR_PIPE_NOT_CONNECTED, err == windows.ERROR_NO_DATA:
		return io.EOF
	case err == windows.ERROR_OPERATION_ABORTED:
		if closed, _, _ := c.state(); closed {
			return net.ErrClosed
		}
		return err
	default:
		return err
	}
}

func (c *pipeConn) Close() error {
	c.closeOnce.Do(func() {
		c.mu.Lock()
		c.closed = true
		c.mu.Unlock()
		windows.CancelIoEx(c.h, nil)
		if c.serverSide {
			windows.FlushFileBuffers(c.h)
			windows.DisconnectNamedPipe(c.h)
		}
		windows.CloseHandle(c.h)
	})
	return nil
}

func (c *pipeConn) LocalAddr() net.Addr  { return c.addr }
func (c *pipeConn) RemoteAddr() net.Addr { return c.addr }

func (c *pipeConn) SetDeadline(t time.Time) error {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.rdl, c.wdl = t, t
	return nil
}

func (c *pipeConn) SetReadDeadline(t time.Time) error {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.rdl = t
	return nil
}

func (c *pipeConn) SetWriteDeadline(t time.Time) error {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.wdl = t
	return nil
}

type pipeListener struct {
	name   string
	sa     *windows.SecurityAttributes
	mu     sync.Mutex
	next   windows.Handle
	closed bool
}

// pipeSecurity: only the user of this process may open the pipe.
func pipeSecurity() (*windows.SecurityAttributes, error) {
	u, err := windows.GetCurrentProcessToken().GetTokenUser()
	if err != nil {
		return nil, err
	}
	sd, err := windows.SecurityDescriptorFromString("D:P(A;;GA;;;" + u.User.Sid.String() + ")")
	if err != nil {
		return nil, err
	}
	sa := &windows.SecurityAttributes{SecurityDescriptor: sd}
	sa.Length = uint32(unsafe.Sizeof(*sa))
	return sa, nil
}

func createPipe(name string, sa *windows.SecurityAttributes, first bool) (windows.Handle, error) {
	p, err := windows.UTF16PtrFromString(name)
	if err != nil {
		return 0, err
	}
	flags := uint32(windows.PIPE_ACCESS_DUPLEX | windows.FILE_FLAG_OVERLAPPED)
	if first {
		flags |= windows.FILE_FLAG_FIRST_PIPE_INSTANCE
	}
	mode := uint32(windows.PIPE_TYPE_BYTE | windows.PIPE_READMODE_BYTE | windows.PIPE_WAIT | windows.PIPE_REJECT_REMOTE_CLIENTS)
	return windows.CreateNamedPipe(p, flags, mode, windows.PIPE_UNLIMITED_INSTANCES, 65536, 65536, 0, sa)
}

// ListenLocal listens on the local transport. If the name is already taken, it fails.
func ListenLocal(path string) (net.Listener, error) {
	sa, err := pipeSecurity()
	if err != nil {
		return nil, err
	}
	h, err := createPipe(path, sa, true)
	if err != nil {
		return nil, &net.OpError{Op: "listen", Net: "pipe", Addr: pipeAddr(path), Err: err}
	}
	return &pipeListener{name: path, sa: sa, next: h}, nil
}

// localTaken: another process already holds the first instance of the pipe.
func localTaken(err error) bool {
	return errors.Is(err, windows.ERROR_ACCESS_DENIED) || errors.Is(err, windows.ERROR_PIPE_BUSY)
}

func (l *pipeListener) Accept() (net.Conn, error) {
	l.mu.Lock()
	if l.closed {
		l.mu.Unlock()
		return nil, net.ErrClosed
	}
	h := l.next
	l.mu.Unlock()
	_, err := pipeIO(h, time.Time{}, func(ov *windows.Overlapped, _ *uint32) error { return windows.ConnectNamedPipe(h, ov) })
	if err == windows.ERROR_PIPE_CONNECTED {
		err = nil
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.closed {
		windows.CloseHandle(h)
		return nil, net.ErrClosed
	}
	if err != nil {
		return nil, err
	}
	next, err := createPipe(l.name, l.sa, false)
	if err != nil {
		windows.CloseHandle(h)
		return nil, err
	}
	l.next = next
	return &pipeConn{h: h, addr: pipeAddr(l.name), serverSide: true}, nil
}

func (l *pipeListener) Close() error {
	l.mu.Lock()
	defer l.mu.Unlock()
	if !l.closed {
		l.closed = true
		windows.CancelIoEx(l.next, nil)
	}
	return nil
}

func (l *pipeListener) Addr() net.Addr { return pipeAddr(l.name) }

// DialLocal connects to the local transport of a node.
func DialLocal(ctx context.Context, path string) (net.Conn, error) {
	if !isPipePath(path) {
		return nil, errNoPipe
	}
	p, err := windows.UTF16PtrFromString(path)
	if err != nil {
		return nil, err
	}
	for {
		// SECURITY_IDENTIFICATION: the server may identify the client, but not act in its
		// name.
		h, err := windows.CreateFile(p, windows.GENERIC_READ|windows.GENERIC_WRITE, 0, nil, windows.OPEN_EXISTING,
			windows.FILE_FLAG_OVERLAPPED|windows.SECURITY_SQOS_PRESENT|windows.SECURITY_IDENTIFICATION, 0)
		if err == nil {
			return &pipeConn{h: h, addr: pipeAddr(path)}, nil
		}
		if err != windows.ERROR_PIPE_BUSY {
			return nil, &net.OpError{Op: "dial", Net: "pipe", Addr: pipeAddr(path), Err: err}
		}
		select {
		case <-ctx.Done():
			return nil, ctx.Err()
		case <-time.After(10 * time.Millisecond):
		}
	}
}
