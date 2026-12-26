# Alligator v2

English: [README.md](README.md) · Deutsch: [README.de.md](README.de.md) · Français: [README.fr.md](README.fr.md) · Italiano: [README.it.md](README.it.md)

RPC peer-to-peer cifrado: los nodos ofrecen API, y los derechos (tokens Biscuit) deciden
quién puede llamarlas. El cifrado es de extremo a extremo, híbrido frente a los ordenadores
cuánticos, con poco tráfico. Implementado de forma nativa en TypeScript, Go y Rust, sin FFI.

**Alfa:** Alligator todavía está en desarrollo, puede haber errores. El formato y la API aún pueden cambiar;
usa la misma versión en todos los nodos.

| Parte | Instalar |
|---|---|
| Aplicación de escritorio (Windows, Linux) | [instaladores en GitHub](https://github.com/alligator-is/alligator/releases), con el comando, que también existe como archivo único |
| Comando `alligator` | `cargo install alligator-is-cli@2.0.0-alpha.2`, o ya compilado: `cargo binstall alligator-is-cli@2.0.0-alpha.2` |
| TypeScript | `npm install alligator@next` (sin `@next` llega 1.x, el predecesor) |
| Go | `go get alligator.is/go` |
| Rust | `cargo add alligator-is@2.0.0-alpha.2` |

Este archivo es un breve resumen. La documentación completa del repositorio está en inglés
([README.md](README.md)) y en alemán ([README.de.md](README.de.md)).

## En español

- Especificación: [spec/SPEC.es.md](spec/SPEC.es.md). Es una traducción; si hay diferencias,
  prevalece el original alemán [spec/SPEC.md](spec/SPEC.md).
- Las guías paso a paso están en inglés ([docs/en](docs/en/README.md)) y en alemán
  ([docs/de](docs/de/README.md)). El sitio web está en construcción.

Las traducciones todavía no han sido revisadas por hablantes nativos.

## Carpetas

| Carpeta | Contenido |
|---|---|
| `docs/` | guías paso a paso (inglés, alemán) |
| `spec/` | especificación, plan, vectores de prueba |
| `js/` | biblioteca TypeScript (paquete npm `alligator`) |
| `go/` | módulo Go `alligator.is/go` |
| `rust/` | biblioteca Rust (crate `alligator-is`) |
| `cli/` | comando `alligator` (crate `alligator-is-cli`) |
| `ui/` | aplicación de escritorio (Tauri + React) |
| `interop/` | pruebas entre los tres lenguajes |
| `examples/` | ejemplos |
| `website/` | sitio web alligator.is |

## Licencia

- **Código:** a elección [MIT](LICENSE-MIT) o [Apache-2.0](LICENSE-APACHE)
  (`MIT OR Apache-2.0`). Se permite el uso comercial.
- **Especificación y documentación:** [CC BY 4.0](spec/LICENSE).
- **Vectores de prueba** (`spec/vectors/*.json`): [CC0 1.0](spec/vectors/LICENSE).
- **El nombre «Alligator»** no está cubierto por estas licencias.
