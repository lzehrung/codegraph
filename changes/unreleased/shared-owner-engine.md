---
section: Fixed
---

A shared MCP server keeps the engine that it was started with. A client that starts with another value of `CODEGRAPH_ENGINE` is now told to stop that server first, and no longer gets answers of the other engine.
