package alligator

// Methods under an old and a new name (SPEC 7.3). Same as js/src/renamed.test.ts.

import (
	"context"
	"encoding/json"
	"os"
	"strings"
	"testing"
)

func anyHandler(context.Context, Request) (any, error) { return nil, nil }

func TestRenamedVectors(t *testing.T) {
	b, err := os.ReadFile("../spec/vectors/schema.json")
	if err != nil {
		t.Fatal(err)
	}
	var v struct {
		Services []struct {
			Name    string   `json:"name"`
			Methods [][2]any `json:"methods"`
			Fault   *string  `json:"fault"`
		} `json:"services"`
		Renamed []struct {
			Name     string         `json:"name"`
			Describe map[string]any `json:"describe"`
			Old      map[string]any `json:"old"`
		} `json:"renamed"`
	}
	if err := json.Unmarshal(b, &v); err != nil {
		t.Fatal(err)
	}
	if len(v.Services) == 0 || len(v.Renamed) == 0 {
		t.Fatal("no vectors")
	}
	for _, s := range v.Services {
		var methods []ServiceMethod
		for i, m := range s.Methods {
			methods = append(methods, ServiceMethod{Name: m[0].(string), ID: uint64(8 + i), Describe: m[1].(map[string]any), Handler: anyHandler})
		}
		_, err := NewService(methods)
		if s.Fault == nil && err != nil || s.Fault != nil && (err == nil || !strings.HasSuffix(err.Error(), *s.Fault)) {
			t.Errorf("%s: %v", s.Name, err)
		}
	}
	for _, r := range v.Renamed {
		before, _ := json.Marshal(r.Describe)
		now := ServiceMethod{Name: "shop.order.v2", ID: 9, Describe: r.Describe, Handler: anyHandler}
		old := RenamedFrom(now, "shop.order", 8)
		if old.Name != "shop.order" || old.ID != 8 || old.Handler == nil || !sameCBOR(old.Describe, r.Old) {
			t.Errorf("%s: %+v", r.Name, old)
		}
		if after, _ := json.Marshal(now.Describe); string(after) != string(before) || now.Name != "shop.order.v2" || now.ID != 9 {
			t.Errorf("%s: the new one has changed: %s", r.Name, after)
		}
	}
	if old := RenamedFrom(ServiceMethod{Name: "b", ID: 9}, "a", 8); old.Describe["replacedBy"] != "b" {
		t.Error("without a description:", old.Describe)
	}
}

func TestBothNamesEachWithItsOwnRight(t *testing.T) {
	ctx := context.Background()
	order := ServiceMethod{Name: "shop.order.v2", ID: 11, Describe: map[string]any{"desc": "orders"},
		Handler: func(_ context.Context, r Request) (any, error) { return r.Method, nil }}
	settings := func(peers map[string]any) map[string]any {
		return map[string]any{"connect": map[string]any{"pkarr": false, "lookup": false}, "peers": peers}
	}
	shop := findNode(t, 1, settings(map[string]any{}), `right("none");`, RunOptions{Methods: []ServiceMethod{order, RenamedFrom(order, "shop.order", 10)}})
	at := settings(map[string]any{"shop": ticketOf(t, shop)})
	call := func(n *RunningNode, method string) (any, uint64) {
		v, err := NamedCall(ctx, n, "shop", method, nil, BalanceOptions{})
		if err != nil && callCodeOf(err) == 0 {
			t.Fatal(method, err)
		}
		return v, callCodeOf(err)
	}
	early := findNode(t, 2, at, `right("shop.order");`, RunOptions{})
	late := findNode(t, 3, at, `right("shop.order.v2");`, RunOptions{})
	for _, c := range []struct {
		n        *RunningNode
		may, not string
	}{{early, "shop.order", "shop.order.v2"}, {late, "shop.order.v2", "shop.order"}} {
		if v, code := call(c.n, c.may); v != c.may || code != 0 {
			t.Fatal(c.may, v, code)
		}
		if _, code := call(c.n, c.not); code != CodeForbidden {
			t.Fatal("the right for one name is none for the other:", c.not, code)
		}
	}
	d, err := Describe(ctx, NodeConns(early, shop.PeerID)[0])
	if err != nil {
		t.Fatal(err)
	}
	all := d.(map[any]any)
	if !sameCBOR(all["shop.order"], map[string]any{"desc": "orders", "replacedBy": "shop.order.v2"}) || !sameCBOR(all["shop.order.v2"], map[string]any{"desc": "orders"}) {
		t.Fatal(all["shop.order"], all["shop.order.v2"])
	}
}
