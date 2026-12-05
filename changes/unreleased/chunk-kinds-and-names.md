---
section: Added
---

Chunks from `chunkFile()`, `chunkTextFile()`, `chunkSFCFile()` and `codegraph chunk --json` carry `kind`, a normalized kind that is the same in every language (`function`, `method`, `class`, `struct`, `interface`, `enum`, `type`, `impl`, `module`, `variable`, `property`, `macro`, `import`, `rule`, `element`, `statement`, `block`, `comment`, `code` or `text`, exported as the `ChunkKind` type), and `names`, every name the chunk's declarations bind. A function or variable declared directly inside a class, struct, interface, enum or impl is a `method` or `property`, and `type` keeps the language's own label.
