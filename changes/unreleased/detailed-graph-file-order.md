---
section: Fixed
---

Detailed symbol graphs (`codegraph graph --symbols-detailed`, `codegraph callers`, `codegraph callees`, the MCP `calls` tool, and the `buildSymbolGraphDetailed` library function) no longer depend on file order for a member call through a `typeof import()` binding to another file's function-valued constant (`export const helper = () => 1`): the call gets no `calls` edge, where before it got one only when the constant's file sorted before the caller's.
