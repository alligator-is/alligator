package main

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"time"

	alligator "alligator.is/go"
)

// describeClient: texts of echo in the given languages and the answers to wrong arguments
// (PLANUNG MB.2), like js/src/bin/peer.ts.
func describeClient(addr string, cfg alligator.HandshakeConfig, langs []string) string {
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	sc, err := alligator.DialHello(ctx, "tcp", addr, cfg, alligator.Hello{})
	if err != nil {
		fail("Handshake: " + err.Error())
	}
	c := alligator.ServeRPC(sc, nil, alligator.RPCConfig{})
	defer alligator.CloseRPC(c)
	var out []string
	for _, lang := range langs {
		d, err := alligator.DescribeIn(ctx, c, lang)
		if err != nil {
			fail("$describe: " + err.Error())
		}
		all, _ := d.(map[any]any)
		echo, _ := all["echo"].(map[any]any)
		if lang == "" {
			lang = "-"
		}
		out = append(out, fmt.Sprintf("%s=%v", lang, echo["desc"]))
	}
	var bad []string
	for _, args := range [][]any{{strings.Repeat("a", 36)}, {"de", "fr"}, {1}} {
		_, err := alligator.Invoke(ctx, c, alligator.MethodDescribe, args)
		var ce *alligator.CallError
		if !errors.As(err, &ce) {
			ce = alligator.NewCallError(0, "")
		}
		bad = append(bad, fmt.Sprint(ce.Code))
	}
	return "ok describe " + strings.Join(out, "; ") + "; bad=" + strings.Join(bad, ",")
}
