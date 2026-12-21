# MCP Server

codegraph can run as a Model Context Protocol server so tool-capable agents can query repo structure without spawning a new CLI process for every follow-up.

Use MCP when an agent will make repeated explore, navigation, search, packet, review, or artifact queries. Use normal CLI commands for one-off local inspection or when your agent runtime does not expose MCP tools.

## Start the server

Stdio is the default transport. Each CLI subprocess is a protocol bridge to one compatible project owner:

```bash
codegraph mcp serve --root . --stdio
```

- Same physical project root, configuration, runtime and security policy reuse one index, worker pool and watcher. Worktrees remain separate.
- The owner uses a loopback endpoint on an available port and the verified `.codegraph/server.json` lifecycle. A bridge disconnect does not stop it; an inactive automatic owner exits after 30 minutes.
- Automatic owners keep their merged startup configuration; configuration or installed-code changes require `codegraph server stop --root /path/to/repo`, then reconnect. Source edits remain live. Requests are never automatically replayed.
- `serveCodegraphMcp` library calls remain in-process; `mcp serve --port` remains a directly managed HTTP server.
- Owner startup/shutdown contention retries for 90 seconds, then returns a busy error with a retry instruction.
- HTTP shutdown drains active responses, then closes idle keep-alive connections; health polling does not keep an owner alive.
- Stdio and workspace calls revalidate their root aliases and captured owner's authenticated lifecycle identity after connection setup, immediately before dispatch. Changed aliases or replaced endpoints fail without replay. An owner that is still running but slow to answer gets up to 15 seconds to prove its identity, and one that has exited fails the call at once.
- `codegraph mcp serve` does not check the npm registry. At startup, it can read a fresh upgrade notice that `codegraph doctor` or `codegraph status` cached. It reports that notice in the server `description`.

### Select multiple repositories

Before loading project configuration or starting analysis, `codegraph mcp serve` checks non-Git roots for independent Git repositories and requires a project selection when scope cannot be established. An unscoped stdio or HTTP server still initializes and lists the usual tools, but every tool call returns the scope error logged at startup. It does not start an owner, watcher, or index, and writes no project cache.

Restart with `--root <project>` to select one project, `--workspace <config>` to select multiple projects over stdio, or `--allow-parent-root` to explicitly allow whole-root indexing. For example, to serve multiple repositories:

```bash
codegraph mcp serve --root /path/to/workspace --workspace workspace.json
```

```json
{
  "projects": [
    { "id": "app", "path": "app" },
    { "id": "lib", "path": "lib" }
  ],
  "dependencies": [{ "from": "app", "to": "lib" }]
}
```

- Config and project paths stay inside `--root`, including resolved symlinks. The config allows at most 64 projects and 1,000,000 bytes. Physical aliases reuse one project; distinct worktrees do not.
- `workspace_projects` lists configured projects and explicit dependency relationships. These relationships are configuration evidence, not inferred symbol-level links.
- Workspace selection and dependency declarations are loaded at startup; restart the workspace bridge after changing them. Each owner tracks edits within its selected project independently.
- Every deduplicated alias keeps its declared path. A changed secondary alias fails its fan-out project group; explicitly selecting the unchanged canonical declaration remains usable. A changed canonical root invalidates all declarations in its group.
- `search` and `workspace_symbols` query all selected projects unless `project` selects one. Other tools require `project` or a returned project-qualified handle/path.
- Results stay grouped in config order. Fan-out runs at most two projects per call; at most four calls are admitted. Freshness, omissions and errors stay per project; pending, truncated or degraded analysis, including nested `packet_get` coverage, is never complete.
- Workspace errors retain server URLs, failure reasons and recovery instructions; absolute filesystem paths are redacted.
- Each project uses its own configuration and the same owner as a standalone client. The router never builds a parent-root index.
- Caller-facing root metadata stays logical, including nested `packet_get` packets and `refactor_plan` rename previews. Source text and arbitrary data are not rewritten.
- Intentional whole-root indexing requires `--allow-parent-root`, not a workspace. Existing Git monorepos, submodules, subdirectory roots and non-Git single projects keep their scope. A filesystem root such as `E:/` or `/` that no Git project owns requires project selection without a scan.
- Preflight limits are 128 ancestors, 512 directories, depth 16, 16,384 entries, 512 KiB of entry names and 2 seconds between I/O operations. Exhaustion reports unknown scope, not a complete inventory; these are not index-size limits.
- Preflight checks Git markers at dependency, cache and build directories before pruning their contents. Git metadata itself stays opaque.

### Manage HTTP lifecycle

For one reusable repo-local HTTP server, use the lifecycle wrapper:

```bash
codegraph server start --root /path/to/repo
codegraph server status --root /path/to/repo --json
codegraph server stop --root /path/to/repo
```

`server start` serializes lifecycle changes, launches `mcp serve`, waits for a same-root process and startup identity proved by a challenged `/health` response, then records the process at `.codegraph/server.json`. It defaults to `127.0.0.1:7331`; use `--host` explicitly for a non-loopback bind, `--replace` only to restart a live server for the same root, and `--startup-timeout-ms <1-86400000>` when the process needs more than the 15-second default to start answering `/health`. The index warmup runs in the background after that and does not count against the timeout.

`server start --json` emits `status: "started"`, the registry fields, and `update`. `server status` retries challenged HTTP health checks for up to 15 seconds while the registered process is running, reports a process that has exited as stale at once, and reports a verification remedy instead of removing metadata for an unreachable or identity-mismatched server. `server stop` removes only confirmed stale metadata or signals a Codegraph process whose proven health identity matches the registry.

The v2 registry contains process metadata and a non-secret credential ID; the secret stays in the per-user Codegraph state directory, outside the project and separate from package files and compiler cache data. A live v1 registry is never signaled, so stop its old process manually before a new start.

