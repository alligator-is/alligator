//go:build windows

package wire

// Lokaler Transport unter Windows (SPEC 11.1, PLANUNG 3b.3): Named Pipe mit überlappender
// Ein-/Ausgabe über golang.org/x/sys/windows. Die Pipe lässt nur den Benutzer des Knotens
// zu (Zugriffsliste mit seiner SID), keine Clients über das Netz
// (PIPE_REJECT_REMOTE_CLIENTS), und die erste Instanz scheitert, wenn ein anderer Prozess
// den Namen schon belegt (FILE_FLAG_FIRST_PIPE_INSTANCE).

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net"
	"os"
	"strings"
	"sync"
	"time"
	"unsafe"

	"golang.org/x/sys/windows"
)

// LocalPath ist die Standardadresse des lokalen Transports: unter Windows
// \\.\pipe\alligator-wire-<peer-id>, sonst node.sock im Ordner von node.json.
func LocalPath(peer PeerID, dir string) string {
	return LocalPipePrefix + PeerIDText(peer)
}

// ConfigLocalPath ist die Adresse nach `local` in node.json (11.4): nil = Standardadresse,
// false = abgeschaltet (""), sonst der Pfad; unter Windows muss er eine Named Pipe sein.
func ConfigLocalPath(local any, peer PeerID, dir string) (string, error) {
	switch v := local.(type) {
	case string:
		if !strings.HasPrefix(strings.ToLower(v), `\\.\pipe\`) {
			return "", fmt.Errorf(`local: unter Windows eine Named Pipe (\\.\pipe\…), nicht %s`, v)
		}
		return v, nil
	case bool:
		return "", nil
	}
	return LocalPath(peer, dir), nil
}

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

// pipeIO führt ReadFile/WriteFile bzw. ConnectNamedPipe aus und wartet bis zur Frist.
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

// ioErr übersetzt Fehler der Pipe in die von net.Conn: Ende der Gegenseite = io.EOF.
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

// pipeSecurity: nur der Benutzer dieses Prozesses darf die Pipe öffnen.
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

// ListenLocal lauscht auf dem lokalen Transport. Ist der Name schon belegt, scheitert es.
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

// DialLocal verbindet sich mit dem lokalen Transport eines Knotens.
func DialLocal(ctx context.Context, path string) (net.Conn, error) {
	p, err := windows.UTF16PtrFromString(path)
	if err != nil {
		return nil, err
	}
	for {
		// SECURITY_IDENTIFICATION: der Server darf den Client erkennen, aber nicht in seinem
		// Namen handeln.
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
