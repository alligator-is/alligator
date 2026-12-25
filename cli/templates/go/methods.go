package main

import (
	"context"
	"fmt"
	"iter"

	alligator "alligator.is/go"
)

type object = map[string]any

// one is the schema of exactly one argument of type t.
func one(t string) object {
	return object{"t": "tuple", "elems": []any{object{"t": t}}}
}

// methods are the methods of this service. Add your own here.
//
// IDs are part of the protocol: 8 and up are yours, never give an old ID a new meaning.
// The node checks every call against "args" before the handler runs.
func methods() []alligator.ServiceMethod {
	return []alligator.ServiceMethod{
		{
			// A call: one answer per call.
			Name: "my-service.hello",
			ID:   8,
			Describe: object{
				// one text for all, or one per language; without a match the caller gets "en"
				"desc":   object{"en": "greets", "de": "begrüßt"},
				"args":   one("str"),
				"result": object{"t": "str"},
			},
			Handler: hello,
		},
		{
			// A stream: many items, then a result.
			Name:     "my-service.count",
			ID:       9,
			Kind:     alligator.KindOutput,
			Describe: object{"desc": "counts from 1 to n", "args": one("uint"), "item": object{"t": "uint"}, "result": object{"t": "str"}},
			Stream:   count,
		},
	}
}

func hello(_ context.Context, r alligator.Request) (any, error) {
	return fmt.Sprintf("Hello, %s!", r.Args[0]), nil
}

func count(_ context.Context, r alligator.Request, _ iter.Seq2[any, error], out func(any) error) (any, error) {
	n := r.Args[0].(uint64)
	for i := uint64(1); i <= n; i++ {
		if err := out(i); err != nil {
			return nil, err
		}
	}
	return fmt.Sprintf("%d counted", n), nil
}
