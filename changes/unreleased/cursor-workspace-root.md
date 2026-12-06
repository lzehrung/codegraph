---
section: Fixed
---

Cursor configs written by `codegraph install` now pass `${workspaceFolder}` as the MCP root, so the server follows each workspace instead of the process working directory. Existing installer-written Cursor entries with `--root .` are updated on the next install.
