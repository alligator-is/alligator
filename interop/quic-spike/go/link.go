package main

import (
	"bufio"
	"context"
	"encoding/binary"
	"errors"
	"io"
	"net"
	"sync"
	"time"

	alligator "alligator.is/go"
	"github.com/quic-go/quic-go"
)

// call is one call of the trial: messages in both directions, recv ends with io.EOF.
// last sends a message and the end with it.
type call struct {
	send      func([]byte) error
	last      func([]byte) error
	recv      func() ([]byte, error)
	closeSend func()
}

// link is a connection after the handshake, over TCP or QUIC.
type link struct {
	open   func(context.Context) (*call, error)
	accept func(context.Context) (*call, error)
	quic   *quic.Conn // nil over TCP
	close  func()
}

func writeMessage(w io.Writer, b *box, msg []byte) error {
	out := make([]byte, 2, 2+len(msg)+16)
	if b == nil {
		out = append(out, msg...)
	} else {
		out = b.aead.Seal(out, b.nonce(), msg, nil)
	}
	binary.BigEndian.PutUint16(out, uint16(len(out)-2))
	_, err := w.Write(out)
	return err
}

func readMessage(r io.Reader, b *box) ([]byte, error) {
	msg, err := alligator.ReadFrame(r)
	if err != nil || b == nil {
		return msg, err
	}
	return b.aead.Open(msg[:0], b.nonce(), msg, nil)
}

// ---- TCP: one Noise session, all calls in it; message = id (4) ‖ end (1) ‖ data

type tcpMessage struct {
	end  bool
	data []byte
}

func tcpLink(sc *alligator.SecureConn) *link {
	out, in := newBox(sc.T.Send.UnsafeKey()), newBox(sc.T.Recv.UnsafeKey())
	var mu, wmu sync.Mutex
	calls := map[uint32]chan tcpMessage{}
	incoming := make(chan *call, 128)
	next := uint32(1)
	done := make(chan struct{})

	write := func(id uint32, end bool, data []byte) error {
		msg := binary.BigEndian.AppendUint32(make([]byte, 0, 5+len(data)), id)
		if end {
			msg = append(msg, 1)
		} else {
			msg = append(msg, 0)
		}
		wmu.Lock()
		defer wmu.Unlock()
		return writeMessage(sc.Conn, out, append(msg, data...))
	}
	newCall := func(id uint32) *call {
		ch := make(chan tcpMessage, 64)
		mu.Lock()
		calls[id] = ch
		mu.Unlock()
		ended := false
		return &call{
			send:      func(b []byte) error { return write(id, false, b) },
			last:      func(b []byte) error { return write(id, true, b) },
			closeSend: func() { write(id, true, nil) },
			recv: func() ([]byte, error) {
				if ended {
					return nil, io.EOF
				}
				select {
				case m := <-ch:
					if m.end {
						ended = true
						mu.Lock()
						delete(calls, id)
						mu.Unlock()
						if len(m.data) == 0 {
							return nil, io.EOF
						}
					}
					return m.data, nil
				case <-done:
					return nil, net.ErrClosed
				}
			},
		}
	}
	go func() {
		defer close(done)
		r := bufio.NewReaderSize(sc.Conn, 64<<10)
		for {
			m, err := readMessage(r, in)
			if err != nil || len(m) < 5 {
				return
			}
			id := binary.BigEndian.Uint32(m)
			mu.Lock()
			ch := calls[id]
			mu.Unlock()
			if ch == nil {
				if sc.Initiator || len(m) == 5 {
					continue
				}
				c := newCall(id)
				mu.Lock()
				ch = calls[id]
				mu.Unlock()
				incoming <- c
			}
			ch <- tcpMessage{m[4] == 1, m[5:]}
		}
	}()
	return &link{
		open: func(context.Context) (*call, error) {
			mu.Lock()
			id := next
			next += 2
			mu.Unlock()
			return newCall(id), nil
		},
		accept: func(ctx context.Context) (*call, error) {
			select {
			case c := <-incoming:
				return c, nil
			case <-done:
				return nil, net.ErrClosed
			}
		},
		close: func() { sc.Conn.Close() },
	}
}

func dialTCP(ctx context.Context, addr string, p alligator.Profile) (*link, error) {
	var d net.Dialer
	c, err := d.DialContext(ctx, "tcp", addr)
	if err != nil {
		return nil, err
	}
	sc, err := initiate(ctx, c, p, nil)
	if err != nil {
		c.Close()
		return nil, err
	}
	return tcpLink(sc), nil
}

