---
section: Changed
---

Go-to-definition, references, rename previews, and detailed symbol graphs (`codegraph goto`, `codegraph refs`, `codegraph rename-preview`, `codegraph graph --symbols-detailed`, the MCP `goto`, `refs`, and `rename_preview` tools, and the `goToDefinition`, `findReferences`, and `buildSymbolGraphDetailed` library functions) look up a file's own exported names and its star-import targets in tables built once per module instead of scanning every export and a long import list for each name, and check identifiers for non-ASCII characters without decoding code points; answers are unchanged. On a 3,487-file Python project a detailed symbol graph took 12-21% less time and 15 rename previews 14-15% less (two paired five-round sessions), for 0.66 MiB more retained heap.
