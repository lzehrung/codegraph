---
section: Security
---

The lockfile resolves `cross-spawn` to 7.1.2, which fixes advisory [GHSA-ghv9-86vm-4v8m](https://github.com/advisories/GHSA-ghv9-86vm-4v8m) (command injection on Windows when spawning batch files). Codegraph reaches it through the Model Context Protocol SDK packages.
