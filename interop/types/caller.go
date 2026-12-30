// Calls three services through the files of `alligator types --lang go`, for interop/types.ts:
// caller <node.json> and then peer ID and address of greeter, forms and versions
package main

import (
	"context"
	"errors"
	"fmt"
	"io"
	"math"
	"os"
	"reflect"
	"slices"
	"strings"
	"time"

	alligator "alligator.is/go"
	"example.com/caller/forms"
	"example.com/caller/greeter"
	"example.com/caller/versions"
)

func must[T any](v T, err error) T {
	if err != nil {
		panic(err)
	}
	return v
}

func equal(what string, got, want any) {
	if !reflect.DeepEqual(got, want) {
		panic(fmt.Sprintf("%s: got %#v, want %#v", what, got, want))
	}
}

func at(addr string) alligator.ConnectOptions {
	return alligator.ConnectOptions{Addrs: [][]byte{must(alligator.ParseMultiaddr(addr))}}
}

func main() {
	ctx, stop := context.WithTimeout(context.Background(), 60*time.Second)
	defer stop()
	node := must(alligator.RunNode(os.Args[1], alligator.RunOptions{}))
	defer alligator.CloseNode(node)
	callGreeter(ctx, node, must(alligator.ParsePeerIDText(os.Args[2])), at(os.Args[3]))
	callForms(ctx, node, must(alligator.ParsePeerIDText(os.Args[4])), at(os.Args[5]))
	callNamed(ctx, node)
	callVersions(ctx, node, must(alligator.ParsePeerIDText(os.Args[6])), at(os.Args[7]))
	fmt.Println("ok")
}

func callGreeter(ctx context.Context, node *alligator.RunningNode, peer alligator.PeerID, o alligator.ConnectOptions) {
	var answer string = must(greeter.Hello(ctx, node, peer, "Anna", o))
	equal("hello", answer, "Hello, Anna!")
	count := must(greeter.Count(ctx, node, peer, 3, o))
	var seen []uint64
	for n, err := range greeter.Items(ctx, count) {
		seen = append(seen, must(n, err))
	}
	equal("count", seen, []uint64{1, 2, 3})
	equal("result", must(greeter.StreamResult(ctx, count)), "3 counted")
}

func callForms(ctx context.Context, node *alligator.RunningNode, peer alligator.PeerID, o alligator.ConnectOptions) {
	label, half := "p", forms.AllValueOptShapeFloat(1.5)
	point := forms.AllValueListItem{X: 1, Y: -2.5, Label: &label}
	value := forms.AllValue{
		Str: "größe", Bytes: []byte{0, 255}, Int: math.MinInt64, Uint: math.MaxUint64, Small: 255,
		Float: 2, Bool: true, Any: []any{uint64(1), "x", nil}, PeerId: node.PeerID,
		List: []forms.AllValueListItem{point, {X: 0.5}}, Grid: [][]int64{{1}, {}, {-2, 3}},
		Map: map[any]uint64{"a": 1, int64(-7): 2}, Color: forms.AllValueColorDarkBlue, Level: 2,
		Pair: forms.AllValuePair{Elem1: "p", On: true}, MaybePoint: &point, MaybeList: []string{"a"},
		Shape: forms.AllValueShapeList{point}, OptShape: half,
		AB: 1, AB2: 2, Type: "t", Self: "s", Field: "…", Proto: "own",
	}
	equal("all", must(forms.All(ctx, node, peer, value, o)), value)
	equal("optional", must(forms.Optional(ctx, node, peer, "a", nil, nil, nil, o)), []any{"a"})
	two := uint64(2)
	equal("optional, three", len(must(forms.Optional(ctx, node, peer, "a", &two, &point, nil, o))), 3)
	// only the end can be left out: in between goes null, and here the node wants a number
	if _, err := forms.Optional(ctx, node, peer, "a", nil, &point, nil, o); err == nil || !strings.Contains(err.Error(), "args[1]: type") {
		panic(fmt.Sprint("optional in between: ", err))
	}
	input := []forms.SumInput{forms.SumInputInt(2), forms.AllValueListItem{X: 3.5}}
	equal("sum", must(forms.Sum(ctx, node, peer, 1, slices.Values(input), o)), 6.5)

	chat := must(forms.Chat(ctx, node, peer, o))
	for _, p := range []forms.AllValueListItem{point, {X: 7, Y: 8}} {
		must(0, forms.StreamSend(ctx, chat, p))
	}
	must(0, forms.StreamCloseSend(chat))
	equal("chat", must(forms.StreamRecv(ctx, chat)), forms.ChatItem{Elem1: 1, APoint: point})
	equal("chat", must(forms.StreamRecv(ctx, chat)), forms.ChatItem{Elem1: 2, APoint: forms.AllValueListItem{X: 7, Y: 8}})
	if _, err := forms.StreamRecv(ctx, chat); err != io.EOF {
		panic(err)
	}
	must(forms.StreamResult(ctx, chat))

	must(0, forms.Note(ctx, node, peer, "keep", o))
	for i := 0; i < 100 && must(forms.Noted(ctx, node, peer, o)) != "keep"; i++ {
		time.Sleep(50 * time.Millisecond)
	}
	equal("note", must(forms.Noted(ctx, node, peer, o)), "keep")
	equal("unknown", must(forms.Unknown(ctx, node, peer, []any{1, "x"}, o)), uint64(2))
	must(0, forms.Delete(ctx, node, peer, "a", "b", o))
	equal("held-for", must(forms.HeldFor(ctx, node, peer, o)), "held-for")
	equal("heldFor", must(forms.HeldFor_19(ctx, node, peer, o)), "heldFor")
	// old methods still work (SPEC 7.3)
	equal("may", must(forms.May(ctx, node, peer, "a", nil, nil, nil, o)), []any{"a"})
	equal("going", must(forms.Going(ctx, node, peer, o)), "still here")
	// no right covers such a name (SPEC 8.3), but it is a function
	if _, err := forms.Method20(ctx, node, peer, o); err == nil || !strings.Contains(err.Error(), "403") {
		panic(fmt.Sprint("method 20: ", err))
	}
}

