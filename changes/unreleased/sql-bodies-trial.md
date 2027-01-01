---
section: Internal
---

With `CODEGRAPH_RUST_SQL=1`, the Rust engine now reads the bodies of SQL and PL/pgSQL functions and of `DO` blocks: parameters, variables, records, cursors, `NEW` and `OLD`. It also follows the columns of a view to the tables behind it, across files.
