---
section: Changed
---

Stdio MCP now waits for the first tool call before starting a shared project server if a saved search index is available. New projects still warm up at launch. The server exits after about one quiet minute, so the next call may take longer. It keeps the 30-minute timeout without a disk cache or while it holds a SQLite artifact path not supplied by `--artifact`. Clients with different warmup settings can share a server. HTTP servers keep their previous defaults.
