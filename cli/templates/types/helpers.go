// What the file of `alligator types --lang go` brings along, only the blocks it uses.
package types

import (
	"context"
	"iter"

	alligator "alligator.is/go"
)

//# Peer Balanced
// Peer is whom a function calls: a node by its peer ID, or a service by its name under "peers" in
// node.json, where `alligator allow` enters it. The calls to a service with several instances are
// spread over them, as by alligator.NamedCall. ConnectOptions only count for a peer ID.
type Peer interface {
	string | alligator.PeerID | Balanced
}

// Balanced is a service by its name, with options for the choice of the instance.
type Balanced struct {
	Name string
	alligator.BalanceOptions
}

//# named
// named: is it the name of a service, and not a peer ID?
func named(peer any) (Balanced, bool) {
	if name, ok := peer.(string); ok {
		return Balanced{Name: name}, true
	}
	s, ok := peer.(Balanced)
	return s, ok
}

//# callPeer
func callPeer(ctx context.Context, node *alligator.RunningNode, peer any, method string, args []any, o alligator.ConnectOptions) (any, error) {
	if s, ok := named(peer); ok {
		return alligator.NamedCall(ctx, node, s.Name, method, args, s.BalanceOptions)
	}
	return alligator.NodeCall(ctx, node, peer.(alligator.PeerID), method, args, o)
}

//# notifyPeer
func notifyPeer(ctx context.Context, node *alligator.RunningNode, peer any, method string, args []any, o alligator.ConnectOptions) error {
	if s, ok := named(peer); ok {
		b, err := alligator.NamedBalancer(node, s.Name)
		if err != nil {
			return err
		}
		return alligator.BalancedNotify(ctx, b, method, args, s.BalanceOptions)
	}
	conn, err := alligator.NodeConnect(ctx, node, peer.(alligator.PeerID), o)
	if err != nil {
		return err
	}
	return alligator.Notify(ctx, conn, method, args...)
}

//# sinkPeer
func sinkPeer(ctx context.Context, node *alligator.RunningNode, peer any, method string, args []any, input iter.Seq[any], o alligator.ConnectOptions) (any, error) {
	if s, ok := named(peer); ok {
		b, err := alligator.NamedBalancer(node, s.Name)
		if err != nil {
			return nil, err
		}
		return alligator.BalancedSink(ctx, b, method, args, input, s.BalanceOptions)
	}
	conn, err := alligator.NodeConnect(ctx, node, peer.(alligator.PeerID), o)
	if err != nil {
		return nil, err
	}
	return alligator.Sink(ctx, conn, method, args, input)
}

//# sourcePeer
func sourcePeer(ctx context.Context, node *alligator.RunningNode, peer any, method string, args []any, o alligator.ConnectOptions) (*alligator.Stream, error) {
	if s, ok := named(peer); ok {
		b, err := alligator.NamedBalancer(node, s.Name)
		if err != nil {
			return nil, err
		}
		return alligator.BalancedSource(ctx, b, method, args, s.BalanceOptions)
	}
	conn, err := alligator.NodeConnect(ctx, node, peer.(alligator.PeerID), o)
	if err != nil {
		return nil, err
	}
	return alligator.Source(ctx, conn, method, args...)
}

//# duplexPeer
func duplexPeer(ctx context.Context, node *alligator.RunningNode, peer any, method string, args []any, o alligator.ConnectOptions) (*alligator.Stream, error) {
	if s, ok := named(peer); ok {
		b, err := alligator.NamedBalancer(node, s.Name)
		if err != nil {
			return nil, err
		}
		return alligator.BalancedDuplex(ctx, b, method, args, s.BalanceOptions)
	}
	conn, err := alligator.NodeConnect(ctx, node, peer.(alligator.PeerID), o)
	if err != nil {
		return nil, err
	}
	return alligator.Duplex(ctx, conn, method, args...)
}

//# Stream
// Stream is a running call with typed items. Raw is the stream of the library, e.g. for
// alligator.StreamCancel.
type Stream[Input, Item, Result any] struct {
	Raw    *alligator.Stream
	write  func(Input) any
	item   func(any, *int) (Item, *alligator.SchemaError)
	result func(any, *int) (Result, *alligator.SchemaError)
}

// StreamRecv reads the next item; io.EOF is the end.
func StreamRecv[Input, Item, Result any](ctx context.Context, s *Stream[Input, Item, Result]) (Item, error) {
	v, err := alligator.StreamRecv(ctx, s.Raw)
	x, bad := typed("item", v, err, s.item)
	if err == nil && bad != nil {
		alligator.StreamCancel(s.Raw)
	}
	return x, bad
}

// Items reads the items to the end. An error comes once, as the second value; break cancels
// the call.
func Items[Input, Item, Result any](ctx context.Context, s *Stream[Input, Item, Result]) iter.Seq2[Item, error] {
	return func(yield func(Item, error) bool) {
		for v, err := range alligator.Items(ctx, s.Raw) {
			x, err := typed("item", v, err, s.item)
			if !yield(x, err) || err != nil {
				return
			}
		}
	}
}

