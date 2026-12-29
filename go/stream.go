package alligator

// Calls with stream (kind 1 to 3, SPEC 6.2 and 6.3). A stream is the same structure
// on both sides: at the caller StreamSend writes the input and StreamRecv reads the
// output, at the callee the other way round. Without credit StreamSend waits (backpressure).

import (
	"context"
	"errors"
	"io"
	"time"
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

// StreamSend sends an ITEM. Without credit it waits until the other side sends CREDIT. Items of a method
// with "delivery": "fast" never wait: a newer one takes the place of one that could not go out yet, unless
// "queue" lets some more wait (SPEC 5.7, fast.go).
// The callee checks its items against `item` (9.3): after the first violation every
// send returns that *SchemaError and the call ends with 500.
func StreamSend(ctx context.Context, s *Stream, v any) error {
	var bad *SchemaError
	if s.e.callee && s.e.item != nil {
		if bad = CheckSchema(s.e.item, v); bad != nil {
			bad.Root = "item"
		}
	}
	s.c.mu.Lock()
	if s.e.outFault == nil && bad != nil {
		s.e.outFault = bad
	}
	fault := s.e.outFault
	s.c.mu.Unlock()
	if fault != nil {
		return fault
	}
	b, err := EncodeFrames(Frame{Type: FrameItem, ID: s.e.id, Value: v})
	if err != nil || len(b) > MaxPlaintext {
		return ErrValue
	}
	if ctx.Err() != nil {
		return abort(ctx, s)
	}
	s.c.mu.Lock()
	fast := sendsFast(s.c, s.e)
	s.c.mu.Unlock()
	if fast {
		return sendFast(s, v, b)
	}
	var expired <-chan time.Time // callee: waiting for credits too long ends the call (LB4)
	if s.e.callee && s.e.sendTimeout > 0 {
		t := time.NewTimer(s.e.sendTimeout)
		defer t.Stop()
		expired = t.C
	}
	for {
		if ctx.Err() != nil {
			return abort(ctx, s) // check cancellation before every step (SPEC 6, 0.16)
		}
		// The peer may give credits and still not take what waits already (6.5)
		wait := noRoom(s.c, s.e.lane)
		if wait == nil {
			s.c.mu.Lock()
			r := stepEntry(s.c, s.e, CallEvent{Type: EvSendItem, Value: v})
			switch r.Local {
			case nil:
				if len(r.Send) == 1 {
					queueEncoded(s.c, s.e.lane, r.Send[0], b, true)
				}
				s.c.mu.Unlock()
				return nil
			case ErrInvalid:
				err := endErr(s)
				s.c.mu.Unlock()
				return err
			}
			wait = s.e.changed // ErrBlocked: wait for CREDIT or end (SPEC 6.3)
			s.c.mu.Unlock()
		}
		select {
		case <-wait:
		case <-ctx.Done():
			return abort(ctx, s)
		case <-expired:
			failEntry(s.c, s.e, CodeTimeout)
			return NewCallError(CodeTimeout, "")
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
	sendAll(s.c, s.e.lane, r.Send)
	return nil
}

// StreamRecv returns the next ITEM. At the end of the stream it returns io.EOF (the result
// comes from StreamResult), after an error the error of the call. Every picked-up ITEM
// counts as processed; after 8, CREDIT goes out. With WithValidate the caller checks
// each item against `item` (9.3): the first violation cancels the call (ERROR 499) and
// comes back as *SchemaError, here and from every later StreamRecv and StreamResult.
func StreamRecv(ctx context.Context, s *Stream) (any, error) {
	for {
		if ctx.Err() != nil {
			return nil, abort(ctx, s) // even if items are still in the buffer
		}
		s.c.mu.Lock()
		if fault := s.e.outFault; fault != nil {
			s.c.mu.Unlock()
			return nil, fault
		}
		if len(s.e.items) > 0 {
			v := s.e.items[0]
			s.e.items[0] = nil
			s.e.items = s.e.items[1:]
			releaseBytes(s.c, s.e, s.e.about[0].size)
			s.e.about = s.e.about[1:]
			var r CallStep
			if !s.e.viaDatagram { // there are no credits for them
				r = stepEntry(s.c, s.e, CallEvent{Type: EvConsumed})
			}
			s.c.mu.Unlock()
			sendAll(s.c, s.e.lane, r.Send)
			if !s.e.callee && s.e.item != nil {
				if bad := CheckSchema(s.e.item, v); bad != nil {
					bad.Root = "item"
					s.c.mu.Lock()
					s.e.outFault = bad
					r := stepEntry(s.c, s.e, CallEvent{Type: EvCancel}) // do not trust the rest (9.3)
					s.c.mu.Unlock()
					sendAll(s.c, s.e.lane, r.Send)
					return nil, bad
				}
			}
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
// ITEMs not picked up are discarded. With WithValidate the result is checked against
// `result` (9.3); after a wrong item this returns that item's *SchemaError.
func StreamResult(ctx context.Context, s *Stream) (any, error) {
	if s.e.callee {
		return nil, ErrInvalid
	}
	v, err := streamFinal(ctx, s)
	s.c.mu.Lock()
	fault := s.e.outFault
	s.c.mu.Unlock()
	if fault != nil {
		return nil, fault // also when the call ended because of that cancellation
	}
	if err != nil {
		return nil, err
	}
	return checkResult(s.e.result, v)
}

func streamFinal(ctx context.Context, s *Stream) (any, error) {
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

// checkResult is the caller's check of a result against `result` (9.3, WithValidate);
// schema nil: nothing to check.
func checkResult(schema, v any) (any, error) {
	if schema == nil {
		return v, nil
	}
	if bad := CheckSchema(schema, v); bad != nil {
		bad.Root = "result"
		return nil, bad
	}
	return v, nil
}

// validateStream lets the caller check the items and the result of its stream against
// the method's description (9.3, WithValidate); d nil: nothing to check.
func validateStream(s *Stream, d any) {
	item, _ := schemaGet(d, "item")
	result, _ := schemaGet(d, "result")
	s.c.mu.Lock()
	s.e.item, s.e.result = item, result
	s.c.mu.Unlock()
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
