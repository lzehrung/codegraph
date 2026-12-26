---
section: Fixed
---

A live session or MCP server now notices three kinds of change that it reported as `fresh` before: a source file that kept its size and modification time, an extended TypeScript config that did, and a data file in an ignored folder that appears or goes away where an import looks for it. A rename preview right after such a change no longer edits what the import used to mean. A detailed graph that was saved before the data file changed is no longer opened beside the newer index.
