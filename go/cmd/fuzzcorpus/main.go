// fuzzcorpus writes ../spec/vectors/fuzz-corpus.json from the corpus of `go test -fuzz`
// (phase 2, step 2.7): for each input, whether the Go library accepts it, and the
// re-encoded bytes. TS and Rust use it to check that all three languages treat the
// same inputs the same way.
//
//	go test -run '^$' -fuzz '^FuzzValue$' -fuzztime 60s .   (per target)
//	go run ./cmd/fuzzcorpus [target …]   (only these targets are read again)
package main

import (
	"bufio"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"log"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"sort"
	"strconv"
	"strings"

	alligator "alligator.is/go"
)

// at most this many inputs per target, the shortest first
const perTarget = 400

// The inputs of the DHT are long, and the shortest ones are all rejected: at most this many
// rejected and accepted ones.
const (
	dhtRejected = 200
	dhtAccepted = 20
)

type entry struct {
	Hex       string `json:"hex"`
	Initiator *bool  `json:"initiator,omitempty"`
	Profile   string `json:"profile,omitempty"`
	OK        bool   `json:"ok"`
	Re        string `json:"re,omitempty"`
	Text      string `json:"text,omitempty"`
}

// readCorpus reads the files in the format "go test fuzz v1"; nil if there are none.
func readCorpus(dir string) [][]any {
	files, err := os.ReadDir(dir)
	if err != nil {
		return nil
	}
	var out [][]any
	for _, f := range files {
		fh, err := os.Open(filepath.Join(dir, f.Name()))
		if err != nil {
			log.Fatal(err)
		}
		var args []any
		sc := bufio.NewScanner(fh)
		sc.Buffer(make([]byte, 1<<20), 1<<24)
		for sc.Scan() {
			line := sc.Text()
			switch {
			case strings.HasPrefix(line, "[]byte(") && strings.HasSuffix(line, ")"):
				s, err := strconv.Unquote(line[7 : len(line)-1])
				if err != nil {
					log.Fatalf("%s: %v", f.Name(), err)
				}
				args = append(args, []byte(s))
			case strings.HasPrefix(line, "byte(") && strings.HasSuffix(line, ")"):
				r, _, _, err := strconv.UnquoteChar(line[6:len(line)-2], '\'')
				if err != nil {
					log.Fatalf("%s: %v", f.Name(), err)
				}
				args = append(args, byte(r))
			}
		}
		fh.Close()
		out = append(out, args)
	}
	sort.Slice(out, func(i, j int) bool {
		a, b := out[i][0].([]byte), out[j][0].([]byte)
		if len(a) != len(b) {
			return len(a) < len(b)
		}
		return hex.EncodeToString(a) < hex.EncodeToString(b)
	})
	return out
}

// limit keeps the shortest inputs of a target (list is sorted by length).
func limit(target string, list []entry) []entry {
	left := map[bool]int{false: dhtRejected, true: dhtAccepted}
	if !strings.HasPrefix(target, "dht_") {
		return list[:min(len(list), perTarget)]
	}
	var out []entry
	for _, e := range list {
		if left[e.OK] > 0 {
			left[e.OK]--
			out = append(out, e)
		}
	}
	return out
}

