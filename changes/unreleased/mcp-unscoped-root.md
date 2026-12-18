---
section: Fixed
---

Keep `codegraph mcp serve` connected when its root cannot be safely scoped. Stdio and HTTP clients can initialize and list tools, and each tool call explains how to select or explicitly allow a root without starting analysis.