// ---- QUIC: a control stream for the handshake, then one stream per call

// quicConfig with a window of some MiB for each stream, 8 MiB for all together (QU4g).
func quicConfig(window int) *quic.Config {
	w := uint64(window) << 20
	return &quic.Config{
		MaxIncomingStreams: 256, EnableDatagrams: true, KeepAlivePeriod: 20 * time.Second, MaxIdleTimeout: 60 * time.Second,
		InitialStreamReceiveWindow: w, MaxStreamReceiveWindow: w,
		InitialConnectionReceiveWindow: 8 << 20, MaxConnectionReceiveWindow: 8 << 20,
	}
}

type streamConn struct {
	*quic.Stream
	conn *quic.Conn
}

func (s streamConn) LocalAddr() net.Addr  { return s.conn.LocalAddr() }
func (s streamConn) RemoteAddr() net.Addr { return s.conn.RemoteAddr() }

// quicLink runs the handshake of SPEC 4 on the control stream, bound to this TLS session, and
// the confirmation of the keys: the responder first, right behind HELLO_R, then the initiator.
func quicLink(ctx context.Context, c *quic.Conn, p alligator.Profile, initiator bool) (*link, error) {
	state := c.ConnectionState().TLS
	binding, err := state.ExportKeyingMaterial(ekmLabel, nil, 32)
	if err != nil {
		return nil, err
	}
	var s *quic.Stream
	var sc *alligator.SecureConn
	if initiator {
		if s, err = c.OpenStreamSync(ctx); err == nil {
			sc, err = initiate(ctx, streamConn{s, c}, p, binding)
		}
	} else if s, err = c.AcceptStream(ctx); err == nil {
		if sc, err = respond(streamConn{s, c}, p, binding); err == nil {
			err = alligator.Send(sc, emptyPad)
		}
	}
	if err != nil {
		return nil, err
	}
	if m, err := alligator.Recv(sc); err != nil || string(m) != string(emptyPad) {
		return nil, errConfirm
	}
	if initiator {
		if err := alligator.Send(sc, emptyPad); err != nil {
			return nil, err
		}
	}
	twice := state.NegotiatedProtocol == alpnTwice
	sendKey, recvKey := sc.T.Send.UnsafeKey(), sc.T.Recv.UnsafeKey()
	newCall := func(s *quic.Stream) *call {
		var out, in *box
		if twice {
			out, in = streamBox(sendKey, uint64(s.StreamID())), streamBox(recvKey, uint64(s.StreamID()))
		}
		r := bufio.NewReaderSize(s, 32<<10)
		return &call{
			send:      func(b []byte) error { return writeMessage(s, out, b) },
			last:      func(b []byte) error { return errors.Join(writeMessage(s, out, b), s.Close()) },
			recv:      func() ([]byte, error) { return readMessage(r, in) },
			closeSend: func() { s.Close() },
		}
	}
	wrap := func(s *quic.Stream, err error) (*call, error) {
		if err != nil {
			return nil, err
		}
		return newCall(s), nil
	}
	return &link{
		open:   func(ctx context.Context) (*call, error) { return wrap(c.OpenStreamSync(ctx)) },
		accept: func(ctx context.Context) (*call, error) { return wrap(c.AcceptStream(ctx)) },
		quic:   c,
		close:  func() { c.CloseWithError(0, "") },
	}, nil
}

func newTransport(bind string) *quic.Transport {
	a, err := net.ResolveUDPAddr("udp4", bind)
	check(err)
	u, err := net.ListenUDP("udp4", a)
	check(err)
	return &quic.Transport{Conn: u}
}

func dialQUIC(ctx context.Context, t *quic.Transport, o options, alpn string) (*link, error) {
	a, err := net.ResolveUDPAddr("udp4", o.addr)
	if err != nil {
		return nil, err
	}
	c, err := t.Dial(ctx, a, tlsConfig(o.profile, []string{alpn}, o.groups), quicConfig(o.window))
	if err != nil {
		return nil, err
	}
	l, err := quicLink(ctx, c, o.profile, true)
	if err != nil {
		c.CloseWithError(1, "")
		return nil, errors.Join(errors.New("noise"), err)
	}
	return l, nil
}
