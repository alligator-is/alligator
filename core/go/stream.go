package alligator

// Calls with stream (kind 1 to 3, SPEC 6.2 and 6.3). A stream is the same structure
// on both sides: at the caller StreamSend writes the input and StreamRecv reads the
// output, at the callee the other way round. Without credit StreamSend waits (backpressure).

import (
	"context"
	"errors"
	"io"
)

// Stream is a running call with stream.
type Stream struct {
	c *RPCConn
	e *callEntry
}

// ErrStreamClosed: the direction is closed or the call has ended.
var ErrStreamClosed = errors.New("alligator: stream closed")

// OpenStream calls a method with kind 1 to 3 by its ID.
func OpenStream(ctx context.Context, c *RPCConn, method uint64, kind uint8, args []any) (*Stream, error) {
	if kind < KindInput || kind > KindDuplex {
		return nil, ErrInvalid
	}
	e, err := openCall(ctx, c, method, kind, args)
	if err != nil {
		return nil, err
	}
	return &Stream{c: c, e: e}, nil
}

// OpenStreamName calls a method with stream by its name.
func OpenStreamName(ctx context.Context, c *RPCConn, name string, args []any) (*Stream, error) {
	ms, err := RemoteManifest(ctx, c)
	if err != nil {
		return nil, err
	}
	m, ok := FindMethod(ms, name)
	if !ok {
		return nil, NewCallError(CodeNotFound, name)
	}
	return OpenStream(ctx, c, m.ID, m.Kind, args)
}

// endErr is the error when an action is no longer possible: the error of the call, otherwise
// ErrStreamClosed, or context.Canceled at the callee after cancellation.
func endErr(s *Stream) error {
	if s.e.final != nil && s.e.final.err != nil {
		return s.e.final.err
	}
	if s.e.callee && !CallActive(s.e.st) {
		return context.Canceled
	}
	return ErrStreamClosed
}

// abort ends on cancellation via ctx: the caller sends ERROR 499; the callee
// only reports the cancellation to the handler (which then ends with ctx.Err()).
func abort(ctx context.Context, s *Stream) error {
	if !s.e.callee {
		cancelEntry(s.c, s.e)
	}
	return ctx.Err()
}

// StreamSend sends an ITEM. Without credit it waits until the other side sends CREDIT.
func StreamSend(ctx context.Context, s *Stream, v any) error {
	if b, err := EncodeFrames(Frame{Type: FrameItem, ID: s.e.id, Value: v}); err != nil || len(b) > MaxPlaintext {
		return ErrValue
	}
	for {
		if ctx.Err() != nil {
			return abort(ctx, s) // check cancellation before every step (SPEC 6, 0.16)
		}
		s.c.mu.Lock()
		r := stepEntry(s.c, s.e, CallEvent{Type: EvSendItem, Value: v})
		switch r.Local {
		case nil:
			s.c.mu.Unlock()
			sendAll(s.c, r.Send)
			return nil
		case ErrInvalid:
			err := endErr(s)
			s.c.mu.Unlock()
			return err
		}
		wait := s.e.changed // ErrBlocked: wait for CREDIT or end (SPEC 6.3)
		s.c.mu.Unlock()
		select {
		case <-wait:
		case <-ctx.Done():
			return abort(ctx, s)
		}
	}
}

// StreamCloseSend closes the input with DONE (caller with input bit only).
func StreamCloseSend(s *Stream) error {
	s.c.mu.Lock()
	r := stepEntry(s.c, s.e, CallEvent{Type: EvSendDone})
	if r.Local != nil {
		err := endErr(s)
		s.c.mu.Unlock()
		return err
	}
	s.c.mu.Unlock()
	sendAll(s.c, r.Send)
	return nil
}

// StreamRecv returns the next ITEM. At the end of the stream it returns io.EOF (the result
// comes from StreamResult), after an error the error of the call. Every picked-up ITEM
// counts as processed; after 8, CREDIT goes out.
func StreamRecv(ctx context.Context, s *Stream) (any, error) {
	for {
		if ctx.Err() != nil {
			return nil, abort(ctx, s) // even if items are still in the buffer
		}
		s.c.mu.Lock()
		if len(s.e.items) > 0 {
			v := s.e.items[0]
			s.e.items[0] = nil
			s.e.items = s.e.items[1:]
			releaseBytes(s.c, s.e, s.e.sizes[0])
			s.e.sizes = s.e.sizes[1:]
			r := stepEntry(s.c, s.e, CallEvent{Type: EvConsumed})
			s.c.mu.Unlock()
			sendAll(s.c, r.Send)
			return v, nil
		}
		var err error
		switch {
		case s.e.callee && s.e.inDone:
			err = io.EOF
		case !s.e.callee && s.e.final != nil && s.e.final.err == nil:
			err = io.EOF
		case !CallActive(s.e.st):
			err = endErr(s)
		}
		if err != nil {
			s.c.mu.Unlock()
			return nil, err
		}
		wait := s.e.changed
		s.c.mu.Unlock()
		select {
		case <-wait:
		case <-ctx.Done():
			return nil, abort(ctx, s)
		}
	}
}

// StreamResult waits for the result of an own call (DONE or ERROR).
// ITEMs not picked up are discarded.
func StreamResult(ctx context.Context, s *Stream) (any, error) {
	if s.e.callee {
		return nil, ErrInvalid
	}
	for {
		s.c.mu.Lock()
		if s.e.final != nil {
			r := *s.e.final
			s.c.mu.Unlock()
			return r.value, r.err
		}
		if !CallActive(s.e.st) {
			s.c.mu.Unlock()
			return nil, context.Canceled
		}
		wait := s.e.changed
		s.c.mu.Unlock()
		select {
		case <-wait:
		case <-ctx.Done():
			return nil, abort(ctx, s)
		}
	}
}

// streamEnded: result or error is there, or the call is finished.
func streamEnded(s *Stream) bool {
	s.c.mu.Lock()
	defer s.c.mu.Unlock()
	return s.e.final != nil || !CallActive(s.e.st)
}

// StreamCancel cancels an own call (ERROR 499, SPEC 6.2).
func StreamCancel(s *Stream) {
	if !s.e.callee {
		cancelEntry(s.c, s.e)
	}
}
