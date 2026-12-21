# Agent Workflows

Use Codegraph for structural questions: architecture, definitions, references, callers, dependencies, hotspots, cycles, API surface, and change impact. Pair it with plain text search for raw strings, logs, config keys, and prose.

Each task below gives the goal, command order, and trust check. For MCP setup and schemas, see [MCP server](./mcp.md). For full CLI flags, see [CLI reference](./cli.md).

## Defaults to remember

- Bare `codegraph` shows five task-first routes without scanning. Use `codegraph --help` or `codegraph help advanced` for more.
- Use readable output (default) for humans and `--json` for scripts or agents. Do not parse pretty text.
- Put durable exclusions in `codegraph.config.json` (`discovery.ignoreGlobs`).
- Current-state CLI commands validate the disk cache automatically. You do not need to run `codegraph index` or `codegraph sync` first.
- Run `codegraph doctor` only to check package state, the native runtime, or an artifact path.

## Understand an unfamiliar repo

**Goal:** Map the codebase and find the main entry points.

1. Get a compact summary:

   ```bash
   codegraph orient --root . --budget small
   codegraph orient --root . ./src --budget medium --json
   ```

   Small budgets skip heavy health checks. Use `medium` or `large` for cycle, unresolved-import, or duplicate counts.

2. Search for the area you care about:

   ```bash
   codegraph search "auth user" --json
   codegraph search "public users" --mode sql --json
   ```

   Hybrid search is code-first. Use `--mode text` when docs or prose should rank higher.

3. Expand a promising file, symbol, SQL object, or handle:

   ```bash
   codegraph packet get src/cli.ts --max-symbols 25 --json
   codegraph explain "<handle-from-search>" --json
   ```

   Use `codegraph explore "how does auth reach db?" --root .` only when one search plus context from top hits helps. It does not plan subqueries. Pass `--no-source` to omit inline source.

**Trust check:** Check `analysis`, `limits`, and `omittedCounts`. If a file was skipped or degraded in `analysis`, do not assume missing symbols do not exist.

## Find a definition, its uses, and its callers

**Goal:** Locate one declaration and trace who uses or calls it.

1. Find the declaration identity:

   ```bash
   codegraph symbols "CodeReviewSession" --root .
   codegraph symbols "src/session.ts::CodeReviewSession" --json
   ```

   `symbols` excludes imports unless you pass `--include-imports`. Filter with `--kind`, `--exported`, or `--file-glob` (default 50, max 500).

2. Follow the returned handle with direct commands:

   ```bash
   codegraph goto "<handle>"
   codegraph refs "<handle>" --json
   codegraph callers "<handle>" --json
   codegraph callees "<handle>" --json
   codegraph deps src/session.ts
   codegraph rdeps src/session.ts
   ```

