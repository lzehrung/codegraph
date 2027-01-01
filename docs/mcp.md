# MCP Server

Codegraph runs as a Model Context Protocol (MCP) server, so an AI agent can ask structural questions about your code without reading every file. The agent calls tools such as `workspace_symbols`, `refs`, and `file_deps`, and the server answers from one warm index of the repository: a saved map of files, symbols, and the links between them. It sits between the agent and the code. The agent finds a symbol, follows its uses, and checks a change with exact answers that each say how complete they are, which a grep and a file read cannot do.

Use MCP for repeated agent queries, because each CLI call starts a new process. Use the [CLI](./cli.md) for one-off commands.

## Quick setup

Install `@lzehrung/codegraph` first; see [Installation](./installation.md). Then run the installer to detect clients, preview changes, and confirm once:

```bash
codegraph install
codegraph install --target codex,claude --dry-run
codegraph install --target codex,claude --yes
```

- Interactive confirmation accepts `y` or `yes` and defaults to no. Unattended writes need `--yes`.
- `--print-config <target>` prints a snippet without editing files.
- After an upgrade, run `codegraph install --refresh` to preview updates and `--yes` to apply them.
- `codegraph uninstall --target <ids> --yes` removes only Codegraph-owned entries.
- Restart or reload the client after install or upgrade.

