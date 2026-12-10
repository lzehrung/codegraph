---
section: Fixed
---

A shared MCP owner that is busy for more than 3 seconds, such as while it builds an index on a loaded machine, is no longer reported as unreachable, and a stdio client's tool call no longer fails with "no longer authenticated" because of it. `codegraph server status`, `server start`, `server stop`, and the stdio bridge now give a running owner 15 seconds to answer the health check, and report an owner whose process has exited as stale at once instead of after a 3 second wait.
