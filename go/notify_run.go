package alligator

// The handlers of the NOTIFYs of a connection run one after the other, in the order of arrival
// (PLANUNG NO4). A handler in Go blocks, so nobody can tell when it has done what the order counts
// for; in Rust and TypeScript that is the part before it waits for the first time.

import (
	"context"
	"fmt"
	"sync"
	"time"
)

// notesAfterEnd: so long after the end of the connection what has arrived is still handled. Then the rest is
// dropped, for nothing counts it any more (PLANUNG NO6).
const notesAfterEnd = time.Second

// noteStart starts a handler; the channel closes once the next one may begin.
type noteStart func() <-chan struct{}

// queueNotify starts the handler once all before it are over. Its slot is taken already: those that wait
// count like open calls (6.5), so no more than MaxInbound do.
func queueNotify(c *RPCConn, start noteStart) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.noteQueue = append(c.noteQueue, start)
	if !c.noteRuns {
		c.noteRuns = true
		go runNotifies(c)
	}
}

// runNotifies does not end with the connection: what has arrived is still handled, for a short time.
func runNotifies(c *RPCConn) {
	done, late := c.done, (<-chan time.Time)(nil)
	for {
		c.mu.Lock()
		if len(c.noteQueue) == 0 {
			c.noteQueue, c.noteRuns = nil, false
			c.mu.Unlock()
			return
		}
		start := c.noteQueue[0]
		c.noteQueue[0] = nil
		c.noteQueue = c.noteQueue[1:]
		c.mu.Unlock()
		for over := start(); over != nil; {
			select {
			case <-over:
				over = nil
			case <-done:
				done, late = nil, time.After(notesAfterEnd)
			case <-late:
				dropNotifies(c)
				return
			}
		}
	}
}

// dropNotifies forgets those that still wait and frees their slots.
func dropNotifies(c *RPCConn) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.notes -= len(c.noteQueue)
	c.noteQueue, c.noteRuns = nil, false
}

// startNotify starts the handler. The channel closes and the slot is free at its end or at the
// deadline, whichever comes first.
func startNotify(c *RPCConn, m ServiceMethod, args []any) <-chan struct{} {
	ctx, cancel := context.WithCancel(context.Background())
	limit, own := timeoutOf(m)
	if !own {
		limit = c.cfg.HandlerTimeout
	}
	over := make(chan struct{})
	release := sync.OnceFunc(func() {
		c.mu.Lock()
		c.notes--
		c.mu.Unlock()
		close(over)
	})
	if limit > 0 {
		t := time.AfterFunc(limit, func() {
			reportHandlerError(c, m.Name, NewCallError(CodeTimeout, "")) // too long (SPEC 4)
			cancel()
			release()
		})
		go func() { <-ctx.Done(); t.Stop() }()
	}
	go func() {
		go func() {
			select {
			case <-c.done:
				cancel() // end of connection cancels the handler
			case <-ctx.Done():
			}
		}()
		defer func() {
			if r := recover(); r != nil {
				reportHandlerError(c, m.Name, fmt.Errorf("handler crashed: %v", r))
			}
			cancel()
			release()
		}()
		if _, err := m.Handler(ctx, Request{Peer: c.Peer, Method: m.Name, Args: args, Conn: c}); err != nil {
			reportHandlerError(c, m.Name, err) // never send (SPEC 6.2)
		}
	}()
	return over
}
