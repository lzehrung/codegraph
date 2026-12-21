# Caching and Graphs

This page lists the cache that each CLI command, MCP tool, and library entry point uses, the files in the cache directory, the graphs that codegraph builds, and how a long-lived session stays fresh. [How it works](./how-it-works.md#cache-and-session-behavior) explains how an update finds changed files and decides which modules to extract again.

- [Cache modes and flags](#cache-modes-and-flags)
- [Cache location](#cache-location)
- [What makes the cache stale](#what-makes-the-cache-stale)
- [Cache by command](#cache-by-command)
- [Cache artifacts](#cache-artifacts)
- [Graphs](#graphs)
- [Sessions and MCP freshness](#sessions-and-mcp-freshness)

## Cache modes and flags

| Mode     | Keeps                                                                                                                  | Lifetime                                                 |
| -------- | ---------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------- |
| `off`    | Nothing. The build reads, parses, and resolves every file.                                                             | One build                                                |
| `memory` | Module rows and Bloom filters in the process, at most 5,000 rows per process (the least recently used row goes first). | One process; a one-shot CLI command keeps nothing        |
| `disk`   | The files in [Cache artifacts](#cache-artifacts).                                                                      | Until an input changes or the cache directory is deleted |

| Flag or setting                                                | Library option  | Effect                                                                                                                                                                      |
| -------------------------------------------------------------- | --------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `--cache <off\|memory\|disk>`                                  | `cache`         | Selects the mode. Without it, the default of the command applies; see [Cache by command](#cache-by-command).                                                                |
| `--cache-dir <dir>`                                            | `cacheDir`      | Sets the cache anchor; see [Cache location](#cache-location).                                                                                                               |
| `CODEGRAPH_CACHE_DIR`                                          | -               | Sets the cache anchor when `--cache-dir` is not set.                                                                                                                        |
| `cache.location` in `codegraph.config.json` or the user config | `cacheLocation` | `project`, `repo`, `user`, or an absolute anchor path.                                                                                                                      |
| `--cache-strict`                                               | `cacheStrict`   | Computes each file signature from content (`git hash-object` for tracked files, SHA-1 for the others) and lists the project again instead of trusting the manifest and Git. |
| `--cache-verify`                                               | `cacheVerify`   | Rechecks disk-cache file signatures. In incremental builds, a changed or missing file triggers a full rebuild.                                                              |

- The CLI uses Git's change detection for tracked files and hashes files that have no Git signature by default.
- `--cache-strict` and `--cache-verify` do not validate entries with `off`. `graph --cache-verify` still selects the index build path.
- Disk mode keeps module rows, the search store, and duplicate units in SQLite through `node:sqlite`, which needs the Node.js version in [Installation](./installation.md#requirements). Without it, the run warns once and does not use those files.
- Cold, `memory`, and `disk` builds normally give the same output in the same order. See [Library entry points](#library-entry-points) for an explicit file-list limitation.

## Cache location

The first setting that applies selects the cache directory. `<root>` is the project root (`--root`).

| Setting                                            | Cache directory                                                                                                                                                                                                                                               |
| -------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `--cache-dir <dir>` or `CODEGRAPH_CACHE_DIR=<dir>` | `<dir>/project-<id>`, or `<dir>` itself when it is already named `project-<id>`                                                                                                                                                                               |
| `cache.location: "project"`                        | `<root>/.codegraph/cache/index-v1`                                                                                                                                                                                                                            |
| `cache.location: "user"`                           | `<user cache>/codegraph/index-v1/project-<id>`                                                                                                                                                                                                                |
| `cache.location: "<absolute path>"`                | `<path>/.codegraph/cache/index-v1/project-<id>`                                                                                                                                                                                                               |
| `cache.location: "repo"`, or no setting            | The anchor is the nearest directory, from `<root>` upward, that holds `.codegraph/manifest.json` or `.git`. The cache is `<anchor>/.codegraph/cache/index-v1/project-<id>`, or `<root>/.codegraph/cache/index-v1` when the anchor is the root or none exists. |

- `<id>` is a SHA-256 of the root path: relative to the anchor for `repo`, absolute for the other settings. One anchor can hold the caches of several projects.
- `<user cache>` is `%LOCALAPPDATA%` on Windows, and `$XDG_CACHE_HOME` or `~/.cache` elsewhere.
- `cache.location` comes from the project's `codegraph.config.json`, then from the user config: `%APPDATA%\codegraph\config.json` on Windows, `$XDG_CONFIG_HOME/codegraph/config.json` or `~/.config/codegraph/config.json` elsewhere.
- An anchor from `--cache-dir`, `CODEGRAPH_CACHE_DIR`, `user`, or an absolute `cache.location` that resolves to the home directory or a filesystem root is an error. A `repo` anchor that is not writable falls back to the root.
- Cached files store project-relative paths, so a cache moves with its project. `--root` stays the project boundary.
- A `.codegraph-cache/index-v1` directory from an earlier version moves to the new location on first use.
- The project's `.codegraph/` directory also holds the lifecycle manifest and the server registry. [Project lifecycle](./cli.md#project-lifecycle) covers `init`, `sync`, and `uninit --purge`.

## What makes the cache stale

An update build (a `disk` build with the **full** check in [Cache by command](#cache-by-command)) compares these inputs with what the cache recorded:

| Input                                                                                                                                                                                                                                                                                                              | A change does this                                                                                                                  |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------- |
| A file's content: its Git blob ID and raw size when Git tracks it, otherwise its size, modification time, and content hash by default                                                                                                                                                                              | Extracts the file again, and its importers when its public surface changed ([rules](./how-it-works.md#cache-and-session-behavior)). |
| Added, deleted, or renamed files: from Git's diff since the manifest's commit plus untracked files, or from a full listing without Git or with `--cache-strict`                                                                                                                                                    | Indexes or drops the file and re-resolves the importers that it affects.                                                            |
| A scope manifest: `composer.json`, `go.mod`, or `go.work` edited, added, or deleted; `pom.xml`, `build.gradle`, `build.gradle.kts`, `settings.gradle`, or `settings.gradle.kts` added or deleted                                                                                                                   | Extracts again only the PHP, Go, Java, and Kotlin files the manifest governs.                                                       |
| Discovery configuration: `codegraph.config.json`, the project manifests at the root (`package.json`, `tsconfig.json`, `go.mod`, `*.csproj`, and the other names discovery lists), `.gitignore` files, and Git exclude files                                                                                        | Discovers the project again and rewrites the manifest. Module rows whose key still matches are reused.                              |
| Discovery options (include and ignore globs, `--no-gitignore`) or `--dynamic-import-heuristics`                                                                                                                                                                                                                    | Same as a discovery configuration change.                                                                                           |
| The manifest's commit is gone (after a rebase or garbage collection), Git cannot list the project, or Git no longer lists an indexed file                                                                                                                                                                          | Same as a discovery configuration change.                                                                                           |
| `--cache-verify` finds a changed or missing file                                                                                                                                                                                                                                                                   | Same as a discovery configuration change.                                                                                           |
| `languages.extensions`, `--resolve-node-modules`, `--resolution-hint`, or `graph.resolutionHints`                                                                                                                                                                                                                  | Rebuilds every module from source: no module row matches.                                                                           |
| Resolver inputs: effective `tsconfig.json` `baseUrl` and `paths` (with `extends`), workspace package names, paths, `main`, and `exports`, Rust `Cargo.toml` files, and the set of C# `.csproj` files; with `--resolve-node-modules`, also the root `package.json`, root lockfiles, and installed package manifests | Rebuilds every module from source.                                                                                                  |
| The implementation fingerprint: the codegraph version, the core and language cache epochs, and the language definitions                                                                                                                                                                                            | Rebuilds every artifact from source.                                                                                                |
| The native addon: its language list and the place it loads from                                                                                                                                                                                                                                                    | Rebuilds every artifact from source.                                                                                                |
| An artifact's format version                                                                                                                                                                                                                                                                                       | Rebuilds that artifact.                                                                                                             |

- Without Git, every update lists the project again and checks the signature of every file.
- Adding the first source under a TypeScript config or deleting the last one does not by itself require the next update to rebuild the project. An edit to effective resolver inputs still invalidates affected cache data.
- With Git and without `--cache-strict`, an update that finds no change in Git's diff, the untracked files, or the files reached through symlinks serves the [project snapshot](#project-snapshot-and-bloom-filters) without reading tracked files. [How it works](./how-it-works.md#cache-and-session-behavior) lists the changes that Git does not report and their limits.
- A Git update checks an untracked file again if its mapped extension made it part of the project and the file became a symbolic link. The link must still meet the discovery rules at both its listed path and its target.
- Without Git, source discovery does not list file symlinks. An import can still resolve through a link the scan finds, but `goto` cannot navigate to a declaration in an unlisted file.
- With Git, a directory link that Git still lists as an ordinary file is not crawled unless its name is a directory-link candidate (for example, an extensionless name). Imports can still resolve to unlisted files below it, and files Git lists below a Windows junction can be indexed.
- A cold build can resolve a relative import to a Git-ignored regular file or file symlink without indexing it. This includes a target hidden by a nested `.gitignore` that ignores itself. If the target was missing when the cache was built, a `memory` build can keep the binding external despite a fresh file edge, and a `disk` update can keep both external even after reopening. Edit the importer or use `cache: "off"` for the current answer.
- With `--resolve-node-modules`, more than 4,096 `node_modules` directories or 10,000 installed package manifests make every update rebuild the manifest.

## Cache by command

Names used below:

- **Index files**: `manifest.json`, `index-cache.sqlite`, `project-index-snapshot.json`, and `bloom-filters.json`.
- **Detailed graph**: `detailed-symbol-graph.bin`. **Search store**: `search-v1.sqlite`. **Duplicate units**: `duplicate-unit-cache.sqlite`.
- Check **full**: compares every input in [What makes the cache stale](#what-makes-the-cache-stale) and rewrites the index files when anything changed.
- Check **keys**: checks only the module row keys of the files the command lists; reads the manifest to reuse edges and never rewrites it.
- Check **listing**: uses Git and the manifest for file discovery when possible, without reading module rows.
- Check **none**: reuses nothing.
- `CODEGRAPH_CACHE_DIR` and `cache.location` apply wherever `--cache-dir` does.

### CLI commands

| Commands                                                                                                                                                        | Default       | Cache flags                                        | Reads                                                       | Writes                                                 | Check                          |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------- | -------------------------------------------------- | ----------------------------------------------------------- | ------------------------------------------------------ | ------------------------------ |
| `goto`, `refs`, `dumpmod`, `deps`, `rdeps`, `path`, `unresolved`, `apisurface`, `cycles` without scan roots, `affected`, `impact`, `review`, `duplicates`       | `disk`        | all four                                           | index files                                                 | index files                                            | full                           |
| Whole-project `inspect`, `hotspots`, and `index`                                                                                                                | `disk`        | all four                                           | index files                                                 | index files                                            | full                           |
| `index` with scan roots, `--git-base`, or `--changed-since`                                                                                                     | `disk`        | all four                                           | manifest, module rows                                       | module rows                                            | keys                           |
| Plain `graph` (Mermaid, DOT, JSON), `cycles` with scan roots                                                                                                    | no index      | none                                               | -                                                           | -                                                      | none                           |
| `graph --symbols`, `--symbols-only`, `--symbols-detailed`, `--cache-verify`, or `--sqlite`                                                                      | `disk`        | all four                                           | manifest, module rows                                       | module rows                                            | keys                           |
| `graph --sqlite` with `--git-base` or `--changed-since`                                                                                                         | `disk`        | all four                                           | index files                                                 | index files                                            | full                           |
| `graph-delta`                                                                                                                                                   | `off`         | all four; `--cache-verify` requires `--cache disk` | manifest; index files with `--cache disk`                   | index files with `--cache disk`                        | none; full with `--cache disk` |
| `drift`                                                                                                                                                         | always `off`  | none                                               | -                                                           | -                                                      | none                           |
| `search`, except path search without `--from`; `symbols`, `orient`, `file --include-graph-context`                                                              | `disk`        | all four                                           | index files                                                 | index files                                            | full                           |
| `search --mode path` without `--from`                                                                                                                           | no index      | `--cache-dir`, `--cache-strict`                    | manifest for Git file discovery                             | -                                                      | listing                        |
| `explain`, `packet`, `callers`, `callees`, `supertypes`, `subtypes`, `implementations`, `rename-preview`, `refactor-plan`, `artifact`, `explore`                | `disk`        | all four                                           | index files, detailed graph                                 | index files, detailed graph                            | full                           |
| `viewer` without `--graph`                                                                                                                                      | always `disk` | none                                               | index files, detailed graph                                 | index files, detailed graph                            | full                           |
| `init`, `sync`                                                                                                                                                  | always `disk` | `--cache-dir`, `--cache-strict`, `--cache-verify`  | index files                                                 | index files, `.codegraph/manifest.json`                | full                           |
| `status`                                                                                                                                                        | no index      | `--cache-dir`, `--cache-strict`                    | `.codegraph/manifest.json`, manifest for Git file discovery | -                                                      | listing, then lifecycle checks |
| `uninit`                                                                                                                                                        | no index      | none                                               | -                                                           | `--purge` deletes `<root>/.codegraph/`, cache included | none                           |
| `mcp serve`, `server start`                                                                                                                                     | `disk`        | all four                                           | per tool; see [MCP tools](#mcp-tools)                       | per tool                                               | full                           |
| `file` without `--include-graph-context`, `grep`, `links`, `chunk`, `sql`, `doctor`, `version`, `install`, `uninstall`, `skill`, `server status`, `server stop` | no index      | none                                               | -                                                           | -                                                      | none                           |

- "All four" means `--cache`, `--cache-dir`, `--cache-strict`, and `--cache-verify`.
- Duplicate units: `duplicates`, `review`, human-readable `impact` (duplicate leads), `inspect --duplicates`, `orient --health full`, `explain`, `packet`, and `explore` also read and write them.
- Search store: `search` and `explore` read and write it in `hybrid` and `text` modes.
- `explore --no-source` loads no detailed graph and no duplicate units.
- For whole-project reports, `inspect` and `hotspots` print the manifest path, update time, and commit on stderr.
- With positional scan roots or one-off CLI globs, `inspect` and `hotspots` build a fresh index of the selected sources each time. Scoped reports do not read or update the shared project index.
- Plain `graph`, `cycles` with scan roots, `drift`, and `file` without `--include-graph-context` reject unsupported cache flags. `graph --cache-verify` selects the index build path.
- `impact` builds a detailed graph of the changed symbols' files in memory and does not read or write `detailed-symbol-graph.bin`.
- `graph --sqlite` updates an existing SQLite file in place for a Git range and writes a new one otherwise. `artifact` writes its bundle to `--out` (default `codegraph-out`), outside the cache.
- `graph-delta` reads the manifest in every mode, for the edges before the change; see [Graph delta](#graph-delta).
- `drift` builds an uncached index for each live side and uses a temporary clone for a Git revision.
- `init --force` turns on `--cache-strict` and `--cache-verify`. `status` checks the configuration and file signatures against lifecycle metadata. `viewer` takes no cache flag, but `CODEGRAPH_CACHE_DIR` and `cache.location` still apply.
- `doctor <cache directory>` reports whether `manifest.json` and `index-cache.sqlite` exist.

### MCP tools

All tools of one server share its session. The session uses `disk` by default and the cache flags of `mcp serve` or `server start`; library hosts pass `buildOptions` to `createCodegraphMcpHandlers` or `serveCodegraphMcp`. Every index-backed tool runs the [freshness scan](#sessions-and-mcp-freshness) first, and a rebuild after a change rewrites the index files.

| Tools                                                                                                               | Builds or loads                                                                                                                     | Cache files                                                                         |
| ------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------- |
| `search` in `hybrid`, `symbol`, or `graph` mode                                                                     | Index, basic symbol graph                                                                                                           | Index files; `hybrid` also the search store                                         |
| `search` in `text` or `sql` mode                                                                                    | Index                                                                                                                               | Index files; `text` also the search store                                           |
| `search` in `path` mode without `from`                                                                              | The file list only                                                                                                                  | None                                                                                |
| `explore`                                                                                                           | What a `hybrid` `search` loads; with `includeSource: true` and `maxPackets` above 0, also the detailed graph and duplicate analysis | Index files, search store; with source, also the detailed graph and duplicate units |
| `orient`, `workspace_symbols`, `goto`, `refs`, `file_deps`, `path`, `impact`, `get_file` with `includeGraphContext` | Index                                                                                                                               | Index files                                                                         |
| `review`                                                                                                            | Index, duplicate analysis                                                                                                           | Index files, duplicate units                                                        |
| `calls`, `type_hierarchy`, `implementations`, `rename_preview`, `refactor_plan`, `get_symbol`, `artifact_build`     | Index, detailed graph                                                                                                               | Index files, detailed graph                                                         |
| `packet_get`                                                                                                        | Index, detailed graph, and for a file or symbol target the duplicate analysis                                                       | Index files, detailed graph, duplicate units                                        |
| `query_sqlite`                                                                                                      | Nothing, unless it rebuilds a stale artifact as `artifact_build` does (needs `--allow-build`)                                       | The SQLite artifact                                                                 |
| `refresh_index`                                                                                                     | Drops the snapshot; `warmup: "base"` builds the index again, `"symbols"` also the detailed graph                                    | Index files; also the detailed graph with `"symbols"`                               |
| `get_file` without `includeGraphContext`                                                                            | Nothing                                                                                                                             | None                                                                                |

- The legacy aliases `callers` and `callees` behave as `calls`, `supertypes` and `subtypes` as `type_hierarchy`, and `deps` and `rdeps` as `file_deps`.
- `refs` with a `file:` handle, or with a symbol handle that does not name a definition, falls back to the `explain` path and loads the detailed graph.
- `impact` also builds a detailed graph in memory, as the CLI command does.

### Library entry points

| API                            | Default `cache`                                                                                                    | Reads with `disk`                                                                   | Writes with `disk`                |
| ------------------------------ | ------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------- | --------------------------------- |
| `buildProjectIndex`            | `off`                                                                                                              | Manifest edges, module rows, Bloom filters                                          | Index files                       |
| `buildProjectIndexFromFiles`   | `off`                                                                                                              | Manifest edges, module rows, Bloom filters                                          | Module rows                       |
| `buildProjectIndexIncremental` | `off`                                                                                                              | Index files                                                                         | Index files                       |
| `buildGraphDelta`              | `off`                                                                                                              | The manifest in every mode, then what `buildProjectIndexIncremental` reads          | As `buildProjectIndexIncremental` |
| `createAgentSession`           | `disk`                                                                                                             | Index files; the detailed graph and the search store when a call needs them         | Same as it reads                  |
| `createCodeReviewSession`      | The preset's: `disk` for `code-review` and `production`, `memory` for `ci-fast` and `development`; otherwise `off` | As `buildProjectIndexIncremental`, or `buildProjectIndex` with `incremental: false` | Same as it reads                  |

- `buildProjectIndex` lists the project on every call and checks module row keys. It never serves the project snapshot.
- `buildProjectIndexIncremental` uses the manifest only with `disk`. `off` and `memory` run a full build; `memory` reuses rows that the process holds.
- With `disk`, `buildProjectIndexFromFiles` can keep an unresolved file edge after an import target is renamed back if the list contains the importer but omits the target. Include the returned target in the list or use `cache: "off"`.
- Outside Git, a C# file that a root `.gitignore` rule hides can still satisfy a `using` in a nested project. A warm build can keep a stale `using` target, or miss a new one, after that file's namespace changes or the file is deleted, renamed, or restored. Run a full build with `cache: "off"` to get the current answer.
- A current-state query with an exact source list indexes only that list, even if it is empty. It does not read or update the shared project index. Path imports can point to files outside the list, but navigation to an unindexed declaration can return `not_found`. Links based on indexed declarations, such as SQL table references and AngularJS dependency injection, see only the listed declarations.
- When a path-only freshness poll uses the disk index to check a saved file list, it does not validate ignore rules. The first index load, including a load after `listFiles()`, checks current ignore rules.
- `useBloomFilters: false` (library only) builds and stores no Bloom filters.

## Cache artifacts

Every artifact lives in the [cache directory](#cache-location). SQLite files run in WAL mode, so `-wal` and `-shm` files can appear beside them while a process has them open. A damaged artifact logs a `Corrupt cache artifact <path>: <reason>` warning, appears under `manifest.corruptions` in `--report`, and is rebuilt.

| File                          | Holds                                                                    | Written by                                  |
| ----------------------------- | ------------------------------------------------------------------------ | ------------------------------------------- |
| `manifest.json`               | Per-file signatures, edges, and public surface; Git and option records   | Update builds                               |
| `index-cache.sqlite`          | One extracted module per indexed file                                    | Every `disk` build that extracts a file     |
| `project-index-snapshot.json` | The file graph, file signatures, and the modules that have no module row | Update builds                               |
| `bloom-filters.json`          | One identifier Bloom filter per file                                     | Update builds                               |
| `detailed-symbol-graph.bin`   | The detailed symbol graph                                                | Sessions that build the full detailed graph |
| `search-v1.sqlite`            | Normalized source and chunk text with trigram indexes                    | `hybrid` and `text` searches                |
| `duplicate-unit-cache.sqlite` | Tokenized duplicate-detection units per file                             | Duplicate analysis on a `disk` index        |

### Manifest

- Holds, for each indexed file: its `mtime:size` signature, its Git signature (blob id and raw size), its outgoing edges, its public surface, and its module row's owner when known. It also holds the publication ID, the indexed commit, records for the next Git reconciliation (dirty, flagged, submodule, and symlink paths), the discovery configuration hash, the build options (cache mode, `cacheStrict`, native runtime and implementation fingerprints, discovery globs, language extensions), the graph options, the resolver fingerprint, declared namespaces and packages, and JSON import candidates.
- Load: the manifest needs a supported format version, a project root, and an implementation fingerprint, and every stored path must stay inside the root.
- An update build rewrites it when anything changed. A build with check **keys** reads it and never rewrites it.
- Compact JSON with one entry per indexed file, written to a temporary file and then renamed. Pretty-printed manifests from earlier versions still load.

### Module rows

- `index-cache.sqlite` holds one row per indexed file: its project-relative path, its key, the format version, and the extracted module (symbols, scopes, imports, exports, and per-file facts), Brotli-compressed.
- Key: the content signature (Git blob id and size, or content hash), the native runtime and implementation fingerprints, and, when set, the language extensions, `--resolve-node-modules`, the resolution hints, the resolver fingerprint, and the scope manifests that govern the file.
- A row is used only when its key and format version match. For a project build, the row must also belong to the publication named by its manifest entry. A build keeps that owner only when it verifies that it can use the row again.
- A build writes rows before it publishes the manifest. If any row write fails, the build still returns its index but keeps the previous manifest and snapshot. After a stop or failure, the next build extracts files whose rows do not belong to the published manifest, even when the source did not change.
- If both the manifest and snapshot are lost, the next project build extracts the files again instead of using the cached rows.
- A build over a list of files keeps the rows of the files it omits, because an omitted file can still exist. It deletes the row of a file that one of its own existence probes proves missing, so that a file that returns counts as an addition. A C++, C#, Java, Kotlin, or PHP file keeps its row while a live file of its language group is outside the list, because importers outside the list read the deletion from that row. A live, unmapped `.h` file can be C++ for this check.
- When a file-list build collects fresh edges for a reused module, it extracts the module again if a file edge matches an unresolved import or re-export. A target can be outside the list or already cached by another list, so its return does not always cause a cache miss.
- A build over a list of files reads the manifest and never rewrites it. It protects project rows for unchanged Git content. Rows that a list writes can be used by other file lists, but not with manifest edges or by a project build.
- Bounds: one row per indexed file. After each manifest write, the rows of files that are no longer indexed are deleted, and the database is compacted after 100 or more deletions. `memory` mode holds at most 5,000 rows per process.

### Project snapshot and Bloom filters

- `project-index-snapshot.json` holds the file graph, publication ID, file signatures and row keys, project manifests, C# project `Using` items, analysis summary, and modules without a recorded row. It is Brotli-compressed JSON despite its name.
- Snapshot identity: a SHA-256 of the file signatures, resolver configuration, bindings to unlisted Python files (including evidence of none), C# project `Using` items, scope manifests, graph options, and native runtime and implementation fingerprints. The detailed graph and search store also use this identity. It does not include the publication ID.
- An update can use the snapshot only when it belongs to the publication in the manifest. If no file changed, the snapshot can supply the whole index. Otherwise the build can use modules whose keys and owners agree with the snapshot and manifest. It computes no new key for these modules.
- If a scope manifest's content changes under the same non-strict file signature and a reused row still uses the old scope, the build does not write a new snapshot so the next build checks the row against the new scope.
- `bloom-filters.json` holds one Bloom filter of identifiers per file, sized for 1% false positives (1,000 to 1,000,000 bits, 1 to 10 hash functions). A filter is used only while its file's signature and the implementation fingerprint match. Reference, definition, and call-compatibility lookups use the filters to skip files that cannot contain a name.
- After the manifest is published, the build writes each compressed file to a temporary file and then renames it. A failed write does not fail the command.

### Detailed graph file

- `detailed-symbol-graph.bin` is written by sessions with `disk` (one-shot CLI commands, MCP, `createAgentSession`) after they build the full detailed graph. A detailed graph built outside a session (`graph --symbols-detailed`, and the limited graph of `impact`) is never written.
- Format: a header, a SHA-256 of the whole file, and a Brotli payload of typed columns that stores each file once as a project-relative path.
- Load: the checksum, the format version, the implementation fingerprint, and the project snapshot identity must match, and every file must be indexed and inside the root. A load builds the graph without parsing source. Only little-endian hosts load it.
- Any change to the snapshot identity invalidates it, so every file change rebuilds it. The next write deletes a `detailed-symbol-graph.json` file from an earlier version.
- Bounds: one file. The column format persists graphs of millions of edges. A graph that cannot be encoded is not written (a debug-level log names the reason), and the command keeps the graph it built.

### Search store

- `search-v1.sqlite` is written by the first `hybrid` or `text` search of a session with `disk`, including the MCP startup warmup. With `memory` or `off`, searches use an in-memory matcher.
- It holds the normalized source and chunk text of every indexed file, with two trigram indexes: one over the normalized text, and one over the same text without spaces, so a term that spans word boundaries is an index lookup. Each file's chunk text is one compressed block; a search decompresses it only for the snippets that it returns.
- Freshness: the store records the snapshot identity and a source identity per file, and a search updates only the changed, added, and deleted files. A schema, normalizer, or chunker change, or a different project root, rebuilds it from source. A damaged store moves to `search-v1.corrupt.sqlite` and is rebuilt. A store from a newer schema, or a symbolic link at its path, is not used.
- `CODEGRAPH_DISABLE_QUERY_SIDECAR=1` turns it off.
- It holds source text: treat it as sensitive, use `--cache off` to avoid it, and stop codegraph before you delete it.

### Duplicate units

- `duplicate-unit-cache.sqlite` is written by duplicate analysis on a `disk` index; see [CLI commands](#cli-commands) and [MCP tools](#mcp-tools) for the callers. `drift` always builds with `off` and uses none.
- One row per file and unit-collection variant, keyed by the file's content signature. The variant covers the format, the tokenizer revision, the cache epochs, the project root, the language extensions, the native runtime, and the token and window settings.
- Bounds: twice the indexed file count, at least 5,000 and at most 100,000 rows, newest first. Rows written more than 30 days ago are deleted. `memory` mode holds at most 2,048 entries and 64 MiB per process.

## Graphs

| Graph                 | Nodes and edges                                                                                                                                                                                                        | Built from                                                                                                                                                                                                                            | Persisted                                                                           |
| --------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------- |
| File dependency graph | Project files; one typed edge per resolved import, include, or link, to a file or an external target                                                                                                                   | Each file's module specifiers, resolved during indexing, plus `package.json` workspace dependency edges and AngularJS edges ([How it works](./how-it-works.md#resolution-and-graph-construction)), with forward and reverse adjacency | Per-file edges in `manifest.json`; the whole graph in `project-index-snapshot.json` |
| Basic symbol graph    | Every indexed definition, plus one node per import binding; an edge from each binding to the definition it resolves to (to every export for a namespace import)                                                        | The project index                                                                                                                                                                                                                     | Never                                                                               |
| Detailed symbol graph | The basic graph plus call (`calls`, `instantiates`), membership (`member_of`), type hierarchy (`extends`, `implements`, `trait`, `mixin`, `overrides`, `implements_member`), and reference (`uses`, `decorates`) edges | Per-file passes over each file's syntax tree and the index, then one cross-file phase                                                                                                                                                 | `detailed-symbol-graph.bin`, full graph only                                        |
| SQL artifact graph    | SQL files, statements, and object candidates, with statement facts                                                                                                                                                     | The SQL files that `graph --json --sql-artifacts` lists, on each call                                                                                                                                                                 | Never                                                                               |

`graph`, `artifact`, and the viewer turn these graphs into Mermaid, DOT, JSON, or SQLite output, which is not part of the cache.

### File dependency graph

- Built with every index, so each index-backed command has it at once.
- After an edit, an update build collects the edges of the files it extracts again and keeps the manifest edges of the other files. A rebuild in the [staleness table](#what-makes-the-cache-stale) collects every edge.
- `graph` (Mermaid, DOT, JSON) and `cycles` with scan roots build it from the listed files on each call, without an index or a cache.
- Read by `deps`, `rdeps`, `path`, `cycles`, `unresolved`, `hotspots`, `inspect`, `orient`, `affected`, `impact`, `review`, `explore` (paths and blast radius), `drift`, `graph`, `artifact`, the viewer, and the MCP tools `file_deps`, `path`, `orient`, `explore`, `impact`, and `review`.
- [Graph delta](#graph-delta) reports its changes between two builds.

### Basic symbol graph

- Built in memory from the index when a caller needs it, again for each new index.
- Read by `search` in `hybrid`, `symbol`, and `graph` modes (the MCP startup warmup builds it), `graph --symbols`, `graph --symbols-only`, and `graph --sqlite` without `--symbols-detailed`. A session that already loaded the detailed graph serves that graph instead.

### Detailed symbol graph

- A one-shot command builds it in full, unless `detailed-symbol-graph.bin` matches the current snapshot identity.
- A long-lived session (`createAgentSession`, `mcp serve`, `server start`) with `memory` or `disk` keeps each file's part of its last build with what that part read from other files: their module facts and syntax, the names it looked up in shared tables, and the disk paths it probed. The next build runs again only the parts whose inputs changed, then reruns the cross-file phase, so the result equals a full build of the same index.
  - This applies when every indexed file is TypeScript, TSX, JavaScript, a Vue or Svelte component, or Python. Files that the detailed passes skip (styles, markup, documentation, SQL, Terraform, JSON) do not count. A file in any other language keeps the session on full builds.
  - The session also builds in full on its first build (also the first build after it loaded `detailed-symbol-graph.bin`), after a change to a project manifest or `codegraph.config.json`, when a part's answer could depend on earlier queries (an `export *` cycle) or its file could not be read, when a reused part lacks a fact that the cross-file phase needs, and after a failed incremental build.
  - The kept parts stay in memory for the session's lifetime: about 50-60 MiB on Django (about 3,500 files). `cache: "off"` sessions and one-shot commands keep none.
- Loaded at once by the CLI commands `callers`, `callees`, `supertypes`, `subtypes`, `implementations`, `explain`, `packet`, `rename-preview`, `refactor-plan`, `artifact`, `explore` (source packets), and the viewer.
- MCP builds it on the first call that needs it (see [MCP tools](#mcp-tools)), or at startup with `--warmup-symbols`, or on `refresh_index` with `warmup: "symbols"`.
- Built on each call and never persisted: `graph --symbols-detailed` (with `--symbols-detailed-scope`, `--symbols-detailed-max-edges`, and `--symbols-detailed-members-only`), and `impact`, which limits it to the changed symbols' files and 10,000 edges and builds it only when a change maps to symbols.

### Graph delta

- `graph-delta` and `buildGraphDelta` report topology changes from the recorded file graph to the current working tree. Unfiltered reports include sources whose outgoing edges moved without a source edit.
- The recorded side comes from the last update build that wrote the manifest, not from the `--git-base` revision. Without `--cache disk`, `graph-delta` does not update that baseline, so the same changes remain until a disk build records them. With `--cache disk`, a failed manifest write reports `requiresFullGraph`; reload with a writable disk cache before applying later deltas.
- Without a manifest, every edge of a named file counts as added. With no selection, the initial report includes the whole current graph.
- A Git range or file selection works when it names every changed edge owner. If it misses an owner, project-wide edges change, or the previous graph is unknown, the report has `requiresFullGraph: true` and empty edge lists: reload the full graph instead.

## Sessions and MCP freshness

- A session (`createAgentSession`, `mcp serve`, `server start`) builds its index once and serves it from memory until something drops it: `invalidate()`, an `auto` refresh, the file watcher, or `refresh_index`.
- It keeps in memory: the file list with each file's size and modification time, the discovery configuration hash, the project index (modules, file graph with adjacency, Bloom filters, and the syntax trees that the build parsed), the basic and detailed symbol graphs once loaded, the detailed graph parts above, the duplicate analysis, an open search store, and up to 100 cached search responses. Query-time syntax caches have their own bounds; see [How it works](./how-it-works.md#semantic-navigation-and-impact).
- Freshness scan: lists the project (from the manifest and Git when that is trustworthy, otherwise in full), hashes the discovery configuration, and compares each file's size and modification time with the snapshot. A result is reused for 5 seconds.
- `freshness.policy`: `check`, the `createAgentSession` default, reports `stale` and keeps the snapshot; `auto`, which MCP uses, rebuilds when at most 50 files and 2,000,000 bytes changed and reports `stale` otherwise. `manual` validates the initial disk load and reports `unchecked` for later freshness checks.
- The scan is skipped under `manual`, while a result is less than 5 seconds old, for `get_file` without `includeGraphContext`, and for `refresh_index`. On Windows with a local project root, it is also skipped while the MCP file watcher has stayed quiet since a scan or build that matched the disk and began less than a minute ago.
- The MCP file watcher rebuilds the index in the background after a change burst, also past the `auto` limits; `--no-watch` turns it off. See [File watcher](./mcp.md#file-watcher).
- `refresh_index` drops the snapshot, the search store handle, and the cached responses, but keeps the detailed graph parts. `warmup: "base"` rebuilds the index at once and `"symbols"` also the detailed graph; the default `"off"` leaves the rebuild to the next call. It deletes no cache file: the rebuild checks them.
- Startup warmup and the shared stdio owner are in [Session lifecycle](./mcp.md#session-lifecycle). Session choice is in [Agent workflows](./agent-workflows.md#session-management).
- One-shot CLI commands keep no session between runs: each run checks the disk cache again.

## Contributor notes

Internal rules moved from [How it works](./how-it-works.md) so the user guide stays concise.

### What Git does not report

With Git and default cache validation, a clean diff skips reading tracked files. Because `git diff` omits some changes, updates explicitly verify these cases against the manifest:

- **Flagged files (`assume-unchanged` / `skip-worktree`):** Tracked files marked with these flags do not appear in diffs. Updates verify currently flagged and previously recorded flagged files by `mtime:size` (or existence when absent).
- **Submodules:** A diff shows only one gitlink per submodule. Updates inspect changed submodules and any submodule previously recorded as dirty.
- **Line endings:** With `core.autocrlf` or `text`/`eol` attributes, Git reports an EOL-only edit as clean. Signatures include raw byte size, so any signature check catches it. A clean update does not stat tracked files, so an EOL-only edit waits for the next change or cold build.
- **Case-only renames:** On case-insensitive filesystems, updates check manifest keys and diffs against Git's listed spelling. One file never holds two spellings (such as `Foo.ts` and `foo.ts`).
- **Symlinks:** Git misses files inside symlinked directories and some target changes. Updates screen recorded and changed links, keep safe in-root targets, and exclude links to directories from source files.

Known limits of incremental change detection:

- A flag set inside a submodule's own index is not seen.
- An EOL-only rewrite of an otherwise unchanged file waits for the next edit or a cold build.
- Many absent flagged files inside an existing directory cost one existence probe each per update.
- Git tracks a committed Windows junction as a directory. Retargeting it outside the root appears only on a cold build.
- Retargeting a symlink to a directory whose same-named files share the old `mtime:size` waits for a signature check or `--cache-strict`.
- Index builds are not atomic filesystem snapshots. If files change during a build, repeat the update.

Use `--cache off` (`cache: "off"`) for a cold build without these limits, or `--cache-strict` (`cacheStrict: true`) to re-hash content and rediscover every file.

### When an importer is extracted again

A cached module is keyed by its own content, but its imports depend on other files. A warm build extracts a module again when:

- The module itself changed.
- A resolved import or re-export target was deleted or disappeared.
- A newly added file could match one of its specifiers (by stem, filename, directory `index`, or Sass partial).
- Its public surface changed (for direct importers, and transitively along re-export chains). The public surface covers exported names, kinds, and re-export sources; body, parameter, and position edits re-extract only the edited file.
- It uses declaration-based imports (C#, Java, Kotlin, PHP, C++, or Rust) and a file it depends on changed.
- It is a Python file importing from a package where a submodule was added or removed, or `pkg/__init__.py` changed.
- A governing `go.mod`, `go.work`, `composer.json`, or Maven/Gradle build file changed, was added, or was deleted (subject to discovery and `cacheStrict`).

Star-import bindings expand fresh from each target's current exports on every build, so unchanged importers see new star exports without re-extraction. Stale importer rows are deleted before re-extraction so failed writes cannot leave outdated rows behind.

For C#, Java, and Kotlin, builds gather namespace and package facts before resolving imports. C# scan candidates enforce an 8 MiB limit; oversized candidates leave alias and static-using lookups partial.

### Implementation notes

- **Deterministic ordering:** Files, modules, and graph edges are always ordered by path in UTF-16 code-unit order, so cold, memory, and disk builds match.
- **Windows native cache:** Installed packages on Windows copy the verified `.node` file to `%LOCALAPPDATA%\codegraph\native-cache\v1` so upgrades do not overwrite mapped binaries. Local workspace builds bypass this cache.
- **Query-time syntax cache:** Syntax trees live in a bounded in-memory LRU cache. A small fingerprint per queried file prevents mixed snapshots; if a file changes or disappears after eviction, the query fails and asks for a rebuild.
- **Framework graph-time edges:** AngularJS `angular.module(...)` registrations, controllers, dependency-injection names, and `templateUrl` paths are stored per file and linked as heuristic edges during graph assembly so cold and warm builds match.
- **Dynamic-import adapters:** Opt-in dynamic-import heuristics live in shared adapters behind `extractDynamicImportSpecifiers(...)` and never execute source code.
