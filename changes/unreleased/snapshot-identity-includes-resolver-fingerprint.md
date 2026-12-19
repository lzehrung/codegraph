---
section: Fixed
---

Fix a saved detailed symbol graph and query index being reused after a manifest edit that keeps every file's size and modification time, for example a Cargo `[lib].path` or path-dependency change that is later restored. The project snapshot identity now includes the resolver fingerprint, so a graph saved under one resolution no longer matches the same bytes under another and a fresh-process session load rebuilds it. A session that already holds an index still compares file sizes and modification times only, so it does not notice such an edit until another file changes or `--cache-strict` is used.
