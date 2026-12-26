# Alligator v2

English: [README.md](README.md) · Deutsch: [README.de.md](README.de.md) · Italiano: [README.it.md](README.it.md) · Español: [README.es.md](README.es.md)

RPC pair à pair chiffré : des nœuds proposent des API, et des droits (jetons Biscuit)
décident qui peut les appeler. Le chiffrement va de bout en bout, hybride contre les ordinateurs
quantiques, avec peu de trafic. Implémenté nativement en TypeScript, Go et Rust, sans FFI.

**Alpha :** Alligator est encore en développement, des erreurs sont possibles. Le format et l'API peuvent
encore changer ; utilisez la même version pour tous les nœuds.

| Partie | Installer |
|---|---|
| Application de bureau (Windows, Linux) | [installateurs sur GitHub](https://github.com/alligator-is/alligator/releases), avec la commande, qui existe aussi comme fichier seul |
| Commande `alligator` | `cargo install alligator-is-cli@2.0.0-alpha.2`, ou déjà compilée: `cargo binstall alligator-is-cli@2.0.0-alpha.2` |
| TypeScript | `npm install alligator@next` (sans `@next`, vous obtenez 1.x, le prédécesseur) |
| Go | `go get alligator.is/go` |
| Rust | `cargo add alligator-is@2.0.0-alpha.2` |

Ce fichier est un court résumé. La documentation complète du dépôt est en anglais
([README.md](README.md)) et en allemand ([README.de.md](README.de.md)).

## En français

- Spécification : [spec/SPEC.fr.md](spec/SPEC.fr.md). C'est une traduction ; en cas de
  divergence, l'original allemand [spec/SPEC.md](spec/SPEC.md) fait foi.
- Les guides pas à pas existent en anglais ([docs/en](docs/en/README.md)) et en allemand
  ([docs/de](docs/de/README.md)). Le site web est en construction.

Les traductions n'ont pas encore été relues par des locuteurs natifs.

## Dossiers

| Dossier | Contenu |
|---|---|
| `docs/` | guides pas à pas (anglais, allemand) |
| `spec/` | spécification, plan, vecteurs de test |
| `js/` | bibliothèque TypeScript (paquet npm `alligator`) |
| `go/` | module Go `alligator.is/go` |
| `rust/` | bibliothèque Rust (crate `alligator-is`) |
| `cli/` | commande `alligator` (crate `alligator-is-cli`) |
| `ui/` | application de bureau (Tauri + React) |
| `interop/` | tests entre les trois langages |
| `examples/` | exemples |
| `website/` | site web alligator.is |

## Licence

- **Code :** au choix [MIT](LICENSE-MIT) ou [Apache-2.0](LICENSE-APACHE)
  (`MIT OR Apache-2.0`). L'usage commercial est permis.
- **Spécification et documentation :** [CC BY 4.0](spec/LICENSE).
- **Vecteurs de test** (`spec/vectors/*.json`) : [CC0 1.0](spec/vectors/LICENSE).
- **Le nom « Alligator »** n'est pas couvert par ces licences.
