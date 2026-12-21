# CLI Reference

Use the Codegraph CLI to map a repository, jump to definitions, trace references and callers, build dependency graphs, review diffs, and run an MCP server.

Examples below assume `codegraph` is on your `PATH`. From a source checkout, run `node ./dist/cli.js` instead (or `node ./dist/bin/cli.js` for the bundled binary). To install, see [Installation](./installation.md). Never install the unscoped `codegraph` npm package.

Run bare `codegraph` for quick task help without reading config or building an index. Use `codegraph --help` for core commands, `codegraph help advanced` for all commands, and `codegraph help <command>` (or `<command> --help`) for exact generated help.

## First five minutes

Run these five commands from any repository root to see how Codegraph works:

```bash
codegraph orient --root . --budget small
codegraph symbols "Session" --root .
codegraph goto src/service.ts::start
codegraph refs src/service.ts::start
codegraph review
```

- `orient`: prints a short map of the repo, key files, and suggested next commands.
- `symbols`: lists matching symbols with exact locations and copyable handles.
- `goto`: jumps to the definition of one symbol.
- `refs`: lists proven uses of that symbol and reports whether coverage is complete or partial.
- `review`: summarizes your local Git changes, risk signals, review tasks, and likely tests.

The first index-backed command builds a local cache automatically. After one second, progress prints to stderr so `--json` stdout stays clean.

## Key terms

| Term                    | Meaning                                                                                                                                                   |
| ----------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Project root            | `--root` directory bounding config, file reads, and relative paths (default: `.`).                                                                        |
| Index                   | Snapshot of files, symbols, and resolved links used by query commands.                                                                                    |
| Cache (cold / warm)     | Saved disk index. Cold parses everything; warm reuses unchanged files.                                                                                    |
| Symbol and handle       | A named declaration (function, class, type, table, resource) and its stable ID (e.g. `symbol:src/service.ts:run:5:3`) returned by `symbols` or `search`.  |
| Target forms            | `file:line:column`, `file::symbol`, a handle, an exact unique name, or a file path.                                                                       |
| References vs callers   | `refs` lists all proven uses (imports and definitions included). `callers` lists only proven calls.                                                       |
| Coverage                | `complete` checked every known static candidate without a cap (not dynamic loads). `partial` lists skipped-site reasons; check with `grep` or a compiler. |
| `not_found` / truncated | `not_found` means resolution failed (exit `1`). `truncated: true` or non-zero `omittedCounts` means output hit a limit (some counts are lower bounds).    |
| Freshness (`stale`)     | `stale` means files changed since the last build.                                                                                                         |
| Detailed graph          | Symbol-level edges (`calls`, `extends`, `implements`, `uses`, overrides) over the file graph.                                                             |
| Session                 | Long-lived in-memory index shared by `mcp serve` or `server start`.                                                                                       |

Codegraph prints locations as 1-based `line:column`. Pass a printed location or handle back unchanged. Handle formats:

```text
file:<url-encoded-path>
symbol:<url-encoded-path>:<url-encoded-local-name>:<line>:<column>
chunk:<url-encoded-path>:<line>
sql:<url-encoded-object-name>:<url-encoded-path>:<line>
graph:<url-encoded-path>
```

## How to choose a command

Pick the narrowest command for your task. Prefer direct lookups (`goto`, `refs`, `callers`, `deps`) over broad summaries (`explore`).

| Task                                   | Command(s)                                                                           |
| -------------------------------------- | ------------------------------------------------------------------------------------ |
| Map an unfamiliar repo                 | `orient`, `inspect`                                                                  |
| Check install and runtime health       | `doctor`, `version`                                                                  |
| Find a definition                      | `goto`                                                                               |
| Find all uses of a symbol              | `refs`                                                                               |
| Trace callers or callees               | `callers`, `callees`                                                                 |
| Trace inheritance or implementations   | `supertypes`, `subtypes`, `implementations`                                          |
| Inspect file dependencies              | `deps`, `rdeps`, `path`, `cycles`, `hotspots`, `unresolved`, `apisurface`            |
| Review local or branch changes         | `review`, `graph-delta`                                                              |
| Measure blast radius and find tests    | `impact`, `affected`                                                                 |
| Preview a rename or refactor           | `rename-preview`, `refactor-plan` (read-only)                                        |
| Search code, symbols, or SQL           | `search`, `symbols`, `grep`, `explore`, `sql`                                        |
| Read a live file or inspect one module | `file`, `packet`, `explain`, `dumpmod`                                               |
| Build or export graphs and bundles     | `graph`, `index`, `artifact`, `viewer`                                               |
| Chunk a file for embeddings            | `chunk`                                                                              |
| Find duplicate code                    | `duplicates`                                                                         |
| Check architecture drift or doc links  | `drift`, `links`                                                                     |
| Manage metadata, agents, or MCP server | `init`, `status`, `sync`, `uninit`, `install`, `uninstall`, `skill`, `mcp`, `server` |

### Input shortcuts

- Project commands default to `--root .`. `apisurface`, `graph-delta`, `review`, and `unresolved` also accept a project directory positionally.
- File targets accept `file:line[:column]` copied from search output. `file` starts at that line; `chunk`, `deps`, `rdeps`, `path`, `dumpmod`, `packet`, and `explain` ignore the suffix.
- `goto` and `refs` accept one form: `file:line:column`, separate positional coordinates, a `symbol:` handle, or `file::symbol`. Do not mix `file::symbol` with line or column arguments.
- `callers`, `callees`, `supertypes`, `subtypes`, `implementations`, `rename-preview`, and `refactor-plan` accept a handle, a unique exact name, a single-definition file, or `file:line[:column]`. Ambiguous names print handle choices instead of guessing.
- `artifact`, `packet`, and `mcp` infer their default subcommand (`build`, `get`, `serve`). `impact` and Git-backed `drift` default to `HEAD..WORKTREE`.

## Shared options

Most index-backed commands accept these shared flags. Per-command tables list only command-specific options.

