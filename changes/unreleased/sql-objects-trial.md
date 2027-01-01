---
section: Internal
---

Prepared the Rust engine for SQL. It follows migrations in the order of their numbers, so a name means the table, column, index or function that has it when the file runs, also after a rename or a drop. It reads `FROM`, `WITH`, aliases and the columns of a query. SQL files are still read by the existing rules unless a developer sets `CODEGRAPH_RUST_SQL=1`; with the switch, no list of references is complete and no rename is safe.
