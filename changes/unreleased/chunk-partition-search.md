---
section: Changed
---

`codegraph search`, `codegraph explore` and the MCP `search` and `explore` tools index the partitioned chunks, so a class and a method inside it no longer return two results over the same lines. The search sidecar rebuilds its stored chunks once after the upgrade.
