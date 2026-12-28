# Chat with a mutual invitation

Two nodes that know nothing about each other become contacts with a single text: without a server,
without an administrator and without a common root (SPEC 2). After that each side may only call
`chat.send` at the other one, nothing else.

## Start

Build the library once and set up the example:

```
cd js
npm ci
npm run build
cd ../examples/invite-chat
npm install
```

Two terminals in this folder:

```
node chat.ts anna 4101
```

```
node chat.ts ben 4102
```

The first start creates the folder of the node: key, `node.json`, `access.datalog`. Then:

1. Anna types `/invite` and sends the text (`ali1…`) to Ben. It is a secret: whoever redeems it first
   becomes the contact. It works once, for 24 hours.
2. Ben types `/accept <text>`. Now they know each other.
3. Everything else you type goes to all contacts. `/quit` stops the node.

After a restart both just go on talking: the tokens are in `held/`, the contacts in `contacts.json`.

## How it works

- Anna's node issues the token for Ben itself, with an invitation root of its own that may only give out
  the group `chat` (`invite.groups` in `node.json`).
- What the group may do is in `access.datalog`: `group_right("chat", "chat.send")`.
- The invitation is mutual (`mutual`): when Ben redeems it, he sends a token for Anna along
  (`backGroups`).

## Over the internet

Here the nodes listen only on `127.0.0.1`. For two computers, `node.json` of Anna needs an address that
Ben can reach (`listen`, `announce`), or a relay (`"relay": {"use": […]}`, SPEC 12.3). Over the relay Ben
needs a right there as well (`node.relay.connect`); the invitation does not bring it. Without this right he
only gets through if the relay admits guests (`"relay": {"serve": true, "guests": true}`), and such a
connection ends after 3 minutes or 256 KiB. `node interop/docker-nat.ts invite` checks this with a real NAT
and a relay.

`node interop/invite-chat.ts` plays through the steps above with three processes.
