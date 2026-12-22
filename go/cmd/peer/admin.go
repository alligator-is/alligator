package main

// Admin part of the test peer (PLANUNG 3b.1–3b.3, 5.3): example and admin methods and
// their client flows. Part of main.go.

import (
	"context"
	"crypto/sha256"
	"errors"
	"fmt"
	"io"
	"regexp"
	"strings"
	"time"

	alligator "alligator.is/go"
)

// exampleMethods: kontakte.put and lb.addrs from SPEC 8.9, only for the server with -access.
func exampleMethods() []alligator.ServiceMethod {
	if !withExample {
		return nil
	}
	return []alligator.ServiceMethod{
		{Name: "kontakte.put", ID: 30, Handler: func(context.Context, alligator.Request) (any, error) { return nil, nil }},
		{Name: "lb.addrs", ID: 31, Handler: func(context.Context, alligator.Request) (any, error) { return []any{}, nil }},
	}
}

// adminMethods: admin.status, admin.peers and admin.log, only for the server with -config.
func adminMethods() []alligator.ServiceMethod {
	if admin == nil {
		return nil
	}
	m := append(alligator.AdminMethods(admin, alligator.AdminIDs), alligator.AdminWriteMethods(node, alligator.AdminWriteIDs)...)
	m = append(m, alligator.AdminPrivacyMethods(node, admin, alligator.DefaultAdminPrivacyIDs)...)
	// invitations without .accept (the peer does not dial as a node)
	return append(m, alligator.AdminInviteMethods(node, admin, alligator.AdminInviteIDs, nil)...)
}

// adminWriteClient: fixed flow of the writing admin API (as in js/src/bin/peer.ts); an
// error prints its code, a success 0 or a number from the result.
func adminWriteClient(addr string, cfg alligator.HandshakeConfig, tok alligator.TokenBundle) string {
	ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
	defer cancel()
	c := openWith(ctx, addr, cfg, []alligator.TokenBundle{tok})
	defer alligator.CloseRPC(c)
	run := func(m string, args []any, f func(any) string) string {
		v, err := alligator.InvokeName(ctx, c, m, args)
		var ce *alligator.CallError
		if errors.As(err, &ce) {
			return fmt.Sprint(ce.Code)
		}
		if err != nil {
			fail(m + ": " + err.Error())
		}
		if f == nil {
			return "0"
		}
		return f(v)
	}
	count := func(v any) string { return fmt.Sprint(len(v.([]any))) }
	out := []string{
		"roots=" + run("admin.roots.ls", nil, count),
		"config.set=" + run("admin.config.set", []any{map[any]any{"limits": map[any]any{"admissionS": uint64(2)}}}, nil),
		"groups.set=" + run("admin.groups.set", []any{"ops", []any{"echo"}, []any{"kontakte."}}, nil),
		"groups=" + run("admin.groups.ls", nil, count),
		"config=" + run("admin.config.get", nil, func(v any) string {
			m := v.(map[any]any)
			return fmt.Sprintf("%v/%v", m["mode"], m["limits"].(map[any]any)["admissionS"])
		}),
		"tokens=" + run("admin.tokens.ls", nil, count),
		"rev=" + run("admin.revocations.put", []any{[]byte{1, 2, 3}}, nil),
	}
	return "ok write " + strings.Join(out, " ")
}

// localClient: local transport (as in js/src/bin/peer.ts) without token: roots.ls, roots.add,
// roots.ls, roots.remove, roots.ls and echo.
func localClient(path string, cfg alligator.HandshakeConfig, root []byte) string {
	ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
	defer cancel()
	c := openWith(ctx, "local:"+path, cfg, nil)
	defer alligator.CloseRPC(c)
	run := func(m string, args []any, f func(any) string) string {
		v, err := alligator.InvokeName(ctx, c, m, args)
		var ce *alligator.CallError
		if errors.As(err, &ce) {
			return fmt.Sprint(ce.Code)
		}
		if err != nil {
			fail(m + ": " + err.Error())
		}
		if f == nil {
			return "0"
		}
		return f(v)
	}
	count := func(v any) string { return fmt.Sprint(len(v.([]any))) }
	before := run("admin.roots.ls", nil, count)
	add := run("admin.roots.add", []any{root}, nil)
	added := run("admin.roots.ls", nil, count)
	remove := run("admin.roots.remove", []any{root}, nil)
	after := run("admin.roots.ls", nil, count)
	echo := run("echo", []any{"local"}, func(v any) string { return fmt.Sprint(v) })
	// 3b.4: hash of $describe and a schema violation
	d, err := alligator.Describe(ctx, c)
	if err != nil {
		fail("$describe: " + err.Error())
	}
	b, _ := alligator.EncodeValue(d)
	sum := sha256.Sum256(b)
	bad := "0"
	var ce *alligator.CallError
	if _, err := alligator.InvokeName(ctx, c, "admin.config.set", []any{map[any]any{"seed": "x"}}); errors.As(err, &ce) {
		bad = fmt.Sprint(ce.Code, " ", ce.Message)
	} else if err != nil {
		fail("admin.config.set: " + err.Error())
	}
	return fmt.Sprintf("ok local roots=%s/%s/%s add=%s remove=%s echo=%s describe=%x schema=%s", before, added, after, add, remove, echo, sum[:8], bad)
}

