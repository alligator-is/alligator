package alligator

// Whether the own entry is still in the DHT (SPEC 2.4, PLANUNG KU1). Servers keep entries only in
// memory and give them on to nobody: when those that took it are replaced or start again, nobody
// finds the node until it publishes the next time. So the node asks one of them now and then, and
// soon after a sign that something has happened to one.
//
// Used by the loop in dht_run.go. Same behaviour as js/src/dht-kept.ts and rust/src/dht_kept.rs.

import (
	"bytes"
	"context"
	"slices"
	"sync"
	"time"
)

const (
	// DHTLook: one of the servers with the entry is asked about this often.
	DHTLook = 5 * time.Minute
	// DHTSignSpread: after a sign within this time, because many nodes see the same one.
	DHTSignSpread = 10 * time.Second
	// DHTSignMin: after a sign at the earliest so long after the entry went out.
	DHTSignMin = time.Minute
)

// dhtPlaced is the entry of one day as it went out.
type dhtPlaced struct {
	day     uint32
	target  []byte
	seq     uint64
	at      int64     // when that was (clock)
	takers  []DHTNode // the servers that took it
	watched []DHTNode // those of them that are contacts and have given no sign yet
}

// dhtLonger says how much longer the node waits when the entry was gone so many times in a row: twice
// as long from the second time on. Once is normal, all servers may be replaced one after the other;
// but servers that throw the entry away must not make the node publish all the time.
func dhtLonger(wait time.Duration, losses int) time.Duration {
	return wait << min(max(losses-1, 0), 10)
}

// DHTLookWait is the waiting time until the next look, random in [0, 1): 4 to 6 min.
func DHTLookWait(losses int, random float64) time.Duration {
	wait := min(dhtLonger(DHTLook, losses), DHTPublishEvery)
	return wait*4/5 + time.Duration(random*float64(wait*2/5))
}

// dhtSignAt is the same after a sign: when at the earliest (clock).
func dhtSignAt(p *dhtPlaced, losses int, clock int64, random float64) int64 {
	soon := clock + int64(random*float64(DHTSignSpread.Milliseconds()))
	return max(soon, p.at+dhtLonger(DHTSignMin, losses).Milliseconds())
}

// dhtWell: the server is a contact under this address that has answered the last request.
func dhtWell(t *DHTTable, n DHTNode) bool {
	b := dhtBucketOf(t, n.ID)
	if b == nil {
		return false
	}
	i := dhtIndexOf(b.Contacts, n.ID)
	return i >= 0 && b.Contacts[i].Fails == 0 && b.Contacts[i].Moved == nil && dhtSameAddress(b.Contacts[i].Node, n)
}

// dhtPlace notes who took the entry.
func dhtPlace(s *DHTService, day uint32, target []byte, seq uint64, takers []DHTNode) *dhtPlaced {
	s.mu.Lock()
	defer s.mu.Unlock()
	p := &dhtPlaced{day: day, target: target, seq: seq, at: dhtClock(s), takers: takers}
	for _, n := range takers {
		if dhtWell(s.table, n) {
			p.watched = append(p.watched, n)
		}
	}
	return p
}

// dhtWithout is the same without a server that is to be forgotten (14.4); nil if no other has the
// entry. A copy, because the loop may be asking the servers just now.
func dhtWithout(p *dhtPlaced, peer PeerID) *dhtPlaced {
	is := func(n DHTNode) bool { return n.PeerID == peer }
	q := *p
	q.takers = slices.DeleteFunc(slices.Clone(p.takers), is)
	q.watched = slices.DeleteFunc(slices.Clone(p.watched), is)
	if len(q.takers) == 0 {
		return nil
	}
	return &q
}

// dhtSign: one of the servers has not answered, has another address or is no contact any more. Each
// counts once.
func dhtSign(s *DHTService, p *dhtPlaced) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	before := len(p.watched)
	p.watched = slices.DeleteFunc(p.watched, func(n DHTNode) bool { return !dhtWell(s.table, n) })
	return len(p.watched) < before
}

// dhtStillKept asks one of the servers for the entry; if it has it no longer or does not answer, all
// others. False: fewer than half still have it. No answer proves nothing, but publishing once too
// often does no harm.
func dhtStillKept(ctx context.Context, s *DHTService, p *dhtPlaced, random float64) bool {
	o := s.Options
	valid := func(r DHTReply) bool {
		if r.Entry == nil {
			return true
		}
		_, why := OpenDHTEntry(*r.Entry, o.KNet, o.Identity.PeerID, p.day, dhtNowMs(s))
		return why == ""
	}
	has := func(n DHTNode) bool {
		to := DHTAddress{IP: n.IP, Port: n.Port, PeerID: n.PeerID}
		a, err := dhtAskValid(ctx, s, to, DHTQuery{Kind: DHTFindValue, Target: bytes.Clone(p.target)}, valid)
		return err == nil && a.Reply.Entry != nil && a.Reply.Entry.Seq >= p.seq
	}
	first := min(int(random*float64(len(p.takers))), len(p.takers)-1)
	if has(p.takers[first]) {
		return true
	}
	var mu sync.Mutex
	var asks sync.WaitGroup
	kept := 0
	for i, n := range p.takers {
		if i == first {
			continue
		}
		asks.Go(func() {
			if has(n) {
				mu.Lock()
				kept++
				mu.Unlock()
			}
		})
	}
	asks.Wait()
	return kept*2 >= len(p.takers)
}
