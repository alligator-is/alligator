# Alligator v2

English: [README.md](README.md) · Deutsch: [README.de.md](README.de.md) · Italiano: [README.it.md](README.it.md) · Español: [README.es.md](README.es.md)

RPC pair à pair sécurisé : des nœuds proposent des API, et des droits (jetons Biscuit)
décident qui peut les appeler. Chiffré de bout en bout, hybride contre les ordinateurs
quantiques, avec peu de trafic. Implémenté nativement en TypeScript, Go et Rust, sans FFI.

Le protocole est une version préliminaire. Aucun paquet n'est encore publié.

Ce fichier est un court résumé. La documentation complète du dépôt est en anglais
([README.md](README.md)) et en allemand ([README.de.md](README.de.md)).

## En français

- [Site web](https://alligator.is/fr/)
- [Premiers pas](https://alligator.is/fr/start/) : un premier nœud et un premier appel en
  TypeScript, Go et Rust.
- [Spécification](https://alligator.is/fr/spec/), aussi dans le dépôt :
  [spec/SPEC.fr.md](spec/SPEC.fr.md). C'est une traduction ; en cas de divergence, l'original
  allemand [spec/SPEC.md](spec/SPEC.md) fait foi.
- [Référence de l'API](https://alligator.is/fr/api/) des trois bibliothèques : traduction des
  commentaires du code ; en cas de divergence, l'original anglais fait foi.
- [Application de bureau](https://alligator.is/fr/app/) : guides pas à pas de l'application.

Les traductions n'ont pas encore été relues par des locuteurs natifs.

## Dossiers

| Dossier | Contenu |
|---|---|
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