| Option                              | Purpose                                                                   | Default                                         |
| ----------------------------------- | ------------------------------------------------------------------------- | ----------------------------------------------- |
| `--root <path>`                     | Project root boundary.                                                    | `.`                                             |
| `--cache <off\|memory\|disk>`       | Cache mode for index builds.                                              | `disk` (exceptions noted)                       |
| `--cache-dir <dir>`                 | Cache anchor override (rejects home or filesystem root).                  | See [Cache and freshness](#cache-and-freshness) |
| `--cache-strict`                    | Ignore Git change detection and hash every file.                          | off                                             |
| `--cache-verify`                    | Recheck disk-cache file signatures before reuse.                          | off                                             |
| `--threads <n>`                     | Worker thread count.                                                      | auto (`0`)                                      |
| `--workers`                         | Force native-extraction worker pool (auto above 250 files).               | auto                                            |
| `--include-glob <glob>`             | Add scan-root-relative include pattern (repeatable).                      | none                                            |
| `--ignore-glob <glob>`              | Add scan-root-relative ignore pattern (repeatable).                       | none                                            |
| `--no-gitignore`                    | Skip `.gitignore` filtering for this run.                                 | off                                             |
| `--resolve-node-modules`            | Include `node_modules` during resolution.                                 | off                                             |
| `--dynamic-import-heuristics`       | Add heuristic edges for static loader calls (confidence `0.7`).           | off                                             |
| `--resolution-hint <hint>`          | Add repo-local resolution hint (merges with config).                      | none                                            |
| `--progress` / `--no-progress`      | Force redirected progress logs or suppress progress (mutually exclusive). | auto on TTY                                     |
| `--json` / `--pretty`               | Structured JSON or human-readable output (`--json` wins if both).         | `--pretty`                                      |
| `--report` / `--report-file <path>` | Emit timing and backend diagnostics to stderr or a file.                  | off                                             |
| `--debug`                           | Include stack traces on unhandled failures (same as `CODEGRAPH_DEBUG=1`). | off                                             |
| `--help`, `-h` / `--version`, `-v`  | Show help or print installed CLI version.                                 | -                                               |

Numeric options must be integers in their documented ranges; invalid values exit with status `2`. Commands ignore `--json`/`--pretty` only when documented (`viewer` and `mcp` reject them).

## Command reference

Run `codegraph help <command>` for full generated help. Unless a command notes an exception, it accepts [Shared options](#shared-options).

### Start and orient

#### `orient`

Builds a short first-turn repository map with focus files, a bounded tree, health counts, and next commands.

Usage: `codegraph orient [roots...] [options]`

```bash
codegraph orient --root . --budget small
codegraph orient --root . ./src --budget medium --json
```

| Option                            | Purpose                                                                       | Default                                            |
| --------------------------------- | ----------------------------------------------------------------------------- | -------------------------------------------------- |
| `roots...`                        | Include roots (always include roots, never `--root`).                         | whole project                                      |
| `--budget <small\|medium\|large>` | Controls summary, focus, and tree size.                                       | `small`                                            |
| `--health <skip\|summary\|full>`  | `summary` counts cycles and unresolved imports; `full` adds duplicate counts. | `skip` for `small`; `summary` for `medium`/`large` |

Check `omittedCounts.treeEntries` and `omittedCounts.focusTargets`. Supports `--report`/`--report-file`.

#### `inspect`

Summarizes repository structure with bounded hotspots, unresolved imports, cycles, and optional duplicate leads.

Usage: `codegraph inspect [roots...] [options]`

```bash
codegraph inspect ./src --limit 20
codegraph inspect ./src --limit 20 --duplicates --report --report-file inspect.report.json
```

| Option         | Purpose                                                           | Default |
| -------------- | ----------------------------------------------------------------- | ------- |
| `--limit <n>`  | Maximum items per summary list.                                   | `20`    |
| `--duplicates` | Include bounded high-confidence duplicate summary (boolean flag). | off     |

Scoped runs (positional roots, `--include-glob`, or `--ignore-glob`) build fresh without updating the shared cache. Supports `--report`/`--report-file`.

#### `doctor`

Checks installed version, available updates, required native parser status, MCP server version drift, and optional artifact presence.

Usage: `codegraph doctor [artifact-path] [--root <path>] [--json | --pretty]`

```bash
codegraph doctor
codegraph doctor --root /path/to/repo --json
codegraph doctor ./codegraph-out/codegraph.sqlite
```

Key JSON fields:

- `native.supportedLanguageIds` lists loaded native grammars; `native.graphOnlyLanguageIds` lists document formats that need no native grammar.
- `native.origin` is `workspace`, `package`, or `cache` (with `cacheError` if a package fallback happened).
- `native.update` reports `staleRetirementPaths`, `runningVersion`, `installedVersion`, and `restartRequired`. Doctor never deletes files or stops processes.
- `mcpVersionDrift` reports `cliVersion`, `serverVersion`, and `kind` (`shared-owner` or `server`) when the registry in `--root` differs.
- `updateNotice` (also in `status`) caches a 24-hour check for newer 3.x releases (1.5s timeout). Set `CODEGRAPH_NO_UPDATE_CHECK=1` to disable. Off in CI, tests, and `mcp serve`.

Exits non-zero if the native addon cannot load. Update checks never change the exit code.

#### `version`

Prints the installed Codegraph version.

Usage: `codegraph version [--json | --pretty]` (also `codegraph -v` or `codegraph --version --json`).

### Search and read

#### `search`

Runs deterministic, vectorless ranked search across files, symbols, chunks, SQL objects, and graph neighborhoods.

Usage: `codegraph search "<query>" [options]`

```bash
codegraph search "build review report" --json
codegraph search "public users" --mode sql --json
codegraph search "handle login" --from src/auth.ts --mode graph --depth 1 --json
```

| Option                                            | Purpose                                                      | Default  |
| ------------------------------------------------- | ------------------------------------------------------------ | -------- |
| `--mode <hybrid\|symbol\|path\|text\|graph\|sql>` | Ranks across all evidence (`hybrid`) or focuses on one kind. | `hybrid` |
| `--limit <n>`                                     | Maximum results to return.                                   | `20`     |
| `--from <file\|handle>`                           | Anchor file or handle for `graph` or scoped `path` search.   | none     |
| `--depth <n>`                                     | Neighborhood depth for `graph` mode.                         | `1`      |
| `--no-snippets`                                   | Keep matches and handles while dropping source snippets.     | off      |

Hybrid search ranks source code above docs unless `--mode text` is set or docs are the strongest remaining match. With `--mode path` and no `--from`, it lists files without building an index (rejects `--cache` and `--cache-verify`).

Check `analysis`, `provenance`, `candidateCounts.indexedTextChunks`, and `omittedCounts`. If `indexedTextChunksLowerBound` is `true`, totals are lower bounds. Empty results exit `0`. Supports `--report`/`--report-file`.

<a id="symbols"></a>

#### `symbols`

Finds workspace symbols deterministically by name, kind, export status, or file glob.

Usage: `codegraph symbols [query] [options]`

```bash
codegraph symbols "CodeReviewSession" --root .
codegraph symbols "review report" --kind class,function --exported --limit 50 --json
```

| Option               | Purpose                                                                                                                                                                  | Default |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------- |
| `--kind <kind,...>`  | Filter by `function`, `class`, `variable`, `interface`, `type`, `default`, `table`, `view`, `index`, `constraint`, `routine`, `resource`, `data`, `module`, or `output`. | all     |
| `--exported`         | Return only exported declarations.                                                                                                                                       | off     |
| `--include-imports`  | Include import aliases (pointing to declaration handles when resolved).                                                                                                  | off     |
| `--file-glob <glob>` | Project-relative glob filter.                                                                                                                                            | none    |
| `--limit <0-500>`    | Maximum symbols to return.                                                                                                                                               | `50`    |

Exact `file::symbol` ranks first. Empty query needs `--kind` or `--file-glob`. Check `freshness`, `omittedCounts`, and handles.

#### `grep`

Searches source text with a regex or syntax trees with a Tree-sitter query.

Usage: `codegraph grep <regex> [options]` or `codegraph grep --query <tree-sitter-query> [--root <path>] [--json | --pretty]`

```bash
codegraph grep 'eval\(' --ignore-case
codegraph grep --query '(function_declaration name: (identifier) @name)'
```

| Option                               | Purpose                                                             | Default    |
| ------------------------------------ | ------------------------------------------------------------------- | ---------- |
| `--pattern <expr>`, `--regex <expr>` | Explicit text regex (aliases for positional regex).                 | positional |
| `--query <query>`                    | Run a Tree-sitter AST query instead of text regex.                  | none       |
| `--glob <glob>`                      | File filter glob (also supports `--include-glob`, `--ignore-glob`). | all        |
| `--ignore-case`, `-i`                | Case-insensitive text regex matching.                               | off        |
| `--max-hits <1-200000>`              | Cap text hits.                                                      | `5000`     |
| `--no-gitignore`                     | Include `.gitignore`d files.                                        | off        |

`grep --json` returns `{ items, limit, totalSeen, truncated, omitted }`. For text greps, the scanner probes one hit past `--max-hits`, so `truncated` is exact; when `true`, `totalSeen` and `omitted` are lower bounds. For AST `--query` greps, `limit` is `null` and `truncated` is `false`. Pretty mode streams plain hit lines.

#### `explore`

Derives context from one hybrid search and its top results. Use only after `orient`, `search`/`grep`, and `refs`/`callers`; it is not a plan or runtime proof.

Usage: `codegraph explore "<query>" [options]`

```bash
codegraph explore "how does auth reach db?" --root .
codegraph explore src/auth.ts --json
```

| Option                    | Purpose                                                                              | Default |
| ------------------------- | ------------------------------------------------------------------------------------ | ------- |
| `--limit <n>`             | Maximum search hits to expand.                                                       | `5`     |
| `--max-packets <n>`       | Maximum context packets.                                                             | `3`     |
| `--max-paths <n>`         | Maximum dependency paths.                                                            | `3`     |
| `--no-source`             | Omit source snippets and live `fileView` (skips detailed graph and duplicate units). | off     |
| `--include-graph-context` | Include graph context in top-level `fileView` for file targets.                      | off     |
| `--allow-sensitive`       | Pass raw-read opt-in to `fileView` for sensitive text configs.                       | off     |

For a single indexed file path (or unique basename), JSON adds `fileView` ([Live file views](#live-file-views)). `analysis.mode: "semantic"` is parser quality, not query reasoning. Check `omittedCounts` (lower bounds after caps).

<a id="live-file-views"></a>

#### `file`

Reads current file bytes directly from disk, regardless of index freshness, with exact line pagination.

Usage: `codegraph file <path> [options]` (no cache flags unless `--include-graph-context`)

```bash
codegraph file src/cli.ts
codegraph file src/cli.ts --offset 201 --limit 100 --max-bytes 40000
codegraph file src/cli.ts --include-graph-context --json
```

| Option                    | Purpose                                                                                             | Default                 |
| ------------------------- | --------------------------------------------------------------------------------------------------- | ----------------------- |
| `--offset <line>`         | 1-based first line.                                                                                 | `1` (or `:line` suffix) |
| `--limit <1-10000>`       | Maximum lines returned.                                                                             | `2000`                  |
| `--max-bytes <bytes>`     | Maximum unnumbered text bytes before numbering (max `500000`).                                      | `80000`                 |
| `--include-graph-context` | Add up to 100 direct `usedBy` paths, imports, and symbols (enables cache flags).                    | off                     |
| `--allow-sensitive`       | Request raw values for sensitive text configs (still enforces size, binary, NUL, and UTF-8 guards). | off                     |

Plain reads reject cache flags. Hard input limit is 16 MiB. Binary extensions, NUL bytes, and invalid UTF-8 fail. Key-material files return metadata only by default (`.p12` and `.pfx` reject raw access).

JSON fields: `schemaVersion`, `file`, `offset`, `limit`, `totalLines` (full file; trailing newline adds a final empty line), `content` (`number<TAB>line`), `lineFormat: "number-tab-line"`, `text`, `truncated`, `freshness` (graph context only), and optional `page.nextOffset`, `graphContext`, and `sensitive`.

#### `packet`

Retrieves a bounded evidence packet for a file path, symbol name, SQL object, handle, or quoted review target (`review:base=<ref>;head=<ref>`).

Usage: `codegraph packet [get] <target> [options]`

```bash
codegraph packet get src/cli.ts
codegraph packet 'symbol:src/service.ts:run:5:3' --max-symbols 25 --json
```

| Option                 | Purpose                            | Default |
| ---------------------- | ---------------------------------- | ------- |
| `--max-symbols <n>`    | Maximum symbols included.          | `50`    |
| `--max-snippets <n>`   | Maximum code snippets included.    | `8`     |
| `--max-duplicates <n>` | Maximum duplicate-context entries. | `5`     |

Exits `1` if unresolved.

#### `explain`

Explains a file, symbol, SQL object, or handle with bounded symbols, dependencies, references, snippets, duplicates, SQL facts, and follow-up commands.

Usage: `codegraph explain <target> [options]`

```bash
codegraph explain src/auth.ts --json
codegraph explain src/large-file.ts --max-symbols 25 --json
```

| Option                                                  | Purpose                                          | Default |
| ------------------------------------------------------- | ------------------------------------------------ | ------- |
| `--max-symbols <n>`                                     | Maximum symbols included.                        | `50`    |
| `--max-dependencies <n>`                                | Maximum dependency entries.                      | `20`    |
| `--max-snippets <n>`                                    | Maximum snippets included.                       | `8`     |
| `--max-duplicates <n>`                                  | Maximum duplicate-context entries.               | `5`     |
| `--changed-context`                                     | Add bounded source context around changed lines. | off     |
| `--base <ref>`, `--head <ref>`, `--changed-since <ref>` | Git range for `--changed-context`.               | none    |

Exits `1` if unresolved.

#### `dumpmod`

Dumps raw indexed metadata for one module (symbols, imports, exports, locals).

Usage: `codegraph dumpmod <file> [shared options]`

```bash
codegraph dumpmod src/cli.ts --json
```

Exits `1` if the file is not indexed.

#### `sql`

Runs read-only SQL queries (`SELECT`, `PRAGMA`) against a SQLite graph export.

Usage: `codegraph sql <sqlite-path> "SELECT ..." [--json | --pretty]` (or `--db <path> --query "..."` or `--sqlite <path>`).

```bash
codegraph sql ./codegraph.sqlite "SELECT name, file FROM symbols WHERE kind = 'function' LIMIT 5;"
```

See [SQLite schema and raw SQL](#sqlite-schema-and-raw-sql) for tables, indexes, and the 10-second deadline.

<a id="symbols-navigation-grep-and-chunking"></a>

### Navigate definitions, uses, and calls

#### `goto`

Jumps to the definition of a target (`file:line:column`, `file::symbol`, `symbol:` handle, or single-definition file).

Usage: `codegraph goto <target> [line] [column] [shared options]`

```bash
codegraph goto src/service.ts::start
codegraph goto src/service.ts:42:10 --json
```

With a multi-definition file alone, returns candidate locations instead of guessing. Exits `1` on `not_found`.

#### `refs`

Finds all proven semantic references to one symbol, or to every definition in a file when only a file is passed.

Usage: `codegraph refs <target> [line] [column] [options]` or `codegraph refs --file <file> [options]`

```bash
codegraph refs src/service.ts::start
codegraph refs src/service.ts
codegraph refs src/service.ts:42:10 --json
```

| Option                          | Purpose                                       | Default |
| ------------------------------- | --------------------------------------------- | ------- |
| `--file <file>`                 | Target file path (alternative to positional). | none    |
| `--line <line>`                 | 1-based line number.                          | none    |
| `--col <col>`, `--column <col>` | Column, as Codegraph prints it.               | none    |

Check `referenceCoverage` in JSON (pretty output prints a note only when `partial`):

- `complete`: every statically linked candidate known to the index was checked without hitting a cap (not dynamic loads).
- `partial`: lists ordered `reasons`: `parser_degraded`, `parse_error`, `unresolved_import`, `strategy_unavailable`, `name_equivalence_unavailable`, `unindexed_trait`, `truncated`.
- Import references include `via.importBinding`: `imported` (source name) or `local` (alias/default binding).
- `provenance.resolution` and `provenance.confidence` describe target selection, not reference coverage.
- For JSON module targets (including imported ones), `refs` returns `not_found` with exit code `1`; `goto` still resolves the synthetic default export.
- Terraform declarations use kinds `resource`, `data`, `module`, `output`, and `variable`. See [Language parity](./language-parity.md#terraform).

Exits `1` on `not_found`.

#### `callers` and `callees`

Lists proven semantic callers or callees of a function or callable member from resolved `calls` edges.

Usage: `codegraph callers|callees <symbol-target> [options]`

```bash
codegraph callers 'symbol:src/service.ts:run:5:3' --depth 2 --limit 100 --json
codegraph callees 'symbol:src/worker.ts:process:12:14' --depth 3
```

| Option                 | Purpose                                                                                     | Default |
| ---------------------- | ------------------------------------------------------------------------------------------- | ------- |
| `--depth <1-15>`       | Breadth-first traversal depth (visits each symbol once).                                    | `1`     |
| `--limit <0-500>`      | Maximum named symbols returned (`omittedCounts.symbols` reports excess).                    | `100`   |
| `--include-heuristic`  | Accepted for forward compatibility; current results still return only proven `calls` edges. | off     |
| `--no-caller-contexts` | `callers` only: omit `callerContexts` (direct calls from module scope or anonymous bodies). | off     |

`callerContexts` has separate limits (100 contexts, 50 callsites each) and `omittedCounts`. Proven receiver calls (`this`, `$this`, `self`, `cls`, class-qualified names, constructed locals, Go receivers, `super`/`base`/`parent`) are included. See [Language parity](./language-parity.md).

#### `supertypes`, `subtypes`, and `implementations`

Traces proven `extends`, `implements`, and override relationships for a symbol target.

Usage: `codegraph supertypes|subtypes|implementations <symbol-target> [options]`

```bash
codegraph supertypes 'symbol:src/worker.ts:Worker:12:14' --depth 3
codegraph subtypes 'symbol:src/service.ts:Service:4:18' --depth 3 --limit 100 --json
codegraph implementations 'symbol:src/service.ts:run:5:3' --limit 100 --json
```

| Option            | Purpose                                        | Default |
| ----------------- | ---------------------------------------------- | ------- |
| `--depth <1-10>`  | `supertypes`/`subtypes` only: traversal depth. | `1`     |
| `--limit <0-500>` | Maximum entries returned.                      | `100`   |

Inherited declarations are deduplicated. Unresolved overload identity reports unsupported instead of guessing.

### File dependencies

`cycles` accepts cache flags only for whole-project runs, not positional scan roots.

#### `deps` and `rdeps`

Lists outgoing dependencies (`deps`) or incoming importers (`rdeps`) for a file, `file::symbol`, or handle.

Usage: `codegraph deps|rdeps <target> [--depth <n> | --all] [shared options]`

```bash
codegraph deps src/main.ts
codegraph rdeps src/utils.ts::normalize --depth 2 --json
codegraph deps src/main.ts --all --json
```

| Option        | Purpose                 | Default |
| ------------- | ----------------------- | ------- |
| `--depth <n>` | Finite traversal depth. | `1`     |
| `--all`       | Include every depth.    | off     |

JSON returns `{ "items": [{ "depth": 1, "file": "src/util.ts" }], "truncated": false }`. `truncated` is `true` when finite depth omitted deeper entries. For symbol-level calls, use `callers` or `callees`. Exits `1` if the target cannot be resolved.

#### `path`

Finds the shortest dependency path between two files.

Usage: `codegraph path <from-file> <to-file> [shared options]`

```bash
codegraph path src/main.ts src/utils.ts
```

Exits `1` if a target or path is not found.

#### `cycles`

Detects source dependency cycles (document-only link loops are excluded).

Usage: `codegraph cycles [roots...] [--sort <priority|size|fanin>] [shared options]`

| Option                           | Purpose                         | Default    |
| -------------------------------- | ------------------------------- | ---------- |
| `--sort <priority\|size\|fanin>` | Sort order for reported cycles. | `priority` |

#### `hotspots`

Ranks files by fan-in and fan-out connectivity (not code complexity).

Usage: `codegraph hotspots [roots...] [--limit <n>] [shared options]`

| Option        | Purpose               | Default |
| ------------- | --------------------- | ------- |
| `--limit <n>` | Maximum files listed. | `20`    |

Scoped runs (positional roots, `--include-glob`, or `--ignore-glob`) build fresh without updating the shared cache.

#### `unresolved`

Lists unresolved source imports while skipping graph-only document links, runtime builtins, standard library imports, URLs, and declared manifest dependencies.

Usage: `codegraph unresolved [project-root] [--verbose] [shared options]`

| Option      | Purpose                                  | Default |
| ----------- | ---------------------------------------- | ------- |
| `--verbose` | Show extra detail per unresolved import. | off     |

Use `links` for Markdown link checks.

#### `apisurface`

Summarizes exported API symbols, or finds local exports without a captured docstring.

Usage: `codegraph apisurface [project-root] [--undocumented] [shared options]`

| Option           | Purpose                                                                        | Default |
| ---------------- | ------------------------------------------------------------------------------ | ------- |
| `--undocumented` | List checkable local exports without captured docstrings (re-exports omitted). | off     |

`--undocumented --json` returns `{ symbols, coverage: { state: "complete" | "partial", uncheckedFiles? } }`. Unused exports have no report; treat results as leads because runtime-loaded files can escape static indexing.

### Review, impact, and drift

#### `review`

Generates a code review report for a Git range with changed files, symbols, risk signals, review tasks, suggested tests, duplicate leads, SQL context, and Markdown link checks.

Usage: `codegraph review [project-root] [options]`

```bash
codegraph review
codegraph review --base origin/main --head HEAD --review-depth standard --json > review.json
codegraph review --base origin/main --head HEAD --duplicates impacted
```

| Option                                       | Purpose                                                                                                                                          | Default          |
| -------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------- |
| `--base <ref>`, `--head <ref>`               | Git diff range (`WORKTREE`, `STAGED`, `INDEX` allowed for `--head`).                                                                             | `HEAD..WORKTREE` |
| `--changed-since <ref>`                      | Compare worktree against one ref.                                                                                                                | none             |
| `--review-depth <minimal\|standard\|deep>`   | Preset: `minimal` (no snippets, 0 callsites, 10 tests), `standard` (snippets, 2 callsites, 25 tests), `deep` (snippets, 10 callsites, 50 tests). | none             |
| `--include-symbol-details`                   | Attach definition snippets and callsite ranges.                                                                                                  | preset           |
| `--max-callsites <n>`                        | Override callsite cap.                                                                                                                           | preset           |
| `--max-tests <n>`                            | Override candidate test cap.                                                                                                                     | preset           |
| `--duplicates <off\|changed\|impacted\|all>` | Duplicate-lead scope (`off` skips duplicate analysis entirely).                                                                                  | `impacted`       |

See [Review bundle shape](#review-bundle-shape). Supports `--report`/`--report-file`.

#### `impact`

Analyzes blast radius, severity, confidence, call-compatibility hints, and likely tests for a diff.

Usage: `codegraph impact [project-root] [options]`

```bash
codegraph impact
codegraph impact --base main --head feature --ignore-glob "**/package-lock.json" --ignore-glob "**/dist/**"
codegraph impact --provider github --repo owner/name --pr 123
cat diff.txt | codegraph impact --provider raw
```

| Option                                                  | Purpose                                                                                          | Default                                            |
| ------------------------------------------------------- | ------------------------------------------------------------------------------------------------ | -------------------------------------------------- |
| `--provider <git\|github\|raw>`                         | Diff source.                                                                                     | `git`                                              |
| `--base <ref>`, `--head <ref>`, `--changed-since <ref>` | Git range (`WORKTREE`, `STAGED`, `INDEX` supported for `--head`).                                | `HEAD..WORKTREE`                                   |
| `--repo <owner/name>`, `--pr <n>`                       | Required for `--provider github`.                                                                | none                                               |
| `--compact`                                             | Emit compact JSON (`format: "compact"`).                                                         | full                                               |
| `--mermaid`                                             | Render Mermaid output (conflicts with `--json`).                                                 | off                                                |
| `--depth <n>`                                           | Transitive impact depth.                                                                         | unlimited                                          |
| `--scope <all\|imported>`                               | Limit analysis to all or imported symbols.                                                       | `all`                                              |
| `--members-only`                                        | Analyze member symbols only.                                                                     | off                                                |
| `--max-refs <n>`                                        | Max references per symbol.                                                                       | unlimited                                          |
| `--max-changed-symbols <n>`                             | Request budget for changed symbols.                                                              | `250` (pretty/`--compact`); unlimited (`--json`)   |
| `--max-reference-lookups <n>`                           | Request budget for reference lookups.                                                            | `250` (pretty/`--compact`); unlimited (`--json`)   |
| `--max-total-references <n>`                            | Request budget for retained references.                                                          | `5000` (pretty/`--compact`); unlimited (`--json`)  |
| `--time-budget-ms <ms>`                                 | Soft post-index analysis deadline.                                                               | `25000` (pretty/`--compact`); unlimited (`--json`) |
| `--ref-context <line\|block>`                           | Attach line or block snippets around references.                                                 | none                                               |
| `--ref-context-lines <n>`                               | Extra lines for line context.                                                                    | none                                               |
| `--ref-block-max-lines <n>`                             | Max lines for block context.                                                                     | none                                               |
| `--verify-refs`                                         | Verify missing imports, exports, and declarations in changed lines.                              | off                                                |
| `--duplicates <off\|changed\|impacted\|all>`            | Duplicate-lead scope in pretty output (boilerplate omitted under `omittedCounts.byBoilerplate`). | `changed`                                          |
| `--include-tests`                                       | Include candidate test suggestions.                                                              | off                                                |
| `--lcov <path>`                                         | LCOV file for coverage-aware test suggestions (repeatable).                                      | none                                               |
| `--coverage-report <path>`                              | JSON coverage report for test suggestions (repeatable).                                          | none                                               |
| `--test-command-template <tpl>`                         | Template for suggested test command, e.g. `"pnpm vitest {files}"`.                               | none                                               |

Key result notes:

- JSON reports `schemaVersion` and `format: "full" | "compact"`, plus optional `exportSummary`, `reexportChains`, `topImpacts`, `surfaceArea`, `clusters`, `markdownLinks`, and `changedSymbols[].callCompatibility`.
- `changedSymbols[].functionScoped: true` marks locals and parameters so callers can skip them. `changedFiles[]` keeps Git copy/rename `oldFile` and `similarityIndex`.
- `impacted[]` carries `severity` (0-1, rank order) and independent `confidence` (0-1, discounted for medium/low resolution confidence without lowering rank).
- `callCompatibility` reports likely argument-count mismatches (`likely_mismatch`) after signature changes; it is a review hint, not type checking. Overloads, spreads, and dynamic dispatch are skipped.
- `diagnostics.memberResolutionCoverage` lists changed languages with receiver resolution (`receiverAwareLanguages`) and without (`limitedLanguages`). For `limitedLanguages`, receiver-only callers may be missing.
- `--base`/`--head` never invalidate the cache; use `--cache off` for a clean rebuild.

#### `affected`

Maps changed source files to likely test files through reverse dependencies (direct test edits are depth `0`).

Usage: `codegraph affected [file...] [options]`

```bash
codegraph affected src/auth.ts src/db.ts
codegraph affected --base main --head HEAD --filter "tests/**/*.test.ts" --quiet
```

| Option                         | Purpose                                           | Default |
| ------------------------------ | ------------------------------------------------- | ------- |
| `--stdin`                      | Read newline-delimited changed files from stdin.  | off     |
| `--base <ref>`, `--head <ref>` | Git diff range.                                   | none    |
| `--depth <n>`                  | Reverse-dependency traversal depth.               | `1`     |
| `--filter <glob>`              | Project-relative glob restricting returned tests. | none    |
| `--quiet`                      | Print paths only.                                 | off     |

JSON returns `schemaVersion: 1`, `changedFiles`, `affectedTests`, and `omittedCounts`.

#### `drift`

Compares structural architecture signals (cycles, hotspots, unresolved imports, public API, duplicates, graph edges) between two Git refs or a baseline artifact. Does not accept cache flags (exits `2`).

Usage: `codegraph drift [roots...] (--base <ref> | --base-artifact <dir>) [options]` (no cache flags)

```bash
codegraph drift ./src --base origin/main --head HEAD --graph-edges summary --public-api removals
codegraph drift ./src --base origin/main --head HEAD --fail-on new-cycle,unresolved-import,public-api-removal
codegraph drift --base-artifact ./baseline/codegraph-out --head . --json
```

| Option                               | Purpose                                                        | Default           |
| ------------------------------------ | -------------------------------------------------------------- | ----------------- |
| `--base <ref>`                       | Baseline Git ref (temp checkout).                              | `HEAD`            |
| `--base-artifact <dir>`              | Baseline artifact directory (reads v3 `graph.json` in pieces). | none              |
| `--head <ref>`                       | Target ref (`WORKTREE` or `.` only with `--base-artifact`).    | `WORKTREE`        |
| `--fail-on <kind,...>`               | Exit `1` only when selected finding kinds occur.               | none              |
| `--hotspot-jump-threshold <n>`       | Minimum hotspot score delta to report.                         | default threshold |
| `--limit <n>`                        | Maximum findings emitted.                                      | `100`             |
| `--graph-edges <full\|summary\|off>` | Per-edge, per-file summary, or suppressed edge churn.          | `summary`         |
| `--public-api <all\|removals\|off>`  | Show all API changes, removals only, or none.                  | `removals`        |

Type-only to runtime import flips report as `graph-edge-type-changed` rather than add/remove pairs. Exits `1` when `--fail-on` matches.

#### `graph-delta`

Compares file-level edges from the last saved disk manifest against the working tree.

Usage: `codegraph graph-delta [project-root] [options]`

```bash
codegraph graph-delta --git-base origin/main --git-head HEAD --json > graph-delta.json
```

| Option                                                          | Purpose                                           | Default    |
| --------------------------------------------------------------- | ------------------------------------------------- | ---------- |
| `--git-base <ref>`, `--git-head <ref>`, `--changed-since <ref>` | Select files to compare (never selects baseline). | whole tree |
| `--output <path>`                                               | Write output to a file.                           | stdout     |

Check `requiresFullGraph`: when `true`, edge lists are empty and you must reload the full graph. `--cache-verify` requires `--cache disk`. Without `--cache disk`, the saved baseline does not advance.

#### `duplicates`

Finds exact, renamed, near, and weak duplicate code units across files (or within files with `--include-same-file`).

Usage: `codegraph duplicates [path ...] [options]`

```bash
codegraph duplicates --root . ./src --profile cleanup
codegraph duplicates --root . ./src --ignore-glob "tests/**" --ignore-glob "docs/**"
codegraph duplicates --root . ./tests --ignore-root-glob "tests/languages/**"
codegraph duplicates ./src --json --raw-pairs
```

| Option                                                    | Purpose                                                                                                                           | Default                                                                  |
| --------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------ |
| `--profile <cleanup\|refactor-roi>`                       | Aliases setting `--min-tokens 80`, `--min-confidence medium`, pretty `--sort reduced-lines`, and suppressing import/barrel noise. | none                                                                     |
| `--sort <similarity\|actionability\|reduced-lines>`       | Output order.                                                                                                                     | `actionability` (pretty); `reduced-lines` (cleanup); `similarity` (JSON) |
| `--min-confidence <high\|medium\|low>`                    | Minimum confidence to report.                                                                                                     | `medium`                                                                 |
| `--limit <n>`                                             | Maximum duplicate groups.                                                                                                         | `50`                                                                     |
| `--include-same-file`                                     | Include non-overlapping clones in one file.                                                                                       | off                                                                      |
| `--include-small`                                         | Include units below the token floor.                                                                                              | off                                                                      |
| `--raw-pairs`                                             | Emit low-level scored pairs in similarity-sorted JSON only (rejects `--pretty`, cleanup profile, and other sorts).                | off                                                                      |
| `--no-summary`                                            | Hide the pretty summary footer.                                                                                                   | off                                                                      |
| `--min-tokens <n>`                                        | Minimum unit tokens.                                                                                                              | `40` (`80` in cleanup profile)                                           |
| `--max-tokens <n>`                                        | Maximum fallback chunk tokens (must be `>= --min-tokens`).                                                                        | `800`                                                                    |
| `--max-bucket-size <n>`                                   | Skip candidate buckets larger than this.                                                                                          | `200`                                                                    |
| `--max-candidate-pairs <1-16000000>`                      | Cap scored pairs, strongest evidence first.                                                                                       | `2000000`                                                                |
| `--include-root-glob <glob>`, `--ignore-root-glob <glob>` | Project-root-relative one-off filters (duplicates-only; `--include-glob`/`--ignore-glob` stay scan-root-relative).                | none                                                                     |

Uses its own unit chunker (ignores `chunk` rules) and strips imports/directives before matching. JSON uses `schemaVersion: 3`. When `--max-candidate-pairs` drops pairs, `stats.candidatePairBudget` and `omittedCounts.candidatePairs` report the skip count and pretty output marks results partial. Progress writes to stderr.

#### `links`

Validates local links inside Markdown files offline (inline, reference-style, autolinks, and raw `a[href]`).

Usage: `codegraph links [project-root] [--verbose] [--include-glob <glob>] [--ignore-glob <glob>] [--no-gitignore] [--json | --pretty]`

```bash
codegraph links
codegraph links ./docs --json
```

Failure reasons: `missing_file`, `missing_reference`, `missing_fragment` (GitHub-style heading anchors), and `outside_root`. External URLs are skipped with zero network calls. `--verbose` lists skipped external links and scan counts. Exits `1` if any link is broken, `0` otherwise. Does not check images, MDX, or custom site-generator anchors.

### Refactor and rename previews

Both commands are strictly read-only. Codegraph never edits source files and has no apply command.

#### `rename-preview`

Previews edits, conflicts, unsafe sites, filename suggestions, and candidate tests for renaming one symbol.

Usage: `codegraph rename-preview <symbol-target> <new-name> [options]`

```bash
codegraph rename-preview 'symbol:src/Service.ts:Service:1:14' RenamedService --include-filenames --json
```

| Option                  | Purpose                                                                                 | Default   |
| ----------------------- | --------------------------------------------------------------------------------------- | --------- |
| `--include-comments`    | Add low-confidence comment matches.                                                     | off       |
| `--include-strings`     | Add low-confidence string matches.                                                      | off       |
| `--include-filenames`   | Suggest renames for matching exported class/interface/type filenames (suggestion only). | off       |
| `--max-edits <1-10000>` | Cap returned edits.                                                                     | unlimited |

Private JS/TS members must keep `#`. Check `safe`: limited or conflicting previews set `safe: false`.

#### `refactor-plan`

Builds one read-only evidence packet combining target definition, references, callers, callees, hierarchy, implementations, candidate tests, and optional rename preview.

Usage: `codegraph refactor-plan <symbol-target> [options]`

```bash
codegraph refactor-plan 'symbol:src/Service.ts:Service:1:14' --rename RenamedService --max-references 200
```

| Option                     | Purpose                                                        | Default |
| -------------------------- | -------------------------------------------------------------- | ------- |
| `--rename <new-name>`      | Include authoritative nested `rename` preview (`rename.safe`). | none    |
| `--max-references <0-500>` | Cap returned references.                                       | `200`   |
| `--max-callers <0-500>`    | Cap returned callers/callees.                                  | `100`   |
| `--max-hierarchy <0-500>`  | Cap returned hierarchy entries.                                | `100`   |
| `--include-source`         | Include reference source context in JSON.                      | off     |

Check `sectionIssues` and `rename.safe`.

### Graphs, artifacts, chunking, and viewer

#### `graph`

Builds and exports file or symbol dependency graphs. Without format flags, writes Mermaid to stdout.

Usage: `codegraph graph [roots...] [options]`

```bash
codegraph graph ./src
codegraph graph ./src --symbols-detailed --json --output graph.json
codegraph graph --sqlite ./codegraph.sqlite
codegraph graph --root . --sql-artifacts --json
```

| Option                                                          | Purpose                                                                           | Default     |
| --------------------------------------------------------------- | --------------------------------------------------------------------------------- | ----------- |
| `--mermaid` / `--dot` / `--json`                                | Output format (mutually exclusive with `--sqlite`).                               | `--mermaid` |
| `--sqlite <path>` (alias `--db`)                                | Write SQLite graph database.                                                      | none        |
| `--output <path>` (alias `--out`)                               | Write output to a file instead of stdout (atomic replace for JSON).               | stdout      |
| `--stdout`                                                      | Force output to stdout even if `--output` is set.                                 | off         |
| `--stderr-file <path>`                                          | Redirect stderr warnings/progress to a file.                                      | stderr      |
| `--stable`                                                      | Legacy compatibility no-op (JSON output is always deterministically sorted).      | off         |
| `--symbols`                                                     | Include symbol nodes, containment, and import edges.                              | off         |
| `--symbols-only`                                                | Emit symbol nodes/edges without file nodes.                                       | off         |
| `--symbols-detailed`                                            | Add symbol-to-symbol usage, call, and hierarchy edges.                            | off         |
| `--symbols-detailed-scope <all\|imported>`                      | Limit detailed symbol graph scope.                                                | `all`       |
| `--symbols-detailed-max-edges <n>`                              | Cap detailed symbol edges.                                                        | unlimited   |
| `--symbols-detailed-members-only`                               | Keep member symbols only in detailed graph.                                       | off         |
| `--sql-artifacts`                                               | Include SQL statement facts and object candidates in JSON.                        | off         |
| `--git-base <ref>`, `--git-head <ref>`, `--changed-since <ref>` | Scope graph build to Git-changed files (see [Git-scoped runs](#git-scoped-runs)). | none        |
| `--include-root-glob <glob>`, `--ignore-root-glob <glob>`       | Project-root-relative glob filters.                                               | none        |

Plain `graph` uses no cache; cache flags require `--symbols`, `--symbols-only`, `--symbols-detailed`, `--sqlite`, or `--cache-verify`. Document links (HTML, Astro, Handlebars, Markdown, MDX, reStructuredText, AsciiDoc) and SQL participate in file edges. `--dynamic-import-heuristics` adds confidence `0.7` edges for Python `importlib.import_module`/`__import__` and JS/TS loader calls. Supports `--report`/`--report-file`.

#### `index`

Builds or refreshes the project symbol index and prints counts, module details, or full JSON.

Usage: `codegraph index [roots...] [options]`

```bash
codegraph index --threads 8 --cache disk
codegraph index --json
```

| Option                                                          | Purpose                                                       | Default |
| --------------------------------------------------------------- | ------------------------------------------------------------- | ------- |
| `--full`                                                        | Print per-module locals, exports, and imports counts as text. | off     |
| `--verbose`                                                     | Emit verbose index build diagnostics on stderr.               | off     |
| `--git-base <ref>`, `--git-head <ref>`, `--changed-since <ref>` | Index only Git-changed files.                                 | none    |

Supports `--report`/`--report-file`.

#### `artifact`

Writes an agent-ready handoff bundle: `codegraph.sqlite`, `graph.json` (schema v3), `CODEGRAPH_REPORT.md`, `questions.json`, and `manifest.json`.

Usage: `codegraph artifact [build] [options]`

```bash
codegraph artifact --root . --out codegraph-out --json
codegraph artifact --sqlite --root . --out codegraph-out --json
codegraph artifact --root . --out codegraph-out --sqlite --graph-json --report --questions --force --json
```

| Option                                                | Purpose                                                             | Default         |
| ----------------------------------------------------- | ------------------------------------------------------------------- | --------------- |
| `--out <dir>` (alias `--output`)                      | Output directory (excluded from bundle contents).                   | `codegraph-out` |
| `--sqlite`, `--graph-json`, `--report`, `--questions` | Boolean selectors to build a subset (omit all to write every file). | all             |
| `--force`                                             | Replace recognizable stale artifacts while keeping unrelated files. | off             |

JSON files write via temp file and atomic rename; symlinks at target paths are replaced, not followed. On failure, created files are removed (unremovable files print `Not removed: <name> (<code>)`).

<a id="chunking"></a>

#### `chunk`

Splits one file into token-bounded chunks for embeddings without building an index or reading project config.

Usage: `codegraph chunk <file> [options]` (no index or config; only `--root` and `--json`/`--pretty` from shared options)

```bash
codegraph chunk src/utils.js
codegraph chunk src/utils.js --layout nested --json
codegraph chunk config.yaml --language yaml --min-tokens 100 --max-tokens 300
```

| Option                         | Purpose                                                                     | Default             |
| ------------------------------ | --------------------------------------------------------------------------- | ------------------- |
| `--layout <partition\|nested>` | `partition` never overlaps; `nested` also emits declarations inside chunks. | `partition`         |
| `--language <id>`              | Override detected language (see [Chunking](./chunking.md)).                 | from extension      |
| `--text`                       | Chunk as plain text regardless of language.                                 | off                 |
| `--min-tokens <n>`             | Minimum tokens per chunk (positive integer).                                | `150`               |
| `--max-tokens <n>`             | Maximum tokens per chunk (must be `>= --min-tokens`).                       | `400`               |
| `--max-chars <n>`              | Maximum characters per chunk (positive integer).                            | `16 * --max-tokens` |

`filePath` and chunk IDs are relative to `--root`. Files outside `--root` (after symlink resolution), unsupported `--language` values, or invalid budgets exit `2`. See [Chunking](./chunking.md) for full rules and `Chunk` fields.

<a id="viewer"></a>

#### `viewer`

Serves the bundled offline interactive graph UI for people. Agents should use `--json`, SQLite, or MCP instead.

Usage: `codegraph viewer [--root <path>] [--graph <json>] [--host <host>] [--port <0-65535>] [--open] [--print-url]`

```bash
codegraph viewer --root . --open
codegraph viewer --root . --graph codegraph-out/graph.json --open
codegraph viewer --root . --port 4173 --print-url
```

| Option             | Purpose                                                                               | Default      |
| ------------------ | ------------------------------------------------------------------------------------- | ------------ |
| `--graph <path>`   | Root-confined graph JSON to serve at `/graph.json` (otherwise built live from cache). | live project |
| `--host <host>`    | Listener host.                                                                        | `127.0.0.1`  |
| `--port <0-65535>` | Listener port (`0` picks a free port).                                                | `4173`       |
| `--open`           | Open the URL in your browser.                                                         | off          |
| `--print-url`      | Print the URL and exit without starting a server (rejects `--open` and port `0`).     | off          |

Rejects `--json` and `--pretty`. Loads vendored Sigma, Graphology, and ForceAtlas2 assets offline.

### Project lifecycle, installer, and servers

#### `init`, `status`, `sync`, and `uninit`

Manages optional `.codegraph/manifest.json` lifecycle metadata. Query commands do not require `init`.

Usage: `codegraph init|status|sync|uninit [path | --root <path>] [options]`

```bash
codegraph init --root .
codegraph status --root . --json
codegraph sync --root .
codegraph uninit --root . --force
```

| Command  | Options                            | Purpose                                                                                                                                                                                                                            |
| -------- | ---------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `init`   | `--force`, `--no-update-gitignore` | Creates `.codegraph/manifest.json`, warms disk cache, and adds `.codegraph/` to `.gitignore` if untracked and not already ignored.                                                                                                 |
| `status` | `--cache-dir`, `--cache-strict`    | Reports metadata, sync time, file/content/config drift, CLI version, and `updateNotice`. Rejects `--cache`, `--cache-verify`, `--progress`, `--no-progress`, `--workers`, `--threads`.                                             |
| `sync`   | `--init`, `--no-update-gitignore`  | Refreshes manifest after edits (`--init` initializes first; `--no-update-gitignore` requires `--init`).                                                                                                                            |
| `uninit` | `--force`, `--purge`               | Removes manifest (keeps `.gitignore` rule and cache). `--force` allows unknown entries; `--purge` also removes `<root>/.codegraph/` cache and `server.log` (stops refused if `server.json` exists or cwd is inside `.codegraph/`). |

Do not pass both a positional path and `--root`. Without either, lifecycle commands search upward for `.codegraph/manifest.json`, stopping at `.git`, home, or filesystem root. `init`, `status`, and `sync` reject `--cache`.

<a id="agent-client-installer"></a>

#### `install`, `uninstall`, and `skill`

Configures MCP entries and bundled skills for supported agent clients: `codex`, `claude`, `cursor`, `gemini`, `opencode`, `omp`, `kilo`, and `agents`.

Usage: `codegraph install [target] [options]`, `codegraph uninstall [target] [options]`, `codegraph skill <install|print-path|doctor> [options]` (no index cache options)

```bash
codegraph install --target codex,claude --dry-run
codegraph install --all --yes
codegraph install --refresh
codegraph install --print-config codex
codegraph uninstall --target codex --yes
codegraph skill install --agent codex
codegraph skill doctor
```

| Option                    | Purpose                                                                                                                          | Default            |
| ------------------------- | -------------------------------------------------------------------------------------------------------------------------------- | ------------------ |
| `--target <ids>`          | Comma-separated client IDs (or target dir ending in `skills/codegraph` for `skill`).                                             | auto-detect        |
| `--all`                   | Select every supported client (`install` only; conflicts with target, `--detect`, `--print-config`).                             | off                |
| `--detect`                | List detected clients without writing.                                                                                           | off                |
| `--dry-run`               | Preview actions without writing.                                                                                                 | off                |
| `--yes`                   | Required for noninteractive writes.                                                                                              | interactive prompt |
| `--refresh`               | Preview safe updates to installed entries (apply with `--yes`; conflicts with `--all`, `--detect`, `--force`, `--print-config`). | off                |
| `--force`                 | Overwrite conflicting `SKILL.md` files.                                                                                          | off                |
| `--print-config <target>` | Print copyable MCP snippet without writing.                                                                                      | none               |
| `--agent <name>`          | `skill` target agent name.                                                                                                       | none               |

Interactive installs accept only `y` or `yes`. Compatible canonical entries (and OpenCode/Kilo JSONC comments) are preserved; divergent entries report collisions without writing. Uninstall removes only exact Codegraph-owned entries. Restart your client after installing or upgrading.

#### `mcp`

Serves Codegraph tools over Model Context Protocol (stdio by default, or Streamable HTTP with `--port`).

Usage: `codegraph mcp [serve] [options]` (rejects `--json`/`--pretty`)

```bash
codegraph mcp --root . --stdio
codegraph mcp --root . --port 7331
codegraph mcp --root /path/to/workspace --workspace workspace.json
```

| Option                                          | Purpose                                                                                                                   | Default         |
| ----------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- | --------------- |
| `--stdio`                                       | Bridge stdio to one shared loopback owner (default).                                                                      | on              |
| `--port <0-65535>`                              | Serve Streamable HTTP at `/mcp`.                                                                                          | stdio           |
| `--host <host>`                                 | HTTP bind address (requires `--port`; non-loopback is unauthenticated).                                                   | `127.0.0.1`     |
| `--artifact <path>`                             | Root-confined artifact directory for `query_sqlite`.                                                                      | none            |
| `--workspace <config>`                          | Route multiple repos from a JSON config (stdio only). See [MCP workspace routing](./mcp.md#select-multiple-repositories). | none            |
| `--allow-parent-root`                           | Explicitly allow indexing a broad non-Git parent root.                                                                    | off             |
| `--idle-timeout-ms <ms>`                        | Stdio idle shutdown timeout (max 24h; rejects `--port`).                                                                  | `1800000` (30m) |
| `--index-wait-ms <ms>`                          | Max wait for index build on read tools before returning `{ status: "index_building" }` (`0` = wait forever).              | `15000`         |
| `--allow-build`                                 | Enable write tool `artifact_build` (read-only otherwise).                                                                 | off             |
| `--warmup` / `--warmup-symbols` / `--no-warmup` | Build base cache + search index, also detailed symbol graph, or lazy build.                                               | `--warmup`      |
| `--no-watch`                                    | Disable background file watching.                                                                                         | watch on        |

Rejects `--json` and `--pretty`. HTTP checks `Host` and `Origin` headers (missing `Origin` allowed for non-browser clients). Restart the client after upgrades. See [MCP server](./mcp.md).

<a id="shared-mcp-http-server"></a>

#### `server`

Starts, checks, or stops a shared project-local MCP HTTP server tracked in `.codegraph/server.json`.

Usage: `codegraph server <start|status|stop> [--root <path>] [options]`

```bash
codegraph server start --root .
codegraph server status --root . --json
codegraph server stop --root .
```

| Option                                                                           | Purpose                                                                  | Default       |
| -------------------------------------------------------------------------------- | ------------------------------------------------------------------------ | ------------- |
| `--host <host>`                                                                  | Bind host (`start` only; non-loopback requires explicit `--host`).       | `127.0.0.1`   |
| `--port <1-65535>`                                                               | Bind port (`start` only).                                                | `7331`        |
| `--startup-timeout-ms <1-86400000>`                                              | Max wait for `/health` proof (`start` only; excludes background warmup). | `15000`       |
| `--replace`                                                                      | Restart a live server for the same root (`start` only).                  | off           |
| `--warmup` / `--warmup-symbols` / `--no-warmup`, `--no-watch`, `--index-wait-ms` | Forwarded to `mcp serve` (`start` only).                                 | same as `mcp` |

`start` also forwards cache, worker, glob, `--no-gitignore`, and `--resolution-hint` options, truncating `.codegraph/server.log`. `status` accepts only `--json`/`--pretty` and verifies challenged `/health` identity for up to 15s. `stop` accepts no output or startup options.

Lifecycle operations hold an exclusive kernel lock under `server-locks` in the per-user state directory plus a 30-second renewable `.codegraph-server.lock` lease (renewed every 10s). Local kernel-backed locks recover immediately when a holder exits; foreign, different-state-dir, or Windows/WSL-mixed leases recover after expiry (60s if unparseable). A busy error names the lock path and remedy; leftover `.codegraph-server.lock.acquire-*` or `.reclaim-*` files are not swept automatically.

V2 registries store process metadata, a non-secret `credentialId` (credential lives in per-user state), and `ownerIdentity`. Live v1 registries are never signaled; stop them manually.

## Shared topics

<a id="exit-codes"></a>

### Exit codes

| Code | Meaning                                                                                                                                                                                       |
| ---- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `0`  | Success (including valid empty results such as zero `search` hits).                                                                                                                           |
| `1`  | Valid input produced a finding, unresolved target, or runtime/analysis failure (`links`, `drift --fail-on`, `goto`, `refs`, `deps`, `rdeps`, `path`, `dumpmod`, `file`, `packet`, `explain`). |
| `2`  | Invalid invocation: unknown command or flag, bad numeric value, conflicting flags, unsupported `chunk --language`, path outside `--root`, or noninteractive installer write without `--yes`.  |

Unknown commands print up to three suggestions and never guess and run another command.

### Output formats

- Human-readable output (`--pretty`) is the default. Use `--json` for scripts and automation (`--json` wins if both are passed).
- `graph --json` stores each file path once in `files[]` and uses integer offsets in `fileEdges[]` (`from`, `to.path`), keeping size proportional to files rather than edges. With symbol flags, it also emits `symbols[]`, `symbolEdges[]`, and `symbolIdIndex[]`, ending with `analysis`.
- `graph --json --output <path>` writes through a temp file and renames atomically (preserving permissions on POSIX). Symlinks stay intact and their targets are replaced; devices, FIFOs, pipes, and `/dev/fd/*` write in place.
- `--dot` styles type-only edges as dotted and external nodes as dashed ellipses.

### Cache and freshness

Index-backed commands validate freshness automatically. `codegraph index` and `sync` are optional warmups, not prerequisites.

See [Caching and graphs](./caching-and-graphs.md) for:

- [Cache location](./caching-and-graphs.md#cache-location) (`--cache-dir`, `CODEGRAPH_CACHE_DIR`, `cache.location`, repo/project anchors)
- [Cache by command](./caching-and-graphs.md#cache-by-command) (defaults and allowed flags per command)
- [What makes the cache stale](./caching-and-graphs.md#what-makes-the-cache-stale)

<a id="project-config"></a>

### Project config

Commands that scan a project read `codegraph.config.json` from `--root` when present:

```json
{
  "discovery": {
    "includeGlobs": ["src/**/*.ts"],
    "ignoreGlobs": ["tests/samples/**", "tests/languages/samples/**"],
    "useGitignore": true
  },
  "languages": {
    "extensions": {
      ".tpl": "php",
      ".build.ts": "ts"
    }
  },
  "graph": {
    "resolutionHints": []
  }
}
```

- `discovery.includeGlobs` and `discovery.ignoreGlobs` are project-root-relative, even for child include roots. CLI `--include-glob`/`--ignore-glob` flags are additive and relative to each active scan root.
- Default discovery ignores `node_modules/`, `.git/`, `.codegraph/`, `.codegraph-cache/`, `dist/`, `build/`, `target/`, Python `.venv/`/`venv/`/`site-packages/`/`__pycache__/`, Ruby `vendor/bundle/`, Swift `.build/`, and `Pods/`. Bare `vendor/`, `env/`, `bin/`, and `obj/` stay discoverable.
- `discovery.includeGlobs` can re-include a default-ignored tree (`.gitignore` and `ignoreGlobs` still apply).
- `languages.extensions` maps literal suffixes starting with `.` to supported language IDs (longest suffix wins). `.vue` and `.svelte` cannot be remapped.
- `graph.resolutionHints` adds repo-local include roots (useful for C/C++). CLI `--resolution-hint` merges on top.

<a id="native-runtime"></a>

### Native runtime

The CLI requires `@lzehrung/codegraph-native` for source parsing; there is no reduced mode. The `--native` flag is removed. If the addon cannot load, the command fails.

Oversized source files appear as `sourceTooLarge` in backend reports (`backend.native.byLanguage`), and failed native queries appear as `queryFailure` with no regex fallback. Graph-only document and stylesheet formats keep their supported extractors.

### Git-scoped runs

With `graph` and `index`, `--changed-since <ref>` or `--git-base <ref> [--git-head <ref>]` limits work to files reported by `git diff`:

- `index`, plain `graph`, and symbol graphs process only those files.
- `graph --sqlite` updates the whole project index for those changed files and patches changed/deleted rows in the SQLite file.
- `--git-head` accepts normal refs plus `WORKTREE` (tracked staged + unstaged edits), `STAGED`, or `INDEX`. Untracked files are excluded until tracked or staged.

### SQLite schema and raw SQL

Exported SQLite graphs contain:

- Tables: `files(path, is_external)`, `symbols(id, file, name, kind, docstring, line_span, complexity, visibility)`, `file_edges(from_path, to_path, to_type, raw, type_only, include_form)`, `symbol_edges(from_id, to_id, label)`, `graph_metadata(key, value)`, `graph_snapshots(...)`, and `graph_snapshot_files(snapshot_id, file_path, change_kind)` (keeps newest 100 snapshots).
- Indexes: `idx_symbols_name`, `idx_symbols_kind`, `idx_symbols_name_kind`, `idx_symbols_file_kind`, `idx_symbols_kind_complexity`, `idx_file_edges_from`, `idx_file_edges_to`, `idx_file_edges_type`, `idx_symbol_edges_from`, `idx_symbol_edges_to`, `idx_symbol_edges_label`, `idx_symbol_edges_label_to`, `idx_symbol_edges_label_from`, `idx_symbol_edges_label_from_to`.

```sql
SELECT s.name, s.file, COUNT(*) AS calls
FROM symbol_edges e
JOIN symbols s ON s.id = e.to_id
WHERE e.label = 'calls' AND s.kind = 'function'
GROUP BY s.id
ORDER BY calls DESC
LIMIT 20;
```

`codegraph sql` accepts read-only queries (`SELECT`, `PRAGMA`) with a 10-second deadline. If a timed-out query still occupies the bounded worker pool, retry after it finishes.

### Review bundle shape

`codegraph review --json` emits `schemaVersion: 2`:

```jsonc
{
  "schemaVersion": 2,
  "status": "ok",
  "summary": { "filesChanged": 3, "symbolsChanged": 12, "candidateTests": 5 },
  "riskSummary": { "level": "medium", "score": 60, "signals": ["exported-symbols-changed"] },
  "reviewTasks": [
    { "id": "review-summary", "title": "Review changed symbols", "priority": "medium", "reason": "baseline-review" },
  ],
  "changedFiles": [{ "file": "src/foo.ts", "status": "updated" }],
  "graphDelta": [{ "from": "src/foo.ts", "to": { "type": "file", "path": "src/bar.ts" }, "raw": "./bar" }],
  "candidateTests": [{ "file": "tests/foo.test.ts", "confidence": "high", "reason": "importsChanged" }],
  "diagnostics": {
    "missingFiles": [],
    "symbolMappingParseFailures": [],
    "memberResolutionCoverage": { "receiverAwareLanguages": ["ts"], "limitedLanguages": ["python"] },
  },
}
```

- `changedFiles[].status` is `updated`, `deleted`, or `missing`; `isBinary: true` skips symbol claims.
- `sqlContext.entries[]` reports SQL review hints (`changed_sql_file`, `changed_sql_literal`) without adding dependency edges.
- `markdownLinks` matches `codegraph links --json` for `.md` files in scope.
- `duplicate-sibling` review tasks highlight high-confidence duplicate overlaps as review prompts.
- Unchanged re-exports appear in `changedFiles[].apiContext`, never as changed symbols.

### Local development

Run the CLI directly from TypeScript source with `tsx`:

```bash
npx tsx src/cli.ts graph
npx tsx src/cli.ts goto <file> <line> <column>
```

## Related docs

- [Installation](./installation.md)
- [Library API](./library-api.md)
- [Caching and graphs](./caching-and-graphs.md)
- [Agent workflows](./agent-workflows.md)
- [Chunking](./chunking.md)
- [MCP server](./mcp.md)
- [Language parity](./language-parity.md)
- [How it works](./how-it-works.md)
