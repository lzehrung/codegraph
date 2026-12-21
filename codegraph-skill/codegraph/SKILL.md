---
name: codegraph
description: "Use for repo structure, symbol navigation, dependency analysis, duplicate triage, and PR impact review when plain text search is too shallow."
---

# codegraph

Use Codegraph to find definitions, references, calls, dependencies, and change impact.
Use plain text search for exact strings, logs, config keys, and prose.
Codegraph provides static evidence, not runtime proof.

## Choose the next tool

Prefer mounted MCP tools for repeated queries; they share a warm index. Otherwise, use the CLI.
MCP accepts flat schema fields, not CLI flags or per-call roots.

| Need                                 | CLI                                                             | MCP                                |
| ------------------------------------ | --------------------------------------------------------------- | ---------------------------------- |
| Map an unfamiliar repo               | `codegraph orient --root . --budget small`                      | `orient`                           |
| Find a declaration by name           | `codegraph symbols "Name"`                                      | `workspace_symbols`                |
| Search across code, paths, and docs  | `codegraph search "query"`                                      | `search`                           |
| Find a definition                    | `codegraph goto <target>`                                       | `goto`                             |
| Find references                      | `codegraph refs <target>`                                       | `refs`                             |
| Find callers or callees              | `codegraph callers <handle>` / `codegraph callees <handle>`     | `calls`, with `direction`          |
| Find file dependencies or dependents | `codegraph deps <file>` / `codegraph rdeps <file>`              | `file_deps`, with `direction`      |
| Find a path between files            | `codegraph path <from> <to>`                                    | `path`                             |
| Find base or derived types           | `codegraph supertypes <target>` / `codegraph subtypes <target>` | `type_hierarchy`, with `direction` |
| Find implementations                 | `codegraph implementations <target>`                            | `implementations`                  |
| Read current source                  | `codegraph file <path> --offset 1 --limit 200`                  | `get_file`                         |
| Retrieve context for a known target  | `codegraph packet get <target>`                                 | `packet_get`                       |
| Resolve a search handle              | `codegraph explain <handle>`                                    | `get_symbol`                       |

CLI `goto` / `refs` accepts `file:line:column`, project-relative `file::symbol`, or returned `symbol:` handles.
MCP takes separate `file`, `line`, `column` fields, or `handle`; do not mix forms or invent handles.
Use `codegraph refs <file>` to check every definition in a file.
For absence claims, require `referenceCoverage.state: complete`; `strategy_unavailable` means an applicable reference strategy could not prove all candidate sites, `name_equivalence_unavailable` means language-specific name equivalence could not be verified, and `unindexed_trait` means a PHP class composes a trait the index does not hold. Coverage covers indexed candidates, not unknown dynamic imports. CLI and library import declaration hits label source and alias/default tokens in `via.importBinding`; MCP `refs` flattens this role to top-level `importBinding`.
`parse_error`: for a non-SCSS definition, any ERROR or MISSING region in a candidate or scanned file makes coverage partial, regardless of its contents.
Non-code module targets such as JSON default exports return `not_found` from CLI `refs` (exit 1) and a normal empty MCP `refs` result; `goto` can still resolve that module identity.
Implicit peer lookup uses same-directory package/namespace facts, not compiler build targets. Wider JVM/C# units and Swift files in other directories can make coverage partial; do not treat unresolved peers as proof that a symbol is unused.
`deps`, `rdeps`, and `file_deps` accept symbol handles but traverse the declaring file.

## Follow the task, not the catalog

### Find and understand code

1. Known target: use `goto`, `refs`, or `get_file`. Use `orient` only if you need a repo map.
2. Find declarations with `workspace_symbols` / `codegraph symbols`; use `search` for broader queries.
3. Read source, then follow `refs`, `calls`, or `file_deps`. File dependencies are not symbol calls.

`explore` / `codegraph explore "query"` combines one search with context from its top results; it does not plan subqueries.
MCP omits source unless `includeSource: true`; CLI includes it unless `--no-source`.

### Review changes

Start with the compact review report:

```bash
codegraph review
codegraph review --base origin/main --head HEAD
```

These review staged and unstaged edits, and branch changes, respectively.
MCP `review` and `impact` require explicit `base` and `head`.
Use `codegraph impact --base HEAD --head WORKTREE` for wider dependency impact.
Review and impact ranges select changes, not the indexed project scope.

Get candidate test paths with `codegraph affected --base HEAD --head WORKTREE --quiet`, then run the relevant tests.

### Plan a refactor

Resolve the symbol, then inspect `refs`, callers, or implementations.
Use `codegraph refactor-plan <handle>` / MCP `refactor_plan` for references, calls, hierarchy, and candidate tests from one snapshot.
For renames, use `codegraph rename-preview <target> <new-name> --json` / MCP `rename_preview`, or add `--rename <new-name>` to `refactor-plan`.
Keep the `#` prefix when renaming a TypeScript, TSX, or JavaScript private member.

