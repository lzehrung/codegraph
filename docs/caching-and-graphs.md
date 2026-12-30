# Caching and Graphs

Codegraph saves the parsed form of your project, so the next command does not parse every file again. The saved cache holds one record per file and a manifest of file signatures, and it lives in a `.codegraph/` folder by default. On each run Codegraph compares the files with the manifest and parses only what changed. This guide shows what a first run, a no-change run, and an edit do; then it covers where the cache lives, what makes it stale, and which cache each command uses. For internals such as Git edge cases and importer re-extraction rules, see [Contributor notes](#contributor-notes).

- [See it work](#see-it-work)
- [Cache modes and flags](#cache-modes-and-flags)
- [Cache location](#cache-location)
- [What makes the cache stale](#what-makes-the-cache-stale)
- [Cache by command](#cache-by-command)
- [Cache artifacts](#cache-artifacts)
- [Graphs](#graphs)
- [Sessions and MCP freshness](#sessions-and-mcp-freshness)
- [Contributor notes](#contributor-notes)

## See it work

These runs use the sample project from the [CLI reference](./cli.md#sample-project), a Git repository with the default `disk` cache. `--report-file` writes a JSON report of a run, and the excerpt keeps only `index.manifest`, `index.files`, and `index.cache`. They are counts and flags, which stay the same from run to run; timings are left out. Each run is `codegraph orient --report-file report.json`, made after the edit that its key names:

<!-- example:caching-reports:start -->

```json
{
  "1 first run": {
    "manifest": { "used": true, "reused": false, "reason": "missing", "optionsMismatch": ["manifest"] },
    "files": { "total": 10, "cached": 0, "parsed": 10 },
    "cache": { "mode": "disk", "hits": 0, "misses": 10 }
  },
  "2 no change": {
    "manifest": { "used": true, "reused": true },
    "files": { "total": 10, "cached": 10, "parsed": 0, "changed": 0 },
    "cache": { "mode": "disk", "hits": 8, "misses": 0 }
  },
  "3 one file edited": {
    "manifest": { "used": true, "reused": true },
    "files": { "total": 10, "cached": 9, "parsed": 1, "changed": 1 },
    "cache": { "mode": "disk", "hits": 7, "misses": 1 }
  },
  "4 one export renamed": {
    "manifest": { "used": true, "reused": true },
    "files": { "total": 10, "cached": 9, "parsed": 1, "changed": 1 },
    "cache": { "mode": "disk", "hits": 7, "misses": 1 }
  }
}
```

<!-- example:caching-reports:end -->

- **First run:** no manifest exists (`reason: "missing"`), so all 10 files are parsed and every cache lookup misses.
- **No change:** the manifest is reused. All 10 files come from the cache and none is parsed. The Rust engine looks up its 8 files one by one (`hits: 8`).
- **One file edited:** a comment in `src/pricing.ts` parses that file only (`cached: 9`, `parsed: 1`).
- **One export renamed:** only the edited file is parsed (`parsed: 1`). The Rust engine keeps what the text of each file says, and only resolves the names again in the two files that import the function. In a language of the TypeScript engine, such importers parse again.

### Fresh and stale

A report says what a run did. `codegraph status` says whether the project changed since the last run, and `Files changed: yes` is the command-line form of stale. `sync` clears it, and so does any command that builds the index:

<!-- example:caching-status:start -->

```console
$ codegraph init
Initialized Codegraph at .: 10 files, +10/-0. Manifest: .codegraph/manifest.json
# edit src/pricing.ts
$ codegraph status
...
Files changed: yes
...
Next: codegraph sync
...
$ codegraph sync
Synced Codegraph at .: 10 files. Manifest: .codegraph/manifest.json
$ codegraph status
...
Files changed: no
...
Next: codegraph status
...
```

<!-- example:caching-status:end -->

`status` only compares the files with the manifest and does not rebuild. A library or MCP session is different, because it answers from an index in memory that can be older than the disk. With the default `check` policy it reports `freshness.state: "stale"` with the changed files, and it keeps answering from the old snapshot until `session.invalidate()` rebuilds it. This program edits `src/pricing.ts`, restores it at the end, and prints the freshness after each step:

```ts
import { readFile, writeFile } from "node:fs/promises";
import { createAgentSession, workspaceSymbolsWithSession } from "@lzehrung/codegraph-core/agent";

const root = process.cwd();
const file = `${root}/src/pricing.ts`;
const original = await readFile(file, "utf8");
const session = createAgentSession({ root });
const freshness = async () => (await workspaceSymbolsWithSession(session, { root, query: "priceWithTax" })).freshness;

try {
  console.log("first call:       ", JSON.stringify(await freshness()));
  await writeFile(file, `${original}// edited\n`);
  session.markChanged?.();
  console.log("after an edit:    ", JSON.stringify(await freshness()));
  session.invalidate();
  console.log("after invalidate: ", JSON.stringify(await freshness()));
} finally {
  await writeFile(file, original);
  session.invalidate();
}
```

<!-- example:caching-freshness-output:start -->

```console
$ node caching-freshness.mts
first call:        {"state":"fresh"}
after an edit:     {"state":"stale","changedFiles":["src/pricing.ts"],"changedFileCount":1,"omittedChangedFileCount":0,"reason":"session snapshot is older than files on disk"}
after invalidate:  {"state":"fresh"}
```

<!-- example:caching-freshness-output:end -->

`session.markChanged()` makes the next call look at the disk now. Without it, a session reuses a freshness result for 5 seconds. See [Sessions and MCP freshness](#sessions-and-mcp-freshness) for the `auto` and `manual` policies.

## Cache modes and flags

A **cold build** (`--cache off`) reads, parses, and resolves every file from scratch. A **warm build** reuses cached module rows and snapshots from memory or disk. An **incremental build** checks which files changed since the last saved manifest and re-extracts only those files and affected importers.

| Mode     | Keeps                                                                 | Lifetime                                              |
| -------- | --------------------------------------------------------------------- | ----------------------------------------------------- |
| `off`    | Nothing. Reads, parses, and resolves every file.                      | One build                                             |
| `memory` | Up to 5,000 LRU module rows and Bloom filters in the current process. | One process (a one-shot CLI run keeps nothing)        |
| `disk`   | The files listed in [Cache artifacts](#cache-artifacts).              | Until an input changes or you delete the cache folder |

| Flag or setting                                            | Library option  | Effect                                                                               |
| ---------------------------------------------------------- | --------------- | ------------------------------------------------------------------------------------ |
| `--cache <off\|memory\|disk>`                              | `cache`         | Selects the cache mode (overrides the command default).                              |
| `--cache-dir <dir>`                                        | `cacheDir`      | Sets the cache anchor directory (takes precedence over `CODEGRAPH_CACHE_DIR`).       |
| `CODEGRAPH_CACHE_DIR`                                      | -               | Sets the cache anchor directory when `--cache-dir` is unset.                         |
| `cache.location` in `codegraph.config.json` or user config | `cacheLocation` | Sets `project`, `repo`, `user`, or an absolute anchor path.                          |
| `--cache-strict`                                           | `cacheStrict`   | Re-lists the project and hashes every file instead of trusting Git and the manifest. |
| `--cache-verify`                                           | `cacheVerify`   | Rechecks disk-cache file signatures; any mismatch triggers a full rebuild.           |

### When to force a fresh result

- Use `--cache off` for a clean one-off answer without reading or writing cache files (or to avoid writing source text to the search store).
- Use `--cache-strict` when Git status might miss a change, such as line-ending-only edits or symlink retargets.
- Use `--cache-verify` to detect changed or missing cached files before reuse.
- Delete the cache directory or run `codegraph uninit --purge` (removes `<root>/.codegraph/`, cache included) to clear all cached data.

Cold, `memory`, and `disk` builds normally return the same results in the same order. Disk mode uses `node:sqlite` (Node.js 22.16+); without it, Codegraph warns once and skips SQLite caches.

## Cache location

The first matching setting selects the cache directory for `<root>` (`--root`):

| Setting                                            | Cache directory                                                                                                                         |
| -------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| `--cache-dir <dir>` or `CODEGRAPH_CACHE_DIR=<dir>` | `<dir>/project-<id>`, or `<dir>` if already named `project-<id>`                                                                        |
| `cache.location: "project"`                        | `<root>/.codegraph/cache/index-v1`                                                                                                      |
| `cache.location: "user"`                           | `<user cache>/codegraph/index-v1/project-<id>`                                                                                          |
| `cache.location: "<absolute path>"`                | `<path>/.codegraph/cache/index-v1/project-<id>`                                                                                         |
| `cache.location: "repo"`, or unset                 | `<anchor>/.codegraph/cache/index-v1/project-<id>` (nearest `.codegraph/manifest.json` or `.git`), or `<root>/.codegraph/cache/index-v1` |

- `<id>` is a SHA-256 hash of the root path (relative to the anchor for `repo`, absolute otherwise).
- `<user cache>` is `%LOCALAPPDATA%` on Windows and `$XDG_CACHE_HOME` or `~/.cache` elsewhere.
- Anchors pointing to the home directory or a filesystem root are rejected. An unwritable `repo` anchor falls back to `<root>`.
- With `CODEGRAPH_ENGINE=typescript`, the files lie in a folder `typescript` inside the cache directory. Each engine keeps its own index, so you can switch between them without a rebuild.
- Cached files store project-relative paths, so a cache moves with its project. A legacy `.codegraph-cache/index-v1` folder migrates automatically on first use.

## What makes the cache stale

An update build compares these inputs against the manifest:

| Input change                                                                                                                                         | Effect                                                                       |
| ---------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------- |
| File content, additions, deletions, or renames                                                                                                       | Re-extracts changed files and affected importers.                            |
| Scope manifests (`composer.json`, `go.mod`, `go.work`, Maven/Gradle files)                                                                           | Re-extracts only governed PHP, Go, Java, or Kotlin files.                    |
| Discovery config, root manifests, `.gitignore`, Git excludes, include/ignore globs, `--no-gitignore`, or `--dynamic-import-heuristics`               | Rediscovers the project and rewrites the manifest; matching rows are reused. |
| Missing manifest commit (rebase/GC), Git failure, or `--cache-verify` mismatch                                                                       | Rediscovers the project and rewrites the manifest.                           |
| `languages.extensions`, `--resolve-node-modules`, `--resolution-hint`, or resolver config (`tsconfig.json`, workspaces, `Cargo.toml`, `.csproj` set) | Rebuilds every module from source.                                           |
| Codegraph version, cache epochs, language definitions, or native addon change                                                                        | Rebuilds every artifact from source.                                         |
| An artifact format version change                                                                                                                    | Rebuilds that artifact.                                                      |

Without Git, every update re-lists the project and checks every file signature. With Git and without `--cache-strict`, a clean diff serves the saved snapshot without reading tracked files.

## Cache by command

Check levels: **full** checks all staleness inputs and rewrites index files; **keys** checks module-row keys and never rewrites the manifest; **listing** reuses Git and the manifest for file discovery only; **none** reuses nothing.

**Index files** means `manifest.json`, `index-cache.sqlite`, `project-index-snapshot.json`, and `bloom-filters.json`.

### CLI commands

| Commands                                                                                                                                                                                           | Default       | Cache flags                                           | Reads / writes                            | Check            |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------- | ----------------------------------------------------- | ----------------------------------------- | ---------------- |
| `goto`, `refs`, `dumpmod`, `deps`, `rdeps`, `path`, `unresolved`, `apisurface`, `cycles` (no scan roots), `affected`, `impact`, `review`, `duplicates`, whole-project `inspect`/`hotspots`/`index` | `disk`        | all four                                              | index files                               | full             |
| `index` with scan roots, `--git-base`, or `--changed-since`                                                                                                                                        | `disk`        | all four                                              | manifest, module rows (writes rows only)  | keys             |
| `graph`, with or without symbols or `--sqlite`                                                                                                                                                     | `disk`        | all four                                              | manifest, module rows (writes rows only)  | keys             |
| `graph --sqlite` with `--git-base` or `--changed-since`                                                                                                                                            | `disk`        | all four                                              | index files                               | full             |
| `search` (except path without `--from`), `symbols`, `orient`, `file --include-graph-context`                                                                                                       | `disk`        | all four                                              | index files                               | full             |
| `search --mode path` without `--from`                                                                                                                                                              | no index      | `--cache-dir`, `--cache-strict`                       | manifest (read only)                      | listing          |
| `explain`, `packet`, `callers`, `callees`, `supertypes`, `subtypes`, `implementations`, `rename-preview`, `refactor-plan`, `artifact`, `explore`                                                   | `disk`        | all four                                              | index files, detailed graph               | full             |
| `viewer` without `--graph`                                                                                                                                                                         | always `disk` | none (`CODEGRAPH_CACHE_DIR` / `cache.location` apply) | index files, detailed graph               | full             |
| `graph-delta`                                                                                                                                                                                      | `off`         | all four (`--cache-verify` needs `--cache disk`)      | manifest; index files with `--cache disk` | none / full      |
| `init`, `sync`                                                                                                                                                                                     | always `disk` | `--cache-dir`, `--cache-strict`, `--cache-verify`     | index files, `.codegraph/manifest.json`   | full             |
| `status`                                                                                                                                                                                           | no index      | `--cache-dir`, `--cache-strict`                       | `.codegraph/manifest.json`, manifest      | listing + checks |
| `drift`                                                                                                                                                                                            | always `off`  | none                                                  | none                                      | none             |
| `cycles` with scan roots, `uninit`, `file` (no graph context), `grep`, `links`, `chunk`, `sql`, `doctor`, `version`, `install`, `uninstall`, `skill`, `server status`/`stop`                       | no index      | none                                                  | none                                      | none             |
| `mcp serve`, `server start`                                                                                                                                                                        | `disk`        | all four                                              | per tool (see [MCP tools](#mcp-tools))    | full             |

Notes:

- "All four" means `--cache`, `--cache-dir`, `--cache-strict`, and `--cache-verify`.
- `duplicates`, `review`, human `impact`, `inspect --duplicates`, `orient --health full`, `explain`, `packet`, and `explore` also use `duplicate-unit-cache.sqlite`.
- `search` and `explore` in `hybrid` and `text` modes also use `search-v1.sqlite`. `explore --no-source` skips the detailed graph and duplicate units.
- `impact` builds a temporary detailed graph in memory and never writes `detailed-symbol-graph.bin`.
- Scoped `inspect` and `hotspots` (with scan roots or CLI globs) build a fresh index and do not update the shared cache.
- `init --force` enables `--cache-strict` and `--cache-verify`. `doctor <cache dir>` checks whether `manifest.json` and `index-cache.sqlite` exist.

### MCP tools

All tools share one session using `disk` by default and run a freshness check before index-backed calls.

| Tools                                                                                                                           | Extra cache files beyond index files                                       |
| ------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------- |
| `orient`, `workspace_symbols`, `goto`, `refs`, `file_deps`, `path`, `impact`, `get_file` (with `includeGraphContext`)           | None (`refs` on a `file:` handle loads detailed graph)                     |
| `search` (`hybrid`, `text`)                                                                                                     | `search-v1.sqlite`                                                         |
| `explore`                                                                                                                       | `search-v1.sqlite`; with `includeSource`, detailed graph + duplicate units |
| `review`                                                                                                                        | `duplicate-unit-cache.sqlite`                                              |
| `calls`, `type_hierarchy`, `implementations`, `rename_preview`, `refactor_plan`, `get_symbol`, `artifact_build`                 | `detailed-symbol-graph.bin`                                                |
| `packet_get`                                                                                                                    | `detailed-symbol-graph.bin` (+ duplicate units for file/symbol targets)    |
| `search` (`path` without `from`), `get_file` (without `includeGraphContext`), `query_sqlite` (unless rebuilding stale artifact) | None                                                                       |

Legacy aliases (`callers`, `callees`, `supertypes`, `subtypes`, `deps`, `rdeps`) behave like their replacements. `refresh_index` drops the in-memory snapshot; `warmup: "base"` rebuilds the index and `"symbols"` also rebuilds the detailed graph.

### Library entry points

| API                            | Default `cache` | Behavior with `disk`                                                                     |
| ------------------------------ | --------------- | ---------------------------------------------------------------------------------------- |
| `buildProjectIndex`            | `off`           | Re-lists the project every call; reuses matching module rows; writes index files.        |
| `buildProjectIndexFromFiles`   | `off`           | Reads manifest edges and rows; writes module rows only (never rewrites the manifest).    |
| `buildProjectIndexIncremental` | `off`           | Uses the manifest and snapshot for full incremental updates.                             |
| `buildGraphDelta`              | `off`           | Reads the manifest in every mode; writes index files only with `disk`.                   |
| `createAgentSession`           | `disk`          | Reuses index files, plus detailed graph and search store on demand.                      |
| `createCodeReviewSession`      | preset          | `disk` for `code-review`/`production`, `memory` for `ci-fast`/`development`, else `off`. |

`useBloomFilters: false` is library-only and skips building or storing Bloom filters.

## Cache artifacts

All files live in the [cache directory](#cache-location). SQLite files use WAL mode (`-wal` and `-shm` may appear while open). Damaged artifacts warn, appear under `manifest.corruptions` in `--report`, and rebuild automatically.

| File                          | Contents                                                       | Written by                                |
| ----------------------------- | -------------------------------------------------------------- | ----------------------------------------- |
| `manifest.json`               | Per-file signatures, outgoing edges, public surface, Git state | Update builds                             |
| `index-cache.sqlite`          | Brotli-compressed extracted module per indexed file            | Every `disk` build that extracts a file   |
| `project-index-snapshot.json` | Brotli-compressed file graph, signatures, and unrowed modules  | Update builds                             |
| `bloom-filters.json`          | Per-file identifier Bloom filters (1% false-positive rate)     | Update builds                             |
| `detailed-symbol-graph.bin`   | Checksummed, Brotli-compressed typed columns of symbol graph   | Sessions building the full detailed graph |
| `search-v1.sqlite`            | Normalized source and chunk text with two trigram indexes      | `hybrid` and `text` searches              |
| `duplicate-unit-cache.sqlite` | Tokenized duplicate-detection units per file                   | Duplicate analysis on a `disk` index      |

### Search store

`search-v1.sqlite` is written by the first `hybrid` or `text` search in a `disk` session (including MCP startup warmup). It updates only changed, added, or deleted files. It holds source text: treat it as sensitive, set `CODEGRAPH_DISABLE_QUERY_SIDECAR=1` to disable it, or use `--cache off` to avoid creating it. Corrupt stores move to `search-v1.corrupt.sqlite` and rebuild.

## Graphs

| Graph                 | Contents                                                                                                                                                | Persisted                                         |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------- |
| File dependency graph | Project files and resolved import, include, link, workspace, and AngularJS edges                                                                        | `manifest.json` and `project-index-snapshot.json` |
| Basic symbol graph    | Indexed definitions and import bindings                                                                                                                 | Never (rebuilt in memory)                         |
| Detailed symbol graph | Basic graph plus `calls`, `instantiates`, `member_of`, `extends`, `implements`, `trait`, `mixin`, `overrides`, `implements_member`, `uses`, `decorates` | `detailed-symbol-graph.bin` (full graph only)     |
| SQL artifact graph    | SQL files, statements, and object candidates for `graph --json --sql-artifacts`                                                                         | Never                                             |

### Detailed symbol graph

An imported package or module function can have both a `uses` edge for the imported name and a `calls` edge for the invocation. A Go receiver method call contributes only a `calls` edge at that site; taking the method as a value still contributes a `uses` edge.

One-shot commands load `detailed-symbol-graph.bin` when its snapshot identity matches, or build in full. Any change to the snapshot identity invalidates the binary file, so every file edit rebuilds it on one-shot runs.

Long-lived sessions (`createAgentSession`, `mcp serve`, `server start`) with `memory` or `disk` cache keep per-file parts in memory and rebuild only affected parts when every indexed file is TypeScript, TSX, JavaScript, Vue, Svelte, or Python (skipped doc/style/SQL/JSON/Terraform files do not count). Sessions fall back to a full build on the first build (including after loading `detailed-symbol-graph.bin`), after manifest or config changes, on any other language, on `export *` cycles, or after a failed incremental build. Kept parts use about 50-60 MiB on Django (~3,500 files).

`graph --symbols-detailed` and `impact` build scoped graphs on each call and never write `detailed-symbol-graph.bin`.

### Graph delta

`graph-delta` and `buildGraphDelta` compare the last recorded disk manifest with the current working tree, including unchanged sources whose outgoing edges moved. `--git-base` or `--changed-since` selects files to compare; it does not pick the baseline graph. Without `--cache disk`, the baseline does not advance.

If the selection misses a changed edge owner, project-wide edges change, or no valid prior graph exists, the report returns `requiresFullGraph: true` with empty edge lists. Reload the full graph in that case.

## Sessions and MCP freshness

Sessions build the index once and keep it in memory until `invalidate()`, an `auto` refresh, the file watcher, or `refresh_index`. Freshness checks reuse results for 5 seconds.

- `check` (default for `createAgentSession`): reports `stale` without invalidating.
- `auto` (default for MCP): rebuilds when at most 50 files and 2,000,000 bytes changed; reports `stale` otherwise.
- `manual`: validates only the initial load and reports `unchecked` later.

A check covers every listed file, and every config, manifest, and data file that the build read or looked for, also in ignored folders and outside the root. It compares size and modification time, and reads a file that kept both but was written after the build started.

The scan is skipped under `manual`, within 5 seconds of the last check, for `get_file` without `includeGraphContext`, for `refresh_index`, and on Windows local roots when the file watcher has been quiet since a recent match. See [File watcher](./mcp.md#file-watcher) and [Session lifecycle](./mcp.md#session-lifecycle) for MCP behavior.

## Known limits

- Git does not report `assume-unchanged` / `skip-worktree` flags inside submodules, EOL-only edits on otherwise clean updates, or retargeted committed Windows junctions outside the root.
- Retargeting a directory symlink whose files keep identical `mtime:size` waits for a signature check or `--cache-strict`.
- Builds are not atomic filesystem snapshots; repeat the update if files change mid-build.
- Without Git, source discovery skips file symlinks (imports can still resolve through them, but `goto` returns `not_found`).
- Cold builds can resolve a relative import to a Git-ignored file without indexing it; if the target was missing when cached, edit the importer or use `cache: "off"`.
- With `--resolve-node-modules`, more than 4,096 `node_modules` directories or 10,000 installed package manifests rebuild the manifest on every update.
- `buildProjectIndexFromFiles` can keep a stale unresolved edge when a target is renamed back and omitted from the list; include the target or use `cache: "off"`.
- Outside Git, a root-ignored C# file can leave a warm `using` target stale after namespace or rename changes; use `cache: "off"`.
- Duplicate unit cache bounds: 2x file count (5,000 to 100,000 rows), 30-day max age; `memory` mode holds 2,048 entries and 64 MiB.
- `detailed-symbol-graph.bin` loads only on little-endian hosts and deletes any legacy `detailed-symbol-graph.json`.

## Contributor notes

Internal rules for contributors working on caching and indexing.

### What Git does not report

On a clean Git diff, updates still verify:

- **Flagged files (`assume-unchanged` / `skip-worktree`):** checked by `mtime:size` (or existence) against previously recorded and current flags.
- **Submodules:** inspects changed submodules and previously dirty ones.
- **Line endings:** signatures include raw byte size, so any signature check catches EOL-only edits.
- **Case-only renames:** compares manifest keys and diffs against Git's listed spelling so one file never holds two spellings.
- **Symlinks:** screens recorded and changed links, keeping safe in-root targets and excluding directory links from source files.

### When an importer is extracted again

A warm build re-extracts a cached module when:

- The module changed, a resolved import/re-export target disappeared, or a new file matches one of its specifiers.
- Its public surface changed (direct importers and transitive re-export chains; body/parameter/position edits re-extract only the edited file).
- It uses declaration-based imports (C#, Java, Kotlin, PHP, C++, or Rust) and a dependency changed.
- It is a Python file importing from a package whose submodule list or `__init__.py` changed.
- A governing `go.mod`, `go.work`, `composer.json`, or Maven/Gradle file changed, was added, or was deleted.

Star-import bindings expand fresh from each target's current exports on every build. Stale importer rows are deleted before re-extraction. C# scan candidates enforce an 8 MiB limit.

### Publication and row ownership

- Module rows are written before the manifest is published. If a row write fails, the previous manifest and snapshot remain active.
- If both `manifest.json` and `project-index-snapshot.json` are missing, the next project build re-extracts all files.
- `buildProjectIndexFromFiles` protects project rows for unchanged Git content and keeps omitted rows (except files proved missing, or language-group files when peers exist outside the list).
- The snapshot identity is a SHA-256 of signatures, resolver config, the unlisted files that the build read or looked for, unlisted-Python bindings, C# `Using` items, scope manifests, graph options, and native/implementation fingerprints (excluding publication ID).

### Implementation notes

- **Deterministic ordering:** files, modules, and graph edges sort by path in UTF-16 code-unit order.
- **Windows native cache:** installed packages copy the verified `.node` file to `%LOCALAPPDATA%\codegraph\native-cache\v1` to avoid overwriting mapped binaries.
- **Compiled CLI code:** the CLI keeps V8's compiled code in `<user cache>/codegraph/compile-cache`, never in a project. Each installed version and Node version gets one folder of about 2 MB. The eight newest stay. Cleaning removes only folders with names that Codegraph or Node made there; anything else stays. Set `NODE_COMPILE_CACHE` to use another folder, which Codegraph then never cleans, or `NODE_DISABLE_COMPILE_CACHE=1` to turn it off. An unwritable folder only costs time.
- **Query-time syntax cache:** bounded LRU cache with per-file fingerprints; changed or evicted-and-deleted files fail queries and request a rebuild.
- **Framework edges:** AngularJS `angular.module(...)`, controllers, DI names, and `templateUrl` paths are stored per file and linked at graph assembly.
- **Dynamic-import adapters:** opt-in adapters behind `extractDynamicImportSpecifiers(...)` never execute source code.