// StreamResult waits for the result after the last item.
func StreamResult[Input, Item, Result any](ctx context.Context, s *Stream[Input, Item, Result]) (Result, error) {
	v, err := alligator.StreamResult(ctx, s.Raw)
	return typed("result", v, err, s.result)
}

//# Duplex
// StreamSend sends an item; it waits while the other side takes no more.
func StreamSend[Input, Item, Result any](ctx context.Context, s *Stream[Input, Item, Result], x Input) error {
	return alligator.StreamSend(ctx, s.Raw, s.write(x))
}

// StreamCloseSend ends the input.
func StreamCloseSend[Input, Item, Result any](s *Stream[Input, Item, Result]) error {
	return alligator.StreamCloseSend(s.Raw)
}

//# typed
// typed turns what the node sent into its type; the node may be another version, or not honest.
func typed[T any](place string, v any, err error, read func(any, *int) (T, *alligator.SchemaError)) (T, error) {
	var none T
	if err != nil {
		return none, err
	}
	x, bad := read(v, new(int))
	if bad != nil {
		bad.Root = place
		return none, bad
	}
	return x, nil
}

//# writeItems
func writeItems[T any](input iter.Seq[T], write func(T) any) iter.Seq[any] {
	return func(yield func(any) bool) {
		for x := range input {
			if !yield(write(x)) {
				return
			}
		}
	}
}

//# leftOut
// leftOut stands for an argument that is not sent.
type leftOut struct{}

//# arguments
// arguments drops what is left out at the end; in between it is null.
func arguments(list ...any) []any {
	for len(list) > 0 && list[len(list)-1] == any(leftOut{}) {
		list = list[:len(list)-1]
	}
	for i, x := range list {
		if x == any(leftOut{}) {
			list[i] = nil
		}
	}
	return list
}

//# optional
func optional[T any](x *T, write func(T) any) any {
	if x == nil {
		return leftOut{}
	}
	return write(*x)
}

//# optionalNil
func optionalNil(missing bool, v any) any {
	if missing {
		return leftOut{}
	}
	return v
}

//# writePeerID
func writePeerID(x alligator.PeerID) any { return []byte(x) }

//# writeNull
func writeNull(struct{}) any { return nil }

//# writeValue
func writeValue[T any](x T) any { return x }

//# writeBytesOrNull
func writeBytesOrNull(x []byte) any {
	if x == nil {
		return nil
	}
	return x
}

//# writeList
func writeList[T any](write func(T) any) func([]T) any {
	return func(list []T) any {
		out := make([]any, len(list))
		for i, x := range list {
			out[i] = write(x)
		}
		return out
	}
}

//# writeListOrNull
func writeListOrNull[T any](write func(T) any) func([]T) any {
	return func(list []T) any {
		if list == nil {
			return nil
		}
		return writeList(write)(list)
	}
}

//# writeMap
func writeMap[T any](write func(T) any) func(map[any]T) any {
	return func(m map[any]T) any {
		out := make(map[any]any, len(m))
		for k, x := range m {
			out[k] = write(x)
		}
		return out
	}
}

//# writeMapOrNull
func writeMapOrNull[T any](write func(T) any) func(map[any]T) any {
	return func(m map[any]T) any {
		if m == nil {
			return nil
		}
		return writeMap(write)(m)
	}
}

//# writePointer
func writePointer[T any](write func(T) any) func(*T) any {
	return func(x *T) any {
		if x == nil {
			return nil
		}
		return write(*x)
	}
}

//# wrong
// wrong is the first place that does not fit, the path from the outside in.
func wrong(reason string, path ...any) *alligator.SchemaError {
	return &alligator.SchemaError{Path: path, Reason: reason}
}

//# within
func within(place any, bad *alligator.SchemaError) *alligator.SchemaError {
	if bad != nil {
		bad.Path = append([]any{place}, bad.Path...)
	}
	return bad
}

//# readAny
func readAny(v any, _ *int) (any, *alligator.SchemaError) { return v, nil }

//# readNull
func readNull(v any, _ *int) (struct{}, *alligator.SchemaError) {
	if v != nil {
		return struct{}{}, wrong("type")
	}
	return struct{}{}, nil
}

//# readType
func readType[T any](v any, _ *int) (T, *alligator.SchemaError) {
	x, ok := v.(T)
	if !ok {
		return x, wrong("type")
	}
	return x, nil
}

//# readInt
func readInt(v any, _ *int) (int64, *alligator.SchemaError) {
	switch x := v.(type) {
	case int64:
		return x, nil
	case uint64:
		if x > 1<<63-1 {
			return 0, wrong("max")
		}
		return int64(x), nil
	}
	return 0, wrong("type")
}

