package alligator

// Services (SPEC 6, 7.2): CallError and the codes, Request, the handler types, ServiceMethod,
// Service and NewService. Part of rpc.go.

import (
	"context"
	"fmt"
	"iter"
	"maps"
)

// CallError is the result of a call that ends with ERROR. Handlers return it to
// send a specific code; every other error becomes 500.
type CallError struct {
	Code    uint64
	Message string
}

// Error returns "alligator: call ended with <code>", followed by the message if there is one.
func (e *CallError) Error() string {
	if e.Message == "" {
		return fmt.Sprintf("alligator: call ended with %d", e.Code)
	}
	return fmt.Sprintf("alligator: call ended with %d: %s", e.Code, e.Message)
}

// NewCallError creates a CallError.
func NewCallError(code uint64, message string) *CallError {
	return &CallError{Code: code, Message: message}
}

// SendableCode says whether a code may be sent: 400–599 except 502, or from 1000.
func SendableCode(code uint64) bool {
	return (code >= 400 && code <= 599 && code != CodeConnectionLost) || code >= FirstAppErrorCode
}

// ReceivedCode maps a received code: codes that are not allowed count as 500.
func ReceivedCode(code uint64) uint64 {
	if !SendableCode(code) {
		return CodeInternal
	}
	return code
}

// Request describes an incoming call for the handler. (The function Call makes calls
// itself, so the type is named differently than in TS and Rust.)
type Request struct {
	Peer   PeerID
	Method string
	Args   []any
	// Conn is the connection over which the call came (e.g. for callbacks).
	Conn *RPCConn
	// Stream is that of a call with kind 1 to 3, for StreamPace and StreamLine; nil otherwise.
	Stream *Stream
	// Node is the node this method runs in, to call others: NodeCall(ctx, r.Node, …). nil in a service
	// that runs without RunNode.
	Node *RunningNode
	// guest is set for a caller without a right at a relay with guests (12.3, RF2): the source
	// its limits count for.
	guest string
}

// Handler handles a call with kind 0. The context ends on cancellation or
// end of connection.
type Handler func(ctx context.Context, call Request) (any, error)

// StreamHandler handles a call with stream (kind 1 to 3, SPEC 6): `in` yields
// the input up to its DONE (empty for kind 2), `out` sends an item and waits without
// credit (error for kind 1); the return value is the result.
type StreamHandler func(ctx context.Context, req Request, in iter.Seq2[any, error], out func(any) error) (any, error)

// ServiceMethod is an offered method. Kind 0 and 4 (NOTIFY) need Handler, kind 1
// to 3 Stream. For NOTIFY the result of the handler is discarded, and those of a connection run one after the
// other, in the order of arrival: a slow one holds up those behind it, which count like open calls
// meanwhile, and it must not wait for a later NOTIFY. For work that takes long it starts a goroutine, with
// a context of its own.
type ServiceMethod struct {
	Name     string
	ID       uint64
	Kind     uint8
	Handler  Handler
	Stream   StreamHandler
	Describe map[string]any // for $describe (SPEC 7.2), optional
	// Quiet: an open call of this method triggers no $ping (node.conn.hold, PLANUNG VM10; node.relay.reserve).
	Quiet bool
	// Guests: also for peers without a right and before the admission, at a relay with guests
	// (12.3, RF2).
	Guests bool
	// Dialed: also before and without the admission for a peer this node has dialed: node.key.sync
	// (2.6), which checks the caller itself.
	Dialed bool
}

// Service is what a node offers: manifest, handlers and descriptions.
type Service struct {
	Manifest      []Method
	ManifestBytes []byte
	ManifestHash  []byte
	handlers      map[uint64]ServiceMethod
	describe      map[any]any
	fast          []any // what $fast says of the methods (SPEC 5.7)
}

// RenamedFrom is the method once more under its old name and ID, for callers that do not know the new name
// yet (SPEC 7.3): []ServiceMethod{order, RenamedFrom(order, "shop.order", 8)}. For the old name $describe
// names the new one (replacedBy). Each name needs its own right, and the handler gets the name that was called.
func RenamedFrom(method ServiceMethod, name string, id uint64) ServiceMethod {
	d := maps.Clone(method.Describe)
	if d == nil {
		d = map[string]any{}
	}
	d["replacedBy"] = method.Name
	method.Name, method.ID, method.Describe = name, id, d
	return method
}

// NewService checks the methods and builds manifest and hash.
func NewService(methods []ServiceMethod) (*Service, error) {
	s := &Service{handlers: map[uint64]ServiceMethod{}, describe: map[any]any{}}
	var ms []Method
	names := map[any]bool{}
	for _, m := range methods {
		names[m.Name] = true
	}
	for _, m := range methods {
		ok := ((m.Kind == KindCall || m.Kind == KindNotify) && m.Handler != nil && m.Stream == nil) ||
			(m.Kind >= KindInput && m.Kind <= KindDuplex && m.Stream != nil && m.Handler == nil)
		if !ok {
			return nil, fmt.Errorf("%w: method %s: handler does not match kind %d", ErrManifest, m.Name, m.Kind)
		}
		// check schemas already on creation (7.2): a broken schema would make every call fail
		if m.Describe != nil {
			if bad := DescribeFault(m.Describe); bad != "" {
				return nil, fmt.Errorf("%w: method %s: schema %s", ErrManifest, m.Name, bad)
			}
		}
		if isFast(m) {
			if m.Kind == KindCall { // its answer has to arrive (SPEC 5.7)
				return nil, fmt.Errorf("%w: method %s: schema delivery: kind", ErrManifest, m.Name)
			}
		}
		for _, k := range []string{"queue", "ordered"} { // they are for the items of a stream
			if _, ok := m.Describe[k]; ok && m.Kind == KindNotify {
				return nil, fmt.Errorf("%w: method %s: schema %s: kind", ErrManifest, m.Name, k)
			}
		}
		// another method of this service (SPEC 7.3)
		if next, ok := m.Describe["replacedBy"]; ok && (next == m.Name || !names[next]) {
			return nil, fmt.Errorf("%w: method %s: schema replacedBy: method", ErrManifest, m.Name)
		}
		ms = append(ms, Method{Name: m.Name, ID: m.ID, Kind: m.Kind})
		s.handlers[m.ID] = m
		if m.Describe != nil {
			d := map[any]any{}
			for k, v := range m.Describe {
				d[k] = v
			}
			s.describe[m.Name] = d
		}
	}
	b, err := EncodeManifest(ms)
	if err != nil {
		return nil, err
	}
	s.ManifestBytes = b
	s.ManifestHash = ManifestHash(b)
	s.Manifest, _ = DecodeManifest(b)
	s.fast = fastArgs(methods)
	return s, nil
}
