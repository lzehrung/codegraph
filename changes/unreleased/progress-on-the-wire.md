---
section: Internal
---

The test of progress messages over stdio reads what the server sends. The MCP client library drops the last progress message when it arrives together with the answer, which failed a release run.
