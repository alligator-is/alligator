package main

import (
	"context"
	"fmt"

	alligator "alligator.is/go"
)

type object = map[string]any

// methods are the methods of this app, for others to call. Add your own here. A service in Go
// can offer the same ones with a copy of this file.
//
// IDs are part of the protocol: 8 and up are yours, never give an old ID a new meaning.
// The node checks every call against "args" before the handler runs.
//
// This runs on the user's computer: ask the user each time before anything delicate. At first
// nobody may call it, see the text for access.datalog in app.go.
func methods() []alligator.ServiceMethod {
	return []alligator.ServiceMethod{
		{
			Name: "my-app.show",
			ID:   8,
			Describe: object{
				"desc":   "shows a message to the user",
				"args":   object{"t": "tuple", "elems": []any{object{"t": "str"}}},
				"result": object{"t": "bool"},
			},
			Handler: show,
		},
	}
}

func show(_ context.Context, r alligator.Request) (any, error) {
	fmt.Printf("Message: %q\n", r.Args[0])
	return true, nil
}
