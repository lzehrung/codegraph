# Source audit

The command in the [checker README](README.md) ranks names by SHA-256 of the file, line, column and spelling, and selects 20 per pinned project. A person read each of the 100 names with its declaration, and the code around those that a glance could not settle.

| Project          | Declares itself | Declaration elsewhere | Outside | Undecided | Wrong |
| ---------------- | --------------: | --------------------: | ------: | --------: | ----: |
| Jaffle Shop      |               4 |                    13 |       3 |         0 |     0 |
| Pagila           |               4 |                     7 |       9 |         0 |     0 |
| SQLPage website  |              12 |                     6 |       1 |         1 |     0 |
| Supabase Storage |               2 |                     8 |       9 |         1 |     0 |
| Taproot Assets   |               3 |                    16 |       1 |         0 |     0 |
| Total            |              25 |                    50 |      23 |         2 |     0 |

"Outside" is a function, type or setting of the database, or a column of a table that no file of the project creates.

Three other checks found mistakes that the sample did not show:

- A list of names called "outside" although the project declares the same name for the same kind of thing. It showed that a `DO` block was read by the length of its statements and not in their order, that a constraint in front of its columns saw none of them, and that a function with two versions was not found by its types.
- Reading the answers of Codegraph that counted as wrong. 107 of them were the table of a column in `GROUP BY`, which is a near answer, and 5 were right, but the name stood one line below `CREATE INDEX`.
- Comparing the answers with a second, independent reading of the same projects. 25 names were wrong: a variable `v_prefix` was found inside `v_prefix_lower`, `x` in `unnest(xs) AS x` counted as a column of the database, `CREATE AGGREGATE` declared nothing, a rename in a `DO` block was not followed, and an alias in `GROUP BY` was taken from another query. Each has a marked place in [cases](cases) now, or counts as undecided.

`prove-gate.mjs --mutants` plants nine mistakes in the answers, such as the alias of the outer query or the table from before a rename. It also judges 17 renames whose effect is known. One of them breaks nothing that a load would notice: an inner alias keeps its old name, and the query then reads the outer table. The checker has to reject that as well.
