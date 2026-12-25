package alligator

// What changes with the keys of a running node (SPEC 2.6): somebody has put a newer renewals.key
// next to node.json, the time of a switch comes near, or a peer is excluded. Same behaviour as
// js/src/key-watch.ts and rust/src/key_watch.rs.

import (
	"bytes"
	"encoding/hex"
	"maps"
	"os"
	"slices"
	"strings"
	"sync"
	"time"
)

// KeyWatchEvery is how often a node looks at renewals.key and at the time.
const KeyWatchEvery = 10 * time.Second

// KeyWatchOptions is what StartKeyWatch needs.
type KeyWatchOptions struct {
	Keys *NodeKeys
	// File is the path of renewals.key.
	File string
	// Changed: the ring says something new: whoever is excluded now has to go.
	Changed func()
	// Names: the network keys under which the node publishes are others than before.
	Names func()
	// Tick is for tests; 0 = KeyWatchEvery.
	Tick time.Duration
}

// KeyWatch is the watch of a running node; StopKeyWatch ends it.
type KeyWatch struct {
	Options KeyWatchOptions

	stop    chan struct{}
	once    sync.Once
	ticking sync.WaitGroup

	mu        sync.Mutex  // for everything below; not held while Changed and Names run
	seen      os.FileInfo // state of the file when it was read or written last; nil = there was none
	published string      // what Names was called for last
}

// StartKeyWatch starts to look. The first look reads the file in any case: it may be another one
// than when the node loaded it.
func StartKeyWatch(o KeyWatchOptions) *KeyWatch {
	w := &KeyWatch{Options: o, stop: make(chan struct{}), published: publishedNames(o.Keys)}
	tick := o.Tick
	if tick == 0 {
		tick = KeyWatchEvery
	}
	w.ticking.Go(func() {
		t := time.NewTicker(tick)
		defer t.Stop()
		for {
			select {
			case <-w.stop:
				return
			case <-t.C:
				KeyWatchTick(w)
			}
		}
	})
	return w
}

// StopKeyWatch ends the watch and waits until a look that runs is over. Calling it more than once
// does nothing.
func StopKeyWatch(w *KeyWatch) {
	w.once.Do(func() { close(w.stop) })
	w.ticking.Wait()
}

// KeyWatchTick looks now: reads the file if it is another one, and tells what has changed.
func KeyWatchTick(w *KeyWatch) {
	w.mu.Lock()
	news := false
	if state := keyFileState(w.Options.File); !sameKeyFile(state, w.seen) {
		w.seen = state
		news = state != nil && readNewerRing(w)
	}
	w.mu.Unlock()
	if news {
		w.Options.Changed()
	}
	names := publishedNames(w.Options.Keys)
	w.mu.Lock()
	other := names != w.published
	w.published = names
	w.mu.Unlock()
	if other {
		w.Options.Names()
	}
}

// KeysChanged: the ring has something new from elsewhere than the file: it is written, and what
// follows from it is done.
func KeysChanged(w *KeyWatch) {
	w.mu.Lock()
	writeKeyRing(w)
	w.mu.Unlock()
	w.Options.Changed()
	KeyWatchTick(w)
}

// keyFileState is the state of the file; nil if there is none or nobody may look at it.
func keyFileState(file string) os.FileInfo {
	s, err := os.Stat(file)
	if err != nil {
		return nil
	}
	os.SameFile(s, s) // Windows looks for the ID of the file only when it is needed: now
	return s
}

func sameKeyFile(a, b os.FileInfo) bool {
	if a == nil || b == nil {
		return a == nil && b == nil
	}
	return a.ModTime().Equal(b.ModTime()) && a.Size() == b.Size() && os.SameFile(a, b)
}

func publishedNames(k *NodeKeys) string {
	var names []string
	for _, kNet := range AnnounceKeys(k, 0, SwitchAhead) {
		names = append(names, hex.EncodeToString(kNet))
	}
	return strings.Join(names, ",")
}

// readNewerRing takes over what the file says beyond the ring; true if there was something new. A
// broken file is no reason to stop a running node; at the next start it would be. An older one gets
// back what it does not know. The caller holds w.mu.
func readNewerRing(w *KeyWatch) bool {
	k := w.Options.Keys
	from, err := LoadKeyRing(w.Options.File, NodeRing(k).Start)
	if err != nil {
		return false
	}
	news := false
	ChangeRing(k, func(r *KeyRing) { news = MergeKeyRing(r, from, keysNowMs(k)) })
	inFile, err1 := EncodeKeyRing(from)
	known, err2 := EncodeKeyRing(NodeRing(k))
	if err1 == nil && err2 == nil && !bytes.Equal(inFile, known) {
		writeKeyRing(w)
	}
	return news
}

// MergeKeyRing adds the renewals of another ring of the same network to r; true if there was
// something new. Whoever may write the file is trusted, as at the start.
func MergeKeyRing(r, from *KeyRing, nowMs uint64) bool {
	raw := append([]string{from.Start}, slices.Sorted(maps.Values(from.Keys))...)
	news := false
	for _, x := range from.Renewals {
		if TakeRenewal(r, x.Entry, raw, nowMs, func(Renewal, RenewalEntry) bool { return true }) == "ok" {
			news = true
		}
	}
	return news
}

// writeKeyRing writes the ring to the file. If that is not possible, e.g. with a secret of
// Kubernetes, the ring stays in memory until the end. The caller holds w.mu.
func writeKeyRing(w *KeyWatch) {
	if SaveKeyRing(w.Options.File, NodeRing(w.Options.Keys)) == nil {
		w.seen = keyFileState(w.Options.File)
	}
}