func reEncode(target string, b []byte, mode byte) entry {
	e := entry{Hex: hex.EncodeToString(b)}
	var re []byte
	var err error
	switch target {
	case "value":
		var v any
		if v, err = alligator.DecodeValue(b); err == nil {
			re, err = alligator.EncodeValue(v)
		}
	case "frames":
		var fs []alligator.Frame
		if fs, err = alligator.DecodeFrames(b); err == nil {
			re, err = alligator.EncodeFrames(fs...)
		}
	case "manifest":
		var ms []alligator.Method
		if ms, err = alligator.DecodeManifest(b); err == nil {
			re, err = alligator.EncodeManifest(ms)
		}
	case "multiaddr":
		var s string
		if s, err = alligator.MultiaddrText(b); err == nil {
			e.Text = s
			re, err = alligator.ParseMultiaddr(s)
		}
	case "dht_message":
		var m alligator.DHTMessage
		if m, err = alligator.DecodeDHTMessage(b); err == nil {
			if m.Request != nil {
				re, err = alligator.EncodeDHTRequest(*m.Request)
			} else {
				re, err = alligator.EncodeDHTAnswer(*m.Answer)
			}
		}
	case "dht_entry":
		var d alligator.DHTEntry
		if d, err = alligator.DecodeDHTEntry(b); err == nil {
			re, err = alligator.EncodeDHTEntry(d)
		}
	case "hello":
		initiator, profile, name := mode&1 != 0, alligator.ProfileClassic, "classic"
		if mode&2 != 0 {
			profile, name = alligator.ProfilePQ, "pq"
		}
		e.Initiator, e.Profile = &initiator, name
		var h alligator.Hello
		if h, err = alligator.DecodeHello(b, initiator, profile); err == nil {
			re, err = alligator.EncodeHello(h, initiator)
		}
	}
	if err == nil {
		e.OK, e.Re = true, hex.EncodeToString(re)
	}
	return e
}

func main() {
	out, err := exec.Command("go", "env", "GOCACHE").Output()
	if err != nil {
		log.Fatal(err)
	}
	base := filepath.Join(strings.TrimSpace(string(out)), "fuzz", "alligator.is", "go")
	doc := map[string]any{
		"comment": []string{
			"Alligator v2, inputs from the Go fuzz corpus (phase 2, step 2.7). Generated with go/cmd/fuzzcorpus.",
			"Each language decodes hex: ok says whether it is accepted; re are the bytes the encoder makes from it.",
			"value, frames, manifest, dht_message, dht_entry: re = hex (canonical, SPEC 5.4). hello: re is the stable encoding (SPEC 4 ignores content and length of pad).",
			"multiaddr: text is the canonical text form (SPEC 2), re = hex of the text read again.",
		},
	}
	// Targets without a local corpus, or not named, keep their entries from the existing file.
	path := filepath.Join("..", "spec", "vectors", "fuzz-corpus.json")
	old := map[string]json.RawMessage{}
	if raw, err := os.ReadFile(path); err == nil {
		if err := json.Unmarshal(raw, &old); err != nil {
			log.Fatal(err)
		}
	}
	total := 0
	for _, t := range []struct{ name, dir string }{{"value", "FuzzValue"}, {"frames", "FuzzFrames"}, {"hello", "FuzzHello"}, {"manifest", "FuzzManifest"}, {"multiaddr", "FuzzMultiaddr"}, {"dht_message", "FuzzDHTMessage"}, {"dht_entry", "FuzzDHTEntry"}} {
		var corpus [][]any
		if len(os.Args) == 1 || slices.Contains(os.Args[1:], t.name) {
			corpus = readCorpus(filepath.Join(base, t.dir))
		}
		if corpus == nil {
			var kept []entry
			if err := json.Unmarshal(old[t.name], &kept); err != nil || len(kept) == 0 {
				log.Fatalf("%s: no corpus (run `go test -fuzz '^%s$'` first)", t.name, t.dir)
			}
			fmt.Printf("%s: kept %d inputs\n", t.name, len(kept))
			doc[t.name] = kept
			total += len(kept)
			continue
		}
		var list []entry
		for _, args := range corpus {
			mode := byte(0)
			if len(args) > 1 {
				mode = args[1].(byte)
			}
			list = append(list, reEncode(t.name, args[0].([]byte), mode))
		}
		list = limit(t.name, list)
		doc[t.name] = list
		total += len(list)
	}
	b, err := json.MarshalIndent(doc, "", "  ")
	if err != nil {
		log.Fatal(err)
	}
	if err := os.WriteFile(path, append(b, '\n'), 0o644); err != nil {
		log.Fatal(err)
	}
	fmt.Printf("%d inputs to vectors/fuzz-corpus.json\n", total)
}