//# readFloat
// readFloat also takes integers: a float without a fraction travels as one.
func readFloat(v any, _ *int) (float64, *alligator.SchemaError) {
	switch x := v.(type) {
	case float64:
		return x, nil
	case int64:
		return float64(x), nil
	case uint64:
		return float64(x), nil
	}
	return 0, wrong("type")
}

//# readPeerID
func readPeerID(v any, _ *int) (alligator.PeerID, *alligator.SchemaError) {
	b, _ := v.([]byte)
	id, err := alligator.ParsePeerID(b)
	if err != nil {
		return "", wrong("type")
	}
	return id, nil
}

//# readList
func readList[T any](read func(any, *int) (T, *alligator.SchemaError)) func(any, *int) ([]T, *alligator.SchemaError) {
	return func(v any, left *int) ([]T, *alligator.SchemaError) {
		list, ok := v.([]any)
		if !ok {
			return nil, wrong("type")
		}
		out := make([]T, len(list))
		for i, e := range list {
			x, bad := read(e, left)
			if bad != nil {
				return nil, within(i, bad)
			}
			out[i] = x
		}
		return out, nil
	}
}

//# readMap
func readMap[T any](read func(any, *int) (T, *alligator.SchemaError)) func(any, *int) (map[any]T, *alligator.SchemaError) {
	return func(v any, left *int) (map[any]T, *alligator.SchemaError) {
		m, ok := v.(map[any]any)
		if !ok {
			return nil, wrong("type")
		}
		out := make(map[any]T, len(m))
		for k, e := range m {
			x, bad := read(e, left)
			if bad != nil {
				return nil, within(k, bad)
			}
			out[k] = x
		}
		return out, nil
	}
}

//# readPointer
// readPointer reads null as nil.
func readPointer[T any](read func(any, *int) (T, *alligator.SchemaError)) func(any, *int) (*T, *alligator.SchemaError) {
	return func(v any, left *int) (*T, *alligator.SchemaError) {
		if v == nil {
			return nil, nil
		}
		x, bad := read(v, left)
		return &x, bad
	}
}

//# readOrNil
// readOrNil reads null as nil, for types that can be nil themselves.
func readOrNil[T any](read func(any, *int) (T, *alligator.SchemaError)) func(any, *int) (T, *alligator.SchemaError) {
	return func(v any, left *int) (T, *alligator.SchemaError) {
		if v == nil {
			var none T
			return none, nil
		}
		return read(v, left)
	}
}

//# readOneOf
func readOneOf[T ~string](v any, values ...T) (T, *alligator.SchemaError) {
	s, ok := v.(string)
	if !ok {
		return "", wrong("type")
	}
	for _, x := range values {
		if string(x) == s {
			return x, nil
		}
	}
	return "", wrong("enum")
}

//# fewer
// fewer says whether a form of a union that fits is the best so far: the one that leaves out
// the least. least is -1 before the first.
func fewer(left int, least *int) bool {
	if *least >= 0 && left >= *least {
		return false
	}
	*least = left
	return true
}

//# fields
// fields are the parts of a struct or tuple while it is read, and the first that does not
// fit. What a newer version of the node has added is left out; left counts it.
type fields struct {
	values map[any]any
	bad    *alligator.SchemaError
	left   *int
}

//# readFields
func readFields(v any, left *int, known ...any) *fields {
	m, ok := v.(map[any]any)
	if !ok {
		return &fields{bad: wrong("type")}
	}
	for k := range m {
		if _, ok := k.(string); !ok {
			return &fields{bad: wrong("type")}
		}
	}
	*left += len(m)
	for _, k := range known {
		if _, ok := m[k]; ok {
			*left--
		}
	}
	return &fields{values: m, left: left}
}

//# readElems
func readElems(v any, left *int, known int) *fields {
	list, ok := v.([]any)
	if !ok {
		return &fields{bad: wrong("type")}
	}
	m := make(map[any]any, known)
	for i, x := range list[:min(known, len(list))] {
		m[i] = x
	}
	*left += len(list) - len(m)
	return &fields{values: m, left: left}
}

//# field
func field[T any](f *fields, key any, read func(any, *int) (T, *alligator.SchemaError)) T {
	var none T
	if f.bad != nil {
		return none
	}
	v, ok := f.values[key]
	if !ok {
		f.bad = wrong("missing", key)
		return none
	}
	x, bad := read(v, f.left)
	f.bad = within(key, bad)
	return x
}

//# fieldOrNil
// fieldOrNil reads a field that may be missing, for types that can be nil themselves.
func fieldOrNil[T any](f *fields, key any, read func(any, *int) (T, *alligator.SchemaError)) T {
	if _, ok := f.values[key]; !ok {
		var none T
		return none
	}
	return field(f, key, read)
}

//# fieldPointer
// fieldPointer reads a field that may be missing.
func fieldPointer[T any](f *fields, key any, read func(any, *int) (T, *alligator.SchemaError)) *T {
	if _, ok := f.values[key]; !ok {
		return nil
	}
	x := field(f, key, read)
	return &x
}
