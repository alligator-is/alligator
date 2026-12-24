# my-stack

| Ordner | Was darin liegt |
|---|---|
| `services/` | Code für deine Server, ein Ordner je Service |
| `apps/` | Code für die Rechner deiner Benutzer |
| `networks/` | Einstellungen je Netz: Port, Rechte und vertraute Roots jedes Service |

Das Netz `dev` läuft nur auf diesem Rechner. Eins für den echten Betrieb legst du mit
`alligator new network prod` an.

## Befehle

```
alligator new service images --lang rust     # oder ts, go
alligator new app shop --lang ts             # Programm für die Rechner der Benutzer
alligator dev                                # alle Services starten, nach jeder Änderung neu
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
- Nichts davon gehört in Git; `.gitignore` hält diese Dateien heraus. Nach `git clone` legt
  `alligator dev` für das Netz `dev` einen neuen `appKey` an; für jedes andere Netz bekommst du
  `app.key` von jemandem aus dem Team oder aus der Sicherung.

## Auf einem Server

Dorthin kommen zwei Dinge: das Programm oder Image aus `services/<name>` und der Ordner
`networks/<netz>/<name>`. Beispiel mit Docker:

```
docker build -t images services/images
docker run -p 4100:4100 -v ./networks/prod/images:/node images
```
