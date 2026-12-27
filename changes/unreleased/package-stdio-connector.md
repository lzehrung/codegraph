---
section: Changed
---

MCP stdio sessions now use a smaller connector on Windows x64, Linux x64 and macOS ARM64 with a compatible Node.js runtime. Existing client settings still work. If the connector cannot start, Codegraph uses the Node.js bridge.
