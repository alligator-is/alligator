// Spike 3.0 (PLANUNG 5.2): Biscuit-Tokens nach SPEC 8.3 ausstellen und prüfen, gleich wie
// rust/examples/biscuit_spike.rs und js/spike/biscuit.ts.
//
//	go run ./cmd/biscuitspike issue <ordner>   # schreibt go-*.bc
//	go run ./cmd/biscuitspike verify <ordner>  # prüft alle *.bc
package main

import (
	"crypto/ed25519"
	"crypto/rand"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"time"

	"github.com/eclipse-biscuit/biscuit-go/v2"
	"github.com/eclipse-biscuit/biscuit-go/v2/datalog"
	"github.com/eclipse-biscuit/biscuit-go/v2/parser"
)

const peer = "ed01aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
const other = "ed01bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"

const authority = `holder(hex:` + peer + `);
right("echo");
right_prefix("kontakte.");
group("admins");
check if time($t), $t < 2027-06-30T00:00:00Z;`

const attenuation = `check if method($m), $m.starts_with("kontakte.");`
const v31 = `check if method($m), $m != "kontakte.geheim";`

func bombAuthority() string {
	var b strings.Builder
	b.WriteString(`holder(hex:` + peer + `); right("echo");` + "\n")
	for i := 0; i < 40; i++ {
		fmt.Fprintf(&b, "a(%d);\n", i)
	}
	b.WriteString(`p($x, $y, $z) <- a($x), a($y), a($z);`)
	return b.String()
}

type tcase struct{ name, peer, method, time string }

var cases = []tcase{
	{"echo", peer, "echo", "2026-12-20T12:00:00Z"},
	{"kontakte.list", peer, "kontakte.list", "2026-12-20T12:00:00Z"},
	{"status-gruppe", peer, "status", "2026-12-20T12:00:00Z"},
	{"fremd", peer, "fremd", "2026-12-20T12:00:00Z"},
	{"anderer-peer", other, "echo", "2026-12-20T12:00:00Z"},
	{"abgelaufen", peer, "kontakte.list", "2027-07-01T00:00:00Z"},
	{"geheim", peer, "kontakte.geheim", "2026-12-20T12:00:00Z"},
}

func authorizerCode(c tcase) string {
	return `peer(hex:` + c.peer + `); method("` + c.method + `"); time(` + c.time + `);
group_right("admins", "status");
allow if peer($p), holder($p), method($m), right($m);
allow if peer($p), holder($p), method($m), right_prefix($x), $m.starts_with($x);
allow if peer($p), holder($p), method($m), group($g), group_right($g, $m);
allow if peer($p), holder($p), method($m), group($g), group_prefix($g, $x), $m.starts_with($x);
deny if true;`
}

func rootKey() ed25519.PrivateKey {
	seed := make([]byte, 32)
	for i := range seed {
		seed[i] = 7
	}
	return ed25519.NewKeyFromSeed(seed)
}

func build(code string) (*biscuit.Biscuit, error) {
	b := biscuit.NewBuilder(rootKey())
	blk, err := parser.FromStringBlock(code)
	if err != nil {
		return nil, err
	}
	if err := b.AddBlock(blk); err != nil {
		return nil, err
	}
	return b.Build()
}

func appendBlock(t *biscuit.Biscuit, code string) (*biscuit.Biscuit, error) {
	blk, err := parser.FromStringBlock(code)
	if err != nil {
		return nil, err
	}
	bb := t.CreateBlock()
	if err := bb.AddBlock(blk); err != nil {
		return nil, err
	}
	return t.Append(rand.Reader, bb.Build())
}

func issue(dir string) error {
	write := func(name string, t *biscuit.Biscuit, err error) {
		if err != nil {
			fmt.Printf("go-%s: nicht ausgestellt: %v\n", name, err)
			return
		}
		data, err := t.Serialize()
		if err == nil {
			err = os.WriteFile(filepath.Join(dir, "go-"+name+".bc"), data, 0o644)
		}
		if err != nil {
			fmt.Printf("go-%s: %v\n", name, err)
			return
		}
		fmt.Printf("go-%s: %d Byte\n", name, len(data))
	}
	basic, err := build(authority)
	write("basic", basic, err)
	if err != nil {
		return err
	}
	att, err := appendBlock(basic, attenuation)
	write("att", att, err)
	v, err := appendBlock(basic, v31)
	write("v31", v, err)
	bomb, err := build(bombAuthority())
	write("bomb", bomb, err)
	return nil
}

