---
section: Internal
---

The release package funnel expects the Cursor entry that `codegraph install` writes (`--root ${workspaceFolder}`) and expands it to the opened workspace, as Cursor does, before the MCP handshake. Its test takes that entry from the installer itself.
