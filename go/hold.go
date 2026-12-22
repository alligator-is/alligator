package alligator

// Holding a connection without bytes (PLANUNG VM10, step 4f.5): the holder opens
// node.conn.hold (kind 2, no arguments, no items). An open call counts as not idle (9.2), so
// neither side closes the connection after its idle timeout. It triggers no $ping (5): while
// idle nothing goes over the connection. It ends with DONE and null when one side ends it, at
// the latest when one side says $goaway.
//
// Same in TS (hold.ts) and Rust (hold.rs).

import (
	"context"
	"errors"
	"iter"
	"sync"
)

const (
	// HoldID is the method ID of node.conn.hold (PLANUNG VM-F2).
	HoldID   = 82
	HoldName = "node.conn.hold"
	// DefaultHolds is the default of limits.holds: open holds in the node.
	DefaultHolds = 256
)

// How a hold ended (HoldResult): HoldEnded by one side or $goaway, HoldRefused with 429 or
// when the peer does not offer it, HoldFailed after another error.
const (
	HoldEnded   = "ended"
	HoldRefused = "refused"
	HoldFailed  = "failed"
)

var holdDescribe = map[string]any{
	"desc":   "holds the connection open without traffic until one side ends the call or says $goaway (PLANUNG VM10)",
	"args":   map[string]any{"t": "tuple", "elems": []any{}},
	"item":   map[string]any{"t": "null"},
	"result": map[string]any{"t": "null"},
}

// Holds are the open holds of a node: at most one per connection, at most Max in all
// (limits.holds).
type Holds struct {
	Max  int
	mu   sync.Mutex
	open map[*RPCConn]bool
}

// NewHolds creates the holds of a node with limits.holds = max.
func NewHolds(max int) *Holds {
	return &Holds{Max: max, open: map[*RPCConn]bool{}}
}

// HoldMethods is node.conn.hold for the node: no right needed (like node.nat.*), 429 beyond
// the limits.
func HoldMethods(h *Holds, id uint64) []ServiceMethod {
	return []ServiceMethod{{Name: HoldName, ID: id, Kind: KindOutput, Describe: holdDescribe, Quiet: true,
		Stream: func(ctx context.Context, req Request, _ iter.Seq2[any, error], _ func(any) error) (any, error) {
			c := req.Conn
			h.mu.Lock()
			if h.open[c] {
				h.mu.Unlock()
				return nil, NewCallError(CodeTooMany, "one node.conn.hold per connection")
			}
			if len(h.open) >= h.Max {
				h.mu.Unlock()
				return nil, NewCallError(CodeTooMany, "too many held connections (limits.holds)")
			}
			h.open[c] = true
			h.mu.Unlock()
			defer func() {
				h.mu.Lock()
				delete(h.open, c)
				h.mu.Unlock()
			}()
			select {
			case <-ctx.Done():
			case <-RPCAway(c):
			case <-RPCDone(c):
			}
			return nil, nil
		}}}
}

// Hold is a hold opened by this side: End ends it, Done is closed once it has ended and
// HoldResult tells how.
type Hold struct {
	Conn   *RPCConn
	End    func()
	Done   <-chan struct{}
	result string
}

// HoldResult waits until h has ended: HoldEnded, HoldRefused or HoldFailed.
func HoldResult(h *Hold) string {
	<-h.Done
	return h.result
}

// OpenHold holds c open (VM10): opens node.conn.hold if the other side offers it. Ends by
// itself when one side says $goaway or the connection ends.
func OpenHold(c *RPCConn) *Hold {
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	h := &Hold{Conn: c, End: cancel, Done: done}
	go func() {
		h.result = runHold(ctx, c)
		cancel()
		close(done)
	}()
	return h
}

func runHold(ctx context.Context, c *RPCConn) string {
	ended := func() string {
		if ctx.Err() != nil || Closed(c) || GoingAway(c) {
			return HoldEnded
		}
		return HoldFailed
	}
	ms, err := RemoteManifest(ctx, c)
	if err != nil {
		return ended()
	}
	m, ok := FindMethod(ms, HoldName)
	if !ok {
		return HoldRefused
	}
	// quiet from the start: the call never triggers a $ping
	e, err := openCallWith(ctx, c, m.ID, KindOutput, nil, true, true)
	if err != nil {
		return ended()
	}
	hctx, stop := context.WithCancel(ctx)
	defer stop()
	go func() {
		select {
		case <-RPCAway(c):
			stop()
		case <-hctx.Done():
		}
	}()
	// cancelling hctx cancels the call (ERROR 499)
	_, err = StreamResult(hctx, &Stream{c: c, e: e})
	var ce *CallError
	switch {
	case err == nil:
		return HoldEnded
	case errors.As(err, &ce) && ce.Code == CodeTooMany:
		return HoldRefused
	}
	return ended()
}