// adminClient calls admin.status, admin.peers [false] and admin.log [0, false]. The
// line contains only what must be the same in all languages (as in js/src/bin/peer.ts).
func adminClient(addr string, cfg alligator.HandshakeConfig, tok alligator.TokenBundle) string {
	ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
	defer cancel()
	c := openWith(ctx, addr, cfg, []alligator.TokenBundle{tok})
	defer alligator.CloseRPC(c)
	v, err := alligator.InvokeName(ctx, c, "admin.status", nil)
	if err != nil {
		fail("admin.status: " + err.Error())
	}
	st := v.(map[any]any)
	collect := func(name string, args []any) ([]any, any) {
		s, err := alligator.OpenStreamName(ctx, c, name, args)
		if err != nil {
			fail(name + ": " + err.Error())
		}
		var items []any
		for {
			v, err := alligator.StreamRecv(ctx, s)
			if err == io.EOF {
				break
			}
			if err != nil {
				fail(name + ": " + err.Error())
			}
			items = append(items, v)
		}
		r, err := alligator.StreamResult(ctx, s)
		if err != nil {
			fail(name + ": " + err.Error())
		}
		return items, r
	}
	peers, np := collect("admin.peers", []any{false})
	log, nl := collect("admin.log", []any{uint64(0), false})
	ipPort := regexp.MustCompile(`^(\d+\.){3}\d+:\d+$`)
	var p, l []string
	for _, x := range peers {
		m := x.(map[any]any)
		a := "?"
		if ipPort.MatchString(m["address"].(string)) {
			a = "ip"
		}
		p = append(p, fmt.Sprintf("%v:%v:%s", m["direction"], m["open-calls"], a))
	}
	for _, x := range log {
		e := x.([]any)
		l = append(l, fmt.Sprintf("%v:%v", e[1], e[4]))
	}
	return fmt.Sprintf("ok admin %v %v s%v c%v peers=%v[%s] log=%v[%s]", st["version"], st["profile"], st["metadata-level"], st["connections"], np, strings.Join(p, ","), nl, strings.Join(l, ","))
}

// openWith: connection with the tokens in the HELLO (acceptance phase 3, as in js/src/bin/peer.ts).
func openWith(ctx context.Context, addr string, cfg alligator.HandshakeConfig, tokens []alligator.TokenBundle) *alligator.RPCConn {
	svc := service()
	h := alligator.Hello{ManifestHash: svc.ManifestHash, TokenRefs: alligator.TokenRefsOf(tokens)}
	var sc *alligator.SecureConn
	var err error
	if localPath, ok := strings.CutPrefix(addr, "local:"); ok {
		sc, err = alligator.DialHelloLocal(ctx, localPath, cfg, h)
	} else {
		sc, err = alligator.DialHello(ctx, "tcp", addr, cfg, h)
	}
	if err != nil {
		fail("Handshake: " + err.Error())
	}
	return alligator.ServeRPC(sc, svc, alligator.RPCConfig{Tokens: tokens})
}

// exampleClient checks the example from SPEC 8.9.
func exampleClient(addr string, cfg alligator.HandshakeConfig, tok alligator.TokenBundle) {
	ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
	defer cancel()
	c := openWith(ctx, addr, cfg, []alligator.TokenBundle{tok})
	defer alligator.CloseRPC(c)
	if v, err := alligator.InvokeName(ctx, c, "kontakte.put", []any{"k", "v"}); err != nil || v != nil {
		fail(fmt.Sprint("kontakte.put: ", v, err))
	}
	if v, err := alligator.InvokeName(ctx, c, "lb.addrs", nil); err != nil {
		fail(fmt.Sprint("lb.addrs: ", v, err))
	} else if _, ok := v.([]any); !ok {
		fail(fmt.Sprint("lb.addrs: ", v))
	}
	if v, err := alligator.InvokeName(ctx, c, "echo", []any{"hi"}); err != nil || v != "hi" {
		fail(fmt.Sprint("echo: ", v, err))
	}
	if _, err := alligator.InvokeName(ctx, c, "callback", []any{"x"}); code(err) != alligator.CodeForbidden {
		fail(fmt.Sprint("callback not 403: ", err))
	}
}

// tokenMeasure: echo("hi") cold (with $manifest) and warm, with the token in the HELLO.
func tokenMeasure(addr string, cfg alligator.HandshakeConfig, tok alligator.TokenBundle) {
	ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
	defer cancel()
	c := openWith(ctx, addr, cfg, []alligator.TokenBundle{tok})
	defer alligator.CloseRPC(c)
	for range 2 {
		if v, err := alligator.InvokeName(ctx, c, "echo", []any{"hi"}); err != nil || v != "hi" {
			fail(fmt.Sprint("echo: ", v, err))
		}
	}
}

// closedClient: closed mode (8.10), no manifest, connection closed; time in ms.
func closedClient(addr string, cfg alligator.HandshakeConfig, tokens []alligator.TokenBundle) int64 {
	ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
	defer cancel()
	c := openWith(ctx, addr, cfg, tokens)
	defer alligator.CloseRPC(c)
	t0 := time.Now()
	if _, err := alligator.RemoteManifest(ctx, c); err == nil {
		fail("manifest received")
	} else if code(err) != alligator.CodeConnectionLost {
		fail("error " + err.Error())
	}
	return time.Since(t0).Milliseconds()
}
