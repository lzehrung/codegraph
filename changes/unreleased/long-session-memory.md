---
section: Changed
---

Long sessions use less memory. An agent session or MCP server with a disk cache keeps the index manifest that it last read or wrote, instead of parsing it again for every update, and saving the symbol graph makes fewer copies. With `CODEGRAPH_ENGINE=rust`, an update also keeps what it knows about the files that did not change, and earlier states of the index are freed soon after nothing uses them. In a project of 10,000 files, a session with two symbol graphs, three reopenings and four edits peaks at 0.8 GB instead of 1.8 GB with the Rust engine, and at 1.6 GB instead of 1.9 GB with the TypeScript engine.
