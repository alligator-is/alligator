package alligator

// Call API for applications (SPEC 6, form of the libraries; phase 2, step 2.5): one
// function per kind of the method.
//
//	n, err := alligator.Call(ctx, conn, "add", 1, 2)                   // kind 0
//	err = alligator.Notify(ctx, conn, "log", "hi")                     // kind 4
//	s, err := alligator.Source(ctx, conn, "count", 10)                 // kind 2
//	for v, err := range alligator.Items(ctx, s) { … }
//	r, err := alligator.StreamResult(ctx, s)
//	sum, err := alligator.Sink(ctx, conn, "sum", nil, slices.Values(xs)) // kind 1
//	d, err := alligator.Duplex(ctx, conn, "pipe")                       // kind 3: StreamSend,
//	                                                               // StreamCloseSend, Items
//
// The method is its name (from the other side's manifest) or its ID. By name
// the library checks the kind and rejects a wrong call locally with 400, without
// sending. Abort via ctx; the caller sends ERROR 499 (SPEC 6.2).
//
// With WithValidate(ctx) the caller checks items and result against `item` and `result`
// from the other side's $describe (SPEC 9.3); a violation comes back as *SchemaError.

import (
	"context"
	"fmt"
	"io"
	"iter"
	"slices"
)

// MethodRef is the name of a method or its ID.
type MethodRef interface {
	string | int | uint64
}

var kindNames = map[uint8]string{KindCall: "call", KindInput: "sink", KindOutput: "source", KindDuplex: "duplex", KindNotify: "notify"}

// methodID resolves name or ID and checks the kind via the name (SPEC 6.2).
func methodID[M MethodRef](ctx context.Context, c *RPCConn, m M, kind uint8) (uint64, error) {
	switch v := any(m).(type) {
	case uint64:
		return v, nil
	case int:
		if v < 0 {
			return 0, ErrValue
		}
		return uint64(v), nil
	}
	name := any(m).(string)
	ms, err := RemoteManifest(ctx, c)
	if err != nil {
		return 0, err
	}
	meth, ok := FindMethod(ms, name)
	if !ok {
		return 0, NewCallError(CodeNotFound, name)
	}
	if meth.Kind != kind {
		return 0, NewCallError(CodeBadRequest, fmt.Sprintf("%s is %s, not %s", name, kindNames[meth.Kind], kindNames[kind]))
	}
	return meth.ID, nil
}

type validateKey struct{}

// WithValidate makes Call, Source, Sink and Duplex with this context check what comes
// back (SPEC 9.3): every item against `item`, the result against `result` from the other
// side's $describe (fetched once per connection). The first violation cancels the call
// (ERROR 499) and comes back as *SchemaError with Root item or result, e.g. its
// message "item: min"; reading the result afterwards returns the same error.
func WithValidate(ctx context.Context) context.Context {
	return context.WithValue(ctx, validateKey{}, true)
}

func validating(ctx context.Context) bool {
	v, _ := ctx.Value(validateKey{}).(bool)
	return v
}

// descriptionOf is the description of the method from $describe (by name; an ID is
// looked up in the manifest). nil without one.
func descriptionOf[M MethodRef](ctx context.Context, c *RPCConn, m M, id uint64) (any, error) {
	name, ok := any(m).(string)
	if !ok {
		ms, err := RemoteManifest(ctx, c)
		if err != nil {
			return nil, err
		}
		i := slices.IndexFunc(ms, func(x Method) bool { return x.ID == id })
		if i < 0 {
			return nil, nil
		}
		name = ms[i].Name
	}
	return remoteDescription(ctx, c, name)
}

// Call calls a method with kind 0 and waits for the result.
func Call[M MethodRef](ctx context.Context, c *RPCConn, m M, args ...any) (any, error) {
	id, err := methodID(ctx, c, m, KindCall)
	if err != nil {
		return nil, err
	}
	if !validating(ctx) {
		return Invoke(ctx, c, id, args)
	}
	d, err := descriptionOf(ctx, c, m, id)
	if err != nil {
		return nil, err
	}
	v, err := Invoke(ctx, c, id, args)
	if err != nil {
		return nil, err
	}
	result, _ := schemaGet(d, "result")
	return checkResult(result, v)
}

// Notify sends a NOTIFY (kind 4): no answer; the sender does not learn whether it arrives.
func Notify[M MethodRef](ctx context.Context, c *RPCConn, m M, args ...any) error {
	id, err := methodID(ctx, c, m, KindNotify)
	if err != nil {
		return err
	}
	return notifyID(ctx, c, id, args)
}

func open[M MethodRef](ctx context.Context, c *RPCConn, m M, kind uint8, args []any) (*Stream, error) {
	id, err := methodID(ctx, c, m, kind)
	if err != nil {
		return nil, err
	}
	if !validating(ctx) {
		return OpenStream(ctx, c, id, kind, args)
	}
	d, err := descriptionOf(ctx, c, m, id)
	if err != nil {
		return nil, err
	}
	s, err := OpenStream(ctx, c, id, kind, args)
	if err != nil {
		return nil, err
	}
	validateStream(s, d)
	return s, nil
}

// Source calls a method with kind 2. Items yields the items, StreamResult the
// result.
func Source[M MethodRef](ctx context.Context, c *RPCConn, m M, args ...any) (*Stream, error) {
	return open(ctx, c, m, KindOutput, args)
}

// Duplex calls a method with kind 3: StreamSend and StreamCloseSend for the
// input, Items for the output, StreamResult for the result.
func Duplex[M MethodRef](ctx context.Context, c *RPCConn, m M, args ...any) (*Stream, error) {
	return open(ctx, c, m, KindDuplex, args)
}

// Sink calls a method with kind 1: sends all items from input, closes the input
// and returns the result. If the callee ends earlier (SPEC 6.2), sending stops
// and its result counts.
func Sink[M MethodRef](ctx context.Context, c *RPCConn, m M, args []any, input iter.Seq[any]) (any, error) {
	s, err := open(ctx, c, m, KindInput, args)
	if err != nil {
		return nil, err
	}
	for v := range input {
		if streamEnded(s) {
			break
		}
		if err := StreamSend(ctx, s, v); err != nil {
			if streamEnded(s) && ctx.Err() == nil {
				break // the callee has already answered
			}
			StreamCancel(s)
			return nil, err
		}
	}
	if !streamEnded(s) {
		if err := StreamCloseSend(s); err != nil && !streamEnded(s) {
			return nil, err
		}
	}
	return StreamResult(ctx, s)
}

// Items reads the items of a stream until the end. An error comes once as the second
// value, after that the loop ends. If the loop ends earlier (break), this aborts an
// own call (ERROR 499); at the callee only the reading stops. The items
// can only be read once.
func Items(ctx context.Context, s *Stream) iter.Seq2[any, error] {
	return func(yield func(any, error) bool) {
		for {
			v, err := StreamRecv(ctx, s)
			if err == io.EOF {
				return
			}
			if err != nil {
				yield(nil, err)
				return
			}
			if !yield(v, nil) {
				if !streamEnded(s) {
					StreamCancel(s)
				}
				return
			}
		}
	}
}
