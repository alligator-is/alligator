# Alligator v2

English: [README.md](README.md) · Deutsch: [README.de.md](README.de.md) · Français: [README.fr.md](README.fr.md) · Español: [README.es.md](README.es.md)

RPC peer-to-peer cifrato: i nodi offrono API, e i diritti (token Biscuit) decidono chi può
chiamarle. La cifratura è end-to-end, ibrida contro i computer quantistici, con poco traffico.
Implementato in modo nativo in TypeScript, Go e Rust, senza FFI.

**Alpha:** Alligator è ancora in sviluppo, sono possibili errori. Formato e API possono ancora cambiare;
usa la stessa versione per tutti i nodi.

| Parte | Installare |
|---|---|
| App desktop (Windows, Linux) | [programmi di installazione su GitHub](https://github.com/alligator-is/alligator/releases), con il comando, che c'è anche come file singolo |
| Comando `alligator` | `cargo install alligator-is-cli@2.0.0-alpha.2`, o già compilato: `cargo binstall alligator-is-cli@2.0.0-alpha.2` |
| TypeScript | `npm install alligator@next` (senza `@next` arriva 1.x, il predecessore) |
| Go | `go get alligator.is/go` |
| Rust | `cargo add alligator-is@2.0.0-alpha.2` |

Questo file è un breve riassunto. La documentazione completa del repository è in inglese
([README.md](README.md)) e in tedesco ([README.de.md](README.de.md)).

## In italiano

- Specifica: [spec/SPEC.it.md](spec/SPEC.it.md). È una traduzione; in caso di differenze fa
  fede l'originale tedesco [spec/SPEC.md](spec/SPEC.md).
- Le guide passo per passo ci sono in inglese ([docs/en](docs/en/README.md)) e in tedesco
  ([docs/de](docs/de/README.md)). Il sito web è in costruzione.

Le traduzioni non sono ancora state riviste da madrelingua.

## Cartelle

| Cartella | Contenuto |
|---|---|
| `docs/` | guide passo per passo (inglese, tedesco) |
| `spec/` | specifica, piano, vettori di test |
| `js/` | libreria TypeScript (pacchetto npm `alligator`) |
| `go/` | modulo Go `alligator.is/go` |
| `rust/` | libreria Rust (crate `alligator-is`) |
| `cli/` | comando `alligator` (crate `alligator-is-cli`) |
| `ui/` | app desktop (Tauri + React) |
| `interop/` | test tra i tre linguaggi |
| `examples/` | esempi |
| `website/` | sito web alligator.is |

## Licenza

- **Codice:** a scelta [MIT](LICENSE-MIT) o [Apache-2.0](LICENSE-APACHE)
  (`MIT OR Apache-2.0`). L'uso commerciale è consentito.
- **Specifica e documentazione:** [CC BY 4.0](spec/LICENSE).
- **Vettori di test** (`spec/vectors/*.json`): [CC0 1.0](spec/vectors/LICENSE).
- **Il nome «Alligator»** non è coperto da queste licenze.
