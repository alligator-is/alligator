# Alligator v2

English: [README.md](README.md) · Deutsch: [README.de.md](README.de.md) · Français: [README.fr.md](README.fr.md) · Español: [README.es.md](README.es.md)

RPC peer-to-peer sicuro: i nodi offrono API, e i diritti (token Biscuit) decidono chi può
chiamarle. Cifrato end-to-end, ibrido contro i computer quantistici, con poco traffico.
Implementato in modo nativo in TypeScript, Go e Rust, senza FFI.

Il protocollo è una bozza. Nessun pacchetto è ancora pubblicato.

Questo file è un breve riassunto. La documentazione completa del repository è in inglese
([README.md](README.md)) e in tedesco ([README.de.md](README.de.md)).

## In italiano

- [Sito web](https://alligator.is/it/)
- [Primi passi](https://alligator.is/it/start/): un primo nodo e una prima chiamata in
  TypeScript, Go e Rust.
- [Specifica](https://alligator.is/it/spec/), anche nel repository:
  [spec/SPEC.it.md](spec/SPEC.it.md). È una traduzione; in caso di differenze fa fede
  l'originale tedesco [spec/SPEC.md](spec/SPEC.md).
- [Riferimento API](https://alligator.is/it/api/) delle tre librerie: traduzione dei commenti
  del codice; in caso di differenze fa fede l'originale inglese.
- [App desktop](https://alligator.is/it/app/): guide passo passo dell'app.

Le traduzioni non sono ancora state riviste da madrelingua.

## Cartelle

| Cartella | Contenuto |
|---|---|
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