func short(err error) string {
	s := err.Error()
	switch {
	case errors.Is(err, biscuit.ErrPolicyDenied), strings.Contains(s, "policy"):
		return "deny"
	case strings.Contains(s, "check"):
		return "deny"
	case strings.Contains(s, "limit"), strings.Contains(s, "timeout"):
		return "fehler(grenze)"
	}
	if len(s) > 60 {
		s = s[:60]
	}
	return "fehler(" + s + ")"
}

func verify(dir string) error {
	files, _ := filepath.Glob(filepath.Join(dir, "*.bc"))
	sort.Strings(files)
	pub := rootKey().Public().(ed25519.PublicKey)
	for _, f := range files {
		name := strings.TrimSuffix(filepath.Base(f), ".bc")
		data, _ := os.ReadFile(f)
		t, err := biscuit.Unmarshal(data)
		if err != nil {
			fmt.Printf("%s: abgelehnt beim Lesen: %s\n", name, short(err))
			continue
		}
		var out []string
		for _, c := range cases {
			a, err := t.Authorizer(pub)
			if err != nil {
				out = append(out, c.name+"="+short(err))
				continue
			}
			pa, err := parser.FromStringAuthorizer(authorizerCode(c))
			if err != nil {
				return err
			}
			a.AddAuthorizer(pa)
			if err := a.Authorize(); err != nil {
				out = append(out, c.name+"="+short(err))
			} else {
				out = append(out, c.name+"=allow")
			}
		}
		var ids []string
		for _, id := range t.RevocationIds() {
			ids = append(ids, fmt.Sprintf("%x", id[:6]))
		}
		fmt.Printf("%s: %d Byte, %d Blöcke | %s | widerruf %s\n", name, len(data), t.BlockCount()+1, strings.Join(out, " "), strings.Join(ids, ","))
	}
	return nil
}

// localRights erzeugt n lokale Gruppenrechte (wie aus access.datalog).
func localRights(n int) string {
	var b strings.Builder
	for i := 0; i < n; i++ {
		fmt.Fprintf(&b, "group_right(\"g%d\", \"m%d\");\n", i, i)
	}
	return b.String()
}

// bench: Laufzeit mit den Grenzen aus SPEC 9.2 und ein Fall mit vielen lokalen Facts.
func bench(dir string) error {
	data, err := os.ReadFile(filepath.Join(dir, "go-basic.bc"))
	if err != nil {
		return err
	}
	t, err := biscuit.Unmarshal(data)
	if err != nil {
		return err
	}
	pub := rootKey().Public().(ed25519.PublicKey)
	limits := biscuit.WithWorldOptions(datalog.WithMaxFacts(1000), datalog.WithMaxIterations(100), datalog.WithMaxDuration(5*time.Millisecond))
	run := func(code string) (time.Duration, error) {
		start := time.Now()
		a, err := t.Authorizer(pub, limits)
		if err != nil {
			return 0, err
		}
		pa, err := parser.FromStringAuthorizer(code)
		if err != nil {
			return 0, err
		}
		a.AddAuthorizer(pa)
		err = a.Authorize()
		return time.Since(start), err
	}
	code := authorizerCode(cases[0])
	var sum, max time.Duration
	const n = 2000
	for i := 0; i < n; i++ {
		d, err := run(code)
		if err != nil {
			return err
		}
		sum += d
		if d > max {
			max = d
		}
	}
	fmt.Printf("go: Prüfung inkl. Parsen der Policies %d µs im Mittel, max %d µs (%d Läufe)\n", (sum / n).Microseconds(), max.Microseconds(), n)
	for _, k := range []int{900, 1200} {
		_, err := run(localRights(k) + authorizerCode(tcase{"status", peer, "status", "2026-12-20T12:00:00Z"}))
		r := "allow"
		if err != nil {
			r = short(err)
		}
		fmt.Printf("go: %d lokale group_right-Facts → %s\n", k, r)
	}
	return nil
}

func main() {
	if len(os.Args) != 3 {
		fmt.Fprintln(os.Stderr, "issue|verify <ordner>")
		os.Exit(2)
	}
	var err error
	if os.Args[1] == "issue" {
		err = issue(os.Args[2])
	} else if os.Args[1] == "bench" {
		err = bench(os.Args[2])
	} else {
		err = verify(os.Args[2])
	}
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}
