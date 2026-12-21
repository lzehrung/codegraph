# Library API

Use Codegraph from Node.js and TypeScript (Node.js 22.16+) to index repositories, resolve definitions and references, build graphs, analyze diffs, chunk files, or embed MCP handlers.

For exact option and return fields, inspect the generated declarations (`dist/*.d.ts` or `packages/codegraph-core/dist/*.d.ts`, referenced by each package's `exports.*.types` entry). For CLI and agent workflows, see [Agent workflows](./agent-workflows.md).

## Install and quick start

Install `@lzehrung/codegraph-core` for the library without the CLI, MCP server, installer, or viewer. Install `@lzehrung/codegraph` if you also need those surfaces or `@lzehrung/codegraph/mcp`.

```bash
npm install @lzehrung/codegraph-core
```

Build an index, resolve a symbol target, and read its references:

```ts
import { buildProjectIndex, findReferencesById, resolveSymbolTarget } from "@lzehrung/codegraph-core";

const index = await buildProjectIndex(process.cwd());
const target = resolveSymbolTarget(index, "src/service.ts::start");

if (target.status === "exact") {
  const refs = await findReferencesById(index, target.target.handle);
  if (refs.status === "ok") {
    console.log(refs.referenceCoverage.state, refs.references.length);
  }
} else if (target.status === "ambiguous") {
  console.log(target.candidates.map((candidate) => candidate.handle));
} else {
  console.log(`Not found: ${target.input}`);
}
```

Core indexing APIs do not read `codegraph.config.json` automatically. Pass its fields explicitly when you want CLI-equivalent behavior:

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

Codegraph requires `@lzehrung/codegraph-native` for source parsing. There is no reduced or non-native mode.

- **Missing native addon:** raises an error. Use `isNativeTreeSitterAvailable()` or `codegraph doctor` to diagnose installs.
- **Native skips and query failures:** oversized files appear as `sourceTooLarge` in `BuildReport`; failed native queries appear as `queryFailure` with no regex fallback. Graph-only document and stylesheet formats keep their extractors.
- **Stale source after eviction:** after a file's syntax is evicted from memory, `goToDefinition`, `findReferences`, and `buildSymbolGraphDetailed` throw `StaleQuerySourceError` if the file changed or disappeared. Rebuild the `ProjectIndex` (or call `session.invalidate()`) and retry.
- **`not_found` and ambiguity:** `resolveSymbolTarget` returns `{ status: "exact" | "ambiguous" | "not_found" }`. `findReferences` returns `not_found` for non-code module targets such as synthetic JSON default exports; rename previews mark them unsafe.
- **`referenceCoverage`:** `findReferences` always reports `state: "complete" | "partial"`. `complete` means every statically linked candidate known to the index was checked without hitting a cap (not unknown dynamic loads). `partial` lists ordered `reasons` (`parser_degraded`, `parse_error`, `unresolved_import`, `strategy_unavailable`, `name_equivalence_unavailable`, `unindexed_trait`, `truncated`) and `affectedFiles` in deterministic path order.
- **`truncated` and `omittedCounts`:** bounded responses set `truncated: true` or non-zero `omittedCounts`. Lower-bound flags (such as `candidateCounts.indexedTextChunksLowerBound`) signal when retrieval stopped before counting every match.
- **Path keys vs display paths:** `ProjectIndex.byFile` and `modules` are keyed by normalized file identity (lowercased on case-insensitive volumes). Read display paths from `ModuleIndex.file` and `SymbolDef.file`.

## Public API Boundary

Published packages expose these entry points:

| Entry point                          | Provides                                                                                                                                                              |
| ------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `@lzehrung/codegraph-core`           | Core library without CLI, MCP, installer, or viewer. Mirrors `/agent`, `/graphs`, `/impact`, `/indexer`, `/languages`.                                                |
| `@lzehrung/codegraph`                | Full product package (CLI, MCP, viewer, installer) plus convenience re-exports of the core library.                                                                   |
| `@lzehrung/codegraph-core/agent`     | Agent sessions, file views, `orient`, `search`, `explore`, `explain`, `packet`, hierarchy, rename, refactor, and `tool_*` wrappers (no MCP server or CLI formatters). |
| `@lzehrung/codegraph-core/graphs`    | File and symbol graph builders, queries, renderers, grep, hotspots, cycles, unresolved imports.                                                                       |
| `@lzehrung/codegraph-core/indexer`   | Project indexing, workspace symbols, navigation, references, symbol handles, API surface.                                                                             |
| `@lzehrung/codegraph-core/impact`    | Diff impact analysis, streaming impact, context, candidate tests, call compatibility.                                                                                 |
| `@lzehrung/codegraph-core/languages` | Language registry metadata and `supportForFile*` helpers.                                                                                                             |
| `@lzehrung/codegraph/mcp`            | `createCodegraphMcpHandlers`, `listCodegraphMcpTools`, and `serveCodegraphMcp` (product package only).                                                                |

Stability tiers:

- **Public-stable APIs:** indexing (`buildProjectIndex`, `buildProjectIndexIncremental`, `buildProjectIndexFromFiles`), `goToDefinition`, `findReferences`, symbol handles, `resolveSymbolTarget`, `getUndocumentedApiSurface`, graph builders and renderers, `createCodeReviewSession`, `analyzeImpactFromDiff`, `analyzeImpactStreaming`, `buildReviewReport`, SQLite/SQL helpers, chunking, duplicates, drift, config loading, language metadata, native runtime checks, indexer aliases (`queryWorkspaceSymbols`, `queryCallHierarchy`, `queryTypeHierarchy`, `queryImplementations`), session presets, and partial-result helpers.
- **Public-legacy APIs:** lower-level exported building blocks kept for existing callers. Prefer the higher-level APIs above for new code.
- **Internal-only modules:** never import from generated paths such as `@lzehrung/codegraph-core/dist/...` or repo-internal source files. They are not covered by semver.

### Library-only vs CLI and MCP

Some capabilities exist only in the library API and have no CLI flag or MCP tool:

- `createCodeReviewSession()`, `SessionManager`, `SESSION_PRESETS`, `getSessionPreset()`, and `mergePreset()`
- `buildProjectIndexFromFiles()`, `buildProjectIndexIncremental()`, and `useBloomFilters: false`
- `chunkIdAt()`, `chunkFile()`, `chunkTextFile()`, `chunkSFCFile()`, and custom `tokenizer` functions
- `analyzeImpactStreaming()`, `analyzeArchitectureDrift()` snapshot comparison, and `partial-results` helpers (`success`, `partial`, `failed`, `withPartialResults`)
- `createAgentSession()` `markChanged()`, `freshness` callbacks, and `createCodegraphMcpHandlers()` custom `watchDebounceMs`, `watchMinRefreshIntervalMs`, `watchIdleMs`, `mcpToolConcurrency`, `mcpToolTimeoutMs`, `httpBodyTimeoutMs` (the CLI exposes only `--no-watch` and `--index-wait-ms`)
- `resolveSymbolTarget()`, `requireSemanticSymbol()`, `collectSqlReviewContext()`, `extractSqlFactsFromSource()`, `projectSqlFactsToGraph()`, and `queryGraphSqliteRaw()`
- `tool_*` wrappers in `@lzehrung/codegraph-core/agent`

Note on `explore` defaults: `exploreCodegraph()` defaults `includeSource` to `true` (matching the CLI), while MCP `explore` defaults `includeSource` to `false`.

## Task guide

### Indexing and incremental updates

Use `buildProjectIndex(root, options)` for a full build, `buildProjectIndexFromFiles(root, files, options)` for an explicit file list, or `buildProjectIndexIncremental(root, options)` to reuse unchanged modules from a disk cache. Pass `report: { timings: {} }` for discovery timings and `onProgress` for lifecycle updates.

```ts
import { buildProjectIndexIncremental } from "@lzehrung/codegraph-core";

const index = await buildProjectIndexIncremental(process.cwd(), {
  gitBase: "origin/main",
  gitHead: "HEAD",
});
console.log(index.byFile.size, index.graph.edges.length);
```

- `gitHead` also accepts `"WORKTREE"`, `"STAGED"`, or `"INDEX"`.
- `cache` defaults to `"off"` on index builders; set `cache: "disk"` for persistent reuse. See [Caching and graphs](./caching-and-graphs.md#cache-location) for anchor precedence (`cacheDir`, `CODEGRAPH_CACHE_DIR`, `cacheLocation`, repo root, project root).
- Indexing uses native worker threads automatically. Set `useNativeWorkers: false` to opt out.
- `supportForFile(path)` returns the language support Codegraph uses for a file.

### Navigation and symbol lookup

Use `resolveSymbolTarget(index, input)` with a canonical handle, `file::symbol`, `file:line[:column]`, or exact name. In agent snapshots, use `requireSemanticSymbol()` (throws descriptive errors instead of returning status unions).

For workspace search on an index, call `queryWorkspaceSymbols(index, request)` (exported as `workspaceSymbols` on `/indexer` and `/agent`). For file-local listings, call `listSymbols(index, { file, includeImports })` and pass returned IDs to `goToDefinitionById` and `findReferencesById` rather than constructing handle strings by hand.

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

`getUndocumentedApiSurface(index)` returns `{ symbols, coverage }` where `coverage.state` is `"complete" | "partial"` with `uncheckedFiles`.

### References, hierarchies, rename, and refactor

Use `findReferences(index, { file, line, column })` or `findReferencesById(index, handle)` on a `ProjectIndex`. Definitions and import declarations count as references (`Reference.via.importBinding` marks `"imported"` vs `"local"`).

From `@lzehrung/codegraph-core/agent`, call the `*WithSession` variants inside a session (or standalone variants with `root` and optional `buildOptions`):

- **Call hierarchy:** `findCallers` / `findCallees` (returns resolved `calls` edges only; `callerContexts` defaults on for `findCallers`). Index-core alias: `queryCallHierarchy` (`findCallHierarchy` on `/indexer`).
- **Type hierarchy and implementations:** `findSupertypes` / `findSubtypes` / `findImplementations` (proven `extends` / `implements` / override edges only). Index-core aliases: `queryTypeHierarchy`, `queryImplementations`.
- **Rename preview:** `previewRename` (read-only; never edits files). Returns `safe`, `edits`, `conflicts`, `unsafeSites`, `filenameSuggestions`, and `candidateTests`. Private JS/TS members must keep `#`.
- **Refactor plan:** `buildRefactorPlan` (read-only). Bundles target, references, callers, callees, hierarchy, implementations, candidate tests, and optional rename preview in one load. Check `plan.sectionIssues` and `plan.rename?.safe`.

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

Discover files with `listProjectFiles(root, undefined, options)` or `discoverProjectFiles(root, options)` (honors Git ignore rules; pass `globRoot` when scanning a subdirectory with project-root-relative globs). Build and query graphs with `collectGraph`, `buildSymbolGraph`, `buildSymbolGraphDetailed`, `getDependencies`, `getReverseDependencies`, `getShortestPath`, `findCycles`, `getHotspots`, and `getUnresolvedImports` (excludes graph-only document links unless `includeGraphOnly: true`).

```ts
import { collectGraph, graphToMermaid, listProjectFiles } from "@lzehrung/codegraph-core";

const root = process.cwd();
const graph = await collectGraph(root, await listProjectFiles(root));
console.log(graphToMermaid(graph));
```

- **Graph deltas:** `buildGraphDelta(root, options)` compares the last saved disk manifest with the current working tree. Check `requiresFullGraph`: when `true`, `added` and `removed` are empty and you must reload the full graph. Without `cache: "disk"`, the saved baseline does not advance.
- **Read-only SQLite:** `queryGraphSqliteRaw(dbPath, sql, { deadlineMs })` accepts read-only statements (`SELECT`, `PRAGMA`) with bounded rows, cells, bytes, and a 10-second default deadline. Catch `SqliteQueryDeadlineExceededError`, `SqliteQueryCancelledError`, and `SqliteQueryWorkerCleanupCapacityExceededError`.
- **SQL artifact facts:** `extractSqlFactsFromSource(file, source)`, `projectSqlFactsToGraph(facts)`, and `collectSqlReviewContext(root, { changedFiles, languageExtensions })` expose object-level SQL facts without inferring a full schema.
- **Markdown links:** `checkMarkdownLinks(root)` validates local links inside `.md` files offline (returns `missing_file`, `missing_reference`, `missing_fragment`, or `outside_root`; skips external URLs).

### Sessions and agent helpers

For repeated calls, share one `AgentSession` (`createAgentSession({ root })`) instead of rebuilding per call. Pass it to `*WithSession` functions and call `session.invalidate()` when done (drop the reference to free retained query views).

- **Freshness policies:** `check` (default; reports `stale`), `auto` (invalidates within 50 files and 2,000,000 bytes), or `manual` (validates initial load only; reports `unchecked`, marks rename/refactor `safe: false`, and refuses stale SQLite rebuilds). Call `session.markChanged()` when an external watcher detects an edit before the 5-second interval.
- **Incremental detailed graph:** with `memory` or `disk` cache, a session retains per-file parts for TypeScript, TSX, JavaScript, Vue, Svelte, and Python projects; see [Caching and graphs](./caching-and-graphs.md#detailed-symbol-graph).
- **Agent helpers:** `orientCodegraph`, `getCodegraphPacket`, `searchCodegraph` (`hybrid`, `text`, `symbol`, `path`, `sql`, `graph`), `exploreCodegraph`, `explainCodegraphTarget`, `getCodegraphFileView` (reads current bytes from disk and summarizes sensitive files unless `allowSensitive: true`), and `buildCodegraphArtifact` (`graph.json` schema v3).
- **`tool_*` wrappers:** for example `tool_findReferences` and `tool_previewRename` return structured JSON envelopes for agent frameworks; the full list is in the [export reference](#export-reference).

```ts
import {
  createAgentSession,
  getCodegraphPacketWithSession,
  orientCodegraphWithSession,
  searchCodegraphWithSession,
} from "@lzehrung/codegraph-core/agent";

const root = process.cwd();
const session = createAgentSession({ root });
try {
  const orientation = await orientCodegraphWithSession(session, {
    root,
    includeRoots: ["src"],
    budget: "small",
  });
  const firstFile = orientation.focus.find((entry) => entry.file)?.file;
  if (firstFile) {
    const packet = await getCodegraphPacketWithSession(session, { root, target: firstFile, maxSymbols: 25 });
    console.log(packet.kind, packet.followUps);
  }
  const search = await searchCodegraphWithSession(session, { root, query: "auth session", limit: 5 });
  console.log(search.results[0]?.handle);
} finally {
  session.invalidate();
}
```

For `orient`, `budget: "small"` defaults to `health: "skip"`; `"medium"` and `"large"` default to `"summary"`. Pass `health: "full"` to include duplicate counts.

### Review, impact, drift, and duplicates

- **Diff impact:** `analyzeImpactFromDiff(root, index, options)` returns `ImpactReport` or `CompactImpactReport` (with `compact: true`). Optional budgets (`maxChangedSymbols`, `maxReferenceLookups`, `maxTotalReferences`, `timeBudgetMs`) bound work and report omissions. `git diff` runs in `root` unless `cwd` overrides it. Check `changedSymbols[].callCompatibility` for arity-based `likely_mismatch` leads and `changedSymbols[].functionScoped` to skip local symbols.
- **Streaming impact:** `analyzeImpactStreaming(root, index, options)` yields progressive chunks and a final `complete.report` (`format: "stream-summary"`). Set `streamSummary: "light"` to drop large metadata fields.
- **Review report:** `buildReviewReport()` bundles changed files, changed symbols, `graphDelta`, candidate tests, `riskSummary`, `reviewTasks`, offline `markdownLinks`, optional duplicates, and `sqlContext`. Pass optional `{ index, loadIndex, duplicateAnalysis, loadDuplicateAnalysis }` to reuse warm state.
- **Architecture drift:** `analyzeArchitectureDrift(root, options)` compares cycles, unresolved imports, API surface, duplicates, hotspots, and graph edges between two states (`graphEdges: "full" | "summary" | "off"`, `publicApi: "all" | "removals" | "off"`, `format: "compact"`).
- **Duplicates:** `findDuplicates(index, options)` returns grouped clone candidates (`schemaVersion: 3`); `findDuplicateContext` and `findDuplicateContexts` filter to target files or ranges. Default `maxCandidatePairs` is `2000000` (max `16000000`).

```ts
import { analyzeImpactFromDiff, buildProjectIndex } from "@lzehrung/codegraph-core";

const root = process.cwd();
const index = await buildProjectIndex(root);
const report = await analyzeImpactFromDiff(root, index, {
  provider: "git",
  base: "main",
  head: "feature-branch",
  ignoreGlobs: ["**/package-lock.json"],
});
console.log(report.changedSymbols.length, report.impacted.length, report.warning);
```

## Semantic chunking

The root entry point exports chunkers (MCP has no chunking tool). See [Chunking](./chunking.md) for layouts, rules, and `Chunk` fields.

- `chunkPath(options)`: chunks a confined project file on disk (or uses `options.source` without reading disk).
- `chunkIdAt(options)`: library-only; returns the ID of the chunk at `{ offset }` (UTF-16) or `{ line }` (1-based), or `undefined`.
- `chunkFile()`, `chunkTextFile()`, `chunkSFCFile()`: chunk source strings directly using `LANG_CONFIGS`, a `languageId`, or `"vue" | "svelte"`.
- `estimateTokens()`: default token estimator passed to `tokenizer`.

```ts
import { chunkIdAt, chunkPath } from "@lzehrung/codegraph-core";

const options = { root: process.cwd(), file: "src/review.ts", maxTokens: 300 };
const chunks = await chunkPath(options);
const changedChunkId = await chunkIdAt({ ...options, at: { line: 120 } });
console.log(chunks.length, changedChunkId);
```

Defaults: `minTokens: 150` (ignored by `chunkTextFile`), `maxTokens: 400`, `maxChars: 16 * maxTokens`, `layout: "partition"` (or `"nested"`). Invalid `language` or `maxChars` values throw `RangeError`.

## MCP embedding

Import `createCodegraphMcpHandlers`, `listCodegraphMcpTools`, and `serveCodegraphMcp` from `@lzehrung/codegraph/mcp`.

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

- **Ownership:** if you omit `session`, call `handlers.dispose()` when finished. If you pass `session`, you own it and must call `session.invalidate()` after all consumers finish.
- **`useConfig`:** defaults to `true`; set `false` to ignore project and user config files (no effect when `session` is supplied).
- **Server options (`serveCodegraphMcp`):** `warmup` (`"base"` default for owned session, `"symbols"`, or `"off"` default for supplied session), `mcpToolConcurrency` (default `4`), `mcpToolTimeoutMs` (default `300_000`, `0` disables), `httpBodyTimeoutMs` (default `30_000`), `mcpIndexWaitMs` (default `15_000`, `0` waits indefinitely; returns `{ status: "index_building" }` on expiry).
- **Watcher options (owned session only):** `watch: false` disables watching; `watchDebounceMs` (`500`), `watchMinRefreshIntervalMs` (`5_000`), `watchIdleMs` (`1_800_000`, `0` never pauses).
- **`artifact_build` and `query_sqlite`:** `artifact_build` requires `readOnly: false`. `query_sqlite` is read-only, bounded, and refuses stale artifacts it cannot safely refresh.

See [MCP server](./mcp.md) for stdio/HTTP setup and client configs.

## Export reference

| Area             | Key exports                                                                                                                                                                                               | Entry point               |
| ---------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------- |
| Indexing         | `buildProjectIndex`, `buildProjectIndexIncremental`, `buildProjectIndexFromFiles`, `buildGraphDelta`, `parseFile`                                                                                         | root, `/indexer`          |
| Config & runtime | `loadCodegraphConfig`, `mergeDiscoveryOptions`, `isNativeTreeSitterAvailable`, `getNativeTreeSitterSupportedLanguageIds`                                                                                  | root                      |
| Languages        | `LANGUAGE_SUPPORTS`, `supportForFile`, `supportForFileWithSource`, `supportForFileWithoutHeaderSample`, `supportById`                                                                                     | root, `/languages`        |
| Discovery        | `listProjectFiles`, `discoverProjectFiles`, `getGitHead`, `listChangedFiles`                                                                                                                              | root                      |
| File graphs      | `collectGraph`, `getDependencies`, `getReverseDependencies`, `getShortestPath`, `findCycles`, `getUnresolvedImports`, `getHotspots`, `graphToMermaid`, `graphToDOT`                                       | root, `/graphs`           |
| Symbol graphs    | `buildSymbolGraph`, `buildSymbolGraphDetailed`, `graphToMermaidSymbols`, `graphToDOTSymbols`, `astGrep`, `textGrep`                                                                                       | root, `/graphs`           |
| Navigation       | `resolveSymbolTarget`, `goToDefinition`, `goToDefinitionById`, `findReferences`, `findReferencesById`, `listSymbols`, `getApiSurface`, `getUndocumentedApiSurface`                                        | root, `/indexer`          |
| Hierarchies      | `queryWorkspaceSymbols`, `queryCallHierarchy`, `queryTypeHierarchy`, `queryImplementations` (`workspaceSymbols`, `findCallHierarchy`, `findTypeHierarchy`, `findImplementations` on `/indexer`)           | root, `/indexer`          |
| Agent sessions   | `createAgentSession`, `orientCodegraph`, `getCodegraphPacket`, `searchCodegraph`, `exploreCodegraph`, `explainCodegraphTarget`, `getCodegraphFileView`, `buildCodegraphArtifact`, `requireSemanticSymbol` | `/agent`                  |
| Agent semantics  | `workspaceSymbols`, `findCallers`, `findCallees`, `findSupertypes`, `findSubtypes`, `findImplementations`, `previewRename`, `buildRefactorPlan` (plus `*WithSession` and `tool_*` wrappers)               | `/agent`                  |
| Review sessions  | `createCodeReviewSession`, `CodeReviewSession`, `SessionManager`, `SESSION_PRESETS`, `getSessionPreset`, `mergePreset`                                                                                    | root                      |
| Impact & review  | `analyzeImpactFromDiff`, `analyzeImpactStreaming`, `collectImpactContext`, `listCandidateTestFiles`, `buildReviewReport`                                                                                  | root, `/impact`           |
| Drift & dupes    | `analyzeArchitectureDrift`, `buildArchitectureSnapshot`, `compareArchitectureSnapshots`, `findDuplicates`, `findDuplicateContext`, `findDuplicateContexts`                                                | root                      |
| SQL & SQLite     | `writeGraphSqlite`, `updateGraphSqlite`, `queryGraphSqlite`, `queryGraphSqliteRaw`, `extractSqlFactsFromSource`, `projectSqlFactsToGraph`, `collectSqlReviewContext`                                      | root                      |
| Links & chunking | `checkMarkdownLinks`, `chunkPath`, `chunkIdAt`, `chunkFile`, `chunkTextFile`, `chunkSFCFile`, `estimateTokens`, `LANG_CONFIGS`                                                                            | root                      |
| Partial results  | `success`, `partial`, `failed`, `withPartialResults`, `combinePartialResults`, `mapPartialResult`, `filterErrorsBySeverity`, `summarizePartialResult`                                                     | root                      |
| MCP embedding    | `createCodegraphMcpHandlers`, `listCodegraphMcpTools`, `serveCodegraphMcp`                                                                                                                                | `@lzehrung/codegraph/mcp` |

## Related docs

- [Installation](./installation.md)
- [CLI reference](./cli.md)
- [Caching and graphs](./caching-and-graphs.md)
- [Agent workflows](./agent-workflows.md)
- [Chunking](./chunking.md)
- [MCP server](./mcp.md)
- [How it works](./how-it-works.md)
