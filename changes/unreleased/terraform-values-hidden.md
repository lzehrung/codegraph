---
section: Security
---

`codegraph file`, `codegraph explore` and the MCP tools `get_file` and `explore` no longer show what a `.tfvars`, `.tfvars.json` or `.tfstate` file contains when you ask for exactly that file. They can hold passwords. To see the values, pass `--allow-sensitive` (`allowSensitive: true`), as for `.env` files. The list of names that is shown for a `.env` file no longer contains the last line of a key that is written over several lines.
