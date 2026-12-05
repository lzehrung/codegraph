---
section: Added
---

`chunkPath()` chunks a project file as `codegraph chunk` does, with paths and chunk IDs relative to the project root, and `chunkIdAt()` returns the ID of the chunk at an offset or line of a project file. `codegraph chunk` accepts `--root` and `--layout partition|nested`, so the CLI can also return the overlapping `nested` chunks. The new chunking guide (`docs/chunking.md`) describes the layouts, chunk fields, kinds, names and IDs.
