# Alligator v2

English: [README.md](README.md) · Deutsch: [README.de.md](README.de.md) · Français: [README.fr.md](README.fr.md) · Italiano: [README.it.md](README.it.md)

RPC peer-to-peer seguro: los nodos ofrecen API, y los derechos (tokens Biscuit) deciden
quién puede llamarlas. Cifrado de extremo a extremo, híbrido frente a los ordenadores
cuánticos, con poco tráfico. Implementado de forma nativa en TypeScript, Go y Rust, sin FFI.

El protocolo es un borrador. Todavía no hay ningún paquete publicado.

Este archivo es un breve resumen. La documentación completa del repositorio está en inglés
([README.md](README.md)) y en alemán ([README.de.md](README.de.md)).

## En español

- [Sitio web](https://alligator.is/es/)
- [Primeros pasos](https://alligator.is/es/start/): un primer nodo y una primera llamada en
  TypeScript, Go y Rust.
- [Especificación](https://alligator.is/es/spec/), también en el repositorio:
  [spec/SPEC.es.md](spec/SPEC.es.md). Es una traducción; si hay diferencias, prevalece el
  original alemán [spec/SPEC.md](spec/SPEC.md).
- [Referencia de la API](https://alligator.is/es/api/) de las tres bibliotecas: traducción de
  los comentarios del código; si hay diferencias, prevalece el original inglés.
- [Aplicación de escritorio](https://alligator.is/es/app/): guías paso a paso de la aplicación.

Las traducciones todavía no han sido revisadas por hablantes nativos.

## Carpetas

| Carpeta | Contenido |
|---|---|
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
