---
section: Changed
---

`chunkFile()`, `chunkSFCFile()` and `codegraph chunk` now partition the source, so default chunk output no longer overlaps: a declaration within the budget is one chunk without chunks of the declarations inside it, and a larger declaration splits into its head and its members instead of line pieces that repeated them. Pass `layout: "nested"` to `chunkFile()` or `chunkSFCFile()` to restore the overlapping chunks of the declarations inside a whole chunk.