`server start`, `server stop`, and automatic owner startup serialize through a per-user kernel lock and a renewed `.codegraph-server.lock` lease; see [Shared MCP HTTP server](./cli.md#shared-mcp-http-server) for lease recovery, the lease-only fallback, and busy errors.

Use `mcp serve` directly when another process manager owns the server:

```bash
codegraph mcp serve --root /path/to/repo --port 7331
```

The server answers `initialize` and `tools/list` as soon as it is serving, then builds the base session cache and the search index in the background (the default, `--warmup`). Pass `--warmup-symbols` to also build the detailed symbol graph in the background, or `--no-warmup` to build nothing up front:

```bash
codegraph mcp serve --root . --stdio --no-warmup
codegraph mcp serve --root . --port 7331 --warmup-symbols
```

If a client forcibly kills a disposable discovery probe during startup, the operating system releases its lifecycle lock, so the next lifecycle command or client recovers its local lease without waiting for expiry.

With `--no-warmup`, the first tool call that needs the index starts the build. In every mode, `search`, `explore`, `orient`, `get_file` with `includeGraphContext`, `review`, `packet_get`, `workspace_symbols`, and `impact` wait for a running build for at most `--index-wait-ms` (default 15000) and then answer `index_building`; every other tool waits for the index without a limit. See [Cold start and `index_building`](#cold-start-and-index_building).

The server also watches the project for file changes and refreshes the index in the background. Pass `--no-watch` to turn that off; see [File watcher](#file-watcher).

The shared HTTP endpoint is `http://127.0.0.1:7331/mcp`. HTTP binds to `127.0.0.1` by default; pass `--host <host>` only when another machine or container must reach it.

Stdio servers exit when the client closes stdin, when an IPC parent disconnects, or after `--idle-timeout-ms` of inactivity (default 30 minutes; `0` disables the idle timer). The CLI option is valid only with `--stdio`; HTTP transport has its own 30-minute idle session eviction.

HTTP protocol sessions track last activity, cap concurrent legacy sessions (default 32), and evict idle sessions on a timer (default 30 minutes). Capacity and idle eviction skip sessions with in-flight requests or open SSE streams; when every slot is active, a new `initialize` receives an actionable JSON-RPC capacity error instead of evicting a working client. Request validation errors return a 4xx response while leaving the session usable; explicit `DELETE`, idle eviction, and an actual transport close remove the session.

Each MCP server permits four concurrent tool calls by default across every HTTP request and protocol session; a saturated server returns a retryable busy error rather than queueing unbounded work. The programmatic server options `mcpToolConcurrency`, `httpBodyTimeoutMs`, and `mcpToolTimeoutMs` tune concurrency, the 30-second HTTP request-body deadline, and the 5-minute per-tool execution deadline; an HTTP body that misses its deadline receives `408 Request Timeout`, while an expired tool call is aborted and names its configured limit. Completed legacy requests refresh session activity before idle eviction is considered.

`mcpIndexWaitMs` (CLI `--index-wait-ms`) bounds only the wait of those tools for an index build, not the tool call itself; see [Cold start and `index_building`](#cold-start-and-index_building).

Client cancellation returns promptly, but does not discard shared index or artifact work. A cancelled call continues to occupy its concurrency slot until its underlying operation settles, preventing a burst of abandoned requests from exceeding the configured resource bound; the MCP SDK aborts the individual in-flight HTTP request when its response socket closes without closing the shared protocol session. Shutdown rejects new calls and waits for active work, for the startup warmup, and for every index load that a call started, including one whose call stopped waiting or failed, before invalidating shared session resources.

Use stdio for a client-owned subprocess. Use HTTP for one long-running codegraph process per repository, then point every MCP-capable IDE, terminal, or agent client at the same local URL. Exact config keys vary by client, but the MCP settings should use HTTP/Streamable HTTP transport plus the `/mcp` URL instead of a `command`/`args` stdio launch.

codegraph uses the official MCP SDK v2 to serve current 2026-07-28 clients while retaining compatibility with 2025-era clients. MCP protocol connections and HTTP protocol sessions keep separate transport state, but all share the server's one warm codegraph analysis session for the configured root. Tool request schemas set `additionalProperties: false` and reject unknown fields with an actionable invalid-parameter error instead of silently ignoring typos.

Malformed tool arguments return JSON-RPC `-32602`; unknown tool names return typed JSON-RPC method errors. Expected execution failures, including missing files, out-of-root paths, and read-only build refusal, return a `tools/call` result with `isError: true` and sanitized/redacted path text rather than a protocol internal error.

HTTP enforces Host and Origin policies. A missing `Origin` is accepted for non-browser clients; unapproved, malformed, and opaque origins are rejected. This is not authentication: binding `--host` to a non-loopback address exposes an unauthenticated endpoint intended only for trusted networks or containers.

## Runtime identity and updates

The MCP initialize response advertises the codegraph package version captured when the server starts. MCP tool calls share one cached checker that reads captured package metadata at most once every 30 seconds and emits a deduplicated stderr warning when the installation changes or is unavailable. The health endpoint uses its own cached silent checker, so a health call and a tool call can each read package metadata in the same interval without failing the request or terminating the server.

On Windows, installed-package servers map the verified native addon from `%LOCALAPPDATA%\codegraph\native-cache\v1`, not from npm's package directory. An old server may therefore remain healthy after npm installs a new release, but it must be restarted to use the new JavaScript runtime and cache identity.

The published CLI and MCP runtime is a self-contained bundle rather than a set of lazy content-hashed chunks. This prevents an in-place package upgrade from deleting code that an already running server has not loaded yet; restart the client after an upgrade to select the new runtime.

A server that keeps running through an upgrade can still need a module that the upgrade removed. The tool call then returns `isError: true` with a message that the codegraph package changed on disk and the MCP server must be restarted, in place of Node's `Cannot find module` text.

Run `codegraph doctor` in the installed release to inspect `native.origin`, `native.update`, and any stale npm retirement siblings. `updateSafeForCurrentProcess` describes only the process running doctor; it does not prove that no other process or filesystem service holds a package file.

## Tools

The server exposes the same bounded primitives as the CLI and library session layer:

- `orient`: compact first-turn repo context.
- `search`: deterministic ranked search across paths, symbols, chunks, SQL objects, and graph context. Its response separates `omittedCounts.results` from bounded indexed-text retrieval through `limits.indexedTextChunks`, `candidateCounts.indexedTextChunks`, and `omittedCounts.indexedTextChunks`; `candidateCounts.indexedTextChunksLowerBound` marks lower-bound candidate counts.
- `explore`: one hybrid search plus context from top results; not a first-step planner.
- `packet_get`: bounded evidence packet by file path, symbol name, SQL object name, or stable target.
- `workspace_symbols`: deterministic symbol-identity lookup with exact locations and composable filters; use `search` for hybrid path, prose, SQL, snippet, or graph evidence.
- `rename_preview`: read-only semantic rename planning by portable symbol handle; filename results are suggestions only and no apply tool exists.
- `refactor_plan`: one-snapshot refactor evidence packet by search, workspace-symbol, review, or impact handle; optional rename evidence stays read-only and authoritative.
- `calls`: grouped semantic callers or callees plus exact callsites by portable symbol handle; pass `direction: "callers"` or `"callees"`. Use `refs` for all references and `file_deps` for file-level dependencies.
- `type_hierarchy`: proven supertype or subtype relationships by portable symbol handle; pass `direction: "supertypes"` or `"subtypes"`.
- `implementations`: proven type or supported interface/trait-member implementations without same-name inference.
- `get_file`: bounded project file read with `offset`/`limit` line pagination, exact `number<TAB>line` content, and optional direct graph context.
- `get_symbol`: resolve a stable search or explain handle.
- `goto`: definition lookup by portable handle, qualified `file::symbol` path, or file position.
- `refs`: references by portable handle, qualified `file::symbol` path, or file position. Collection `limit` defaults to 25 and caps at 500 (`DEFAULT_MCP_COLLECTION_LIMIT` / `MAX_MCP_COLLECTION_LIMIT` in `src/mcp/tools.ts`). The response pairs `references` with `limit`, `totalSeen`, `truncated`, and `omitted`; `truncated` is exact because the lookup probes one reference past the limit. When truncated, `totalSeen` and `omitted` are lower bounds from the bounded probe, not full corpus-wide counts. Successful results also include `referenceCoverage`: `complete` means every statically linked candidate known to the current index was checked, while `partial` identifies one or more of `parser_degraded`, `parse_error`, `unresolved_import`, `strategy_unavailable`, `name_equivalence_unavailable`, `unindexed_trait`, and `truncated` reasons, in that order, plus any known affected files. For non-SCSS definitions, any ERROR/MISSING region in a candidate or scanned file makes coverage partial regardless of its contents. `strategy_unavailable` means that an applicable reference strategy could not prove all candidate sites, such as when a required scan did not run or a member access had an unknown receiver type. `name_equivalence_unavailable` means that a name-equivalence decision could not be verified. `unindexed_trait` means that a PHP class composes a trait no indexed declaration names, which may declare the searched name. This scope does not certify unknown dynamic or bare imports. Resolved named and default import declaration references use top-level `importBinding` to identify `imported` source-name tokens and distinct `local` alias/default tokens.
  A non-code target, such as a synthetic JSON default export reached through an import, returns an empty `refs` result rather than an execution error; `goto` can still resolve its module identity.
- `file_deps`, `path`: dependency navigation; pass `direction: "deps"` or `"rdeps"` to `file_deps`. `file_deps` uses the same collection `limit` default 25 / max 500 as `refs`. `file_deps.file` accepts a portable symbol handle or qualified symbol path and traverses its declaring file. `dependencies`/`reverseDependencies` carry the same `limit`/`totalSeen`/`truncated`/`omitted` metadata as `refs`, so a capped prefix is always distinguishable from a complete result; when truncated, `totalSeen` and `omitted` are lower bounds from the bounded probe, not full graph-wide counts.
- `impact`: compact git-range impact analysis (`format: "compact"`, `impacted`, diagnostics). Bounded by default. Each `changedSymbols[]` entry has `functionScoped: true` for a local or parameter of a function, lambda, or comprehension; skip those when you follow up with `refs` or `calls`.
- `review`: git-range review report (`riskSummary`, `reviewTasks`, candidate tests). MCP is a bounded transport: `projectFiles`, `changedFiles` (including per-file `symbols`), `graphDelta`, and `candidateTests` are capped at the response's `limits` with exact per-collection `omittedCounts`, and `summary` totals stay accurate for the full report. Library callers that need the complete unbounded report call `buildReviewReport` directly instead of going through MCP.
- `query_sqlite`: bounded read-only SQLite artifact query with freshness metadata. Row `limit` defaults to 100 and caps at 500 (`src/sqlite/row-bounds.ts`).
- `refresh_index`: invalidate the in-memory session and optionally rebuild the base or symbol snapshot. The session keeps the previous index's query views (up to the query-cache budget) for the next build to reuse.
- `artifact_build`: artifact creation, available only with write access enabled.

## Per-tool schema summary

Compact contracts for high-traffic tools (`src/mcp/tools.ts`). Write gating: only `artifact_build` requires write access (`--allow-build`); all others are read-only.

| Tool             | Required | Key enums / fields                                                                | Defaults                                                       | Maxima                                  | Write gate            |
| ---------------- | -------- | --------------------------------------------------------------------------------- | -------------------------------------------------------------- | --------------------------------------- | --------------------- |
| `search`         | `query`  | `mode`: hybrid\|symbol\|path\|text\|graph\|sql; optional `from`, `depth`, `limit` | `depth` 1, `limit` 20                                          | `depth` 5, `limit` 100                  | no                    |
| `explore`        | `query`  | optional `limit`, `maxPackets`, `maxPaths`, `includeSource`                       | `limit` 5, `maxPackets` 3, `maxPaths` 3, `includeSource` false | `limit` 50, packets/paths 10            | no                    |
| `packet_get`     | `target` | optional `maxSymbols`, `maxSnippets`, `maxDuplicates`                             | (unset uses server defaults)                                   | symbols 200, snippets 50, duplicates 20 | no                    |
| `query_sqlite`   | `query`  | optional `params[]`, `limit`                                                      | `limit` 100                                                    | `limit` 500                             | no                    |
| `refresh_index`  | (none)   | optional `warmup`: off\|base\|symbols                                             | (omit = invalidate only)                                       | -                                       | no                    |
| `artifact_build` | (none)   | optional `outDir`, `sqlite`, `graphJson`, `report`, `questions`, `force`          | -                                                              | -                                       | yes (`--allow-build`) |

`refs` / `file_deps` collection limits: default 25, maximum 500. Legacy alias tool names are accepted by `tools/call` but omitted from `tools/list`.

For MCP `explore`, `includeSource` defaults to `false`: source-bearing packets dominate response size, while anchors and follow-ups identify the focused source request to make next. In this repository, the default MCP response fell from 140,966 bytes and 7,956 ms to 13,168 bytes and 1,537 ms, about 10.7x smaller and 5.2x faster. This differs intentionally from the CLI, where `codegraph explore` includes inline source by default because a human reads that output; pass `--no-source` to omit it, or pass `includeSource: true` to MCP when source is needed.

## Session lifecycle

MCP keeps one codegraph session warm for the configured root. That makes follow-up calls cheaper than separate CLI invocations. `mcp serve` builds the base session cache and the search index in the background once it is serving, so a cold discovery-and-build cost no longer delays `initialize` or `tools/list`. Pass `--no-warmup` to build only when a tool call needs the index, or `--warmup-symbols` to also build the detailed symbol graph.
After an edit, the first call that reads the detailed symbol graph (for example `calls`, `rename_preview`, `refactor_plan`, `type_hierarchy`, `implementations`, `artifact_build`, or `refresh_index` with `warmup: "symbols"`) rebuilds it incrementally when every indexed file is TypeScript, TSX, JavaScript, a Vue or Svelte component, or Python: only the files whose recorded inputs changed run again, and any doubt rebuilds it in full. Other projects rebuild it in full, and so does the first build after the server loaded the graph from `detailed-symbol-graph.bin`. The kept per-file parts stay in memory while the server runs (about 50-60 MiB on Django). [Caching and graphs](./caching-and-graphs.md#detailed-symbol-graph) lists what triggers a full build.
On the first `tools/call`, codegraph can emit `notifications/message` and, when the request includes `_meta.progressToken`, `notifications/progress` before the final result. Stdio carries them inline, and modern Streamable HTTP clients that accept `text/event-stream` receive them as a stream.

The `startup_timeout_ms = 20000` Codex example below is enough for a large repository: the server answers `initialize` at once and no longer builds before it serves. A client's per-request timeout is what a cold build can exceed, and [Cold start and `index_building`](#cold-start-and-index_building) keeps each request inside it.

Text and hybrid searches reuse a prepared handle for `.codegraph/cache/index-v1/search-v1.sqlite` and cache identical responses by snapshot identity and request options. A detected refresh or explicit `refresh_index` closes the handle and clears cached responses before the next snapshot.

If the sidecar is busy or unavailable, MCP uses the same exact in-memory matcher. [Caching and graphs](./caching-and-graphs.md#search-store) explains the search cache.

Use `refresh_index` to rebuild the snapshot, reset SQLite artifact state, or recover after a change burst exceeds automatic limits (the [file watcher](#file-watcher) rebuilds in the background after such a burst unless `--no-watch` is set). Concurrent refresh, artifact build, automatic SQLite artifact refresh, and file watcher refresh operations serialize per MCP server, so each bundle is written consistently and no two index builds overlap. With write access, `query_sqlite` refreshes codegraph SQLite artifacts after small edits; otherwise it refuses stale rows. `artifact_build` refuses stale indexes, so run `refresh_index` after large change bursts.
A session created with `freshness: { policy: "manual" }` (only possible when a library caller passes its own session to `createCodegraphMcpHandlers`) reports `freshness.state: "unchecked"`. It records no file signatures, so it cannot check a SQLite artifact or build a new one: `query_sqlite` rejects a stale artifact with that explanation, and `artifact_build` fails. Rebuild the artifact from a session whose policy is `check` or `auto`, for example with `codegraph artifact --sqlite`.
`get_file` reads live bytes from disk after path confinement. It does not require a fresh index; only an explicit `includeGraphContext: true` checks indexed freshness and adds direct graph context, so returned file bytes and `totalLines` remain live even when `freshness` reports stale context.
Tool schemas are flat JSON objects for broad client compatibility; argument combinations such as `refs` handle-vs-position mode are validated by the server. Legacy paired names (`callers`, `callees`, `supertypes`, `subtypes`, `deps`, and `rdeps`) remain accepted by `tools/call` as aliases, but only the unified tools appear in `tools/list`.

### Cold start and `index_building`

The first run on a large project builds the index from scratch, which can take longer than the 30 seconds that MCP clients commonly allow for one request. The main read tools stay inside that window:

- `initialize` and `tools/list` answer at once on stdio and HTTP. The warmup starts after the server is serving and runs in the background; the HTTP server listens before it ends.
- `search`, `explore`, `orient`, `get_file` with `includeGraphContext`, `review`, `packet_get`, `workspace_symbols`, and `impact` wait for the builds they read for at most `--index-wait-ms` (default 15000). The warmup and concurrent calls share each build, so a call joins one that is running instead of starting another.
- Every other tool, such as `goto`, `refs`, `calls`, `file_deps`, `query_sqlite`, `refresh_index`, and `artifact_build`, waits for the index without a limit, as it did before. A client that calls one of them during a cold build needs a request timeout that covers the build.
- `get_file` without `includeGraphContext` never waits: it reads the file from disk under the same root confinement as always. A `review` of a range without a changed file is answered from git and waits for nothing.

When one of these tools waits at all, it first waits for a build that is running, because it checks freshness against it, then for what it reads:

| Tool                | Reads                                                                                                                                                                                   |
| ------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `search`            | The project index. `hybrid`, `symbol`, and `graph` also read the symbol graph, and `hybrid` and `text` the search index. A `path` search without `from` lists files and reads no index. |
| `explore`           | What a `hybrid` `search` reads. With `includeSource` (off by default over MCP) and `maxPackets` above 0, also the detailed symbol graph and the duplicate analysis.                     |
| `orient`            | The project index.                                                                                                                                                                      |
| `workspace_symbols` | The project index.                                                                                                                                                                      |
| `impact`            | The project index.                                                                                                                                                                      |
| `get_file`          | The project index, only with `includeGraphContext`.                                                                                                                                     |
| `review`            | The project index and the duplicate analysis, for a range with a changed file.                                                                                                          |
| `packet_get`        | The detailed symbol graph, and for a file or symbol target the duplicate analysis (a SQL object or an unresolved target needs none). A `review:` target reads no session build.         |

A call of these tools that has waited `--index-wait-ms` without its builds ending returns a normal result, not an error, and the builds continue:

```json
{
  "status": "index_building",
  "tool": "search",
  "message": "Codegraph is still building the index for this project (Building search index, 19s so far). The build continues in the background; call 'search' again to wait for it.",
  "retryAfterMs": 1000,
  "waitedMs": 15003,
  "progress": { "activity": "Building search index", "elapsedMs": 19100 }
}
```

- Call the same tool again. The retry joins the builds that run, waits for what is left of them, up to the same budget, and then returns the normal result.
- `progress.activity` names what is running, such as `Indexing files` or `Preparing duplicate analysis`. `current` and `total` appear only while the work has a measurable total, such as files parsed.
- A cancelled request stops waiting at once; the builds are not cancelled.
- When the session is replaced while a call waits, because a file changed, the file watcher refreshed, or `refresh_index` ran, the call builds what it reads again inside the same budget, up to three times in all.
- The budget is a timer on the server's event loop. The builds hand the loop back every few milliseconds, between files, so the answer normally arrives within a second or two of the budget. A single large file can hold the loop longer, and a call also runs its own work once its builds end (a `review` of a large diff, for example), so keep the budget at least ten seconds below the client's timeout.

Choose a request timeout longer than `--index-wait-ms`: the default of 15 seconds leaves a client that allows 30 fifteen seconds for the work that follows the builds; for a project where that is not enough, lower the budget. For a client that allows less, lower the budget (`--index-wait-ms 8000`); for one that allows more, raise it, or pass `--index-wait-ms 0` to make these tools wait for as long as the builds take too (the per-tool deadline still applies). Library callers set `mcpIndexWaitMs`. The setting belongs to the server: `codegraph.config.json` has no key for it.

### File watcher

`mcp serve` and `server start` watch the project root while the server runs, unless you pass `--no-watch`. On Windows with a local project root, the watch reports every change outside the ignored directories below, so while it is quiet an index-backed tool call skips the freshness check (a Git listing and a metadata read of every indexed file). One exception: a same-size write through a handle that stays open raises no event until the handle closes or flushes, so a call in that window can answer from the old content, for at most a minute. Elsewhere, including network drives and WSL paths, the watcher is only a hint: every index-backed tool call runs the freshness check, so a missed event costs speed, never correctness.

- A file event outside the directories that default discovery ignores (`node_modules`, `.git`, `.codegraph`, `dist`, `build`, `target`, Python virtual environments, and the others listed under [Project config](./cli.md#project-config)) clears the cached freshness result at once, except a change event that keeps the watch quiet (next item). The next query then runs the full check instead of reusing a result that can be up to 5 seconds old. A tree that `discovery.includeGlobs` re-includes stays ignored here, so its edits wait for the freshness check. A cache directory that `--cache-dir`, `CODEGRAPH_CACHE_DIR`, or an absolute `cache.location` placed inside the project is ignored too, because the server writes there itself. The two are compared as real paths, so a project root or cache directory spelled through a symlink or junction still matches.
- A call skips the check only while the watch has stayed open and quiet since the last check or rebuild that found the snapshot current, with no burst, background refresh, owed rebuild, or failed refresh outstanding. A change event for an indexed file keeps it quiet when one `stat` finds the size and modification time that the check compares unchanged, for example after a read that updated the last-access time; configuration files, which the check reads whole, always end it. A TypeScript config that the index's resolution read in an ignored directory, such as a package's config under `node_modules` that a `tsconfig.json` extends, or the place where a missing one would be installed, raises no event: the call compares the size and modification time of each such file with the snapshot's first, and a file that changed ends the skip. That check or rebuild must have begun less than a minute ago, because the watch cannot see Git's own state (`.git` is ignored), ignore files outside the project, configuration linked from outside it, or edits through hard links.
- Sessions with `discovery.includeGlobs`, with indexed files reached through a symlink or junction, or with a cache directory moved into the project always check, and so does `artifact_build`. A call that skipped the check runs once more with it when an event arrives during the call, unless it answered `index_building`.
- 500 ms after the last event, and at least 5 seconds after the previous background refresh ended, the server runs the freshness check and rebuilds the index in the background. Each new event restarts the 500 ms wait, so no refresh starts while events still arrive. A query that arrives during the rebuild waits for it, as on a cold start.
- The background rebuild also covers a change burst above the automatic refresh limits (50 files or 2 MB, for example a branch switch), which a query alone reports as `stale` until `refresh_index`. A session that cannot read its configuration keeps its snapshot, as it does without the watcher.
- One refresh runs at a time, and events during it schedule exactly one more. A refresh takes its turn in the same queue as `refresh_index`, `artifact_build`, and the automatic SQLite artifact refresh, so `refresh_index` waits for a rebuild that is running instead of starting a second one beside it. A refresh that still waits for its turn when a newer event arrives, or when the watcher pauses, gives the turn up: the burst that the event belongs to starts its own refresh once it settles. On Linux, each read of the file list for the per-directory watches takes its turn in that queue as well, so the first read of a server that started with `--no-warmup` cannot overlap a `refresh_index`. A failed refresh writes `[codegraph] watch refresh failed: <message>` to stderr and leaves the freshness check as it was.
- When the server shuts down (stdin closes, or the HTTP server closes), it stops the watches and timers at once, then waits for a refresh that is running, for a read of the file list that has started, for the startup warmup, and for every index load that the warmup or a call started, including one whose call stopped waiting and one that ran beside a load that failed, before it releases the session, so that none writes the cache or the file signatures afterwards.
- After 30 minutes without a tool call, the server closes every watch and cancels pending refreshes, including one that still waits for its turn behind a `refresh_index` or an `artifact_build`. Startup warmup does not consume this idle interval: watches stay open while it runs, and the full interval starts once it settles. The next tool call reopens the watches and clears the cached freshness result first, so the check sees every edit made during the pause. This matters most for `codegraph server start`, whose process lives until `server stop`.
- Windows and macOS use one recursive watch on the root. Other platforms use one watch per directory that holds a discovered file, because Node's recursive watching on Linux walks the whole tree, `node_modules` included, and can exhaust inotify watches.
- A watch that is lost with its directory (a deleted project root on Windows, a removed and recreated directory on Linux) closes at the first event that names the directory and counts as a change; the next refresh opens it again once the directory exists.
- On Linux, a directory that appears later gets its watch from the event that reports it, and a directory that a file list named keeps its watch after the list stops naming it because its last source file was deleted. Either watch, and the ones above it, stay until the directory is removed, even while the directory holds only a placeholder such as `.gitkeep` or other directories, so that a source file added later is seen. At most 128 watches that no file list names stay open at once, the ones above those directories included. Past that, an event opens no watch, and the next refresh closes the watches that were opened longest ago.
- If the system runs out of watches or file descriptors, the server logs `file watching disabled: <code>` and relies on the freshness check alone. Network drives, WSL paths, and some container mounts may not deliver events, so there every call runs the freshness check.
- With `--no-warmup`, the watches open on the first tool call. Handlers from `createCodegraphMcpHandlers` and servers started with a caller-supplied `session` are not watched.

The CLI exposes only `--no-watch`. Library callers of `serveCodegraphMcp` can tune the watcher (see the [library API](./library-api.md)):

- `watch`: `false` turns the watcher off. Defaults to on.
- `watchDebounceMs`: quiet time after the last event. Defaults to `500`.
- `watchMinRefreshIntervalMs`: minimum time from the end of one background refresh to the start of the next. Defaults to `5000`.
- `watchIdleMs`: time without a tool call before the watcher pauses; `0` never pauses. Defaults to `1800000` (30 minutes).

### `workspace_symbols`

Call `workspace_symbols` with flat fields `query`, optional `kinds`, `exportedOnly`, `includeImports`, `fileGlob`, and `limit`. Imports are excluded by default; `fileGlob` matches project-relative paths, the default limit is 50, and both the schema and handler enforce a maximum of 500.

Exact qualified identities such as `src/session.ts::CodeReviewSession` rank before exact names, prefixes, identifier tokens, and substrings. Responses include deterministic portable symbols plus analysis, freshness, limits, and omissions; only named/default import aliases that resolve to a concrete declaration are returned, while namespace/star and unresolved aliases are counted as omissions.

Portable handle grammar used across `search`, `get_symbol`, `packet_get`, `explain`, `refs`, `rename_preview`, `refactor_plan`, `calls`, `type_hierarchy`, and `implementations`:

- `file:<url-encoded project-relative path>`
- `symbol:<url-encoded path>:<url-encoded local-name>:<line>:<column>`
- `chunk:<url-encoded path>:<line>`
- `sql:<url-encoded object-name>:<url-encoded path>:<line>`
- `graph:<url-encoded project-relative path>`
- review packet targets are separate quoted strings, not portable handles: `review:base=<encoded-ref>;head=<encoded-ref>`

Positions use 1-based lines and 0-based UTF-16 columns, matching the rest of codegraph's range and navigation APIs.

Position-based `goto` and `refs` requests (`file`, `line`, `column`) remain the primary navigation form. Alternatively, `goto.handle` and `refs.handle` accept an exact qualified identity, `<project-relative-file>::<local-symbol>`, without coordinates; each tool rejects mixed modes. `file_deps.file` accepts that identity or a portable `symbol:` handle, resolves its declaration, and returns file-graph dependencies; use `calls` for symbol-level callers and callees. Duplicate local names return an ambiguity error rather than selecting one.

MCP tool name <-> CLI command mapping for the common handle-driven follow-ups:

- `workspace_symbols` <-> `codegraph symbols`
- `search` <-> `codegraph search`
- `packet_get` <-> `codegraph packet get`
- `get_symbol` <-> `codegraph explain`
- `calls` <-> `codegraph callers` / `codegraph callees`
- `type_hierarchy` <-> `codegraph supertypes` / `codegraph subtypes`

### Rename preview

Call `rename_preview` with flat fields `handle`, `newName`, and optional `includeComments`, `includeStrings`, `includeFilenames`, and `maxEdits`. The edit limit defaults to 5000 and caps at 10000; comment and string candidates are opt-in, while filename suggestions require an eligible exported class, interface, or type whose filename matches its name.

For a TypeScript, TSX, or JavaScript private member, `newName` must retain the `#` prefix.

Responses contain exact project-relative edits, conflicts, unsafe sites, filename suggestions, candidate tests, provenance, freshness, and omissions. The tool reuses the server session, remains available in read-only mode, never changes files, and has no apply counterpart.

### Refactor plan

Call `refactor_plan` with flat fields `handle`, optional `renameTo`, independent optional `maxReferences`, `maxCallers`, and `maxHierarchy` values from 0 to 500, and optional `includeSource`. The configured MCP root is reused and cannot be overridden per request.

The tool composes references, direct callers and callees, type relationships, implementations, section issues, candidate tests, omissions, and follow-ups from one session snapshot. Unsupported implementation sections contribute an omission and appear in `sectionIssues`; exact internal review or impact symbol handles are accepted, returned targets and commands use portable handles, and nested `rename.safe` remains authoritative when `renameTo` is present.

### Call hierarchy

Call `calls` with flat fields `direction` (`"callers"` or `"callees"`), `handle`, optional `depth`, optional `limit`, and optional `includeHeuristic`. Depth defaults to 1 and caps at 15; the symbol limit defaults to 25 and caps at 500. A deep request visits each symbol once, nearest level first, and `omittedCounts.symbols` counts the symbols beyond `limit`.

Both directions reuse the server session and freshness gate. Responses group exact project-relative callsites under each related symbol, sort deterministically, and report separate symbol, callsite, and unresolved-site omissions.

Incoming results also include `callerContexts`: direct calls from module scope or an anonymous body outside any named caller. Each context gives `kind`, `file`, `range`, `callsites`, and `provenance`; an anonymous context adds `syntax` and may include an `enclosingHandle` for context only. These are not symbol handles or transitive links. `includeCallerContexts: false` omits this field and its independent limits and counts.

Up to 100 contexts and 50 sites per reported context are returned, independently of `limit`. `omittedCounts.callerContexts` counts unlisted scopes and `omittedCounts.callerContextCallsites` counts extra sites in the listed scopes.

Only resolved semantic `calls` edges are currently returned. `includeHeuristic` is accepted for forward compatibility but does not enable guessed dynamic dispatch; imports, arbitrary references, and file dependency edges remain outside call hierarchy.

### Type hierarchy and implementations

Call `type_hierarchy` with flat fields `direction` (`"supertypes"` or `"subtypes"`), `handle`, optional `depth`, and optional `limit`. Depth defaults to 1 and caps at 10; the result limit defaults to 25 and caps at 500.

Call `implementations` with `handle` and optional `limit`; it has no depth field and the result limit defaults to 25, capped at 500. Both tools reuse the server's one session and freshness gate, return exact project-relative symbol locations plus provenance and omissions, and reject stale handles, non-type hierarchy targets, or unsupported targets with actionable errors.

Only resolved, indexed `extends` and `implements` relationships are returned. Implementation targets are limited to interfaces, traits, abstract types, and members with proven implementation or override relationships; exact implementing declarations are returned, inherited declarations are deduplicated, and overloads, dynamic or structural conformance, and unresolved external bases are not guessed.

### `get_file`

Call `get_file` with a project-relative `file`. `offset` is the 1-based first line, `limit` is the maximum returned lines, and `maxBytes` bounds unnumbered raw page text including its line separators; defaults are `1`, `2000`, and `80000`, with output-page caps of `10000` lines and `500000` bytes. A separate 16 MiB hard input-size limit rejects larger raw reads and structural text-config summaries before unbounded I/O, bounding complete-stream binary/UTF-8 validation and total-line counting rather than returned page size.

`file` is required and must be a project-relative path string. A missing, `null`, or non-string value is rejected with JSON-RPC `-32602` and `Invalid parameters for get_file: file: expected a project-relative file path string, received null`.

```json
{
  "file": "src/auth.ts",
  "offset": 41,
  "limit": 2,
  "maxBytes": 80000,
  "includeGraphContext": false,
  "allowSensitive": false
}
```

The response always has `schemaVersion`, `file`, effective `offset` and `limit`, exact whole-file `totalLines`, numbered `content`, `lineFormat`, unnumbered `text`, `truncated`, and `freshness`. It adds `page: { nextOffset }` when more lines remain, `graphContext: { usedBy, imports, symbols }` when requested and indexed, and `sensitive: { kind, redacted, allowSensitiveRequired }` for recognized sensitive paths.

```json
{
  "schemaVersion": 1,
  "file": "src/auth.ts",
  "offset": 41,
  "limit": 2,
  "totalLines": 126,
  "content": "41\texport function authenticate(request) {\n42\t  return verify(request);",
  "lineFormat": "number-tab-line",
  "text": "export function authenticate(request) {\n  return verify(request);",
  "truncated": false,
  "freshness": { "state": "fresh" },
  "page": { "nextOffset": 43 }
}
```

Each `content` row is an unpadded decimal line number, one tab, and the source line. A file-ending newline is a final numbered empty line, `totalLines` counts it, and clients should continue at `page.nextOffset` rather than deriving the next page from byte length.

For raw pages, `maxBytes` can end a page before `limit`; `truncated` is true when the byte boundary cuts the selected line. Number prefixes are not part of that raw-text byte budget, so bounded `text` and formatted `content` have different byte sizes.

`includeGraphContext` defaults to `false` to avoid an index build, unnecessary repository disclosure, and stale graph data on ordinary reads. When true, `graphContext` contains at most 100 sorted direct `usedBy` paths, resolved or external `imports`, and `{ name, kind, line }` symbols; `freshness` applies to this context, never to the live file page.

Within the 16 MiB input limit, ordinary reads and structural summaries for recognized environment, authentication-config, and credential-config text files validate the full raw stream before returning bounded content or extracting bounded keys; known binary extensions, NUL bytes, and malformed or incomplete UTF-8 are rejected. Default key-material summaries use file metadata, may report size, and do not read raw secret bytes while marking `sensitive.redacted: true`; `allowSensitive: true` requests raw values but does not bypass the input-size, binary, NUL, or UTF-8 guards, so `.p12` and `.pfx` bundles summarize by default and reject raw access. For text-config summaries, `truncated` reports an incomplete bounded structural scan.

### Exact-path `explore`

An MCP `explore` request whose entire query resolves to an indexed project-relative file path, or one uniquely matching basename, includes the same live response under `fileView` only when `includeSource: true`; the MCP default is `false`. Use `get_file` when pagination, graph context, or an intentional raw sensitive read needs explicit controls.

```json
{ "query": "src/auth.ts", "includeSource": true }
```

## Safety

- File and artifact paths are confined to `--root` after realpath resolution.
- Tool calls do not accept per-request root overrides.
- Tools are read-only by default.
- `artifact_build` requires `--allow-build` and a fresh or auto-refreshed MCP index.
- `query_sqlite` rejects mutating SQL, recursive queries, synthetic payload functions, and stale artifact queries it cannot refresh safely. Each query has a 10-second execution deadline.
- `get_file` rejects raw reads and structural text-config summaries over the 16 MiB input limit. Accepted reads use separate output-page bounds from `maxBytes`, `offset`, and `limit`; binary input is rejected, and sensitive formats require `allowSensitive: true` for raw values.
- SQLite responses are row- and byte-bounded.

## Installer

Run `codegraph install` interactively to detect supported local clients, preview exact proposed changes, and confirm once:

```bash
codegraph install
codegraph install --target codex,claude --dry-run
codegraph install --target codex,claude --yes
codegraph install --target codex --yes --force
codegraph install --print-config codex
```

Interactive confirmation defaults to no, and noninteractive writes require `--yes`. The installer writes only codegraph-owned marker blocks, marker files, bundled skill payloads, or exact installer-owned MCP entries; `codegraph uninstall --target <ids> --yes` removes only those owned entries. A pre-existing `SKILL.md` is overwritten only when a Codegraph ownership marker and known payload match, or when `--force` is passed.

After upgrading, run `codegraph install --refresh` to see owned field changes and `codegraph install --refresh --yes` to apply them. An edited installer field blocks refreshing its config file; other files can still be refreshed. Keep the custom entry and merge the `--print-config <target>` snippet manually, or restore the original installer fields and rerun the preview.

Restart or reload configured clients after applying changes. The installer prints restart and first-query guidance but does not claim an MCP connection until a handshake occurs.

## Client Configuration Examples

Use `command: "codegraph"` when the CLI is on `PATH`. Use the full executable path when the client runs with a narrower environment.

### Generic stdio JSON

```json
{
  "mcpServers": {
    "codegraph": {
      "command": "codegraph",
      "args": ["mcp", "serve", "--root", ".", "--stdio"]
    }
  }
}
```

### Generic Streamable HTTP

Start one codegraph process per repository:

```bash
codegraph mcp serve --root /path/to/repo --port 7331
```

Point each MCP client at the shared endpoint:

```json
{
  "mcpServers": {
    "codegraph": {
      "type": "http",
      "url": "http://127.0.0.1:7331/mcp"
    }
  }
}
```

For TOML-based clients, the same setup is usually expressed as a URL-backed server:

```toml
[mcp_servers.codegraph]
transport = "http"
url = "http://127.0.0.1:7331/mcp"
```

### Codex

Codex uses TOML under `[mcp_servers]`:

```toml
[mcp_servers.codegraph]
command = "codegraph"
args = ["mcp", "serve", "--root", ".", "--stdio"]
startup_timeout_ms = 20000
```

### Claude Code

Claude Code can add a stdio server from JSON:

```bash
claude mcp add-json codegraph '{"type":"stdio","command":"codegraph","args":["mcp","serve","--root",".","--stdio"]}'
```

Project-scoped `.mcp.json` uses the same server shape:

```json
{
  "mcpServers": {
    "codegraph": {
      "type": "stdio",
      "command": "codegraph",
      "args": ["mcp", "serve", "--root", ".", "--stdio"]
    }
  }
}
```

### Cursor

Create `.cursor/mcp.json` in a project, or `~/.cursor/mcp.json` globally:

```json
{
  "mcpServers": {
    "codegraph": {
      "type": "stdio",
      "command": "codegraph",
      "args": ["mcp", "serve", "--root", "${workspaceFolder}", "--stdio"]
    }
  }
}
```

### Gemini CLI

Gemini CLI uses `mcpServers` in `settings.json`:

```json
{
  "mcpServers": {
    "codegraph": {
      "command": "codegraph",
      "args": ["mcp", "serve", "--root", ".", "--stdio"]
    }
  }
}
```

### OpenCode

OpenCode 2 uses `mcp.servers` in `opencode.json`; `codegraph install --target opencode` writes the entry below, and `codegraph install --print-config opencode` prints it. The local command runs from the workspace by default; `codemode: false` exposes Codegraph tools directly. `codegraph install --refresh --target opencode` previews migration from the old installer entry at `mcp.codegraph` without changing other servers.

```json
{
  "$schema": "https://opencode.ai/config.json",
  "mcp": {
    "servers": {
      "codegraph": {
        "type": "local",
        "command": ["codegraph", "mcp", "serve", "--root", ".", "--stdio"],
        "disabled": false,
        "codemode": false
      }
    }
  }
}
```

## Troubleshooting

1. After `codegraph install` or an update, restart or reload the owning MCP client. A running server keeps the package version and tool catalog captured at startup.
2. Run `codegraph doctor --json` through the same executable path and environment the client uses. Inspect package identity, `native.origin`, and `native.update`; an installed-versus-running mismatch requires a server restart, not `refresh_index`.
3. If indexed responses report `stale`, call MCP `refresh_index`. This refreshes the repository snapshot and SQLite state, but it does not reload the CLI package or MCP tool definitions.
4. If a stdio client cannot start codegraph, verify that its configured `command` resolves in the client's environment or use an absolute executable path. `codegraph install --print-config <target>` prints the current manual snippet without writing.
5. For HTTP, verify the client uses Streamable HTTP at `http://127.0.0.1:7331/mcp`. A non-loopback host requires an explicit server `--host`.

Do not delete native cache entries or npm retirement paths while codegraph or an owning IDE may still use them. Stop the processes first; `doctor` reports state but never performs cleanup.

## Operating Pattern

When codegraph MCP tools are available to an agent:

1. Start with `explore` for a broad question.
2. Use `orient` when you need a compact first-turn map rather than a question answer.
3. Use `search` to find anchors and `get_file`, `packet_get`, `refs`, `goto`, `file_deps`, or `path` for focused follow-up.
4. Check `freshness` on MCP responses after edits; `refreshed` means the answer used an updated snapshot, `stale` includes a reason plus a bounded changed-file sample, and `unchecked` means a manual-policy session did not compare the snapshot with disk.
5. Use `impact` and `review` for git-range risk analysis.
6. Use `query_sqlite` only for read-only artifact inspection; rebuild the artifact when it reports stale state.
7. Use `refresh_index` when you need an explicit rebuild.
8. Use `artifact_build` only when write access was intentionally enabled.

If the first MCP call fails at startup or loses its transport, do not keep retrying that server. Run `codegraph doctor`, fall back to the equivalent CLI command for the current session, and restart the agent client after package upgrades.