See [CLI reference](./cli.md#agent-client-installer) for all targets and conflict rules.

## Client configuration

Use `command: "codegraph"` when it is on `PATH`, or use the full executable path.

### Codex

```toml
[mcp_servers.codegraph]
command = "codegraph"
args = ["mcp", "serve", "--root", ".", "--stdio"]
startup_timeout_ms = 20000
```

### Claude Code

```bash
claude mcp add-json codegraph '{"type":"stdio","command":"codegraph","args":["mcp","serve","--root",".","--stdio"]}'
```

Project `.mcp.json`:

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

`.cursor/mcp.json` (project) or `~/.cursor/mcp.json` (global):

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

`settings.json`:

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

OpenCode 2 reads `mcp.servers` in `opencode.json`. `codemode: false` exposes tools directly.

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

### Generic stdio / Streamable HTTP

Stdio JSON:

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

Streamable HTTP (start the server first; see next section):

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

## Example: one conversation

An agent that must change `priceWithTax` first needs to know who depends on it. This conversation runs on the [sample project](./cli.md#sample-project) against a real `codegraph mcp serve` process. Each block starts with a comment that shows the `tools/call` request (tool name and arguments), then the answer trimmed to the fields the agent reads. The server returns the answer as one JSON text item; the blocks show it parsed, and `...` marks parts that this page cut.

### Find the symbol

<!-- example:mcp-call-symbols:start -->

```json
// tools/call workspace_symbols {"query":"priceWithTax"}
{
  // ...
  "freshness": { "state": "fresh" },
  // ...
  "query": "priceWithTax",
  "symbols": [
    {
      "handle": "symbol:src%2Fpricing.ts:priceWithTax:3:17",
      "qualifiedName": "src/pricing.ts::priceWithTax",
      "kind": "function",
      "location": { "file": "src/pricing.ts", "range": { "start": { "line": 3, "column": 17 } } },
      "exported": true
    }
  ],
  "totalCandidates": 1
}
```

<!-- example:mcp-call-symbols:end -->

`workspace_symbols` is an exact name lookup. The agent keeps `handle`, a portable ID that the next tools accept. `freshness.state` is `fresh`, so the index matches the files on disk.

### List its uses

<!-- example:mcp-call-refs:start -->

```json
// tools/call refs {"handle":"symbol:src%2Fpricing.ts:priceWithTax:3:17"}
{
  "references": [
    { "file": "src/invoice.ts", "range": { "start": { "line": 1, "column": 10 } }, "importBinding": "imported" },
    { "file": "src/invoice.ts", "range": { "start": { "line": 6, "column": 19 } } },
    { "file": "src/order-service.ts", "range": { "start": { "line": 2, "column": 10 } }, "importBinding": "imported" },
    { "file": "src/order-service.ts", "range": { "start": { "line": 26, "column": 12 } } },
    { "file": "src/pricing.ts", "range": { "start": { "line": 3, "column": 17 } } }
  ],
  // ...
  "truncated": false,
  // ...
  "referenceCoverage": { "scope": "indexed_candidates", "state": "complete" }
  // ...
}
```

<!-- example:mcp-call-refs:end -->

`refs` returns five proven references: two imports (marked `importBinding`), two calls, and the definition. `referenceCoverage.state` is `complete`, so no other static use exists in the indexed files.

### See which files depend on it

<!-- example:mcp-call-deps:start -->

```json
// tools/call file_deps {"direction":"rdeps","file":"src/pricing.ts","depth":1}
{
  "reverseDependencies": [
    { "file": "src/invoice.ts", "depth": 1 },
    { "file": "src/order-service.ts", "depth": 1 }
  ],
  // ...
  "truncated": false
  // ...
}
```

<!-- example:mcp-call-deps:end -->

`file_deps` with `direction: "rdeps"` lists the files that import `src/pricing.ts`, and `depth: 1` keeps only direct importers. The agent now knows that `src/invoice.ts` and `src/order-service.ts` change together with the helper.

### Read a partial answer

Some answers are not complete. This call asks for the uses of the `createOrder` method:

<!-- example:mcp-call-partial:start -->

```json
// tools/call refs {"handle":"symbol:src%2Forder-service.ts:createOrder:15:3"}
{
  "references": [
    { "file": "src/handler.ts", "range": { "start": { "line": 27, "column": 25 } } },
    { "file": "src/order-service.ts", "range": { "start": { "line": 15, "column": 3 } } },
    { "file": "tests/order-service.spec.ts", "range": { "start": { "line": 8, "column": 27 } } }
  ],
  // ...
  "truncated": false,
  // ...
  "referenceCoverage": {
    "scope": "indexed_candidates",
    "state": "partial",
    "reasons": ["unaccounted_occurrence"],
    "affectedFiles": ["scripts/seed.js"],
    "unaccountedOccurrence": {
      "file": "scripts/seed.js",
      "range": { "start": { "line": 2, "column": 11, "index": 59 }, "end": { "line": 2, "column": 22, "index": 70 } }
    }
  }
  // ...
}
```

<!-- example:mcp-call-partial:end -->

The three references (two calls and the definition) are proven. `state: "partial"` says that Codegraph could not check everything. `affectedFiles` names the file that it skipped, and `unaccountedOccurrence` the place: `scripts/seed.js` calls `createOrder` on a parameter with no declared type, so the receiver is unproven. Do not rename or delete the method on this answer alone. Read the skipped file instead; `offset` and `limit` select the lines:

<!-- example:mcp-call-read:start -->

```json
// tools/call get_file {"file":"scripts/seed.js","offset":2,"limit":1}
{
  // ...
  "file": "scripts/seed.js",
  // ...
  "text": "  service.createOrder(customer, lines);",
  // ...
  "page": { "nextOffset": 3 }
}
```

<!-- example:mcp-call-read:end -->

The call looks like a use of `OrderService.createOrder`, so the agent adds `scripts/seed.js` to the files it must check. See [Read MCP answers](#read-mcp-answers) for every `partial` reason.

## Choose the right transport

**Stdio (default):**

```bash
codegraph mcp serve --root . --stdio
```

Each stdio client runs a thin bridge. For a project without a saved search index, it starts the automatic server and warms the index in the background. Otherwise it waits for the first tool call. Compatible clients share one server, index and file watcher; separate Git worktrees stay separate. The client that starts the server chooses warmup.

The automatic server exits after about one minute without calls, builds or refreshes, even with a bridge still connected. `server status` does not extend this time. The next call starts the server again and checks the project for changes, which can make that call slower. The timeout stays at 30 minutes with `--cache off` or `--cache memory`, or while `query_sqlite` depends on a path set by `artifact_build` rather than `--artifact`. `refresh_index` resets that path. `--idle-timeout-ms` controls the bridge separately. Servers started with `server start` or `--port` do not exit after a quiet minute.

For single-project stdio, Codegraph uses a smaller native connector on Windows x64, Linux x64 (glibc and musl) and macOS ARM64 when Node.js supports private HTTP upgrades (Node.js 22.21 or 24.9 and later in those release lines). On Windows the Node.js launcher stays open and runs a cached copy so that npm can replace the installed program during an update. Other targets, older runtimes and installations without a compatible executable use the Node.js bridge. Both routes still require the native analysis addon.

If the shared process stops during a call, Codegraph does not replay the request. Check for output before retrying a write such as `artifact_build`. A later call can reconnect to the same repository. If the configuration or installed version changed, stop the old server and restart the client.

**Managed HTTP server:** Use `codegraph server` for one shared local URL (`http://127.0.0.1:7331/mcp`):

```bash
codegraph server start --root /path/to/repo
codegraph server status --root /path/to/repo --json
codegraph server stop --root /path/to/repo
```

- `server start` binds `127.0.0.1:7331` by default and waits 15 seconds for `/health` (`--startup-timeout-ms` adjusts it). Use `--replace` to restart a live server for the same root.
- Pass `--host` only when another machine or container must connect.
- After config or Codegraph version changes, run `codegraph server stop --root /path/to/repo` and reconnect.
- For lock recovery details, see [Shared MCP HTTP server](./cli.md#shared-mcp-http-server).

To run HTTP directly under another process manager, use `codegraph mcp serve --root /path/to/repo --port 7331`.

Common flags (`mcp serve` and `server start`):

- `--warmup` (HTTP default): warm the base index and search index in the background once the server starts.
- `--warmup-symbols`: also warm the detailed symbol graph.
- `--no-warmup`: wait for a tool call even on a new project and load only what the tool needs.
- `--index-wait-ms <ms>`: cold-start wait budget (default `15000`; `0` waits without limit).
- `--no-watch`: turn off background file watching.
- `--allow-build`: enable `artifact_build` and automatic SQLite refresh.
- `--idle-timeout-ms <ms>`: stdio-only idle exit timer (default 30 minutes; `0` disables).

## Select multiple repositories

If you launch from a non-Git parent folder containing separate Git repos, Codegraph starts unscoped. It lists tools, builds no index, and returns a scope error on every call.

Restart with `--root <project>` for one repo, `--workspace <config>` (stdio only) for multiple repos, or `--allow-parent-root` to index the whole folder:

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

- Call `workspace_projects` first to list configured IDs and declared `dependencies` (config data, not inferred links).
- Only `search` and `workspace_symbols` fan out across projects when `project` is omitted. Other tools require `project` or a qualified handle.
- Results stay per project in config order, with separate freshness, omissions, and errors. No combined parent index is built.
- Paths must stay inside `--root` (limits: 64 projects, 1,000,000 bytes). Restart after editing `workspace.json`.
- Filesystem roots (such as `/` or `E:/`) always require selecting a project.

## Pick the right tool

Prefer direct primitives over aggregate tools:

| Tool                | Use for            | Notes                                                                          |
| ------------------- | ------------------ | ------------------------------------------------------------------------------ |
| `orient`            | Map repo           | Summary, focus targets, health counts.                                         |
| `workspace_symbols` | Find declaration   | Exact lookup; excludes imports by default.                                     |
| `search`            | Search repo        | Ranked vectorless search (`hybrid`, `symbol`, `path`, `text`, `graph`, `sql`). |
| `explore`           | Search + context   | Not a first step; `includeSource` defaults `false`.                            |
| `get_symbol`        | Expand handle      | Resolves `search` or `explain` handles.                                        |
| `packet_get`        | Context packet     | File, symbol, SQL object, or handle.                                           |
| `get_file`          | Read live file     | 1-based pagination; graph context opt-in.                                      |
| `goto`              | Go to definition   | `handle` or `file`, `line`, `column`.                                          |
| `refs`              | Find references    | Reports `referenceCoverage`.                                                   |
| `calls`             | Callers or callees | Proven edges and callsites.                                                    |
| `type_hierarchy`    | Base/derived types | Proven `extends` and `implements`.                                             |
| `implementations`   | Implementations    | Proven declarations; no name guessing.                                         |
| `file_deps`         | File dependencies  | `deps` or `rdeps`; direct files unless `depth` is set; accepts symbol handles. |
| `path`              | Shortest file path | File-graph path from `from` to `to`.                                           |
| `rename_preview`    | Preview rename     | Read-only; no apply tool exists.                                               |
| `refactor_plan`     | Refactor evidence  | One-snapshot refs, calls, hierarchy, rename.                                   |
| `impact`            | Blast radius       | Compact git-range impact (`base`, `head`).                                     |
| `review`            | Review diff        | Bounded tasks, risks, candidate tests.                                         |
| `query_sqlite`      | Query SQLite       | Read-only SQL; 10-second limit.                                                |
| `refresh_index`     | Rebuild index      | Invalidates session; optional `warmup`.                                        |
| `artifact_build`    | Write artifacts    | Requires `--allow-build` and fresh index.                                      |

Legacy aliases (`callers`, `callees`, `supertypes`, `subtypes`, `deps`, `rdeps`) still work in `tools/call` but are omitted from `tools/list`.

Key behavior:

- **`explore`:** Defaults `includeSource: false` to stay small (CLI includes source by default). An exact indexed path query with `includeSource: true` adds `fileView`.
- **`calls`:** Returns proven calls only (`includeHeuristic` does not enable guessing). Incoming calls include direct module and anonymous `callerContexts` unless `includeCallerContexts: false`.
- **`rename_preview`:** Keep the `#` prefix on JS/TS private members. Comments and strings are opt-in; filename results are suggestions only. An `unresolved_reference` site from partial reference coverage lists the files that were not checked in `uncheckedFiles`.
  An `unaccounted_occurrence` unsafe site points at the same-name token the reference list could not account for.
- **`refactor_plan`:** Treat nested `rename.safe` as authoritative when `renameTo` is set. Check `sectionIssues`.
- **`impact`:** Skip `changedSymbols[]` entries with `functionScoped: true` when following up with `refs` or `calls`.
- **`review`:** MCP caps collections and reports `omittedCounts`, while `summary` keeps full totals. Symbols with `functionScoped: true` are locals and parameters.

## Read MCP answers

- **`freshness`:** `fresh` matches disk. `refreshed` updated after small edits. `stale` lists a reason and changed-file sample; wait for the watcher or call `refresh_index`. `unchecked` appears only on embedded manual-policy library sessions (rebuild SQLite artifacts with `codegraph artifact --sqlite`).
- **`referenceCoverage` (`refs`):** `complete` means every statically linked candidate in the index was checked. `partial` lists reasons: `parser_degraded`, `parse_error` (ERROR/MISSING tree region for non-SCSS definitions), `unresolved_import`, `strategy_unavailable`, `name_equivalence_unavailable`, `unindexed_trait` (PHP), `unaccounted_occurrence`, `untracked_selector_uses` (SCSS classes and IDs), or `truncated`. `unaccounted_occurrence` supplies a file and range in `unaccountedOccurrence` for a read token, not a skipped file. Import hits include `importBinding` (`imported` vs `local`). Non-code targets return empty `refs`.
- **Truncation:** Check `truncated`, `omitted`, and `omittedCounts`. When `truncated` is true, counts are lower bounds. In `search`, `omittedCounts.indexedTextChunks` is separate from `omittedCounts.results`.
- **`get_file`:** Reads live bytes without waiting for an index. Lines format as `<number><TAB><line>`; continue at `page.nextOffset`. Sensitive text configs return structural keys, and Terraform values and state only their size, unless `allowSensitive: true`. `.p12` and `.pfx` return metadata only and reject raw reads.

## Session lifecycle

Each running server keeps one index for its root. HTTP starts at launch. Stdio starts early with `--warmup` or `--warmup-symbols`, or by default when the project has no saved search index.

- A detailed symbol graph is built again after an edit. See [Caching and graphs](./caching-and-graphs.md#detailed-symbol-graph).
- Hybrid and text searches reuse the disk search cache; see [Caching and graphs](./caching-and-graphs.md#search-store).
- `refresh_index`, `artifact_build`, SQLite refreshes, and watcher refreshes run one at a time.
- With `--allow-build`, `query_sqlite` refreshes stale SQLite artifacts after small edits; otherwise it refuses stale rows. `artifact_build` always refuses stale indexes.

### Cold start and `index_building`

`initialize` and `tools/list` return immediately. During a cold build, eight read tools wait up to `--index-wait-ms` (default `15000`): `search`, `explore`, `orient`, `get_file` (`includeGraphContext`), `review`, `packet_get`, `workspace_symbols`, and `impact`. All other tools wait until the build finishes (up to the 5-minute tool timeout).

`get_file` without `includeGraphContext`, `search` in `path` mode without `from`, and `review` with no changed files need no index build.

When a budgeted tool hits `--index-wait-ms`, it returns a normal result (not an error):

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

Call the same tool again to join the build. Keep `--index-wait-ms` at least 10 seconds below your client timeout (or `0` to wait without limit). Library callers set `mcpIndexWaitMs`.

### File watcher

The server watches the project root by default; pass `--no-watch` to disable.

- After edits outside ignored directories and the cache, it waits 500 ms and rebuilds in the background. It waits at least 5 seconds between refreshes. Large bursts, such as branch switches, rebuild automatically too.
- On Windows local roots, quiet watch state skips per-call freshness checks for up to one minute. Elsewhere (including WSL, network drives, and containers), every call checks freshness.
- Watches pause after a minute without tool calls on automatic stdio servers and after 30 minutes on HTTP servers. The next call resumes watching or starts a new server.
- If the OS hits watch limits, the server logs `file watching disabled: <code>` and falls back to per-call checks.

Library options (`watch`, `watchDebounceMs`, `watchMinRefreshIntervalMs`, `watchIdleMs`) are in [Library API](./library-api.md).

## Safety

- Paths stay confined to `--root` after symlink resolution. Tool calls cannot override `--root`.
- Unknown tool fields fail with JSON-RPC `-32602`.
- All tools except `artifact_build` are read-only; `artifact_build` requires `--allow-build`.
- `query_sqlite` blocks mutating SQL, recursive queries, and synthetic payload functions, with a 10-second limit.
- `get_file` rejects files over 16 MiB and binary, NUL, or invalid UTF-8 bytes.
- HTTP checks Host and Origin headers, but has no authentication. Bind non-loopback `--host` only on trusted networks.

## Troubleshooting

| Problem                                       | Fix                                                                                                    |
| --------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| Old version or tools after upgrade            | Run `codegraph server stop --root <repo>` and restart the client. `refresh_index` refreshes data only. |
| Error says package changed on disk            | Stop the background server or restart the client.                                                      |
| `codegraph doctor --json` shows version drift | Restart the client using the same executable path.                                                     |
| `freshness.state: "stale"`                    | Wait for the watcher or call `refresh_index`.                                                          |
| Stdio client fails to start                   | Check `command` on `PATH` or use an absolute path. Run `codegraph install --print-config <target>`.    |
| HTTP client fails to connect                  | Verify Streamable HTTP at `http://127.0.0.1:7331/mcp`. Non-loopback binds need `--host`.               |
| Every tool returns a scope error              | Restart with `--root <project>`, `--workspace <config>`, or `--allow-parent-root`.                     |
| Tool returns `index_building`                 | Call the same tool again; the build keeps running.                                                     |
| Busy `server start` or `server stop`          | Follow lock recovery in [Shared MCP HTTP server](./cli.md#shared-mcp-http-server).                     |

## Reference tables

### Key limits and defaults

| Tool                | Required                           | Defaults                                          | Maxima                                         |
| ------------------- | ---------------------------------- | ------------------------------------------------- | ---------------------------------------------- |
| `orient`            | -                                  | -                                                 | -                                              |
| `search`            | `query`                            | `depth` 1, `limit` 20                             | `depth` 5, `limit` 100                         |
| `workspace_symbols` | `query`                            | `limit` 50                                        | `limit` 500                                    |
| `explore`           | `query`                            | `limit` 5, packets/paths 3, `includeSource` false | `limit` 50, packets/paths 10                   |
| `packet_get`        | `target`                           | server defaults                                   | symbols 200, snippets 50, duplicates 20        |
| `get_symbol`        | `handle`                           | -                                                 | -                                              |
| `get_file`          | `file`                             | `offset` 1, `limit` 2000, `maxBytes` 80000        | `limit` 10000, `maxBytes` 500000, input 16 MiB |
| `goto`              | `handle` or `file`+`line`+`column` | do not mix modes                                  | -                                              |
| `refs`              | `handle` or `file`+`line`+`column` | `limit` 25                                        | `limit` 500                                    |
| `calls`             | `direction`, `handle`              | `depth` 1, `limit` 25                             | `depth` 15, `limit` 500                        |
| `type_hierarchy`    | `direction`, `handle`              | `depth` 1, `limit` 25                             | `depth` 10, `limit` 500                        |
| `implementations`   | `handle`                           | `limit` 25                                        | `limit` 500                                    |
| `file_deps`         | `direction`, `file`                | `depth` 1, `limit` 25                             | `limit` 500                                    |
| `rename_preview`    | `handle`, `newName`                | `maxEdits` 5000                                   | `maxEdits` 10000                               |
| `refactor_plan`     | `handle`                           | -                                                 | each max 500                                   |
| `query_sqlite`      | `query`                            | `limit` 100                                       | `limit` 500, 10s deadline                      |

### Runtime limits

| Setting                              | Default | Notes                                                                   |
| ------------------------------------ | ------- | ----------------------------------------------------------------------- |
| `mcpToolConcurrency`                 | 4       | Shared across HTTP requests and sessions; returns retryable busy error. |
| `httpBodyTimeoutMs`                  | 30 s    | Returns `408 Request Timeout`.                                          |
| `mcpToolTimeoutMs`                   | 5 min   | Aborts expired tool calls.                                              |
| `--index-wait-ms` / `mcpIndexWaitMs` | 15 s    | Applies to the 8 budgeted tools; `0` waits without limit.               |
| Legacy HTTP session cap              | 32      | Active requests and open SSE streams are not evicted.                   |
| Automatic server idle timeout        | 1 min   | 30 min without a disk cache or with a session-only SQLite path.         |
| Bridge and HTTP session idle timeout | 30 min  | Separate from automatic server shutdown.                                |

### Portable handles

Lines and columns are 1-based. Columns count UTF-16 code units. `goto.handle` and `refs.handle` also accept `<file>::<symbol>`.

- `file:<path>`
- `symbol:<path>:<name>:<line>:<column>`
- `chunk:<path>:<line>`
- `sql:<name>:<path>:<line>`
- `graph:<path>`
- Review targets (not portable handles): `review:base=<ref>;head=<ref>`

Values inside handles are URL-encoded. See [CLI reference](./cli.md) for matching CLI commands and flags.

## Related docs

- [Installation](./installation.md)
- [CLI reference](./cli.md)
- [Agent workflows](./agent-workflows.md)
- [Library API](./library-api.md)
- [Caching and graphs](./caching-and-graphs.md)
- [How it works](./how-it-works.md)