These tools do not edit source.
Treat `safe: false` (nested `rename.safe` in refactor plans), conflicts, unsafe sites, omissions, and `sectionIssues` as blockers until checked.
Filename results are suggestions only.

## Keep results small and check their limits

- Use readable CLI output for direct reading; `--json` for exact fields, ranges, handles, or tool chaining. Do not parse display text.
- Use narrow queries and small limits. `codegraph search --no-snippets` avoids source you will read separately.
- Check `truncated`, `omitted`, and `omittedCounts`. A capped result is incomplete; narrow the query or raise its limit.
- For indexed text search, inspect `candidateCounts.indexedTextChunks` and `omittedCounts.indexedTextChunks` separately from final `omittedCounts.results`; a true `candidateCounts.indexedTextChunksLowerBound` means the candidate counts are incomplete.
- Dependency, call, and type hierarchy queries default to depth 1. Increase depth for transitive results: `callers` / `callees` (MCP `calls`) go to depth 15 and `supertypes` / `subtypes` to depth 10, bounded by `--limit` with the rest counted in `omittedCounts.symbols`.
- `callers` / MCP `calls` also lists direct module and anonymous `callerContexts` outside named callers. They are not handles or transitive links and have separate omission counts. Pass `--no-caller-contexts` / `includeCallerContexts: false` when you only need named callers.
- For `file` / `get_file`, offsets are 1-based; continue at `page.nextOffset`. Request indexed context with `--include-graph-context` / `includeGraphContext: true`.
- Calls and type relationships are proven indexed edges, not complete runtime coverage. Missing edges do not prove absence.
- Check `analysis` and backend reports when present. Skipped oversized files (`sourceTooLarge`) and failed native queries (`queryFailure`) limit coverage; do not infer that missing symbols are absent.
- Duplicate matches, candidate tests, and compatibility hints are leads. Verify behavior with focused tests or execution.

## Scope, freshness, and sensitive files

- CLI `--root` sets the project boundary. Use project-relative paths; MCP uses the root fixed at server startup.
- Default CLI stdio clients share a compatible owner per physical project root; inspect with `codegraph server status --root . --json`. After runtime/configuration incompatibility, explicitly stop the owner with `codegraph server stop --root .`, then reconnect.
- If `codegraph mcp serve` connects but tool calls report an unknown root scope or require project selection, no index is running. Restart with `--root <project>`, use `--workspace <config>` for selected repositories over stdio, or pass `--allow-parent-root` only when whole-root indexing is intentional.
- A busy `codegraph server start` or `codegraph server stop` error names the lock file, its holder, and a remedy: wait for the lease to expire, or remove `.codegraph-server.lock` only after verifying that no lifecycle command is running in any environment, including WSL or a process with another state directory.
- For independent repositories, launch `codegraph mcp serve --root /path/to/workspace --workspace workspace.json`, then call `workspace_projects`. Set `project` for direct tools or reuse returned qualified handles; only `search` and `workspace_symbols` fan out without a selector. Check each project's errors, freshness and coverage. `--allow-parent-root` is an explicit whole-root override, not workspace selection.
- Config globs are project-root-relative; CLI `--include-glob` / `--ignore-glob` filters are relative to each scan root. For `duplicates`, they do not alter the shared project-index cache. Use `--no-gitignore` only for deliberately included ignored files.
- Current-state CLI queries reuse and validate the disk index. `init`, `index`, and `sync` are not prerequisites.
- Use `--cache-strict` to bypass Git's change detection, or `--cache-verify` to recheck the disk cache. Both flags work with whole-project `codegraph inspect` and `codegraph hotspots`. Positional roots and one-off CLI globs make these commands build the selected scope fresh without reading the shared project index.
- Without a path or `--root`, `init`, `status`, `sync`, and `uninit` use the nearest initialized parent directory, without crossing a Git repository, home, or filesystem-root boundary.
- `init` and `sync --init` warm the cache at the new manifest's project anchor, including Git subdirectories; later queries reuse it. Explicit cache settings retain precedence.
- `uninit` keeps the disk cache. To remove `<project>/.codegraph/`, run `codegraph server stop --root <project>` if `.codegraph/server.json` exists, then `codegraph uninit --root <project> --purge` from outside `.codegraph/`. Caches configured with `--cache-dir`, `CODEGRAPH_CACHE_DIR`, or the user cache location stay.
- Check MCP `freshness`; on `stale`, run `refresh_index` and repeat the query. `artifact_build` requires fresh state and write access. `unchecked` comes only from an embedded manual-policy session: it cannot check or build a SQLite artifact, so rebuild the artifact with `codegraph artifact --sqlite`.
- The MCP server watches project files and refreshes the index in the background by default (`--no-watch` turns that off), so a `stale` answer after a large change burst, such as a branch switch, usually clears on its own.
- On a cold start, MCP `search`, `explore`, `orient`, `get_file` with `includeGraphContext`, `review`, `packet_get`, `workspace_symbols`, and `impact` that outwait their index build (15 s by default, `--index-wait-ms`) return `{ "status": "index_building" }` with `progress`, not an error. The build continues, so call the same tool again; do not restart the server or switch tools. Other MCP tools wait for the index without a limit.
- Plain `get_file` / `codegraph file` reads live bytes. CLI cache flags require `--include-graph-context`. For `codegraph search --mode path`, add `--from` to use `--cache` or `--cache-verify`.
- Recognized sensitive files return summaries or metadata. Enable `--allow-sensitive` / `allowSensitive: true` only for deliberate raw access.

