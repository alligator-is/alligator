// Command noisecheck plays handshakes with the library flynn/noise for interop/noise.ts, which compares
// them with the own implementation in TypeScript (PLANUNG ZN). One JSON object per line in, one out;
// all bytes as hex. What the library does stands here without a detour through this module, except for
// `first`: there it is the search for the fitting appKey (SPEC 2.6) that is compared.
package main

import (
	"bufio"
	"bytes"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"os"

	"github.com/flynn/noise"

	"alligator.is/go"
)

type hexBytes []byte

func (b hexBytes) MarshalJSON() ([]byte, error) { return json.Marshal(hex.EncodeToString(b)) }

func (b *hexBytes) UnmarshalJSON(raw []byte) error {
	var s string
	if err := json.Unmarshal(raw, &s); err != nil {
		return err
	}
	v, err := hex.DecodeString(s)
	*b = v
	return err
}

type task struct {
	Op       string
	Prologue hexBytes
	// Private static and ephemeral keys of the initiator and the responder.
	Si, Ei, Sr, Er hexBytes
	P1, P2         hexBytes
	// Messages to read, perhaps damaged.
	M1, M2 hexBytes
	// Plaintexts after the handshake, in turn from the initiator and the responder.
	Data []hexBytes
	// `first`: seed of the responder and the keys to try.
	Seed    hexBytes
	AppKeys []string
}

type answer struct {
	Ok     bool       `json:"ok"`
	P      hexBytes   `json:"p"`
	M1     hexBytes   `json:"m1"`
	M2     hexBytes   `json:"m2"`
	H      hexBytes   `json:"h"`
	Data   []hexBytes `json:"data"`
	AppKey string     `json:"appKey"`
}

var suite = noise.NewCipherSuite(noise.DH25519, noise.CipherChaChaPoly, noise.HashBLAKE2s)

func pair(private []byte) noise.DHKey {
	k, err := noise.DH25519.GenerateKeypair(bytes.NewReader(private))
	if err != nil {
		panic(err)
	}
	return k
}

func start(t *task, initiator bool) *noise.HandshakeState {
	c := noise.Config{CipherSuite: suite, Pattern: noise.HandshakeIK, Initiator: initiator, Prologue: t.Prologue}
	if initiator {
		c.StaticKeypair, c.PeerStatic, c.Random = pair(t.Si), pair(t.Sr).Public, bytes.NewReader(t.Ei)
	} else {
		c.StaticKeypair, c.Random = pair(t.Sr), bytes.NewReader(t.Er)
	}
	hs, err := noise.NewHandshakeState(c)
	if err != nil {
		panic(err)
	}
	return hs
}

// whole is a handshake with both sides here, and the messages after it.
func whole(t *task) (a answer, err error) {
	i, r := start(t, true), start(t, false)
	if a.M1, _, _, err = i.WriteMessage(nil, t.P1); err != nil {
		return a, err
	}
	if _, _, _, err = r.ReadMessage(nil, a.M1); err != nil {
		return a, err
	}
	var send, recv *noise.CipherState
	if a.M2, send, recv, err = r.WriteMessage(nil, t.P2); err != nil {
		return a, err
	}
	if _, _, _, err = i.ReadMessage(nil, a.M2); err != nil {
		return a, err
	}
	a.H = r.ChannelBinding()
	for n, p := range t.Data {
		cs := send
		if n%2 == 1 {
			cs = recv
		}
		c, err := cs.Encrypt(nil, nil, p)
		if err != nil {
			return a, err
		}
		a.Data = append(a.Data, c)
	}
	return a, nil
}

func do(t *task) (a answer, err error) {
	switch t.Op {
	case "whole":
		return whole(t)
	case "read1": // as responder
		r := start(t, false)
		if a.P, _, _, err = r.ReadMessage(nil, t.M1); err != nil {
			return a, err
		}
		a.M2, _, _, err = r.WriteMessage(nil, t.P2)
		a.H = r.ChannelBinding()
		return a, err
	case "read2": // as initiator
		i := start(t, true)
		if _, _, _, err = i.WriteMessage(nil, t.P1); err != nil {
			return a, err
		}
		a.P, _, _, err = i.ReadMessage(nil, t.M2)
		a.H = i.ChannelBinding()
		return a, err
	case "first":
		_, p, key, err := alligator.ReadFirstMessage(alligator.HandshakeConfig{Profile: alligator.ProfileClassic, Seed: t.Seed}, t.AppKeys, t.M1)
		return answer{P: p, AppKey: key}, err
	}
	panic("unknown op " + t.Op)
}

func main() {
	in := bufio.NewReaderSize(os.Stdin, 1<<20)
	dec, out := json.NewDecoder(in), bufio.NewWriter(os.Stdout)
	enc := json.NewEncoder(out)
	for {
		var t task
		if err := dec.Decode(&t); err != nil {
			break
		}
		a, err := do(&t)
		if err != nil {
			a = answer{} // the reason does not matter: SPEC 4
		}
		a.Ok = err == nil
		if err := enc.Encode(a); err != nil {
			fmt.Fprintln(os.Stderr, err)
			os.Exit(1)
		}
		out.Flush()
	}
}