**Trust check:** Require `referenceCoverage.state: "complete"` before claiming a symbol is unused; see [Why answers can be partial](./how-it-works.md#why-answers-can-be-partial-or-not_found). Check `truncated`, `omitted`, and `omittedCounts`. File dependencies (`deps`/`rdeps`) are not symbol calls (`callers`/`callees`).

## Read live source files safely

**Goal:** Read current file bytes in bounded pages.

```bash
codegraph file src/auth.ts --offset 1 --limit 200
codegraph file src/auth.ts --offset 201 --limit 200 --max-bytes 80000
codegraph file src/auth.ts --include-graph-context --json
```

- `file` reads live disk bytes without needing a fresh index.
- Offsets are 1-based. Continue at `page.nextOffset`.
- Graph context is opt-in (`--include-graph-context`). When set, `freshness` describes that context, not the file text.
- Files over 16 MiB, binary files, NUL bytes, and invalid UTF-8 are rejected.
- Sensitive text configs return keys only unless `--allow-sensitive` is passed. `.p12` and `.pfx` return metadata only.
- Passing an exact indexed file path to `codegraph explore` adds the same data under `fileView` unless `--no-source` is set.

See [Live file views](./cli.md#live-file-views) for field details.

## Plan a refactor or rename

**Goal:** Gather change evidence and check rename safety without editing files.

1. Resolve the declaration handle with `symbols`, `search`, `review`, or `impact`.
2. Build a one-snapshot refactor plan, or preview a rename:

   ```bash
   codegraph refactor-plan "<handle>" --max-references 200
   codegraph refactor-plan "<handle>" --rename RenamedService --json
   codegraph rename-preview "<handle>" RenamedService --include-filenames --json
   ```

- Codegraph never writes source edits. No apply command or tool exists.
- Keep the `#` prefix on JS/TS private members.
- Comment and string matches are opt-in and low confidence. Filename results are suggestions only.

**Trust check:** Treat `safe: false` (nested `rename.safe` in `refactor-plan`), conflicts, unsafe sites, `sectionIssues`, and omitted edits as blockers.

## Review a diff or PR

**Goal:** Review changed symbols, blast radius, candidate tests, and structural regressions.

1. Start with `review`:

   ```bash
   codegraph review
   codegraph review --base origin/main --head HEAD --json > review.json
   ```

   Use `--head WORKTREE` for staged and unstaged edits, or `--head STAGED` for staged changes only.

2. Add wider impact, affected tests, duplicates, or drift when needed:

   ```bash
   codegraph impact --base HEAD --head WORKTREE
   codegraph affected --base HEAD --head WORKTREE --quiet
   codegraph duplicates --root . ./src --json --min-confidence medium --limit 20
   codegraph drift ./src --base origin/main --head HEAD --graph-edges summary --public-api removals
   ```

   Human-readable `impact` and `review` show high-confidence duplicate leads by default. Override with `--duplicates off|changed|impacted|all`.

**Trust check:**

- **Call compatibility:** Check `callCompatibility` entries with `likely_mismatch`. Missing hints do not prove callers are valid; unsupported, ambiguous, spread, or unresolved calls are skipped.
- **Severity vs confidence:** In `impacted[]`, `severity` ranks effect size and `confidence` reflects resolution certainty. Medium or low confidence is still worth checking.
- **Limited member resolution:** If `diagnostics.memberResolutionCoverage.limitedLanguages` is non-empty, sweep those files with `refs` or text search for `obj.method()` callers.
- **Leads, not proof:** Candidate tests, duplicate groups, and drift metrics are review leads, not runtime proof.

## Connect agents and view graphs

- **MCP server:** Run `codegraph install` to configure agent clients. See [MCP server](./mcp.md) for stdio, shared HTTP, workspaces, and troubleshooting.
- **Graph viewer (humans):** Run `codegraph viewer --root . --open` (default `127.0.0.1:4173`). Agents should use `--json`, MCP, or SQLite instead. See [Viewer](./cli.md#viewer).

## Session management

CLI commands validate the disk cache on every run. Long-lived library callers and MCP servers keep one snapshot in memory instead:

- Use `createCodeReviewSession()` for repeated navigation and impact calls in code.
- Use `createAgentSession()` (or the MCP server) for repeated orient, search, and packet calls.

Choose a freshness policy when creating a session:

- `manual`: refreshes only when you call `refresh()`.
- `check`: reports file or config drift while keeping the current snapshot.
- `auto`: refreshes within its file and byte bounds, and reports `stale` past them.

Call `refresh()` after large edits under `manual` or `check`, and call `dispose()` when finished. For MCP warmup, file watching, and `index_building`, see [Session lifecycle](./mcp.md#session-lifecycle). For presets (`code-review`, `ci-fast`, `development`, `production`) and `SessionManager`, see [Library API](./library-api.md).

## Use Codegraph from TypeScript code

Import core APIs from `@lzehrung/codegraph-core` and wrappers from `@lzehrung/codegraph-core/agent`. Reuse one session or index across repeated calls.

Session example:

```ts
import { createCodeReviewSession } from "@lzehrung/codegraph-core";

const session = await createCodeReviewSession({ root: "/path/to/repo", preset: "code-review" });
const impact = await session.analyzeImpact({ provider: "git", base: "main", head: "feature-branch" });
const refs = await session.findReferences({ file: "/path/to/file.ts", line: 10, column: 5 });
await session.refresh();
session.dispose();
```

Tool wrapper example:

```ts
import { buildProjectIndex } from "@lzehrung/codegraph-core";
import { tool_getFileOverview, tool_impactJSON } from "@lzehrung/codegraph-core/agent";

const root = process.cwd();
const index = await buildProjectIndex(root);
const overview = await tool_getFileOverview(root, "src/utils.ts", { index });
const impact = await tool_impactJSON(root, { provider: "git", base: "HEAD", head: "WORKTREE" }, { index });
```

See [Library API](./library-api.md) for streaming impact (`analyzeImpactStreaming()`), partial results (`withPartialResults()`), symbol queries (`querySymbols()`), and all wrapper signatures.

Common backend review checks after `analyzeImpactFromDiff()`:

- **API routes:** Filter `impact.impacted` for route/controller/api files; flag `changedSymbols` with `exported && signatureChanged`.
- **Schema changes:** Filter `changedSymbols` for model/schema/migration files, then inspect callers with `collectImpactContext()`.
- **Candidate tests:** Pass changed files and symbols to `listCandidateTestFiles()`; run `high` confidence tests first.
- **Security scan:** Run `textGrep()` over `impact.changedFiles` for risky calls (`exec(`, `eval(`, `spawn(`, secrets, SQL concatenation, `innerHTML`).

## Related docs

- [MCP server](./mcp.md)
- [CLI reference](./cli.md)
- [Library API](./library-api.md)
- [Vectorless search](./search.md)
- [Caching and graphs](./caching-and-graphs.md)
- [How it works](./how-it-works.md)
