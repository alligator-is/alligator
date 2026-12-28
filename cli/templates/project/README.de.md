# my-stack

| Ordner | Was darin liegt |
|---|---|
| `services/` | Code für deine Server, ein Ordner je Service |
| `apps/` | Code für die Rechner deiner Benutzer |
| `networks/` | Einstellungen je Netz: Port, Rechte und vertraute Roots jedes Service |

Das Netz `dev` läuft nur auf diesem Rechner und ist nicht in Git: Nach `git clone` legst du mit
`alligator new network dev` dein eigenes an. Wer in ihm wen aufrufen darf, steht in
`project.json`; `alligator allow` trägt es dort ein. Ein Netz für den echten Betrieb legst du mit
`alligator new network prod` an.

## Befehle

```
alligator new service images --lang rust     # oder ts, go
alligator new app shop --lang ts             # Programm für die Rechner der Benutzer
alligator dev                                # alle Services und Apps starten, nach jeder Änderung neu
alligator node call images.hello Anna --node networks/dev/images
```

## Schlüssel

- Ein Service legt seinen Schlüssel `node.seed` beim ersten Start neben seiner `node.json` an.
  Der Ordner muss auf dem Server erhalten bleiben (in Docker als Volume), sonst bekommt der
  Service eine neue Peer-ID.
- Der Root jedes Netzes liegt außerhalb dieses Ordners, in `.alligator` in deinem
  Benutzerordner. Er ist mit deiner Passphrase verschlüsselt; wer beides hat, kann alle Rechte
  vergeben. Mach davon eine Sicherung.
- Der `appKey` jedes Netzes steht in `networks/<netz>/app.key`, dazu eine Kopie im Ordner jedes
  Service. Nur wer ihn kennt, findet die Knoten dieses Netzes. Sichere ihn zusammen mit dem Root.
- Nichts davon gehört in Git; `.gitignore` hält diese Dateien heraus. Dein Netz `dev`
  bekommt mit `alligator new network dev` eigene; für jedes andere Netz bekommst du nach
  `git clone` die Datei `app.key` von jemandem aus dem Team oder aus der Sicherung.

## Auf einem Server

Dorthin kommen zwei Dinge: das Programm oder Image aus `services/<name>` und der Ordner
`networks/<netz>/<name>`. Beispiel mit Docker:

```
docker build -t images services/images
docker run -p 4100:4100 -p 4100:4100/udp -v ./networks/prod/images:/node images
```

Läuft ein Service auf mehreren Servern, bekommt jeder diesen Ordner und legt seinen eigenen
Schlüssel darin an. Trage jede Peer-ID ein, die zweite und weitere mit `--also`:
`alligator network add images <peer-id> --also`. Danach `alligator allow` noch einmal.