## Other tasks and recovery

- Architecture checks: `codegraph inspect`, `codegraph hotspots` (fan-in and fan-out connectivity), `codegraph cycles`, `codegraph unresolved`, and `codegraph apisurface`.
- API documentation checks: `codegraph apisurface --undocumented` lists checked local exports without a docstring. A partial-coverage note (or `coverage.uncheckedFiles` in `--json`) names files it could not check; do not treat those files as undocumented.
- Duplicate cleanup: `codegraph duplicates --root . ./src --profile cleanup`. It excludes imports from every supported import syntax. On a very large repo the result can be partial: `--json` `stats.candidatePairBudget` names the skipped pairs, and `--max-candidate-pairs` or `--max-bucket-size` tunes what is kept. Local Markdown links: `codegraph links --json`.
- Specialized reads: `codegraph grep --query` for syntax trees, `codegraph chunk <file> --json` for embedding chunks, and `codegraph dumpmod` for indexed module data. Chunk paths and IDs are relative to `--root`, so they match across checkouts; a file outside `--root` exits `2`. `--layout nested` adds overlapping chunks for the declarations inside a chunk.
- Compare revisions with `codegraph drift`, which rejects cache flags. Use `codegraph graph-delta` without a selection for `changedFiles` that includes changed sources and indirect edge owners, not the full file list; it honors configured discovery. Add `--cache disk` to advance the baseline or use `--cache-verify`. When `graph-delta` reports `requiresFullGraph`, reload the full graph instead of applying its empty edge lists.
- Export with `codegraph graph --json`. To use cache flags, select symbols, SQLite, or `graph --cache-verify`; plain `graph` and `cycles` with scan roots have no cache. Create bundles with `codegraph artifact build` / MCP `artifact_build`; query SQLite exports with `codegraph sql` / MCP `query_sqlite`.
- SQL tools (navigation, review context, explain, duplicates, `graph --sql-artifacts`) treat every SQL suffix the language registry knows (`.sql`, `.ddl`, `.pgsql`, `.mysql`) plus `languages.extensions` mappings from `codegraph.config.json` as SQL. CLI `goto`, `refs`, `dumpmod`, `graph`, and `review` honor those mappings too.
- If MCP startup or transport fails, do not keep retrying that server. Run `codegraph doctor` to check the required native addon, then use the CLI if it is available. Doctor separates loaded grammars from graph-only languages.
- `codegraph doctor` and `codegraph status` show the installed version and may show an upgrade command. Set `CODEGRAPH_NO_UPDATE_CHECK=1` to turn off checks and notices; they are also off when `CI` is set or when tests run. Use `codegraph doctor --root <project>` to check for a version mismatch with a registered MCP owner or server.
- First CLI queries may build an index; progress goes to stderr. Use `codegraph orient --report` to diagnose index costs.
- After a Codegraph update, preview integration changes with `codegraph install --refresh`; use `--yes` only to apply safe updates. Restart or reload the owning MCP client. `refresh_index` refreshes project state, not running tool code; a tool error that says the codegraph package changed on disk means the same restart is due.
- CLI exit `1` can mean findings, no target, or a runtime failure: read the output. Exit `2` means invalid usage or input.
- Preview setup with `codegraph install --dry-run`. Do not overwrite user config, delete reported cache paths, or stop unrelated processes automatically.

## Look up details only when needed

Use `codegraph help <command>` for flags and `codegraph help advanced` for the full catalog.
Use mounted MCP schemas for exact field names and limits.
The CLI package is `@lzehrung/codegraph`, not the unscoped `codegraph` package.

- [CLI reference](https://github.com/lzehrung/codegraph/blob/main/docs/cli.md)
- [MCP reference and server setup](https://github.com/lzehrung/codegraph/blob/main/docs/mcp.md)
- [Installation](https://github.com/lzehrung/codegraph/blob/main/docs/installation.md)
- [Agent workflows and library sessions](https://github.com/lzehrung/codegraph/blob/main/docs/agent-workflows.md)
