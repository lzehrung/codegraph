---
section: Changed
---

SQL answers are more accurate. The code that finds SQL definitions and references, and checks whether a rename is safe, is now written in Rust. Go-to-definition opens columns, aliases, parameters, and variables, also in function bodies, and it follows migrations in the order of their numbers: after `ALTER TABLE orders RENAME TO bills`, `bills` opens that statement. Lists of references can be complete. Codegraph reads SQL with the grammar of PostgreSQL; where a T-SQL or MySQL statement does not fit, it still finds tables, views, indexes, and routines, and marks these answers as likely. A definition is now the name in its statement and no longer the whole statement. A dependency between two SQL files is now named after an object (`users`) instead of a statement and an object (`sql:reads_from:users`). `--sql-artifacts` and the SQL functions of the library have not changed. Set `CODEGRAPH_ENGINE=typescript` for the older answers.
