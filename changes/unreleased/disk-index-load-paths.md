---
section: Changed
---

Loading a disk-cached index (one-shot CLI queries, `codegraph sync`, agent and MCP sessions, and the `buildProjectIndexIncremental` and cached `buildProjectIndex` library functions) resolves and confines each stored file path once per cache artifact (manifest, snapshot, module rows) instead of once for every symbol, import, re-export, and file edge that repeats it; the loaded index and every answer are unchanged. On a 3,487-file Python project a no-change update took 1.0 s instead of 1.7 s (1.3 s of CPU instead of 2.1 s), and on a 2,525-file C# project 0.47 s instead of 0.75 s.
