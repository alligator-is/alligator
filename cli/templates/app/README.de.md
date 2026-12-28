# my-app

Eine App für die Rechner deiner Benutzer. Jede Installation ist ein eigener Knoten mit eigenem
Schlüssel. Sie ruft `my-service.hello` bei dem Service auf, der sie eingeladen hat, und bietet
selbst `my-app.show` an.

## Starten

1. Der Service erstellt eine Einladung, für jede Installation eine eigene:

   ```
   alligator invite create --group users --net --node NODE_DIR
   ```

2. Die App nimmt sie beim ersten Start an, hier im Ordner der App. Ohne Einladung fragt sie danach.

   ```
   PREPARE
   RUN ali1…
   ```

3. Danach startet sie ohne Einladung: `RUN`

Die Einladung gilt einmal und 24 Stunden. Wer sie hat, kann sie einlösen: Gib sie nur dem
Benutzer, am besten über einen Messenger mit Ende-zu-Ende-Verschlüsselung. Mit `--confirm` wartet der
Service, bis jemand dort zustimmt (`alligator invite confirm`).

## Beim Entwickeln

In einem Projekt startet `alligator dev` diese App zusammen mit den Services und nach jeder Änderung
neu. Die Einladung holt es beim ersten Mal selbst. Die Daten dieser Installation liegen dann in
`networks/dev/.apps/my-app` im Projekt; ohne diesen Ordner fängt die App neu an. Welchen Service sie
aufruft, steht in `project.json` unter `apps`. Eingaben aus dem Terminal bekommt sie dabei nicht.

## Der Datenordner

Einstellungen, Schlüssel und Rechte einer Installation liegen im Datenordner des Benutzers, nicht
hier:

| System | Ordner |
|---|---|
| Windows | `%LOCALAPPDATA%\my-app` |
| macOS | `~/Library/Application Support/my-app` |
| Linux | `~/.local/share/my-app` |

- Kopiere den Ordner nicht auf einen anderen Rechner: Zwei Knoten mit demselben Schlüssel stören
  sich gegenseitig. Jede Installation bekommt ihre eigene Einladung.
- Ohne den Ordner fängt die App von vorn an und braucht eine neue Einladung; ebenso, wenn sich die
  Adresse des Service ändert.
- Eine zweite Installation auf demselben Rechner, zum Ausprobieren: `WITH_DATA <ordner> ali1…`

## Code

| Datei | Inhalt |
|---|---|
| `MAIN_FILE` | die App im Terminal; an seine Stelle kommt deine Oberfläche |
| `APP_FILE` | Datenordner, Einladung annehmen, Start, Aufrufe beim Service |
| `METHODS_FILE` | die Methoden der App; ein Service in derselben Sprache kann sie genauso anbieten |

Testen: `TEST`

## Darf der Service die App aufrufen?

Zuerst darf das niemand. So erlaubst du es dem Service, der die App einlädt:

1. In `APP_FILE`, im Text für `access.datalog`, die beiden Schrägstriche vor `group_prefix`
   entfernen. Bei einer Installation, die es schon gibt, steht dieselbe Zeile in der Datei
   `access.datalog` im Datenordner.
2. Die Einladung mit `--mutual` erstellen.

Heikle Methoden sollten den Benutzer trotzdem jedes Mal fragen.
