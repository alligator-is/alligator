// The app in the terminal: my-app [--data <folder>] [<invitation>]. A window would take the
// place of this file; app.go and methods.go stay.
package main

import (
	"bufio"
	"context"
	"flag"
	"fmt"
	"os"
	"os/signal"
	"strings"
	"syscall"

	alligator "alligator.is/go"
)

// method is what the app calls at the service, by its name.
const method = "my-service.hello"

func main() {
	data := flag.String("data", "", "folder for settings and key (default: the user's data folder)")
	flag.Parse()
	// Ctrl+C, on Linux and macOS also SIGTERM
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	if err := run(ctx, *data, flag.Arg(0)); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}

func run(ctx context.Context, dir, invitation string) error {
	if dir == "" {
		d, err := dataDir()
		if err != nil {
			return err
		}
		dir = d
	}
	if invitation == "" && !hasJoined(dir) {
		fmt.Print("Invitation (ali1…): ")
		line, _ := bufio.NewReader(os.Stdin).ReadString('\n')
		invitation = strings.TrimSpace(line)
		if invitation == "" {
			return fmt.Errorf("the first start needs an invitation")
		}
	}
	if invitation != "" {
		show := func(n string) { fmt.Printf("Joining, comparison number %s …\n", n) }
		if err := joinNetwork(ctx, dir, invitation, show); err != nil {
			return err
		}
		fmt.Println("Joined. From now on the app starts without the invitation.")
	}
	a, err := startApp(dir)
	if err != nil {
		return err
	}
	defer alligator.CloseNode(a.node)
	fmt.Printf("App %s is running. Stop it with Ctrl+C.\n", a.node.Peer)
	fmt.Println("Its data is in", dir)

	answer, err := callService(ctx, a, method, "Anna")
	if err != nil {
		fmt.Fprintf(os.Stderr, "%s: %v\n", method, err)
	} else {
		fmt.Println("The service answers:", answer)
	}
	<-ctx.Done()
	return nil
}
