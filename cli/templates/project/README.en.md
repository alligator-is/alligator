# my-stack

| Folder | What is in it |
|---|---|
| `services/` | code for your servers, one folder per service |
| `apps/` | code for your users' computers |
| `networks/` | settings per network: port, rights and trusted roots of each service |

The network `dev` runs only on this computer. Create one for real use with
`alligator new network prod`.

## Commands

```
alligator new service images --lang rust     # or ts, go
alligator new app shop --lang ts             # program for the users' computers
alligator dev                                # start all services, again after each change
alligator node call images.hello Anna --node networks/dev/images
```

## Keys

- A service creates its key `node.seed` at its first start, next to its `node.json`. Keep that
  folder on the server (in Docker as a volume), otherwise the service gets a new peer ID.
- The root of each network is outside this folder, in `.alligator` in your user folder. It is
  encrypted with your passphrase; whoever has both can grant all rights. Back it up.
- The `appKey` of each network is in `networks/<network>/app.key`, with a copy in the folder of
  each service. Only those who know it find the nodes of this network. Back it up together with
  the root.
- None of this belongs in Git; `.gitignore` keeps these files out. After `git clone`,
  `alligator dev` makes a new `appKey` for the network `dev`; for any other network you get
  `app.key` from somebody of the team or from the backup.

## On a server

Two things go there: the program or image from `services/<name>` and the folder
`networks/<network>/<name>`. Example with Docker:

```
docker build -t images services/images
docker run -p 4100:4100 -v ./networks/prod/images:/node images
```