// callNamed calls by the names under "peers" in node.json, every kind of method.
func callNamed(ctx context.Context, node *alligator.RunningNode) {
	var o alligator.ConnectOptions
	equal("hello by name", must(greeter.Hello(ctx, node, "greeter", "Ben", o)), "Hello, Ben!")
	spread := greeter.Balanced{Name: "greeter", BalanceOptions: alligator.BalanceOptions{Mode: "roundRobin"}}
	equal("hello by name", must(greeter.Hello(ctx, node, spread, "Ben", o)), "Hello, Ben!")
	var seen []uint64
	for n, err := range greeter.Items(ctx, must(greeter.Count(ctx, node, "greeter", 2, o))) {
		seen = append(seen, must(n, err))
	}
	equal("count by name", seen, []uint64{1, 2})
	input := []forms.SumInput{forms.SumInputInt(2), forms.SumInputInt(3)}
	equal("sum by name", must(forms.Sum(ctx, node, "forms", 1, slices.Values(input), o)), 6.0)
	chat := must(forms.Chat(ctx, node, "forms", o))
	must(0, forms.StreamSend(ctx, chat, forms.AllValueListItem{X: 7, Y: 8}))
	must(0, forms.StreamCloseSend(chat))
	equal("chat by name", must(forms.StreamRecv(ctx, chat)).Elem1, uint64(1))
	must(forms.StreamResult(ctx, chat))
	must(0, forms.Note(ctx, node, "forms", "by name", o))
	for i := 0; i < 100 && must(forms.Noted(ctx, node, "forms", o)) != "by name"; i++ {
		time.Sleep(50 * time.Millisecond)
	}
	equal("note by name", must(forms.Noted(ctx, node, "forms", o)), "by name")
	if _, err := greeter.Hello(ctx, node, "nobody", "Ben", o); err == nil || !strings.Contains(err.Error(), `"nobody"`) {
		panic(fmt.Sprint("nobody: ", err))
	}
}

// callVersions: the file is from the first version of this service, the second one answers.
// What it has added is left out, at every depth, and a union takes the form that leaves out
// the least.
func callVersions(ctx context.Context, node *alligator.RunningNode, peer alligator.PeerID, o alligator.ConnectOptions) {
	home := versions.UserResultHome{City: "Bern"}
	ben := versions.UserResultPetsItemStruct2{Name: "Ben", Breed: "Lab"}
	equal("user", must(versions.User(ctx, node, peer, "Anna", o)), versions.UserResult{
		Name: "Anna", Home: home, Homes: []versions.UserResultHome{home, home},
		Years: map[any]versions.UserResultHome{"2026": home},
		Pair:  versions.UserResultPair{Elem1: 1, Elem2: home},
		Pets: []versions.UserResultPetsItem{
			versions.UserResultPetsItemStruct{Name: "Tom"},
			versions.UserResultPetsItemStruct2{Name: "Rex", Breed: "Pug"},
			ben,
			versions.UserResultPetsItemTuple{Elem1: "Pip"},
			versions.UserResultPetsItemText("fish"),
		},
		BestPet: ben,
	})
	visits := must(versions.Visits(ctx, node, peer, o))
	var seen []versions.VisitsItem
	for v, err := range versions.Items(ctx, visits) {
		seen = append(seen, must(v, err))
	}
	equal("visits", seen, []versions.VisitsItem{{N: 1, Home: home}, {N: 2, Home: home}})
	equal("visits", must(versions.StreamResult(ctx, visits)), versions.VisitsResult{Total: 2})
	equal("move", must(versions.Move(ctx, node, peer, home, o)), "Bern")

	// changes that older programs cannot follow
	_, err := versions.Gone(ctx, node, peer, o)
	var bad *alligator.SchemaError
	if !errors.As(err, &bad) {
		panic(fmt.Sprint("gone: ", err))
	}
	fails("gone", err, "result[0].name: missing")
	_, err = versions.Changed(ctx, node, peer, o)
	fails("changed", err, "result.at.city: type")
	_, err = versions.Color(ctx, node, peer, o)
	fails("color", err, "result: enum")
	numbers := must(versions.Numbers(ctx, node, peer, o))
	equal("first number", must(versions.StreamRecv(ctx, numbers)), uint64(1))
	_, err = versions.StreamRecv(ctx, numbers)
	fails("numbers", err, "item: type")
	_, err = versions.Shape(ctx, node, peer, o)
	fails("shape", err, "result: type")
	_, err = versions.Need(ctx, node, peer, "a", o)
	fails("need", err, "args[1]: missing")
	_, err = versions.Less(ctx, node, peer, versions.LessArg1{N: 1, X: "a"}, o)
	fails("less", err, "args[0].x: unknown")
	_, err = versions.Removed(ctx, node, peer, o)
	fails("removed", err, "404")
}

func fails(what string, err error, want string) {
	if err == nil || !strings.Contains(err.Error(), want) {
		panic(fmt.Sprintf("%s: got %v, want %s", what, err, want))
	}
}
