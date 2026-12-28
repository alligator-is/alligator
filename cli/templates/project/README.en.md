# my-stack

| Folder | What is in it |
|---|---|
| `services/` | code for your servers, one folder per service |
| `apps/` | code for your users' computers |
| `networks/` | settings per network: port, rights and trusted roots of each service |

The network `dev` runs only on this computer and is not in Git: after `git clone` create your own
with `alligator new network dev`. Who may call whom in it is in `project.json`; `alligator allow`
notes it there. Create a network for real use with `alligator new network prod`.

## Commands

```
alligator new service images --lang rust     # or ts, go
alligator new app shop --lang ts             # program for the users' computers
alligator dev                                # start all services and apps, again after each change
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
- None of this belongs in Git; `.gitignore` keeps these files out. Your network
  `dev` gets its own with `alligator new network dev`; for any other network you get `app.key` from
  somebody of the team or from the backup after `git clone`.

## On a server

Two things go there: the program or image from `services/<name>` and the folder
`networks/<network>/<name>`. Example with Docker:

```
docker build -t images services/images
docker run -p 4100:4100 -p 4100:4100/udp -v ./networks/prod/images:/node images
```

If a service runs on several servers, each gets this folder and creates its own key in it. Note
every peer ID, the second and further ones with `--also`:
`alligator network add images <peer-id> --also`. Then run `alligator allow` again.
