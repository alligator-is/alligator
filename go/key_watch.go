package alligator

// What changes with the keys of a running node (SPEC 2.6): somebody has put a newer renewals.key
// next to node.json, the time of a switch comes near, or a peer is excluded. Same behaviour as
// js/src/key-watch.ts and rust/src/key_watch.rs.

import (
	"bytes"
	"encoding/hex"
	"errors"
	"os"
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
	// Read: the same, and it came from the file: the connected peers do not know it yet; optional.
	Read func()
	// Duty: with every look by itself: what else may be due; optional. An error there waits for the
	// next one.
	Duty func() error
	// Names: the network keys under which the node publishes are others than before.
	Names func()
	// Firm: whose renewals stay whatever others say, see FirmIDs; optional.
	Firm func() [][]byte
	// Tick is for tests; 0 = KeyWatchEvery.
	Tick time.Duration
}

// KeyWatch is the watch of a running node; StopKeyWatch ends it.
type KeyWatch struct {
	Options KeyWatchOptions

	stop    chan struct{}
	once    sync.Once
	ticking sync.WaitGroup

	mu     sync.Mutex // for everything below; not held while the functions of Options run
	looked bool       // the first look is over
	seen   keyFile    // state of the file when it was read or written last
	// The ring has something the file lacks. If it cannot be written now, e.g. because another program has
	// the file open: with every look again.
	unwritten bool
	broken    bool   // the file could not be decoded in the state of seen
	published string // what Names was called for last
}

// keyFile is what tells one state of the file from another.
type keyFile struct {
	info   os.FileInfo // nil if there is none
	locked bool        // not to be read at this moment, e.g. while somebody replaces it: next time
}

// StartKeyWatch starts to look. The first look compares ring and file in any case: the file may be
// another one than when the node loaded it, and the ring may have heard of something since.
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
				if o.Duty != nil {
					o.Duty() // e.g. a file that is locked at this moment
				}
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
	var firm [][]byte
	if w.Options.Firm != nil {
		firm = w.Options.Firm()
	}
	w.mu.Lock()
	state := keyFileState(w.Options.File)
	news, read := false, !state.locked
	same := w.looked && sameKeyFile(state, w.seen)
	// Gone, or broken and still the same as at the last look: with the next start the node would know
	// nothing of a renewal, or not start at all.
	gone := state.info == nil && !state.locked
	if w.looked && (gone || same && w.broken) && len(NodeRing(w.Options.Keys).Renewals) > 0 {
		w.unwritten = true
	}
	if !same {
		first := !w.looked
		w.looked, w.seen, w.broken = true, state, false
		if !state.locked && (first || state.info != nil) {
			news, read = readNewerRing(w, firm)
		}
	}
	// never over a file that says something this node has not read
	if w.unwritten && read {
		writeKeyRing(w)
	}
	w.mu.Unlock()
	if news {
		w.Options.Changed()
		if w.Options.Read != nil {
			w.Options.Read()
		}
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
	w.unwritten = true
	w.mu.Unlock()
	w.Options.Changed()
	KeyWatchTick(w)
}

func keyFileState(file string) keyFile {
	s, err := os.Stat(file)
	if err != nil {
		return keyFile{locked: !errors.Is(err, os.ErrNotExist)}
	}
	os.SameFile(s, s) // Windows looks for the ID of the file only when it is needed: now
	return keyFile{info: s}
}

func sameKeyFile(a, b keyFile) bool {
	if a.info == nil || b.info == nil {
		return a.info == nil && b.info == nil && a.locked == b.locked
	}
	return a.info.ModTime().Equal(b.info.ModTime()) && a.info.Size() == b.info.Size() && os.SameFile(a.info, b.info)
}

func publishedNames(k *NodeKeys) string {
	var names []string
	for _, kNet := range AnnounceKeys(k, 0, SwitchAhead) {
		names = append(names, hex.EncodeToString(kNet))
	}
	return strings.Join(names, ",")
}

// readNewerRing takes over what the file says beyond the ring: whether there was something new, and
// whether it could be read. A broken file is no reason to stop a running node; at the next start it would
// be. Perhaps somebody is just copying it: it is only replaced if it has not changed by the next look. An
// older one gets back what it does not know. One that cannot be opened now is read with the next look: on
// Windows Go cannot do it while somebody is just replacing it. The caller holds w.mu.
func readNewerRing(w *KeyWatch, firm [][]byte) (news, read bool) {
	k := w.Options.Keys
	from, err := LoadKeyRing(w.Options.File, NodeRing(k).Start)
	if err != nil {
		if errors.Is(err, ErrRenewalsFile) {
			w.broken = true
		} else {
			w.seen = keyFile{locked: true}
		}
		return false, false
	}
	ChangeRing(k, func(r *KeyRing) { news = MergeKeyRing(r, from, keysNowMs(k), firm) })
	inFile, err1 := EncodeKeyRing(from)
	known, err2 := EncodeKeyRing(NodeRing(k))
	if err1 == nil && err2 == nil && !bytes.Equal(inFile, known) {
		w.unwritten = true
	}
	return news, true
}

// writeKeyRing writes the ring to the file; if that is not possible now, once more with every look. A
// secret of Kubernetes is never writable: then the ring stays in memory until the end. The caller holds
// w.mu.
func writeKeyRing(w *KeyWatch) {
	if SaveKeyRing(w.Options.File, NodeRing(w.Options.Keys)) == nil {
		w.unwritten, w.broken, w.seen = false, false, keyFileState(w.Options.File)
	}
}
