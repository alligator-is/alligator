// The app's node: its data folder, joining a network with an invitation, and the start. No
// input or output here, so a window can use these functions as they are.
package main

import (
	"cmp"
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"runtime"

	alligator "alligator.is/go"
)

const (
	name = "my-app"
	// group a service that invites this app gets here
	group = "services"
)

// access is access.datalog of a new installation.
const access = `// Who may call the methods of this app? At first nobody. To allow it to the service that
// invites the app:
//   1. Remove the two slashes in front of group_prefix below.
//   2. Create the invitation with --mutual: alligator invite create --group users --net --mutual
//      With --confirm as well, somebody at the service first compares the number the app shows.

// group_prefix("` + group + `", "my-app.");
`

// app is the running app; service is the one that invited it: its peer ID and addresses.
type app struct {
	node    *alligator.RunningNode
	service alligator.Ticket
}

// dataDir is the folder for the data of this user: settings, key and rights of this
// installation.
func dataDir() (string, error) {
	home, err := os.UserHomeDir()
	if err != nil {
		return "", err
	}
	var base string
	switch runtime.GOOS {
	case "windows":
		base = cmp.Or(os.Getenv("LOCALAPPDATA"), filepath.Join(home, "AppData", "Local"))
	case "darwin":
		base = filepath.Join(home, "Library", "Application Support")
	default:
		base = cmp.Or(os.Getenv("XDG_DATA_HOME"), filepath.Join(home, ".local", "share"))
	}
	return filepath.Join(base, name), nil
}

// hasJoined: has this installation accepted an invitation already?
func hasJoined(dir string) bool {
	_, err := os.Stat(filepath.Join(dir, "node.json"))
	return err == nil
}

// settings are the node settings: the network, and the service the app stays connected to.
// No open port.
func settings(i alligator.Invite) (object, error) {
	ticket, err := alligator.TicketText(alligator.Ticket{PeerID: i.PeerID, Addrs: i.Addrs})
	if err != nil {
		return nil, err
	}
	profile := "pq"
	if alligator.PeerIDProfile(i.PeerID) == alligator.ProfileClassic {
		profile = "classic"
	}
	return object{
		"v":       1,
		"seed":    "node.seed",
		"appKey":  i.Net,
		"profile": profile,
		"access":  "access.datalog",
		"invite":  object{"groups": []string{group}},
		"connect": object{"keep": []string{ticket}},
	}, nil
}

func writeJSON(file string, value any) error {
	b, err := json.MarshalIndent(value, "", "  ")
	if err != nil {
		return err
	}
	return os.WriteFile(file, append(b, '\n'), 0o600)
}

// joinNetwork joins the network of an invitation (ali1…) and remembers it in dir; the key of
// this installation is created there, too. show gets the number to compare with the service.
func joinNetwork(ctx context.Context, dir, invitation string, show func(number string)) error {
	invite, err := alligator.ParseInvite(invitation)
	if err != nil {
		return err
	}
	if invite.Net == "" {
		return errors.New("the invitation does not name its network: create it with --net")
	}
	s, err := settings(invite)
	if err != nil {
		return err
	}
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return err
	}
	file := filepath.Join(dir, "access.datalog")
	if _, err := os.Stat(file); errors.Is(err, os.ErrNotExist) {
		if err := os.WriteFile(file, []byte(access), 0o600); err != nil {
			return err
		}
	}
	if err := accept(ctx, dir, s, invite, invitation, show); err != nil {
		var e *alligator.CallError
		if errors.As(err, &e) && e.Code == 403 {
			return errors.New("the invitation was refused: used, expired or declined")
		}
		return err
	}
	return writeJSON(filepath.Join(dir, "node.json"), s)
}

// accept runs a node only for joining: node.json is written once the service has accepted.
func accept(ctx context.Context, dir string, s object, invite alligator.Invite, invitation string, show func(string)) error {
	file := filepath.Join(dir, "join.json")
	defer os.Remove(file)
	joining := object{}
	for k, v := range s {
		joining[k] = v
	}
	joining["local"], joining["connect"] = false, false
	if err := writeJSON(file, joining); err != nil {
		return err
	}
	node, err := alligator.RunNode(file, alligator.RunOptions{})
	if err != nil {
		return err
	}
	defer alligator.CloseNode(node)
	show(alligator.InviteSASText(alligator.InviteSAS(invite.Code, invite.PeerID, node.PeerID)))
	_, err = alligator.AcceptInvite(ctx, node, invitation, []string{group})
	return err
}

// startApp starts the node with what joinNetwork remembered in dir.
func startApp(dir string) (*app, error) {
	file := filepath.Join(dir, "node.json")
	node, err := alligator.RunNode(file, alligator.RunOptions{Methods: methods()})
	if err != nil {
		return nil, err
	}
	service, err := keptService(file)
	if err != nil {
		alligator.CloseNode(node)
		return nil, err
	}
	return &app{node, service}, nil
}

// keptService is the ticket of the service in node.json.
func keptService(file string) (alligator.Ticket, error) {
	loaded, err := alligator.LoadNodeConfig(file)
	if err != nil {
		return alligator.Ticket{}, err
	}
	c := loaded.Config.Connect
	if len(c.Keep) == 0 {
		return alligator.Ticket{}, errors.New(file + " names no service: start with an invitation")
	}
	return alligator.ParseTicket(c.Keep[0])
}

// callService calls a method of the service by its name.
func callService(ctx context.Context, a *app, method string, args ...any) (any, error) {
	return alligator.NodeCall(ctx, a.node, a.service.PeerID, method, args, alligator.ConnectOptions{Addrs: a.service.Addrs})
}
