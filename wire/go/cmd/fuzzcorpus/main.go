// fuzzcorpus schreibt ../vectors/fuzz-corpus.json aus dem Korpus von `go test -fuzz`
// (Phase 2, Schritt 2.7): für jede Eingabe, ob die Go-Bibliothek sie annimmt, und die
// neu codierten Bytes. TS und Rust prüfen damit, dass alle drei Sprachen dieselben
// Eingaben gleich behandeln.
//
//	go test -run '^$' -fuzz '^FuzzValue$' -fuzztime 60s .   (je Ziel)
//	go run ./cmd/fuzzcorpus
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
	"sort"
	"strconv"
	"strings"

	wire "alligator-wire"
)

// höchstens so viele Eingaben pro Ziel, die kürzesten zuerst
const perTarget = 400

type entry struct {
	Hex       string `json:"hex"`
	Initiator *bool  `json:"initiator,omitempty"`
	Profile   string `json:"profile,omitempty"`
	OK        bool   `json:"ok"`
	Re        string `json:"re,omitempty"`
}

// readCorpus liest die Dateien im Format „go test fuzz v1“.
func readCorpus(dir string) [][]any {
	files, err := os.ReadDir(dir)
	if err != nil {
		log.Fatalf("%s: %v (erst `go test -fuzz` laufen lassen)", dir, err)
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
	if len(out) > perTarget {
		out = out[:perTarget]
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
		if v, err = wire.DecodeValue(b); err == nil {
			re, err = wire.EncodeValue(v)
		}
	case "frames":
		var fs []wire.Frame
		if fs, err = wire.DecodeFrames(b); err == nil {
			re, err = wire.EncodeFrames(fs...)
		}
	case "manifest":
		var ms []wire.Method
		if ms, err = wire.DecodeManifest(b); err == nil {
			re, err = wire.EncodeManifest(ms)
		}
	case "hello":
		initiator, profile, name := mode&1 != 0, wire.ProfileClassic, "classic"
		if mode&2 != 0 {
			profile, name = wire.ProfilePQ, "pq"
		}
		e.Initiator, e.Profile = &initiator, name
		var h wire.Hello
		if h, err = wire.DecodeHello(b, initiator, profile); err == nil {
			re, err = wire.EncodeHello(h, initiator)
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
	base := filepath.Join(strings.TrimSpace(string(out)), "fuzz", "alligator-wire")
	doc := map[string]any{
		"comment": []string{
			"Alligator Wire v2, Eingaben aus dem Go-Fuzzkorpus (Phase 2, Schritt 2.7). Erzeugt mit go/cmd/fuzzcorpus.",
			"Jede Sprache decodiert hex: ok sagt, ob angenommen; re sind die Bytes, die der Encoder daraus macht.",
			"value, frames, manifest: re = hex (kanonisch, SPEC 5.4). hello: re ist die stabile Codierung (SPEC 4 ignoriert Inhalt und Länge von pad).",
		},
	}
	total := 0
	for _, t := range []struct{ name, dir string }{{"value", "FuzzValue"}, {"frames", "FuzzFrames"}, {"hello", "FuzzHello"}, {"manifest", "FuzzManifest"}} {
		var list []entry
		for _, args := range readCorpus(filepath.Join(base, t.dir)) {
			mode := byte(0)
			if len(args) > 1 {
				mode = args[1].(byte)
			}
			list = append(list, reEncode(t.name, args[0].([]byte), mode))
		}
		doc[t.name] = list
		total += len(list)
	}
	b, err := json.MarshalIndent(doc, "", "  ")
	if err != nil {
		log.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join("..", "vectors", "fuzz-corpus.json"), append(b, '\n'), 0o644); err != nil {
		log.Fatal(err)
	}
	fmt.Printf("%d Eingaben nach vectors/fuzz-corpus.json\n", total)
}
