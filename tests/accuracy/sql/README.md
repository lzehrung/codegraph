# SQL answer checker

Codegraph is a tool that answers questions about source code: where a name is defined, where it is used, and what a rename would change. This checker asks a real database what each written name in a SQL project means, and compares that with Codegraph. It does not change how Codegraph answers.

It measures three things: go-to-definition, reference lists that Codegraph marks "complete", and rename previews that it marks "safe".

## Who says what is right

- **PostgreSQL 17** loads a project into an empty database, one statement after the other. A small extension ([`tree_hook.c`](../../../scripts/accuracy/sql/tree_hook.c)) writes down the query tree that PostgreSQL makes of each statement. That tree has the place of every column, function and parameter, so the database itself says which table a bare `total` belongs to. Its catalogs say what a statement created, renamed or dropped. Bodies of PL/pgSQL functions are read through [`plpgsql_check`](https://github.com/okbob/plpgsql_check), which analyzes each expression in them without running it.
- **SQLite** has no such tree, but its `ALTER TABLE ... RENAME` rewrites every place that means a column or a table. The checker renames each one in a copy and sees which words change. For an alias or a name from `WITH`, it changes the spelling itself: the statement must keep its meaning if all uses follow, and must not if one of them stays behind.
- A name that neither of them can decide is `unknown`. It counts neither as right nor as wrong.

MySQL was left out: it says which tables a view uses, but not where a name stands. [sqlglot](https://github.com/tobymao/sqlglot), a SQL parser without a database, was asked as a third opinion on 1,665 columns in the queries of Taproot Assets. It never contradicted PostgreSQL, agreed on 1,511, and could not say for 112. For the other 42, the comparison had no table to check.

### Names in migrations

A migration project creates a table in one file, changes it in others, and may drop and build it again. The checker follows one rule:

> A name means what the database finds under it at that moment of the load. Its definition is the statement that gave the thing this name: `CREATE TABLE orders`, `ADD COLUMN total`, or `RENAME TO orders`.

After `ALTER TABLE purchases RENAME TO orders`, the `CREATE TABLE purchases` is accepted as well. `CREATE OR REPLACE` is a new definition; a `CREATE ... IF NOT EXISTS` that finds the table there is not. Files load by path, with numbers as numbers (`2` before `10`); files named `down` run last and in reverse. `DROP ... IF EXISTS` of something that is not there is `unknown`.

### Near answers

Codegraph documents that it does not resolve columns: for `o.total` it opens the table of `o`. The checker counts that as **near**, not as right or wrong. The same holds for an alias and for a schema in front of a table.

## Reproduce

Build the two images once. The first adds the extension, `plpgsql_check` and a parser to PostgreSQL, each by version or digest. The second adds the published Codegraph release.

```sh
docker build --platform linux/amd64 -t codegraph-sql-judge:17.12 scripts/accuracy/sql
docker build --platform linux/amd64 -t codegraph-sql-release:3.18.0 - < scripts/accuracy/sql/Dockerfile.release
```

Fetch each URL and commit of [`corpus.json`](../../../scripts/accuracy/sql/corpus.json) into `<pinned>/<id>.git`. Projects run only in the container: no network, no mounts, a read-only root, and limits on memory, processes and time.

```sh
node scripts/accuracy/sql/generate.mjs <pinned> <scratch>/answers all --cache-dir <scratch>/cache
node scripts/accuracy/sql/prove-gate.mjs --mutants <scratch>/answers <scratch>/cache
node scripts/accuracy/sql/score.mjs <release-dist> <pinned> <scratch>/score.json all --released 3.18.0 --hidden --answers <scratch>/answers --cache-dir <scratch>/cache
node scripts/accuracy/sql/audit.mjs <pinned> --answers <scratch>/answers --cache-dir <scratch>/cache
```

To score a build of a checkout, name its `dist` and leave out `--released 3.18.0`. The container has only the release, so Codegraph then reads the projects outside of it. The judge and its renames stay inside.

Use `-` for the pinned directory to work on the small projects alone. `SQL_CORPUS=<file>` names another list of projects in the format of `corpus.json`. Git holds the answers of the marked workspace only; for the others the manifest has digests and counts.

## Projects

| Project                                                               | What it is                                        | Database   | Files | Names | Decided |
| --------------------------------------------------------------------- | ------------------------------------------------- | ---------- | ----: | ----: | ------: |
| Taproot Assets                                                        | 75 migrations up and down, and queries for `sqlc` | PostgreSQL |   165 | 9,714 |   98.9% |
| Supabase Storage                                                      | migrations with many PL/pgSQL functions           | PostgreSQL |    83 | 7,319 |   94.5% |
| Pagila 3.1                                                            | sample schema with views, functions and triggers  | PostgreSQL |     2 | 1,805 |   97.6% |
| SQLPage website                                                       | an application written in SQL                     | SQLite     |   244 | 4,767 |   88.2% |
| Jaffle Shop                                                           | dbt project                                       | PostgreSQL |     5 |   118 |    100% |
| [Marked workspace](cases)                                             | written by hand, each kind of name with a decoy   | both       |     6 |       |         |
| [Generated programs](../../../scripts/accuracy/combos/sql-places.mjs) | each kind of name in each place                   | both       |       |       |         |

- `@name` and `sqlc.narg('name')` are read as `NULL`, which fits every type. SQLPage's own functions get a stand-in.
- A dbt model is a file with a query, and `{{ ref('orders') }}` means the model in `orders.sql`. That rule and PostgreSQL decide the Jaffle Shop. A dbt project for Snowflake or BigQuery cannot be judged this way: no free database reads those dialects.
- Undecided are mostly statements that the database refuses, bodies of trigger functions that no trigger runs, and fields of a row whose table no declaration names.

A rename that Codegraph calls safe is applied, and everything is loaded again. No other statement may fail, the catalogs must be equal up to the name, and every other name must keep its meaning. `prove-gate.mjs` plants nine mistakes in the answers and judges 18 renames whose effect is known.

## Codegraph 3.18.0

| Input                            | Right |  Near | Wrong | Missing | Complete lists | False complete | Lists of another name | Safe renames |
| -------------------------------- | ----: | ----: | ----: | ------: | -------------: | -------------: | --------------------: | -----------: |
| Taproot Assets                   | 1,876 | 1,786 |   327 |   5,102 |              0 |              0 |                     0 |            0 |
| Supabase Storage                 |   193 |   153 |     0 |   5,287 |              0 |              0 |                     0 |            0 |
| Pagila                           |   405 |   369 |     9 |     704 |              0 |              0 |                     0 |            0 |
| SQLPage website                  |   178 |    45 |   337 |   3,080 |              0 |              0 |                     0 |            0 |
| Jaffle Shop                      |     0 |     0 |     0 |      90 |              0 |              0 |                     0 |            0 |
| 96 small projects for PostgreSQL |   432 |    78 |     6 |     977 |            695 |             13 |                   489 |            0 |
| 62 small projects for SQLite     |   264 |    41 |    13 |     531 |            479 |              5 |                   339 |            0 |

- **Right** counts names whose declaration was found. **Missing** is no answer where the project has one. Most of it is documented: columns, aliases, parameters and variables are not indexed.
- **Wrong** has two causes in real projects. A word that is spelled like a table opens that table, such as `select 'title' as component` (347). A table that a migration drops and builds again leads to the dropped one, also through its aliases and columns (326).
- **Lists of another name**: asked for the references of a column in `CREATE TABLE`, Codegraph lists the uses of the table and calls that complete.
- **No list is complete in a real project**, because one statement that the grammar cannot read makes every list of the project partial. 153 of 494 files have one; the Jaffle Shop is not in that count.
- **No rename is ever safe**: all 921 previews were refused. So nothing here shows that a safe rename of a SQL name would be right.
- With some files hidden from Codegraph, no project has more wrong answers, and no list becomes complete.
