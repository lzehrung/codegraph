---
section: Internal
---

With `CODEGRAPH_RUST_SQL=1`, the Rust engine now reads the bodies of SQL and PL/pgSQL functions and of `DO` blocks: parameters, variables, records, cursors, `NEW` and `OLD`. It also follows the columns of a view to the tables behind it, across files. Lists of references can be complete, and a rename is safe for what ends with its statement or function: an alias, a query in `WITH`, a variable. Tables, columns, functions and parameters are not safe to rename, because a database that has run the file keeps the old name.
