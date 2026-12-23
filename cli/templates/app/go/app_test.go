package main

import (
	"encoding/json"
	"errors"
	"net"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	alligator "alligator.is/go"
)

// service starts a service in this process that listens on 127.0.0.1 and whose group users may
// call the same methods, and creates an invitation from it.
func service(t *testing.T) (*alligator.RunningNode, string) {
	dir := t.TempDir()
	settings, _ := json.Marshal(object{
		"v": 1, "seed": "node.seed", "appKey": "test", "listen": []string{"/ip4/127.0.0.1/tcp/0"},
		"access": "access.datalog", "invite": object{"groups": []string{"users"}},
		"limits": object{"datalogTimeMs": 1000}, // for a slow computer
	})
	for file, text := range map[string]string{"node.json": string(settings), "access.datalog": `group_prefix("users", "my-app.");`} {
		if err := os.WriteFile(filepath.Join(dir, file), []byte(text), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	node, err := alligator.RunNode(filepath.Join(dir, "node.json"), alligator.RunOptions{Methods: methods()})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { alligator.CloseNode(node) })
	_, port, _ := net.SplitHostPort(node.Addresses[0])
	address, err := alligator.ParseMultiaddr("/ip4/127.0.0.1/tcp/" + port)
	if err != nil {
		t.Fatal(err)
	}
	create := alligator.InviteCreate{Groups: []string{"users"}, Net: true, Mutual: true}
	_, text, err := alligator.CreateInvite(dir, &alligator.InviteConfig{Groups: create.Groups}, node.PeerID, "test", [][]byte{address}, create, time.Now(), nil)
	if err != nil {
		t.Fatal(err)
	}
	return node, text
}

func start(t *testing.T, dir string) *app {
	a, err := startApp(dir)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { alligator.CloseNode(a.node) })
	return a
}

func TestJoinCallAndStartAgainWithoutTheInvitation(t *testing.T) {
	node, invitation := service(t)
	dir := t.TempDir()
	if err := joinNetwork(t.Context(), dir, invitation, func(string) {}); err != nil {
		t.Fatal(err)
	}
	first := start(t, dir)
	if r, err := callService(t.Context(), first, "my-app.show", "Hello"); err != nil || r != true {
		t.Fatalf("%v, %v", r, err)
	}
	alligator.CloseNode(first.node)

	again := start(t, dir)
	if again.node.Peer != first.node.Peer {
		t.Fatal("another key")
	}
	if r, err := callService(t.Context(), again, "my-app.show", "Hello again"); err != nil || r != true {
		t.Fatalf("%v, %v", r, err)
	}
	// nobody may call the app at first, not even the service
	_, err := alligator.NodeCall(t.Context(), node, again.node.PeerID, "my-app.show", []any{"Hi"}, alligator.ConnectOptions{})
	var e *alligator.CallError
	if !errors.As(err, &e) || e.Code != 403 {
		t.Fatalf("%v", err)
	}
}

func TestAnInvitationCountsOnce(t *testing.T) {
	_, invitation := service(t)
	if err := joinNetwork(t.Context(), t.TempDir(), invitation, func(string) {}); err != nil {
		t.Fatal(err)
	}
	err := joinNetwork(t.Context(), t.TempDir(), invitation, func(string) {})
	if err == nil || !strings.Contains(err.Error(), "refused") {
		t.Fatalf("%v", err)
	}
}
