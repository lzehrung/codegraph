# Library API

The library is the engine behind the CLI and the MCP server, called from your own Node.js or TypeScript code (Node.js 22.16+). You build a `ProjectIndex` once, then ask it for definitions, references, dependency graphs, diff impact, or chunks, and you get typed objects instead of text. Use it to build your own tool, CI check, or agent; use the [CLI](./cli.md) for quick questions and the [MCP server](./mcp.md) for editor agents.

The programs on this page run on a small order service ([sample project](./cli.md#sample-project)); each printed result is the real output of the program above it. To run one, save it as a `.mts` file in the project root and run it with `node` (Node.js 22.18 or newer runs TypeScript as it is). For exact option and return types, check the generated declarations (`dist/*.d.ts` or `packages/codegraph-core/dist/*.d.ts`, referenced by each package's `exports.*.types` entry). For CLI and agent workflows, see [Agent workflows](./agent-workflows.md).

## Key terms

If you are new to Codegraph, start with these terms.

| Term                    | Meaning                                                                                                                                                                                                                              |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Project root            | The repository directory you pass as `root`. It bounds config lookup, file access and relative output paths.                                                                                                                         |
| `ProjectIndex`          | In-memory snapshot of files, symbols, and resolved links. Most core functions take one.                                                                                                                                              |
| Symbol and handle       | A named declaration (function, class, type, table, resource) and its stable ID, such as `symbol:src%2Fservice.ts:run:5:3`. Get handles from `resolveSymbolTarget`, `listSymbols`, or `queryWorkspaceSymbols`; never hand-build them. |
| Target forms            | Handle, `file::symbol`, `file:line[:column]`, or exact name.                                                                                                                                                                         |
| References vs callers   | References return all proven uses (including imports and definitions). Callers return only proven calls.                                                                                                                             |
| Coverage                | `complete` means every known static candidate was checked without a cap (not dynamic loads). `partial` lists skipped-site reasons; treat it as incomplete and verify with text search or a compiler.                                 |
| `not_found` / truncated | `not_found` means resolution failed. `truncated: true` or non-zero `omittedCounts` means output hit a limit.                                                                                                                         |
| Session vs index        | `ProjectIndex` is one static snapshot. `createAgentSession()` stays warm across calls and tracks file changes.                                                                                                                       |
| Freshness               | Whether cached data matches disk: `fresh`, `stale` (changed), or `unchecked` (`manual` policy).                                                                                                                                      |
| Detailed graph          | Symbol-level edges (`calls`, `extends`, `implements`, `overrides`, `uses`) over the file graph.                                                                                                                                      |
| Library-only            | Exports with no CLI flag or MCP tool; see [Library-only vs CLI and MCP](#library-only-vs-cli-and-mcp).                                                                                                                               |

## Install and quick start

Install the package you need, build an index, and run your first lookup.

Use `@lzehrung/codegraph-core` for the library alone (no CLI, MCP server, installer, or viewer). Use `@lzehrung/codegraph` if you also want those tools or `@lzehrung/codegraph/mcp`.

```bash
npm install @lzehrung/codegraph-core
```

This program indexes the project, resolves `src/pricing.ts::priceWithTax`, and lists every reference:

```ts
import { buildProjectIndex, findReferencesById, resolveSymbolTarget } from "@lzehrung/codegraph-core";

const index = await buildProjectIndex(process.cwd());
const target = resolveSymbolTarget(index, "src/pricing.ts::priceWithTax");
if (target.status !== "exact") throw new Error(`Cannot pick one declaration: ${target.status}`);

const references = await findReferencesById(index, target.target.handle);
if (references.status !== "ok") throw new Error(references.reason);

console.log(`indexed ${index.byFile.size} files with ${index.graph.edges.length} import edges`);
console.log(`handle: ${target.target.handle}`);
console.log(`coverage: ${references.referenceCoverage.state}`);
for (const { file, range, via } of references.references) {
  const role = via?.importBinding ? ` (${via.importBinding} binding)` : "";
  console.log(`${file}:${range.start.line}:${range.start.column}${role}`);
}
```

<!-- example:library-references-output:start -->

```console
$ node library-references.mts
indexed 10 files with 14 import edges
handle: src/pricing.ts::priceWithTax::46
coverage: complete
src/invoice.ts:1:10 (imported binding)
src/invoice.ts:6:19
src/order-service.ts:2:10 (imported binding)
src/order-service.ts:26:12
src/pricing.ts:3:17
```

<!-- example:library-references-output:end -->

`coverage: complete` means Codegraph checked every indexed candidate file without a cap. The two `imported binding` lines are the import statements, the other lines before the last are calls, and `src/pricing.ts:3:17` is the declaration itself. `resolveSymbolTarget` returns an index-level handle (`file::name::offset`); agent sessions, the CLI, and MCP return portable `symbol:` handles. If the target had been `ambiguous` or `not_found`, the program would stop with that status.

Core indexing APIs do not read `codegraph.config.json` automatically. Load it and pass its fields when you want the same discovery, graph, and language-extension settings as the CLI:

```ts
import { buildProjectIndex, loadCodegraphConfig } from "@lzehrung/codegraph-core";

const root = process.cwd();
const config = await loadCodegraphConfig(root);
const index = await buildProjectIndex(root, {
  ...(config.discovery ? { discovery: config.discovery } : {}),
  ...(config.graph ? { graph: config.graph } : {}),
  ...(config.languages?.extensions ? { languageExtensions: config.languages.extensions } : {}),
});
```

## Runtime, errors, and coverage

Codegraph needs the native parser package `@lzehrung/codegraph-native` to parse source code. There is no reduced or JavaScript-only fallback mode.

- **Missing native addon:** throws an error; diagnose with `isNativeTreeSitterAvailable()` or `codegraph doctor`.
- **Engine:** the Rust engine reads C, C++, Go, Python, C#, CSS, Java, Kotlin, Less, Ruby, Rust, SCSS, SQL, Terraform, Zig, JavaScript, and TypeScript, and the TypeScript engine every other language ([Engines](./language-parity.md#engines)). `BuildReport.engine.families` names the engine of each language family and the reason of a fallback. `CODEGRAPH_ENGINE=typescript` selects the TypeScript engine for C, C++, C#, CSS, Java, Kotlin, Less, Ruby, Rust, SCSS, SQL, Terraform, and Zig as well; a value other than `rust` or `typescript` throws.
- **Skips and query failures:** oversized files report `sourceTooLarge` in `BuildReport`; failed native queries report `queryFailure` with no regex fallback. Graph-only document and stylesheet formats keep their extractors.
- **Evicted file changed:** `goToDefinition`, `findReferences`, and `buildSymbolGraphDetailed` throw `StaleQuerySourceError` if a file changed or disappeared after syntax eviction. Rebuild the index or call `session.invalidate()`.
- **Missing or ambiguous target:** `resolveSymbolTarget` returns `{ status: "exact" | "ambiguous" | "not_found" }`. `findReferences` returns `not_found` for non-code module targets such as synthetic JSON default exports; rename previews mark them unsafe.
- **Partial coverage:** `findReferences` reports `referenceCoverage.state` (`"complete" | "partial"`). `partial` lists ordered `reasons` (`parser_degraded`, `parse_error`, `unresolved_import`, `strategy_unavailable`, `name_equivalence_unavailable`, `unindexed_trait`, `unaccounted_occurrence`, `untracked_selector_uses`, `truncated`) and may list `affectedFiles`. `unaccounted_occurrence` gives the first same-name token that the list could not account for in `referenceCoverage.unaccountedOccurrence` (`file` and `range`). `untracked_selector_uses` means HTML, templates, or scripts may name the SCSS class or ID; those uses are not checked.
- **Bounds and lower bounds:** capped calls set `truncated: true` or non-zero `omittedCounts`; lower-bound flags (`candidateCounts.indexedTextChunksLowerBound`) mean scanning stopped early.
- **Keys vs display paths:** `ProjectIndex.byFile` and `modules` use normalized keys (lowercased on case-insensitive drives). Read display paths from `ModuleIndex.file` and `SymbolDef.file`.

## Public API Boundary

Choose the narrowest entry point for what you are building, and import only from published package names.

| Entry point                          | Provides                                                                                                                                                              |
| ------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `@lzehrung/codegraph-core`           | Core library without CLI, MCP, installer, or viewer. Mirrors `/agent`, `/graphs`, `/impact`, `/indexer`, and `/languages`.                                            |
| `@lzehrung/codegraph`                | Full product package (CLI, MCP, viewer, installer) plus re-exports of the core library.                                                                               |
| `@lzehrung/codegraph-core/agent`     | Agent sessions, file views, `orient`, `search`, `explore`, `explain`, `packet`, hierarchy, rename, refactor, and `tool_*` wrappers (no MCP server or CLI formatters). |
| `@lzehrung/codegraph-core/graphs`    | File and symbol graph builders, queries, renderers, grep, hotspots, cycles, and unresolved imports.                                                                   |
| `@lzehrung/codegraph-core/indexer`   | Project indexing, workspace symbols, navigation, references, symbol handles, and API surface.                                                                         |
| `@lzehrung/codegraph-core/impact`    | Diff impact analysis, streaming impact, context, candidate tests, and call compatibility.                                                                             |
| `@lzehrung/codegraph-core/languages` | Language registry metadata and `supportForFile*` helpers.                                                                                                             |
| `@lzehrung/codegraph/mcp`            | `createCodegraphMcpHandlers`, `listCodegraphMcpTools`, and `serveCodegraphMcp` (product package only).                                                                |

API stability tiers:

- **Public-stable APIs:** indexing (`buildProjectIndex`, `buildProjectIndexIncremental`, `buildProjectIndexFromFiles`), `goToDefinition`, `findReferences`, symbol handles, `resolveSymbolTarget`, `getUndocumentedApiSurface`, graph builders and renderers, `createCodeReviewSession`, `analyzeImpactFromDiff`, `analyzeImpactStreaming`, `buildReviewReport`, SQLite/SQL helpers, chunking, duplicates, drift, config loading, language metadata, native runtime checks, indexer aliases (`queryWorkspaceSymbols`, `queryCallHierarchy`, `queryTypeHierarchy`, `queryImplementations`), session presets, and partial-result helpers.
- **Public-legacy APIs:** lower-level exported building blocks kept for existing callers. Prefer the higher-level APIs above for new code.
- **Internal-only modules:** never import from generated paths such as `@lzehrung/codegraph-core/dist/...` or repo-internal source files. Semver does not cover them.

### Library-only vs CLI and MCP

These helpers exist only in the library API and have no CLI flag or MCP tool:

- Review sessions: `createCodeReviewSession()`, `SessionManager`, `SESSION_PRESETS`, `getSessionPreset()`, and `mergePreset()`
- Indexing controls: `buildProjectIndexFromFiles()`, `buildProjectIndexIncremental()`, and `useBloomFilters: false`
- Chunking helpers: `chunkIdAt()`, `chunkFile()`, `chunkTextFile()`, `chunkSFCFile()`, and custom `tokenizer` functions
- Streaming, drift, and partial results: `analyzeImpactStreaming()`, `analyzeArchitectureDrift()` snapshot comparison, and `partial-results` helpers (`success`, `partial`, `failed`, `withPartialResults`)
- Session and server tuning: `createAgentSession()` `markChanged()`, `freshness` callbacks, and `createCodegraphMcpHandlers()` options `watchDebounceMs`, `watchMinRefreshIntervalMs`, `watchIdleMs`, `mcpToolConcurrency`, `mcpToolTimeoutMs`, and `httpBodyTimeoutMs` (the CLI exposes only `--no-watch` and `--index-wait-ms`)
- Resolution and SQL helpers: `resolveSymbolTarget()`, `requireSemanticSymbol()`, `collectSqlReviewContext()`, `extractSqlFactsFromSource()`, `projectSqlFactsToGraph()`, and `queryGraphSqliteRaw()`
- Agent framework wrappers: `tool_*` exports in `@lzehrung/codegraph-core/agent`

Default difference for `explore`: `exploreCodegraph()` sets `includeSource` to `true` (matching the CLI), while MCP `explore` sets `includeSource` to `false`.

## Task guide

Each task below starts with what you can do, shows a working example, and notes the defaults that matter.

### Indexing and incremental updates

Build a `ProjectIndex` from a whole repo, a specific file list, or a disk cache so repeated runs reuse unchanged files.

Use `buildProjectIndex(root, options)` for a full build, `buildProjectIndexFromFiles(root, files, options)` for an explicit file list, or `buildProjectIndexIncremental(root, options)` to reuse unchanged modules from disk. Pass `report: { timings: {} }` for discovery timings and `onProgress` for progress events.

```ts
import { buildProjectIndexIncremental } from "@lzehrung/codegraph-core";

const index = await buildProjectIndexIncremental(process.cwd(), {
  gitBase: "origin/main",
  gitHead: "HEAD",
});
console.log(index.byFile.size, index.graph.edges.length);
```

- `gitHead` accepts a Git ref, `"WORKTREE"`, `"STAGED"`, or `"INDEX"`.
- `cache` defaults to `"off"` on index builders. Set `cache: "disk"` to persist reuse. See [Caching and graphs](./caching-and-graphs.md#cache-location) for directory precedence (`cacheDir`, `CODEGRAPH_CACHE_DIR`, `cacheLocation`, repo root, project root).
- Native worker threads run automatically, at most four, once at least 32 files with 1 MB of source need one. Files that the Rust engine reads never do. Set `nativeThreads` for another count, or `useNativeWorkers: false` to turn them off.
- `supportForFile(path)` returns the language support Codegraph assigns to a file.

### Navigation and symbol lookup

Resolve a user or search target to an exact declaration, list symbols in a file, or search symbols across the project.

Use `resolveSymbolTarget(index, input)` with a symbol handle, `file::symbol`, `file:line[:column]`, or an exact name. Inside agent snapshots, use `requireSemanticSymbol()` to throw a clear error instead of checking a status union.

When `goToDefinition` follows an import, `via.importedFrom` names the file imported, including a barrel that re-exports the declaration. For a Go package resolved by the Rust engine, it names the file that declares the selected symbol instead of a representative package file.

For workspace-wide search on a `ProjectIndex`, call `queryWorkspaceSymbols(index, request)` (exported as `workspaceSymbols` on `/indexer` and `/agent`). For one file, call `listSymbols(index, { file, includeImports })` and pass its returned IDs to `goToDefinitionById` and `findReferencesById`.

```ts
import { SymbolKind } from "@lzehrung/codegraph-core";
import { createAgentSession, workspaceSymbolsWithSession } from "@lzehrung/codegraph-core/agent";

const root = process.cwd();
const session = createAgentSession({ root });
const result = await workspaceSymbolsWithSession(session, {
  root,
  query: "CodeReviewSession",
  kinds: [SymbolKind.Class],
  exportedOnly: true,
  limit: 50,
});
console.log(result.symbols.length, result.omittedCounts);
```

`getUndocumentedApiSurface(index)` returns `{ symbols, coverage }`, where `coverage.state` is `"complete"` or `"partial"` with `uncheckedFiles`.

### References, hierarchies, rename, and refactor

Trace where a symbol is used, called, extended, or implemented, and preview renames or refactors without editing files.

Call `findReferences(index, { file, line, column })` or `findReferencesById(index, handle)` on a `ProjectIndex`. Definitions and imports count as references; `Reference.via.importBinding` marks `"imported"` versus `"local"`.

From `@lzehrung/codegraph-core/agent`, prefer the `*WithSession` variants when making multiple calls in one session (standalone variants take `root` and optional `buildOptions`):

| Task                | Function (`@lzehrung/codegraph-core/agent`) | Core alias (`/indexer` or root)                          | Key behavior                                                                                                                                                                            |
| ------------------- | ------------------------------------------- | -------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Callers and callees | `findCallers`, `findCallees`                | `queryCallHierarchy` (`findCallHierarchy` on `/indexer`) | Returns proven `calls` edges only. `callerContexts` defaults on for `findCallers`.                                                                                                      |
| Type hierarchy      | `findSupertypes`, `findSubtypes`            | `queryTypeHierarchy`                                     | Returns proven `extends` and `implements` edges only.                                                                                                                                   |
| Implementations     | `findImplementations`                       | `queryImplementations`                                   | Returns proven type or member implementations and overrides.                                                                                                                            |
| Rename preview      | `previewRename`                             | -                                                        | Read-only. Returns `safe`, `edits`, `conflicts`, `unsafeSites`, `filenameSuggestions`, and `candidateTests`. Private JS/TS members must keep `#`.                                       |
| Refactor plan       | `buildRefactorPlan`                         | -                                                        | Read-only. Combines target, references, callers, callees, hierarchy, implementations, candidate tests, and optional rename preview. Check `plan.sectionIssues` and `plan.rename?.safe`. |

`previewRename` may report an unsafe site at a member declaration when a written supertype outside the project could require its name. This does not remove known edits or add reference or hierarchy results. See [language parity](./language-parity.md#type-hierarchy-rename-and-duplicates) for the limits.

```ts
import { createAgentSession, findCallersWithSession, previewRenameWithSession } from "@lzehrung/codegraph-core/agent";

const root = process.cwd();
const session = createAgentSession({ root });
try {
  const callers = await findCallersWithSession(session, {
    root,
    handle: "symbol:src/service.ts:run:5:3",
    depth: 2,
    limit: 100,
  });
  const preview = await previewRenameWithSession(session, {
    root,
    handle: "symbol:src/Service.ts:Service:1:14",
    newName: "RenamedService",
    includeFilenames: true,
  });
  console.log(callers.entries.length, preview.safe);
} finally {
  session.invalidate();
}
```

### Graphs, discovery, SQL, and links

List project files, build file or symbol dependency graphs, run read-only SQL against graph exports, extract SQL facts, or validate Markdown links offline.

Discover files with `listProjectFiles(root, undefined, options)` or `discoverProjectFiles(root, options)` (both respect Git ignore rules; pass `globRoot` when scanning a subfolder with project-root-relative globs). Build and query graphs with `collectGraph`, `buildSymbolGraph`, `buildSymbolGraphDetailed`, `getDependencies`, `getReverseDependencies`, `getShortestPath`, `findCycles`, `getHotspots`, and `getUnresolvedImports` (excludes graph-only document links unless `includeGraphOnly: true`).

```ts
import { collectGraph, graphToMermaid, listProjectFiles } from "@lzehrung/codegraph-core";

const root = process.cwd();
const graph = await collectGraph(root, await listProjectFiles(root));
console.log(graphToMermaid(graph));
```

- **Graph deltas:** `buildGraphDelta(root, options)` compares the last saved disk manifest against the current working tree. When `requiresFullGraph` is `true`, `added` and `removed` are empty and you must reload the full graph. Without `cache: "disk"`, the baseline does not move forward.
- **Read-only SQLite:** `queryGraphSqliteRaw(dbPath, sql, { deadlineMs })` accepts read-only queries (`SELECT`, `PRAGMA`) with bounded rows, cells, bytes, and a 10-second default deadline. Catch `SqliteQueryDeadlineExceededError`, `SqliteQueryCancelledError`, and `SqliteQueryWorkerCleanupCapacityExceededError`.
- **SQL facts:** `extractSqlFactsFromSource(file, source)`, `projectSqlFactsToGraph(facts)`, and `collectSqlReviewContext(root, { changedFiles, languageExtensions })` return object-level SQL facts without claiming a full schema.
- **Markdown links:** `checkMarkdownLinks(root)` checks local links in `.md` files offline (`missing_file`, `missing_reference`, `missing_fragment`, or `outside_root`) and skips external URLs.

### Sessions and agent helpers

Share one `AgentSession` across repeated calls so Codegraph reuses the index instead of rebuilding on every query.

Create a session with `createAgentSession({ root })`, pass it to `*WithSession` functions, and call `session.invalidate()` when done (drop your reference so memory is freed).

- **Freshness policy:** `check` (default; reports `stale`), `auto` (rebuilds when at most 50 files and 2,000,000 bytes changed), or `manual` (validates the first load only; later calls report `unchecked`, mark rename/refactor `safe: false`, and refuse stale SQLite rebuilds). Call `session.markChanged()` when an external watcher sees an edit before the 5-second cache window.
- **Agent helpers:** `orientCodegraph`, `getCodegraphPacket`, `searchCodegraph` (`hybrid`, `text`, `symbol`, `path`, `sql`, `graph`), `exploreCodegraph`, `explainCodegraphTarget`, `getCodegraphFileView` (reads live disk bytes and summarizes sensitive files unless `allowSensitive: true`), and `buildCodegraphArtifact` (`graph.json` schema v3). For `orientCodegraph`, `budget: "small"` defaults to `health: "skip"`, `"medium"` and `"large"` default to `"summary"`, and `health: "full"` adds duplicate counts.
- **`tool_*` wrappers:** Helpers such as `tool_findReferences` and `tool_previewRename` return JSON envelopes ready for agent frameworks. See the [export reference](#export-reference).

This program asks one session two questions. The second call reuses the index that the first call built:

```ts
import {
  createAgentSession,
  findCallersWithSession,
  workspaceSymbolsWithSession,
} from "@lzehrung/codegraph-core/agent";

const root = process.cwd();
const session = createAgentSession({ root });
try {
  const found = await workspaceSymbolsWithSession(session, { root, query: "priceWithTax", limit: 5 });
  const handle = found.symbols[0]?.handle;
  if (!handle) throw new Error("No symbol matches priceWithTax.");

  // The second call reuses the index that the first call built.
  const callers = await findCallersWithSession(session, { root, handle, depth: 2 });
  console.log(`handle: ${handle}`);
  console.log(`freshness: ${callers.freshness.state}`);
  for (const { depth, symbol } of callers.entries) {
    console.log(`depth ${depth}: ${symbol.name} in ${symbol.location.file}`);
  }
} finally {
  session.invalidate();
}
```

<!-- example:library-session-output:start -->

```console
$ node library-session.mts
handle: symbol:src%2Fpricing.ts:priceWithTax:3:17
freshness: fresh
depth 1: renderInvoice in src/invoice.ts
depth 1: orderTotal in src/order-service.ts
depth 2: handleCreateOrder in src/handler.ts
```

<!-- example:library-session-output:end -->

`freshness: fresh` means the files match the disk. With the default `check` policy, an edited file makes the next answer `stale` instead of rebuilding. `depth` counts the call steps from `priceWithTax`: `renderInvoice` and `orderTotal` call it directly, and `handleCreateOrder` calls `renderInvoice`.

### Review, impact, drift, and duplicates

Measure the blast radius of a diff, build review packets, compare architecture changes between two states, or find duplicate code.

- **Diff impact:** `analyzeImpactFromDiff(root, index, options)` returns `ImpactReport` (or `CompactImpactReport` with `compact: true`). Optional budgets (`maxChangedSymbols`, `maxReferenceLookups`, `maxTotalReferences`, `timeBudgetMs`) cap work and report omissions. `git diff` runs in `root` unless `cwd` overrides it. Check `changedSymbols[].callCompatibility` for argument-count `likely_mismatch` hints and `changedSymbols[].functionScoped` to skip local symbols.
- **Streaming impact:** `analyzeImpactStreaming(root, index, options)` yields progressive chunks and a final `complete.report` (`format: "stream-summary"`). Set `streamSummary: "light"` to drop large metadata fields.
- **Review report:** `buildReviewReport()` combines changed files, changed symbols, `graphDelta`, candidate tests, `riskSummary`, `reviewTasks`, offline `markdownLinks`, optional duplicates, and `sqlContext`. Pass `{ index, loadIndex, duplicateAnalysis, loadDuplicateAnalysis }` to reuse warm state.
- **Architecture drift:** `analyzeArchitectureDrift(root, options)` compares cycles, unresolved imports, API surface, duplicates, hotspots, and graph edges between two states (`graphEdges: "full" | "summary" | "off"`, `publicApi: "all" | "removals" | "off"`, `format: "compact"`).
- **Duplicates:** `findDuplicates(index, options)` returns grouped clone candidates (`schemaVersion: 3`). `findDuplicateContext` and `findDuplicateContexts` filter to target files or ranges. Default `maxCandidatePairs` is `2000000` (max `16000000`).

In this run, the working tree adds a required `discount` parameter to `priceWithTax` and no caller passes it:

<!-- example:library-impact-diff:start -->

```diff
--- a/src/pricing.ts
+++ b/src/pricing.ts
@@ -2,4 +2,4 @@ export const TAX_RATE = 0.2;

-export function priceWithTax(net: number, rate: number): number {
-  return Math.round(net * (1 + rate) * 100) / 100;
+export function priceWithTax(net: number, rate: number, discount: number): number {
+  return Math.round((net - discount) * (1 + rate) * 100) / 100;
 }
```

<!-- example:library-impact-diff:end -->

```ts
import { analyzeImpactFromDiff, buildProjectIndex } from "@lzehrung/codegraph-core";

const root = process.cwd();
const index = await buildProjectIndex(root);
const report = await analyzeImpactFromDiff(root, index, { provider: "git", base: "HEAD", head: "WORKTREE" });

for (const symbol of report.changedSymbols) {
  for (const call of symbol.callCompatibility ?? []) {
    const { callsiteFile: file, status, expected, actual } = call;
    console.log(
      `${file}:${call.callsiteRange.start.line} ${status}: ${symbol.name} takes ${expected.minArgs}, got ${actual.argCount}`,
    );
  }
}
for (const { file, depth } of report.impacted) {
  console.log(`impacted at depth ${depth}: ${file}`);
}
```

<!-- example:library-impact-output:start -->

```console
$ node library-impact.mts
src/invoice.ts:6 likely_mismatch: priceWithTax takes 3, got 2
src/order-service.ts:26 likely_mismatch: priceWithTax takes 3, got 2
impacted at depth 0: src/pricing.ts
impacted at depth 0: src/order-service.ts
impacted at depth 0: src/invoice.ts
impacted at depth 1: src/handler.ts
```

<!-- example:library-impact-output:end -->

Each `likely_mismatch` names a call that passes fewer arguments than the new signature takes. The `depth` is the distance from a changed file: `handler.ts` is not changed or calling the helper, but it depends on a file that does. To compare branches, pass `base: "main"` and `head: "feature-branch"`; `ignoreGlobs: ["**/package-lock.json"]` skips files.

## Semantic chunking

Split a file into token-bounded chunks for embeddings or retrieval, without building a project index (MCP has no chunking tool). See [Chunking](./chunking.md) for layouts, rules, and `Chunk` fields.

- `chunkPath(options)`: chunks a file confined to `root` (or uses `options.source` without reading disk).
- `chunkIdAt(options)`: library-only. Returns the ID of the chunk at `{ offset }` (UTF-16) or `{ line }` (1-based), or `undefined`.
- `chunkFile()`, `chunkTextFile()`, `chunkSFCFile()`: chunk source strings directly using `LANG_CONFIGS`, a `languageId`, or `"vue" | "svelte"`.
- `estimateTokens()`: default token estimator passed to `tokenizer`.

```ts
import { chunkIdAt, chunkPath } from "@lzehrung/codegraph-core";

const options = { root: process.cwd(), file: "src/repository.ts", minTokens: 20, maxTokens: 60 };
const chunks = await chunkPath(options);
const changedId = await chunkIdAt({ ...options, at: { line: 16 } });

for (const { id, startLine, endLine, kind, names = [] } of chunks) {
  const label = names.length ? `${kind} ${names.join(", ")}` : kind;
  console.log(`lines ${startLine}-${endLine}: ${label}${id === changedId ? "   <- line 16" : ""}`);
}
```

<!-- example:library-chunks-output:start -->

```console
$ node library-chunks.mts
lines 1-7: import OrderRepository
lines 8-10: class InMemoryOrderRepository
lines 11-14: method save
lines 15-18: method find   <- line 16
```

<!-- example:library-chunks-output:end -->

`chunkIdAt` finds the chunk that holds line 16 (the `find` method). Use it to map a changed line to the one chunk to embed again. A merged chunk lists every name it holds.

Defaults: `minTokens: 150` (ignored by `chunkTextFile`), `maxTokens: 400`, `maxChars: 16 * maxTokens`, and `layout: "partition"` (or `"nested"`). Invalid `language` or `maxChars` values throw `RangeError`.

## MCP embedding

Embed Codegraph's MCP tool handlers directly in your own Node.js server or agent runtime. Import `createCodegraphMcpHandlers`, `listCodegraphMcpTools`, and `serveCodegraphMcp` from `@lzehrung/codegraph/mcp`.

```ts
import { createCodegraphMcpHandlers } from "@lzehrung/codegraph/mcp";

const handlers = createCodegraphMcpHandlers({
  root: process.cwd(),
  artifactPath: "codegraph-out",
  readOnly: true,
});

const search = await handlers.search({ query: "auth user", limit: 5 });
const orient = await handlers.orient({ includeRoots: ["src"], budget: "small" });
console.log(search.freshness.state, orient.focus.length);
handlers.dispose();
```

- **Ownership:** If you omit `session`, call `handlers.dispose()` when finished. If you pass `session`, you own it and must call `session.invalidate()` after all consumers finish.
- **Config loading (`useConfig`):** Defaults to `true`. Set `false` to ignore project and user config files (no effect when you supply `session`).
- **Server options (`serveCodegraphMcp`):** `warmup` (`"base"` default for an owned session, `"symbols"`, or `"off"` default for a supplied session), `mcpToolConcurrency` (default `4`), `mcpToolTimeoutMs` (default `300_000`, `0` disables), `httpBodyTimeoutMs` (default `30_000`), and `mcpIndexWaitMs` (default `15_000`, `0` waits indefinitely; returns `{ status: "index_building" }` on expiry).
- **Watcher options (owned session only):** `watch: false` disables watching. Defaults: `watchDebounceMs` (`500`), `watchMinRefreshIntervalMs` (`5_000`), and `watchIdleMs` (`1_800_000`, `0` never pauses).
- **Build and SQLite guards:** `artifact_build` requires `readOnly: false`. `query_sqlite` is read-only, bounded, and refuses stale artifacts it cannot safely refresh.

See [MCP server](./mcp.md) for stdio and HTTP setup and client configs.

## Export reference

Quick lookup of the main exports by area and entry point.

| Area               | Key exports                                                                                                                                                                                               | Entry point               |
| ------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------- |
| Indexing           | `buildProjectIndex`, `buildProjectIndexIncremental`, `buildProjectIndexFromFiles`, `buildGraphDelta`, `parseFile`                                                                                         | root, `/indexer`          |
| Config and runtime | `loadCodegraphConfig`, `mergeDiscoveryOptions`, `isNativeTreeSitterAvailable`, `getNativeTreeSitterSupportedLanguageIds`                                                                                  | root                      |
| Languages          | `LANGUAGE_SUPPORTS`, `supportForFile`, `supportForFileWithSource`, `supportForFileWithoutHeaderSample`, `supportById`                                                                                     | root, `/languages`        |
| Discovery          | `listProjectFiles`, `discoverProjectFiles`, `getGitHead`, `listChangedFiles`                                                                                                                              | root                      |
| File graphs        | `collectGraph`, `getDependencies`, `getReverseDependencies`, `getShortestPath`, `findCycles`, `getUnresolvedImports`, `getHotspots`, `graphToMermaid`, `graphToDOT`                                       | root, `/graphs`           |
| Symbol graphs      | `buildSymbolGraph`, `buildSymbolGraphDetailed`, `graphToMermaidSymbols`, `graphToDOTSymbols`, `astGrep`, `textGrep`                                                                                       | root, `/graphs`           |
| Navigation         | `resolveSymbolTarget`, `goToDefinition`, `goToDefinitionById`, `findReferences`, `findReferencesById`, `listSymbols`, `getApiSurface`, `getUndocumentedApiSurface`                                        | root, `/indexer`          |
| Hierarchies        | `queryWorkspaceSymbols`, `queryCallHierarchy`, `queryTypeHierarchy`, `queryImplementations` (`workspaceSymbols`, `findCallHierarchy`, `findTypeHierarchy`, `findImplementations` on `/indexer`)           | root, `/indexer`          |
| Agent sessions     | `createAgentSession`, `orientCodegraph`, `getCodegraphPacket`, `searchCodegraph`, `exploreCodegraph`, `explainCodegraphTarget`, `getCodegraphFileView`, `buildCodegraphArtifact`, `requireSemanticSymbol` | `/agent`                  |
| Agent semantics    | `workspaceSymbols`, `findCallers`, `findCallees`, `findSupertypes`, `findSubtypes`, `findImplementations`, `previewRename`, `buildRefactorPlan` (plus `*WithSession` and `tool_*` wrappers)               | `/agent`                  |
| Review sessions    | `createCodeReviewSession`, `CodeReviewSession`, `SessionManager`, `SESSION_PRESETS`, `getSessionPreset`, `mergePreset`                                                                                    | root                      |
| Impact and review  | `analyzeImpactFromDiff`, `analyzeImpactStreaming`, `collectImpactContext`, `listCandidateTestFiles`, `buildReviewReport`                                                                                  | root, `/impact`           |
| Drift and dupes    | `analyzeArchitectureDrift`, `buildArchitectureSnapshot`, `compareArchitectureSnapshots`, `findDuplicates`, `findDuplicateContext`, `findDuplicateContexts`                                                | root                      |
| SQL and SQLite     | `writeGraphSqlite`, `updateGraphSqlite`, `queryGraphSqlite`, `queryGraphSqliteRaw`, `extractSqlFactsFromSource`, `projectSqlFactsToGraph`, `collectSqlReviewContext`                                      | root                      |
| Links and chunking | `checkMarkdownLinks`, `chunkPath`, `chunkIdAt`, `chunkFile`, `chunkTextFile`, `chunkSFCFile`, `estimateTokens`, `LANG_CONFIGS`                                                                            | root                      |
| Partial results    | `success`, `partial`, `failed`, `withPartialResults`, `combinePartialResults`, `mapPartialResult`, `filterErrorsBySeverity`, `summarizePartialResult`                                                     | root                      |
| MCP embedding      | `createCodegraphMcpHandlers`, `listCodegraphMcpTools`, `serveCodegraphMcp`                                                                                                                                | `@lzehrung/codegraph/mcp` |

## Related docs

- [Installation](./installation.md)
- [CLI reference](./cli.md)
- [Caching and graphs](./caching-and-graphs.md)
- [Agent workflows](./agent-workflows.md)
- [Chunking](./chunking.md)
- [MCP server](./mcp.md)
- [How it works](./how-it-works.md)
