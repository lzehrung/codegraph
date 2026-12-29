---
section: Changed
---

Python is now read by the Rust engine, as Go, JavaScript and TypeScript are since 3.14.0. Definitions, references, call edges and rename previews are right more often, and large projects index faster with less memory. The name of a module opens its file instead of the first declaration in it. A rename is refused where Python can reach a name in a way that the code does not show, see "Refused on purpose" in `docs/language-parity.md`. `CODEGRAPH_ENGINE=typescript` still selects the older engine.
