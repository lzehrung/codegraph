---
section: Added
---

Chunks from `chunkFile()`, `chunkTextFile()`, `chunkSFCFile()` and `codegraph chunk --json` carry `startOffset` and `endOffset` (UTF-16 offsets into the source, end exclusive), `depth` (the declarations around the chunk) and, below file level, `parentId` (the chunk where the enclosing declaration starts). The library's `layout` option (`partition` or `nested`) chooses between chunks that never overlap and chunks that also cover each declaration inside a whole one.
