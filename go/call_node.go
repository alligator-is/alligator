package alligator

// The running node in the calls of its own methods (SPEC 6, PLANUNG SA1): a handler that calls
// another service takes Request.Node. A call that comes in while the node still starts waits until
// the start is over. Same in js/src/call-node.ts and rust/src/call_node.rs.

import (
	"context"
	"errors"
	"iter"
)

// ErrNoNode: a service that runs without RunNode has no node, so Request.Node is nil.
var ErrNoNode = errors.New("alligator: this service runs without a node: only RunNode gives a handler Request.Node")

// nodeSlot is where the methods of a node find it as soon as it runs.
type nodeSlot struct {
	started chan struct{} // closed: the start is over, also if it failed
	node    *RunningNode  // before started closes
}

func newNodeSlot() *nodeSlot { return &nodeSlot{started: make(chan struct{})} }

// setNode ends the start: with the node, or with nil if it failed.
func setNode(s *nodeSlot, n *RunningNode) {
	s.node = n
	close(s.started)
}

// methodWithNode is the method with the node of the slot in each of its calls.
func methodWithNode(m ServiceMethod, s *nodeSlot) ServiceMethod {
	enter := func(ctx context.Context, r *Request) error {
		select {
		case <-s.started:
		case <-ctx.Done():
			select {
			case <-s.started: // both: a NOTIFY that had to wait still has a second after the end (NO6)
			default:
				return context.Cause(ctx)
			}
		}
		r.Node = s.node
		return nil
	}
	if h := m.Handler; h != nil {
		m.Handler = func(ctx context.Context, r Request) (any, error) {
			if err := enter(ctx, &r); err != nil {
				return nil, err
			}
			return h(ctx, r)
		}
	}
	if h := m.Stream; h != nil {
		m.Stream = func(ctx context.Context, r Request, in iter.Seq2[any, error], out func(any) error) (any, error) {
			if err := enter(ctx, &r); err != nil {
				return nil, err
			}
			return h(ctx, r, in, out)
		}
	}
	return m
}
