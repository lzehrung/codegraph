---
section: Changed
---

Agent sessions and MCP servers need less memory for a symbol graph. The Rust engine kept every earlier state of the index, one more for each edit, and made an object for every declaration. Now a session holds the newest state only, and a declaration becomes an object when something reads it. A session with this repository's 3,000 files, two symbol graphs and four edits peaks at 0.97 GB instead of 1.37 GB. Native worker threads now start only when languages outside the Rust engine have at least 1 MB of source in a build. Below that they cost memory and save no time.
