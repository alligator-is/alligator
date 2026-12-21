# Beispielkonfiguration eines Knotens

- `node.json`: Seed-Datei, `appKey`, Profil, Adressen, vertrauenswürdige Roots, Modus und
  Grenzen (fehlende Grenzen bekommen die Empfehlungen aus SPEC 9.2). Pfade gelten relativ
  zu `node.json`. Unbekannte Schlüssel sind ein Fehler.
- `access.datalog`: lokale Gruppenrechte (SPEC 8.4); nur `group_right` und `group_prefix`.
- `node.seed` fehlt absichtlich: 64 Hex-Zeichen, nie einchecken (`*.seed` steht in der
  `.gitignore`). Erzeugen z. B. mit
  `node -e "console.log(require('crypto').randomBytes(32).toString('hex'))" > node.seed`
  oder mit `alligator-admin node init`.

Prüfen, ohne zu starten (Exit 2 bei Fehlern, alle Fehler auf einmal):

```
node js/src/bin/peer.ts --config examples/node/node.json --check
go run ./cmd/peer -config ../examples/node/node.json -check        # im Ordner go
cargo run --bin peer -- --config ../examples/node/node.json --check  # im Ordner rust
```

Der Root in `roots` ist der Test-Root aus den Vektoren (Seed 32 × 0x07), nicht für den
Betrieb gedacht.
