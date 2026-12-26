<!-- This page is made from the sources of the website by `node website/scripts/docs.ts`: change it there. -->

[Deutsch](../de/README.md)

# Guides

Step-by-step tutorials: what to install, which files to write, how to start it and how to test that it works. Every step was run against the current code; peer IDs, tickets and tokens differ on your computer.

**[Get started](start.md)**: Your first service in a few minutes: create it, start it, call it and add a method of your own. You choose the language: Rust, Go or TypeScript.

## Getting started

No code, just the command `alligator`: this is where you meet nodes, roots and tokens. Start here.

- [Your first node](first-node.md): Create a root, set up a node, start it, and let a second device call it.

## Your own methods

The same two methods in three languages. Pick the one you know; one is enough.

- [Methods in Rust](methods-rust.md): A node in Rust on Tokio with your own methods and error codes, called by the command and tested with cargo test.
- [Methods in Go](methods-go.md): A node in Go with your own methods and error codes, called by the command and tested with go test.
- [Methods in TypeScript](methods-typescript.md): Write methods and a stream in TypeScript, let a node offer them, call and test them.

## Doing more

Streams, invitations, several services, load balancing, SSH through a node, QUIC and the browser. Each tutorial says at the top what it builds on.

- [Streams](streams.md): Call, notify, source, sink and duplex: one method of each kind, called from the command line, with cancel, timeout and credits.
- [Invitations](invitations.md): Give another device rights with an invitation instead of copying tokens, pass it on the right way, and revoke it.
- [Several services in one project](several-services.md): Let one service call another: allow it with one command, call it by its name, take it back.
- [Load balancing](load-balancing.md): Three nodes offer the same method; calls go to the one with the most room, to a group, or to a zone.
- [Forwarding ports: SSH and other programs](port-forwarding.md): Reach a program that does not know Alligator through a node: SSH, a database, a web server in your home network.
- [QUIC next to TCP](quic.md): Make a node reachable over QUIC as well, and see what a connection runs over.
- [Renewing the network key](network-key.md): Somebody has left or a device is gone: give the network a new key that spreads by itself.
- [In the browser over WebSocket](browser.md): A static web page connects to a node and calls its methods, streams included.

## Running it

Bring a service to a server: first with Docker, then many times over with Kubernetes. And know which data about others it keeps and how much it manages.

- [A service in Docker](docker.md): Build a service as a container, start it and allow another computer to call it.
- [Several instances in Kubernetes](kubernetes.md): Run a service several times behind one address and scale it automatically.
- [Privacy: periods, access requests, deletion](privacy.md): See what a node writes down about others, set how long it stays, answer requests and delete.
- [Measurements: Alligator and HTTPS](performance.md): The same calls over Alligator and over HTTPS, measured on the same computer.
