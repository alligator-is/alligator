# Chat mit gegenseitiger Einladung

Zwei Knoten, die nichts voneinander wissen, werden mit einem einzigen Text zu Kontakten: ohne
Server, ohne Administrator und ohne gemeinsamen Root (SPEC 2). Jede Seite darf danach bei der
anderen nur `chat.send` aufrufen, sonst nichts.

## Starten

Die Bibliothek einmal bauen und das Beispiel einrichten:

```
cd js
npm ci
npm run build
cd ../examples/invite-chat
npm install
```

Zwei Terminals in diesem Ordner:

```
node chat.ts anna 4101
```

```
node chat.ts ben 4102
```

Der erste Start legt den Ordner an: Schlüssel, `node.json`, `access.datalog`. Dann:

1. Anna tippt `/invite` und schickt Ben den Text (`ali1…`). Er ist ein Geheimnis: Wer ihn zuerst
   einlöst, wird der Kontakt. Er gilt einmal und 24 Stunden.
2. Ben tippt `/accept <Text>`. Beide kennen sich jetzt.
3. Alles andere, was man tippt, geht an alle Kontakte. `/quit` beendet den Knoten.

Nach einem Neustart reden beide weiter; die Tokens liegen in `held/`, die Kontakte in
`contacts.json`.

## Was dahinter steht

- Der Knoten von Anna stellt das Token für Ben selbst aus, mit einem eigenen Einladungs-Root, der
  nur die Gruppe `chat` vergeben darf (`invite.groups` in `node.json`).
- Was die Gruppe darf, sagt `access.datalog`: `group_right("chat", "chat.send")`.
- Die Einladung ist gegenseitig (`mutual`): Ben schickt beim Einlösen ein Token für Anna mit
  (`backGroups`).

## Über das Internet

Die Knoten lauschen hier nur auf `127.0.0.1`. Für zwei Rechner steht in `node.json` von Anna eine
Adresse, die Ben erreicht (`listen`, `announce`), oder ein Relay (`"relay": {"use": […]}`, 12.3).
Über das Relay braucht auch Ben ein Recht dort (`node.relay.connect`); die Einladung bringt es
nicht mit. Ohne dieses Recht kommt er nur durch, wenn das Relay Gäste zulässt
(`"relay": {"serve": true, "guests": true}`); eine solche Verbindung endet nach 3 Minuten oder
256 KiB. Mit echtem NAT und Relay prüft das `node interop/docker-nat.ts invite`.

`node interop/invite-chat.ts` spielt den Ablauf oben mit drei Prozessen durch.
