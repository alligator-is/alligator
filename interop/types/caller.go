// Calls two services through the files of `alligator types --lang go`, for interop/types.ts:
// caller <node.json> <peer of greeter> <address> <peer of forms> <address>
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
	// no right covers such a name (SPEC 8.3), but it is a function
	if _, err := forms.Method20(ctx, node, peer, o); err == nil || !strings.Contains(err.Error(), "403") {
		panic(fmt.Sprint("method 20: ", err))
	}

	_, err := forms.Wrong(ctx, node, peer, o)
	var bad *alligator.SchemaError
	if !errors.As(err, &bad) || bad.Error() != "result.n: type" {
		panic(fmt.Sprint("wrong: ", err))
	}
	wrong := must(forms.WrongItems(ctx, node, peer, o))
	equal("first item", must(forms.StreamRecv(ctx, wrong)), uint64(1))
	if _, err := forms.StreamRecv(ctx, wrong); err == nil || err.Error() != "item: type" {
		panic(fmt.Sprint("wrong items: ", err))
	}
}
