---
section: Added
---

`callers`, MCP `calls`, and `findCallers` now report proven direct calls from module scope and anonymous callbacks outside named callers. These source contexts have separate limits and leave the named caller list unchanged. Use `--no-caller-contexts` in the CLI or `includeCallerContexts: false` in MCP and the library to omit them.
