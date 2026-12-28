---
section: Changed
---

Agent sessions and MCP servers need less memory. A session keeps only the newest state of the index instead of one for each edit, and an object for a declaration is made only when something reads it. In larger projects, the Rust engine keeps most files in a compact form until a question needs them. Native worker threads start only when other languages have at least 1 MB of source to parse.
