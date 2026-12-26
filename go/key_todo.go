package alligator

// renewals.todo next to node.json (SPEC 2.6, 11.4): whether this node came into the network as a
// guest or is one that never becomes a guest, and whom it is to exclude or has excluded. Same bytes
// as js/src/key-todo.ts and rust/src/key_todo.rs. In a running node the lock of NodeSetup guards the
// list and its file.

import (
	"errors"
	"os"
	"path/filepath"
	"slices"
)

// KeyTodoFile is the name of the file next to node.json.
const KeyTodoFile = "renewals.todo"

// ErrKeyTodo: a broken renewals.todo.
var ErrKeyTodo = errors.New(KeyTodoFile + " is broken")

// KeyTodoState says what is to be done about a peer, as in the file.
type KeyTodoState uint8

const (
	// KeyTodoWait: it is excluded with the next renewal.
	KeyTodoWait KeyTodoState = iota
	// KeyTodoSoon: one of the own devices is lost.
	KeyTodoSoon
	// KeyTodoDone: it is excluded, and only its peer ID is kept, because the renewal has a hash.
	KeyTodoDone
)

// KeyTodoPeer is a peer to exclude or excluded by this node; Since is Unix time in ms.
type KeyTodoPeer struct {
	Peer  PeerID
	Since uint64
	State KeyTodoState
}

// KeyTodo is the content of renewals.todo.
type KeyTodo struct {
	// Guest: somebody else renews the key: this node or the device that brought it in was invited.
	Guest bool
	// Founder: this node never becomes a guest: others came into the network through it, or it has
	// own devices. It is written down, because the records that showed it can go (revoked, expired,
	// deleted). Never together with Guest.
	Founder bool
	// Peers are in the order they came, no peer twice.
	Peers []KeyTodoPeer
}

// EncodeKeyTodo is [2, guest, founder, [* [peer-id, since, state]]] (appendix C).
func EncodeKeyTodo(t KeyTodo) ([]byte, error) {
	peers := make([]any, len(t.Peers))
	for i, p := range t.Peers {
		peers[i] = []any{[]byte(p.Peer), p.Since, uint64(p.State)}
	}
	return EncodeValue([]any{uint64(2), t.Guest, t.Founder, peers})
}

// DecodeKeyTodo reads the content of renewals.todo, also the form before 0.163 ([1, guest, peers]);
// ErrKeyTodo if it is broken.
func DecodeKeyTodo(b []byte) (KeyTodo, error) {
	v, err := DecodeValue(b)
	a, ok := v.([]any)
	if err != nil || !ok || len(a) < 3 {
		return KeyTodo{}, ErrKeyTodo
	}
	switch {
	case a[0] == uint64(1) && len(a) == 3:
		a = []any{a[0], a[1], false, a[2]}
	case a[0] == uint64(2) && len(a) == 4:
	default:
		return KeyTodo{}, ErrKeyTodo
	}
	guest, ok1 := a[1].(bool)
	founder, ok2 := a[2].(bool)
	peers, ok3 := a[3].([]any)
	if !ok1 || !ok2 || !ok3 || (guest && founder) || len(peers) > MaxRenewalMarks {
		return KeyTodo{}, ErrKeyTodo
	}
	t := KeyTodo{Guest: guest, Founder: founder}
	for _, x := range peers {
		p, ok := keyTodoPeer(x)
		if !ok {
			return KeyTodo{}, ErrKeyTodo
		}
		t.Peers = append(t.Peers, p)
	}
	return t, nil
}

func keyTodoPeer(v any) (KeyTodoPeer, bool) {
	a, ok := v.([]any)
	if !ok || len(a) != 3 {
		return KeyTodoPeer{}, false
	}
	b, ok1 := a[0].([]byte)
	since, ok2 := renewalUint(a[1])
	state, ok3 := a[2].(uint64)
	if !ok1 || !ok2 || !ok3 || state > uint64(KeyTodoDone) {
		return KeyTodoPeer{}, false
	}
	peer, err := ParsePeerID(b)
	return KeyTodoPeer{Peer: peer, Since: since, State: KeyTodoState(state)}, err == nil
}

// LoadKeyTodo reads the file in the folder of node.json; without one nobody is waiting, and what the
// node is has to be settled (NoteRole).
func LoadKeyTodo(dir string) (KeyTodo, error) {
	b, err := os.ReadFile(filepath.Join(dir, KeyTodoFile))
	if errors.Is(err, os.ErrNotExist) {
		return KeyTodo{}, nil
	}
	if err != nil {
		return KeyTodo{}, err
	}
	return DecodeKeyTodo(b)
}

// SaveKeyTodo writes the file as SaveKeyRing does.
func SaveKeyTodo(dir string, t KeyTodo) error {
	b, err := EncodeKeyTodo(t)
	if err != nil {
		return err
	}
	return WritePrivate(filepath.Join(dir, KeyTodoFile), b)
}

// noteFounder: others came into the network through this node, or it has an own device: from now on
// it never becomes a guest. A guest stays one.
func noteFounder(dir string, t *KeyTodo) error {
	if t.Guest || t.Founder {
		return nil
	}
	t.Founder = true
	return SaveKeyTodo(dir, *t)
}

// PutKeyTodo enters a peer or changes its entry; the oldest done ones go first when there are too
// many.
func PutKeyTodo(t *KeyTodo, p KeyTodoPeer) {
	DropKeyTodo(t, p.Peer)
	t.Peers = append(t.Peers, p)
	for len(t.Peers) > MaxRenewalMarks {
		i := max(slices.IndexFunc(t.Peers, func(x KeyTodoPeer) bool { return x.State == KeyTodoDone }), 0)
		t.Peers = slices.Delete(t.Peers, i, i+1)
	}
}

// DropKeyTodo takes a peer out; false if it was not there.
func DropKeyTodo(t *KeyTodo, peer PeerID) bool {
	i := slices.IndexFunc(t.Peers, func(x KeyTodoPeer) bool { return x.Peer == peer })
	if i >= 0 {
		t.Peers = slices.Delete(t.Peers, i, i+1)
	}
	return i >= 0
}

// waitingPeers are those still to be excluded.
func waitingPeers(t *KeyTodo) []KeyTodoPeer {
	return slices.DeleteFunc(slices.Clone(t.Peers), func(x KeyTodoPeer) bool { return x.State == KeyTodoDone })
}
