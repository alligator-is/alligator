package alligator

// A right that ends while a stream runs (SPEC 8.8, PLANUNG RE1): revoked, expired or taken away. As long as
// such streams run, the node looks every few seconds and ends those whose caller may no longer call the
// method with 403. Same in TS (rpc-rights.ts) and Rust (rpc_rights.rs).

import "time"

const (
	// RightsLook: how often a node looks whether something has changed (as in 12.6).
	RightsLook = 2 * time.Second
	// RightsAsk: after this time it asks in any case, for a token may have ended.
	RightsAsk = 10 * time.Second
	// RightsUndecided: after so many checks in a row without a decision the caller has not shown its
	// right any more (RE8).
	RightsUndecided = 3
)

// rightWatch: a running stream whose right is asked for again, and when that was done last.
type rightWatch struct {
	method    ServiceMethod
	args      []any
	version   uint64
	at        time.Time
	undecided undecided
}

// undecided counts the checks in a row that have not come to a decision (8.5).
type undecided int

// goesOn: may a running stream go on although the check has not come to a decision? On a busy computer
// that passes, so ask again with the next look. But how long a check takes is also up to the tokens of
// the caller, so only twice in a row (RE8).
func (u *undecided) goesOn(r right) bool {
	if r != rightBusy {
		*u = 0
		return false
	}
	*u++
	return *u < RightsUndecided
}

// endedRight writes down why a running stream ends: no right any more, or none shown (8.8).
func endedRight(c *RPCConn, r right, method string) {
	kind := "forbidden"
	if r == rightBusy {
		kind = "busy"
	}
	auditConn(c, kind, method)
}

// checkAdmission, before each call: a peer whose last token was revoked or has ended is no longer admitted
// (8.10, PLANUNG RE2). The connection stays open, for calls of this node may run over it, and the peer gets
// 403 until a token of it holds, a new one or, once the clock is right again, the old one (RE10); only
// $revocations goes on, for everybody has to hear of them. c.mu is locked.
func checkAdmission(c *RPCConn) {
	if !c.admitted && !c.lapsed || c.admitDeadline.IsZero() || Closed(c) || admissible(c.cfg.Access, []byte(c.Peer)) == c.admitted {
		return
	}
	if !c.admitted { // no call waits: it got 403
		c.admitted = true
		auditOpen(c)
		pollSoon(c)
		return
	}
	c.admitted, c.refused, c.lapsed = false, true, true
	auditConn(c, "rejected", "admission")
}

// rightsVersion: changes of the roots, rights and revocations so far.
func rightsVersion(c *RPCConn) uint64 {
	if c.cfg.Access == nil {
		return 0
	}
	return AuthorizerVersion(c.cfg.Access.Authorizer)
}

// watchRight watches a stream that starts because its caller has the right, or because the peer is
// admitted, and a call without a maximum duration (RE11): nothing else would end those (8.8). version is
// from before the right was asked for. c.mu is locked.
func watchRight(c *RPCConn, e *callEntry, m ServiceMethod, args []any, version uint64, limit time.Duration) {
	a := c.cfg.Access
	// port forwarding asks by itself, with limits of its own (12.6)
	if a == nil || m.Stream == nil && limit > 0 || m.ID < FirstAppMethodID || m.Name == ForwardOpen {
		return
	}
	e.right = &rightWatch{method: m, args: args, version: version, at: time.Now()}
	if !c.rightsOn {
		c.rightsOn = true
		go lookAtRights(c)
	}
}

func lookAtRights(c *RPCConn) {
	a := c.cfg.Access
	look, ask := a.Look, a.Ask
	if look <= 0 {
		look = RightsLook
	}
	if ask <= 0 {
		ask = RightsAsk
	}
	t := time.NewTicker(look)
	defer t.Stop()
	for {
		select {
		case <-c.done:
			return
		case <-t.C:
		}
		var watched []*callEntry
		c.mu.Lock()
		for _, e := range c.in {
			if e.right != nil && CallActive(e.st) {
				watched = append(watched, e)
			}
		}
		c.rightsOn = len(watched) > 0
		c.mu.Unlock()
		if len(watched) == 0 {
			return
		}
		for _, e := range watched {
			w := e.right
			version := rightsVersion(c)
			if version == w.version && time.Since(w.at) < ask {
				continue
			}
			switch r := rightAgain(c, w); {
			case w.undecided.goesOn(r):
			case r == rightAllow:
				w.version, w.at = version, time.Now()
			default:
				endedRight(c, r, w.method.Name)
				failEntry(c, e, CodeForbidden)
			}
		}
	}
}

func rightAgain(c *RPCConn, w *rightWatch) right {
	c.mu.Lock()
	checkAdmission(c)
	open := c.admitted || runsUnadmitted(c, w.method.ID)
	c.mu.Unlock()
	if !open {
		return rightDeny
	}
	return permitted(c, w.method, w.args)
}
