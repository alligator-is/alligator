package alligator

import (
	"encoding/binary"
	"net"
	"sync"
	"time"
)

// MessageLink is a transport that carries whole Noise messages (SPEC 3, 3.1), such as
// WebSocket (later WebTransport).
type MessageLink interface {
	// ReadMessage returns the next whole message; io.EOF when the other side has ended
	// its direction.
	ReadMessage() ([]byte, error)
	// WriteMessage sends one message of 1 to 65535 bytes.
	WriteMessage(msg []byte) error
	// CloseWrite ends the own direction; messages of the other side still arrive.
	CloseWrite() error
	// Close ends everything at once.
	Close() error
	LocalAddr() net.Addr
	RemoteAddr() net.Addr
	SetReadDeadline(t time.Time) error
	SetWriteDeadline(t time.Time) error
}

// messageConn shapes a MessageLink like a byte stream with 2-byte lengths.
type messageConn struct {
	link   MessageLink
	readMu sync.Mutex
	rbuf   []byte // rest of the current message with its length, for Read
	wmu    sync.Mutex
	wbuf   []byte // written bytes of an incomplete length-prefixed message
}

// MessageConn shapes a message transport like the byte streams of the other transports:
// towards handshake and call layer every message gets its 2-byte length again, only
// inside the process, never on the wire. So handshake, backpressure, half-close and
// limits stay the same for every transport (PLANUNG WS.1).
func MessageConn(l MessageLink) net.Conn {
	return &messageConn{link: l}
}

func (c *messageConn) Read(p []byte) (int, error) {
	c.readMu.Lock()
	defer c.readMu.Unlock()
	if len(c.rbuf) == 0 {
		msg, err := c.link.ReadMessage()
		if err != nil {
			return 0, err
		}
		if len(msg) == 0 || len(msg) > MaxNoiseMessage {
			c.link.Close()
			return 0, ErrFrameLength
		}
		c.rbuf = binary.BigEndian.AppendUint16(make([]byte, 0, 2+len(msg)), uint16(len(msg)))
		c.rbuf = append(c.rbuf, msg...)
	}
	n := copy(p, c.rbuf)
	c.rbuf = c.rbuf[n:]
	return n, nil
}

func (c *messageConn) Write(p []byte) (int, error) {
	c.wmu.Lock()
	defer c.wmu.Unlock()
	c.wbuf = append(c.wbuf, p...)
	for len(c.wbuf) >= 2 {
		n := int(binary.BigEndian.Uint16(c.wbuf))
		if n == 0 {
			c.link.Close()
			return 0, ErrFrameLength
		}
		if len(c.wbuf) < 2+n {
			break
		}
		if err := c.link.WriteMessage(c.wbuf[2 : 2+n]); err != nil {
			return 0, err
		}
		c.wbuf = c.wbuf[2+n:]
	}
	if len(c.wbuf) == 0 {
		c.wbuf = nil // do not keep a large buffer
	}
	return len(p), nil
}

// CloseWrite ends the own direction (graceful close, SPEC 6.6).
func (c *messageConn) CloseWrite() error {
	c.wmu.Lock()
	defer c.wmu.Unlock()
	if len(c.wbuf) > 0 {
		c.link.Close()
		return ErrFrameLength
	}
	return c.link.CloseWrite()
}

func (c *messageConn) Close() error                       { return c.link.Close() }
func (c *messageConn) LocalAddr() net.Addr                { return c.link.LocalAddr() }
func (c *messageConn) RemoteAddr() net.Addr               { return c.link.RemoteAddr() }
func (c *messageConn) SetReadDeadline(t time.Time) error  { return c.link.SetReadDeadline(t) }
func (c *messageConn) SetWriteDeadline(t time.Time) error { return c.link.SetWriteDeadline(t) }
func (c *messageConn) SetDeadline(t time.Time) error {
	if err := c.link.SetReadDeadline(t); err != nil {
		return err
	}
	return c.link.SetWriteDeadline(t)
}
