<!-- Diese Seite erzeugt `node website/scripts/docs.ts` aus den Quellen der Website: dort ändern. -->

[English](../en/README.md)

# Anleitungen

Anleitungen Schritt für Schritt: was du installierst, welche Dateien du schreibst, wie du es startest und wie du prüfst, dass es läuft. Jeder Schritt wurde mit dem aktuellen Code ausgeführt; Peer-IDs, Tickets und Tokens sind auf deinem Rechner andere.

**[Erste Schritte](start.md)**: In wenigen Minuten zu deinem ersten Service: anlegen, starten, aufrufen und eine eigene Methode dazuschreiben. Die Sprache wählst du: Rust, Go oder TypeScript.

## Einstieg

Ohne eine Zeile Code, nur mit dem Befehl `alligator`: Hier lernst du Knoten, Root und Token kennen. Fang hier an.

- [Dein erster Knoten](first-node.md): Einen Root und einen Knoten anlegen, ihn starten und ein zweites Gerät darauf zugreifen lassen.

## Eigene Methoden

Dieselben zwei Methoden in drei Sprachen. Nimm die, die du kennst; eine reicht.

- [Methoden in Rust](methods-rust.md): Ein Knoten in Rust auf Tokio mit eigenen Methoden und Fehlercodes, aufgerufen mit dem Befehl und getestet mit cargo test.
- [Methoden in Go](methods-go.md): Ein Knoten in Go mit eigenen Methoden und Fehlercodes, aufgerufen mit dem Befehl und getestet mit go test.
- [Methoden in TypeScript](methods-typescript.md): Methoden und einen Stream in TypeScript schreiben, von einem Knoten anbieten lassen, aufrufen und testen.

## Mehr können

Streams, Einladungen, mehrere Services, Lastverteilung, SSH über einen Knoten, QUIC und der Browser. Jede Anleitung sagt oben, worauf sie aufbaut.

- [Streams](streams.md): Aufruf, Notify, Source, Sink und Duplex: je eine Methode jeder Art, aufgerufen von der Kommandozeile, mit Abbruch, Zeitlimit und Credits.
- [Einladungen](invitations.md): Einem anderen Gerät Rechte mit einer Einladung geben statt Tokens zu kopieren, sie richtig weitergeben und widerrufen.
- [Mehrere Services in einem Projekt](several-services.md): Einen Service einen anderen aufrufen lassen: mit einem Befehl erlauben, beim Namen aufrufen, wieder zurücknehmen.
- [Lastverteilung](load-balancing.md): Drei Knoten bieten dieselbe Methode an; Aufrufe gehen an den mit dem meisten Platz, an eine Gruppe oder an eine Zone.
- [Ports weiterleiten: SSH und andere Programme](port-forwarding.md): Ein Programm, das Alligator nicht kennt, über einen Knoten erreichen: SSH, eine Datenbank, ein Webserver im Heimnetz.
- [QUIC neben TCP](quic.md): Einen Knoten auch über QUIC erreichbar machen und sehen, worüber eine Verbindung läuft.
- [Den Netzschlüssel erneuern](network-key.md): Jemand ist gegangen oder ein Gerät ist weg: dem Netz einen neuen Schlüssel geben, der sich von selbst verteilt.
- [Im Browser über WebSocket](browser.md): Eine statische Webseite verbindet sich mit einem Knoten und ruft seine Methoden auf, auch Streams.

## Betreiben

Einen Service auf einen Server bringen: zuerst mit Docker, dann mehrfach mit Kubernetes. Und wissen, welche Daten über andere er aufbewahrt und wie viel er schafft.

- [Ein Service in Docker](docker.md): Einen Service als Container bauen, starten und einem anderen Rechner den Aufruf erlauben.
- [Mehrere Instanzen in Kubernetes](kubernetes.md): Einen Service mehrfach hinter einer Adresse betreiben und automatisch skalieren.
- [Datenschutz: Fristen, Auskunft, Löschen](privacy.md): Sehen, was ein Knoten über andere aufschreibt, die Fristen einstellen, Auskunft geben und löschen.
- [Messwerte: Alligator und HTTPS](performance.md): Dieselben Aufrufe über Alligator und über HTTPS, gemessen auf demselben Rechner.
