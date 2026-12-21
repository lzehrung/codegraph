# Library API

Programmatic APIs for indexing, graph building, live file views, agent search/explain/artifacts, MCP handlers, chunking, SQL artifact facts, read-only SQLite inspection, Markdown link checking, and impact analysis.

For sessions, streaming workflows, tool wrappers, and review-oriented recipes, see [docs/agent-workflows.md](./agent-workflows.md).

## Runtime model

Import from `@lzehrung/codegraph-core` or one of its documented library subpaths and call the API directly.

The library requires `@lzehrung/codegraph-native` for source analysis. There is no `native` build option or reduced-mode path. A missing addon raises an error; use `codegraph doctor` to diagnose the installation. Files over the native size limit are skipped with `sourceTooLarge` in the build report, and failed native queries are reported as `queryFailure` without regex recovery. Graph-only document and stylesheet formats keep their supported extraction paths.

```ts
import { buildProjectIndex } from "@lzehrung/codegraph-core";

const index = await buildProjectIndex(process.cwd());
```

For repeated calls, prefer one warm session instead of rebuilding indexes ad hoc:

- `createCodeReviewSession()` for repeated navigation and impact work in library code
- `createAgentSession()` or MCP for repeated orient/search/explain/packet work in agent hosts

One Node.js process uses one filesystem case-sensitivity mode for file identity. Building indexes on roots with different case modes emits a `CODEGRAPH_FILE_IDENTITY_CASE_MODE_CONFLICT` warning naming both roots; use separate processes for those roots.

CLI commands and agent sessions read `codegraph.config.json` from the project root when it exists. Core indexing APIs keep discovery and language mappings explicit, so pass both options directly when you want the same behavior in custom code:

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

`languageExtensions` uses normalized literal suffixes beginning with `.`, supported language IDs, and longest-suffix matching. Suffixes may contain letters, digits, `.`, `_`, `+`, and `-`; `.vue` and `.svelte` remain single-file components and cannot be remapped.

`supportForFile(filePath, languageExtensions?)` resolves the `LanguageSupport` for a path: a mapping wins first, then the extension, and an unmapped `.h` is sampled (first 8 KB) to tell a C++ header from a C one. `supportForFileWithoutHeaderSample` performs the same resolution without that read, so an unmapped `.h` always reports `c`; reach for it only where C and C++ give the same answer, and keep `supportForFile` wherever the choice selects a parser or extractor.

`supportForFileWithSource(filePath, source, languageExtensions?)` resolves the same way but reads the header sample from `source` instead of the disk. Use it whenever the text is already in hand, and for a path missing from the worktree, such as a deleted file rebuilt from a diff, where a sample read would silently report `c`.

## Public API Boundary

The published packages expose these documented entry points:

- `@lzehrung/codegraph-core` for the slim library install without CLI, MCP, installer, or graph-viewer assets. Prefer it for library-only consumers. It mirrors the core and `./agent` / `./graphs` / `./impact` / `./indexer` / `./languages` entrypoints below.
- `@lzehrung/codegraph` for the product package (CLI/MCP/viewer/installer) and a convenience re-export of the core library surface.
- `@lzehrung/codegraph-core/agent` for agent sessions, live file views,
  orient/search/explain/explore/packet helpers, semantic hierarchy, rename and
  refactor helpers, and `tool_*` wrappers. This subpath does **not** include MCP
  server or CLI string-formatters.
- `@lzehrung/codegraph-core/graphs` for graph builders, graph queries, renderers,
  symbol graphs, grep, hotspots, cycles, and unresolved-import helpers.
- `@lzehrung/codegraph-core/indexer` for project indexing, workspace-symbol lookup,
  navigation, references, symbols, and API-surface analysis.
- `@lzehrung/codegraph-core/impact` for diff impact analysis, streaming impact
  reports, impact context, and candidate test helpers.
- `@lzehrung/codegraph-core/languages` for language-support metadata.
- `@lzehrung/codegraph/mcp` for `createCodegraphMcpHandlers`,
  `listCodegraphMcpTools`, and `serveCodegraphMcp`; it requires the product package.

Do not import from generated paths such as `@lzehrung/codegraph-core/dist/...` or
repo-internal source paths. Those modules are implementation details and can
move during refactors.

Public-stable APIs (documented integration surface):

- Indexing and navigation: `buildProjectIndex`, `buildProjectIndexIncremental`,
  `buildProjectIndexFromFiles`, `goToDefinition`, `findReferences`, symbol handles,
  graph builders and renderers.
- API documentation: `getUndocumentedApiSurface(index)` returns `UndocumentedApiSurface`: `{ symbols: UndocumentedApiSymbol[], coverage: { state: "complete" | "partial", uncheckedFiles?: string[] } }`. Each symbol has `file`, `name`, `exportedAs`, `kind`, and `range` (library file paths are absolute). Files whose docstrings cannot be checked contribute no symbols and are listed in `uncheckedFiles`; re-exports have no local declaration and are omitted. See [language parity](./language-parity.md#symbols-and-exports) for capture limits.
- Symbol targets: `resolveSymbolTarget` returns deterministic exact, ambiguous,
  and not-found outcomes for reusable handles, qualified paths, source
  locations, and exact names.
- Sessions: `createCodeReviewSession`.
- Impact and review: impact reports, `buildReviewReport`, `analyzeImpactFromDiff`,
  `analyzeImpactStreaming`.
- Core helpers: SQLite/SQL utilities, chunking, duplicate detection, architecture drift,
  config loading, language metadata, native runtime checks.
- Indexer aliases: `queryWorkspaceSymbols`, `queryCallHierarchy`,
  `queryTypeHierarchy`, `queryImplementations`.
- Session presets (`src/presets.ts`): `SESSION_PRESETS`, `getSessionPreset(name, root)`,
  `mergePreset(base, override)` - typed preset maps for `createCodeReviewSession`
  options; not a CLI surface.
- Partial-result helpers (`src/util/partial-results.ts`): `success`, `partial`,
  `failed`, `combinePartialResults`, `mapPartialResult`, `filterErrorsBySeverity`
  (plus `withPartialResults` / `summarizePartialResult`) for returning usable data
  with recoverable errors from library callers.

Public-legacy APIs remain exported for existing callers but are lower-level
building blocks. New integrations should prefer the documented higher-level APIs
unless they specifically need these shapes.

After a queried file's syntax is evicted, `goToDefinition`, `findReferences`, and `buildSymbolGraphDetailed` reject a changed or deleted file with an error named `StaleQuerySourceError`; rebuild the `ProjectIndex` before retrying. The first query records a source fingerprint, so this check cannot prove that a file was unchanged between index construction and its first query. Syntax retained explicitly with `keepParsed` continues to use its build-time source.

`findReferences` returns `not_found` with a reason for non-code module targets such as synthetic JSON default exports, including queries from their importing bindings or uses, and rename previews of such a target are unsafe. Import resolution and `goToDefinition` can still name that module; a JSON module has no syntax tree for reference collection.

Internal-only modules (anything outside the documented entry points above) are
not covered by semver.

### Removed in the current unreleased line (breaking)

The non-native parser seam is gone. It had been inert since 2.0.0 - every function in it either
returned a placeholder or threw - and the native addon has been the only grammar backend since
then. These exports no longer exist and have no replacement, because nothing they described was
reachable: `isNonNativeParserAvailable`, `isNonNativeParserUnavailableError`, `parseWithLanguage`,
`executeQueryAsNativeMatches`, `loadTreeSitterLanguage`, `loadTypeScriptGrammars`,
`isParserSyntaxTree`, `__resetParserBackendModuleForTests`, `languageForFile`, the
`ParserLanguage`, `ParserSyntaxTree`, `QueryMatch`, `QueryCapture`, and `QueryPoint` types, and the
`LanguageSupport.language` and `LanguageDefinition.grammar` fields. Callers that branched on native
availability should use the native runtime checks in the core helpers instead.

Four exported signatures dropped a `lang` argument that no implementation read. The removed
positions are shown below; every other argument keeps its place, so delete the argument at the
call site and nothing else changes:

```text
before
collectLocalsAndExportsFromSource(file, source, support, lang, imports, opts);
buildScopeIndexFromSource(file, source, support, lang, imports, opts);
collectModuleSpecifiersFromSource(support, lang, source, opts);
collectImportsForFile(file, root, { lang, tree, ...rest }); // both options were unread

after
collectLocalsAndExportsFromSource(file, source, support, imports, opts);
buildScopeIndexFromSource(file, source, support, imports, opts);
collectModuleSpecifiersFromSource(support, source, opts);
collectImportsForFile(file, root, { ...rest });
```

The first three removals are positional, so leaving `undefined` in the vacated slot compiles
and then misbehaves: `imports` slides into the `opts` position and both are read as the wrong
thing. Delete the argument rather than blanking it.

`extractJsTsDynamicSpecifiers(source, fromFile, projectRoot)` is gone from the util surface. It
extracted dynamic-import candidates for JavaScript and TypeScript only, while the pipeline itself
called the language-dispatching entry point. Use that entry point, which is now exported in its
place and covers every language with a dynamic-import adapter:

```text
before
extractJsTsDynamicSpecifiers(source, fromFile, projectRoot);

after
extractDynamicImportSpecifiers("js", source, fromFile, projectRoot);
```

Pass the language id the file resolves to (`js`, `ts`, `python`, `ruby`, or `php`); an id with no
adapter returns no candidates. `extractPythonDynamicSpecifiers` is also gone and had no callers,
inside or outside this repository.

This ships in a 2.x minor by explicit decision rather than waiting for a major, matching how
2.0.0 handled export narrowing without compatibility aliases.

## File graph deltas

`buildGraphDelta(root, options)` compares the last recorded disk graph with the current file graph.
An unfiltered report lists edited, added, and removed sources, plus unchanged sources whose outgoing edges moved.
When `files`, `gitBase`, or `changedSince` selects a subset, the report is an exact patch if that selection names every changed edge owner.
An explicit `files: []` selects no owners, so any edge change requires a reload. The Git range selects paths, not the baseline graph.

If a selection misses an owner, a project-wide contribution changes, or the previous graph cannot be established,
the report has `requiresFullGraph: true` and empty `added` and `removed` lists. Reload the current graph in that case.
A missing manifest initializes the report with additions only. An unreadable or incompatible manifest does not:
even an empty saved graph must have an object for its `files` entries.

Without `cache: "disk"`, the recorded baseline does not advance. If a disk delta cannot save its baseline, it does
not emit a patch. Reload with a writable disk cache before applying later disk deltas.

## Native extraction reports

`collectModuleSpecifiersFromSource(support, source, opts)` from `@lzehrung/codegraph-core/graphs` uses the native query path for supported source languages. It no longer accepts `onFallbackImportExtraction`, and build reports no longer contain `fallbackImportExtraction`. A failed query reports `queryFailure`; a file over the native size limit is skipped and reports `sourceTooLarge`. An empty successful query is a valid empty result, not a reason to scan source with regex. Document and stylesheet graph-only extraction remains supported.

## Symbol target resolution

`resolveSymbolTarget(index, input)` is the index-level capability for turning a
known target into one reusable `SymbolHandle` and `SymbolDef`. It is exported
from the core root package and `@lzehrung/codegraph-core/indexer`; it does not build
or refresh an index.

It accepts a canonical `symbolId()` handle, project-relative
`file::symbol` path, `file:line[:column]` source location, or exact symbol
name. Relative file targets use `index.projectRoot`, so consumers that build an
index with `buildProjectIndex(root)` can pass `src/file.ts::symbol`.

```ts
import { buildProjectIndex, resolveSymbolTarget } from "@lzehrung/codegraph-core";

const index = await buildProjectIndex(process.cwd());
const resolution = resolveSymbolTarget(index, "src/service.ts::start");

if (resolution.status === "exact") {
  console.log(resolution.target.handle, resolution.target.definition.range.start);
} else if (resolution.status === "ambiguous") {
  console.log(resolution.candidates.map((candidate) => candidate.handle));
} else {
  console.log(`No target matched ${resolution.input}.`);
}
```

The exact result has `{ handle, definition }`, where `handle` is a canonical
`SymbolHandle` accepted by existing index-level ID queries. Ambiguous outcomes
return every candidate in deterministic file and source order; not-found
outcomes return the input without guessing.

Agent hosts with an `AgentProjectSnapshot` can import
`requireSemanticSymbol` from `@lzehrung/codegraph-core/agent`. It accepts the
same inputs plus agent `symbol:...` handles and returns `{ id, def }`; stale
handles, ambiguous targets, and missing targets throw descriptive errors with
portable choices when available. Use `resolveSymbolTarget` when structured
outcomes are required.

## Workspace-symbol lookup

The core root package exports the index-level function as `queryWorkspaceSymbols(index, request)`. `@lzehrung/codegraph-core/indexer` exports it as `workspaceSymbols`. `@lzehrung/codegraph-core/agent` exports agent-level `workspaceSymbols(request)` and `workspaceSymbolsWithSession(session, request)`.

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
  fileGlob: "src/**/*.ts",
  limit: 50,
});
```

Requests accept `query`, `kinds`, `exportedOnly`, `includeImports`, `fileGlob`, and `limit`; standalone agent calls also require `root` and accept `buildOptions`. Imports default off, limits default to 50 and cap at 500, and an empty query requires a kind or file-glob filter.

`WorkspaceSymbolsResponse` includes the shared semantic envelope, query, symbols, and total candidates. Symbols are deterministic and project-relative; resolvable named/default import aliases keep their binding location but use a portable handle for the declaration, while namespace/star aliases, unresolved aliases, and failed import scans contribute explicit omission counts.

For tool hosts, `tool_workspaceSymbols(root, request, runtimeOptions)` is exported from `@lzehrung/codegraph-core/agent` and accepts an optional warm `AgentSession` or build options, but not both. Shared semantic location, provenance, omission, symbol, and response-envelope types are exported from `@lzehrung/codegraph-core/agent`.

## Call hierarchy

`@lzehrung/codegraph-core/agent` exports `findCallers`, `findCallees`, and their `WithSession` variants. Requests use `root`, a portable callable `handle`, optional `depth` from 1 to 15, optional `limit` from 0 to 500, optional `includeHeuristic`, and optional standalone `buildOptions`.

```ts
import { createAgentSession, findCallersWithSession } from "@lzehrung/codegraph-core/agent";

const root = process.cwd();
const session = createAgentSession({ root });
const result = await findCallersWithSession(session, {
  root,
  handle: "symbol:src/service.ts:run:5:3",
  depth: 2,
  limit: 100,
});
```

Responses group exact project-relative callsites under deterministic related symbols and report freshness, provenance, effective limits, and separate symbol, callsite, and unresolved-site omissions. Current extraction returns resolved semantic `calls` edges only; `includeHeuristic` is accepted but does not infer dynamic dispatch or promote imports, references, or file dependencies into calls.

`findCallers` and `findCallersWithSession` also return `callerContexts` by default. Each `CallerContextEntry` groups direct callsites under a project-relative `file` and syntax `range`, with kind `module` or `anonymous` and semantic provenance. Anonymous contexts include `syntax` and may include an `enclosingHandle` for context only. They do not add caller symbols or change the named `entries` array.

The `module` kind groups calls by source scope, not when they execute. It includes class field initializers, static blocks, and class bodies outside callable bodies.

Use `includeCallerContexts: false` to omit the field, which is never returned by `findCallees`. The independent limits are 100 contexts and 50 sites per reported context; `omittedCounts.callerContexts` counts omitted scopes and `omittedCounts.callerContextCallsites` counts omitted sites in reported scopes.

The core root package exposes the index-core operation as `queryCallHierarchy(graph, id, direction, options)`; `@lzehrung/codegraph-core/indexer` exports it as `findCallHierarchy`. Tool hosts can use `tool_findCallers` and `tool_findCallees` from `@lzehrung/codegraph-core/agent` with either a warm session or build options, but not both.

## Type hierarchy and implementations

`@lzehrung/codegraph-core/agent` exports `findSupertypes`, `findSubtypes`, `findImplementations`, and their `WithSession` variants. Requests use `root`, a portable symbol `handle`, optional `limit`, optional hierarchy `depth`, and optional standalone `buildOptions`.

```ts
import {
  createAgentSession,
  findSubtypesWithSession,
  workspaceSymbolsWithSession,
} from "@lzehrung/codegraph-core/agent";

const root = process.cwd();
const session = createAgentSession({ root });
const matches = await workspaceSymbolsWithSession(session, { root, query: "Service" });
const service = matches.symbols[0];
if (service) {
  const result = await findSubtypesWithSession(session, {
    root,
    handle: service.handle,
    depth: 3,
    limit: 100,
  });
  console.log(result.relations);
}
```

Hierarchy depth defaults to 1 and caps at 10; hierarchy and implementation results default to 100 and cap at 500. Responses use the shared semantic envelope with exact project-relative symbols, declaration or relation sites when extraction provides them, provenance, effective limits, and omission counts.

The core root aliases index-core functions as `queryTypeHierarchy(graph, id, direction, options)` and `queryImplementations(index, graph, id, options)`; `@lzehrung/codegraph-core/indexer` exports them as `findTypeHierarchy` and `findImplementations`. Tool hosts can use `tool_findSupertypes`, `tool_findSubtypes`, and `tool_findImplementations` from `@lzehrung/codegraph-core/agent` with either a warm session or build options, but not both.

Only proven indexed `extends` and `implements` relationships participate. Implementation targets are limited to interfaces, traits, abstract types, and members with proven implementation or override relationships; results identify exact implementing declarations, deduplicate inherited declarations, and reject unresolved overload identity instead of inferring same-name matches.

## Rename preview

`@lzehrung/codegraph-core/agent` exports `previewRename`, `previewRenameWithSession`, and `previewRenameInSnapshot`. `RenamePreviewRequest` uses `root`, a portable symbol `handle`, `newName`, optional comment, string, and filename inclusion flags, optional `maxEdits`, and optional standalone `buildOptions`.

```ts
import { createAgentSession, previewRenameWithSession } from "@lzehrung/codegraph-core/agent";

const root = process.cwd();
const session = createAgentSession({ root });
const preview = await previewRenameWithSession(session, {
  root,
  handle: "symbol:src/Service.ts:Service:1:14",
  newName: "RenamedService",
  includeFilenames: true,
});
```

`RenamePreviewResponse` returns the target, proposed name, `safe`, exact project-relative edits, conflicts, unsafe sites, filename suggestions, candidate tests, provenance, freshness, limits, and omissions. Exported concrete types include `RenameEdit`, `RenameEditKind`, `RenameConflict`, `RenameUnsafeSite`, `RenameFilenameSuggestion`, and `RenameCandidateTest`.

For a TypeScript, TSX, or JavaScript private member, `newName` must retain the `#` prefix. `previewRename` reports same-class collisions and private-name capture as conflicts.

`tool_previewRename(root, request, runtimeOptions)` from `@lzehrung/codegraph-core/agent` accepts either a shared `AgentSession` or build options, but not both, and returns the shared response unchanged. All rename-preview entry points are read-only: eligible exported class, interface, and type filenames produce suggestions only, project files are never changed, and no apply API exists.

## Refactor evidence plans

`@lzehrung/codegraph-core/agent` exports `buildRefactorPlan`, `buildRefactorPlanWithSession`, and `buildRefactorPlanInSnapshot`, plus `RefactorPlanRequest`, `RefactorPlanResponse`, and `RefactorPlanSectionIssue`. A request accepts `root`, a portable search or workspace-symbol handle or exact internal review/impact symbol handle, optional `renameTo`, independent `maxReferences`, `maxCallers`, and `maxHierarchy` bounds from 0 to 500, optional `includeSource`, and optional standalone `buildOptions`.

```ts
import { buildRefactorPlanWithSession, createAgentSession } from "@lzehrung/codegraph-core/agent";

const root = process.cwd();
const session = createAgentSession({ root });
const plan = await buildRefactorPlanWithSession(session, {
  root,
  handle: "symbol:src/Service.ts:Service:1:14",
  renameTo: "RenamedService",
  maxReferences: 200,
  maxCallers: 100,
  maxHierarchy: 100,
});
```

One session load and freshness decision feed the target, definition, references, callers, callees, supertypes, subtypes, implementations, candidate tests, and follow-ups. Unsupported implementation sections appear in `plan.sectionIssues` and contribute an omission instead of silently looking complete; internal input handles are normalized to a portable target handle, and nested `plan.rename.safe` remains authoritative when present.

`tool_buildRefactorPlan(root, request, runtimeOptions)` from `@lzehrung/codegraph-core/agent` accepts either a shared `AgentSession` or build options, but not both. Every entry point returns evidence only, never writes source, and exposes no apply API.

## Live file views

`getCodegraphFileView()` reads a confined project file directly from disk. `getCodegraphFileViewWithSession()` accepts an existing `AgentSession` for optional graph reuse, and `formatAgentFileViewResponse()` renders the same response as stable pretty text. All three are exported from `@lzehrung/codegraph-core/agent`.

```ts
import {
  createAgentSession,
  formatAgentFileViewResponse,
  getCodegraphFileView,
  getCodegraphFileViewWithSession,
} from "@lzehrung/codegraph-core/agent";

const page = await getCodegraphFileView({
  root: process.cwd(),
  file: "src/auth.ts",
  offset: 1,
  limit: 200,
  maxBytes: 80_000,
});

if (page.page?.nextOffset) {
  const next = await getCodegraphFileView({
    root: process.cwd(),
    file: page.file,
    offset: page.page.nextOffset,
    limit: page.limit,
  });
  console.log(next.content);
}

const session = createAgentSession({ root: process.cwd() });
const contextual = await getCodegraphFileViewWithSession(session, {
  root: process.cwd(),
  file: "src/auth.ts",
  includeGraphContext: true,
});
console.log(formatAgentFileViewResponse(contextual));
```

`AgentFileViewRequest` has `root`, `file`, optional 1-based `offset`, `limit`, `maxBytes`, `includeGraphContext`, `allowSensitive`, and `buildOptions`. Line and output-page byte defaults are `2000` and `80000`, capped at `10000` and `500000`; the page byte budget applies to unnumbered raw text, including line separators. A separate 16 MiB hard input-size limit rejects larger raw reads and structural text-config summaries before unbounded I/O, bounding complete-stream binary/UTF-8 validation and total-line counting.

`AgentFileViewResponse` always has `schemaVersion`, normalized project-relative `file`, effective `offset` and `limit`, exact whole-file `totalLines`, numbered `content`, `lineFormat: "number-tab-line"`, unnumbered `text`, `truncated`, and `freshness`. Optional `page.nextOffset`, `graphContext`, and `sensitive` fields describe remaining lines, requested indexed context, and sensitive-file handling respectively.

The numbered format is exactly unpadded decimal line number, tab, source line. A trailing newline contributes a final empty line, and pagination should resume from `page.nextOffset`; for raw pages, `maxBytes` may return fewer than `limit` lines and sets `truncated` when it cuts a selected line. An offset beyond EOF returns empty `content` and `text`, while `formatAgentFileViewResponse()` says `Lines: none at offset <offset> of <totalLines>`.

Graph context defaults off, so a plain call neither creates nor consults an index and its live bytes are independent of session freshness. Set `includeGraphContext: true` to request at most 100 direct `usedBy` files, imports, and `{ name, kind, line }` symbols; only this indexed context is governed by `freshness`.

Within the 16 MiB input limit, ordinary reads and structural summaries for recognized environment, authentication, and credential text configs validate the full raw stream before returning bounded content or extracting bounded keys; known binary extensions, NUL bytes, and malformed or incomplete UTF-8 are rejected. Default key-material summaries use file metadata, may report size, and do not read raw secret bytes; `allowSensitive: true` requests raw values but does not bypass the input-size, binary, NUL, or UTF-8 guards, so `.p12` and `.pfx` bundles summarize by default and reject raw access. For text-config summaries, `truncated` reports an incomplete bounded structural scan.

`@lzehrung/codegraph-core/agent` exports these functions, constants, `AgentFileViewRequest`, `AgentFileViewResponse`, `AgentFileGraphContext`, `AgentFileViewSensitiveInfo`, and `AgentFileViewSensitiveKind`.

## Agent packets

`@lzehrung/codegraph-core/agent` (and `@lzehrung/codegraph/agent`) exports `orientCodegraph()` and `orientCodegraphWithSession()` for compact first-turn context, and `getCodegraphPacket()` and `getCodegraphPacketWithSession()` for bounded evidence by file path, symbol name, SQL object name, or stable target.

When performing repeated agent operations, create a single `AgentSession` and pass it to `orientCodegraphWithSession()`, `getCodegraphPacketWithSession()`, and `searchCodegraphWithSession()`. The caller owns the session lifecycle and must invalidate it when work completes. `invalidate()` releases the index but keeps its query views (syntax data and scope indexes, up to the query-cache budget) for the session's next build, so drop the session object to free them:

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

  const target = orientation.focus.find((entry) => entry.file);
  if (target?.file) {
    const packet = await getCodegraphPacketWithSession(session, {
      root,
      target: target.file,
      maxSymbols: 25,
    });
    console.log(target.why, packet.kind, packet.followUps);
  }

  const search = await searchCodegraphWithSession(session, {
    root,
    query: "auth session",
    limit: 5,
  });
  console.log(search.results);
} finally {
  session.invalidate();
}
```

Standalone calls without a pre-existing session build or load the index on demand:

```ts
import { getCodegraphPacket, orientCodegraph } from "@lzehrung/codegraph-core/agent";

const orientation = await orientCodegraph({
  root: process.cwd(),
  includeRoots: ["src"],
  budget: "small",
});

const target = orientation.focus.find((entry) => entry.file);
if (target?.file) {
  const packet = await getCodegraphPacket({
    root: process.cwd(),
    target: target.file,
    maxSymbols: 25,
  });
  console.log(target.why, packet.kind, packet.followUps);
}
```

Use orientation before broad search when a caller needs repo context but has no query yet. `focus` ranks file targets that should be tried first, with graph-central hotspots ahead of shallow root files. Search and explain still expose stable handles for symbols, chunks, SQL objects, graph neighborhoods, and review ranges.
Small orientation budgets default to `health: "skip"` and set health fields to `null` while recording the omission. Medium and large default to `health: "summary"`, which counts cycles and unresolved imports while omitting duplicate health. Use `health: "full"` when exhaustive duplicate counts are needed.

## Agent search

`@lzehrung/codegraph-core/agent` exports `searchCodegraph()` for deterministic, agent-ready anchors across files, symbols, chunks, SQL objects, and optional graph neighborhoods. Hybrid search is code-first by default, so implementation files and symbols outrank docs unless `mode: "text"` is explicit or docs are the strongest remaining evidence. Identifier-like queries stay symbol-first. Pure `path` and `text` searches skip detailed symbol graph construction; hybrid, symbol, SQL, and graph searches keep symbol extraction enabled.

```ts
import {
  buildCodegraphArtifact,
  explainCodegraphTarget,
  exploreCodegraph,
  searchCodegraph,
} from "@lzehrung/codegraph-core/agent";

const response = await searchCodegraph({
  root: process.cwd(),
  query: "validate user",
  mode: "hybrid",
  limit: 10,
});

const first = response.results[0];
console.log(first?.handle, first?.rankReasons, first?.omittedCounts, first?.followUps);

const explored = await exploreCodegraph({
  root: process.cwd(),
  query: "how does auth reach db?",
  limit: 5,
  maxPackets: 3,
  maxPaths: 3,
});

console.log(explored.summary, explored.paths, explored.followUps);

const exactFile = await exploreCodegraph({
  root: process.cwd(),
  query: "src/auth.ts",
  includeGraphContext: false,
});
console.log(exactFile.fileView?.content, exactFile.fileView?.page?.nextOffset);
```

For indexed text search, `limits.indexedTextChunks` caps candidates passed to final result scoring. `candidateCounts.indexedTextChunks` and `omittedCounts.indexedTextChunks` describe that earlier stage separately from `omittedCounts.results`. When `candidateCounts.indexedTextChunksLowerBound` is true, candidate totals and omissions are lower bounds because retrieval did not count all matches.

`exploreCodegraph()` is one hybrid search plus context from top results. Use `orientCodegraph()` or `searchCodegraph()` first; for a known symbol, use `findReferences()` or `findCallHierarchy()`. It does not plan more searches or prove runtime behavior. `analysis.mode: "semantic"` is parser-backend quality, not query reasoning.
When the entire query resolves to an indexed project-relative file path, or to one uniquely matching basename, the response also includes the live `fileView` described above. The library API defaults `includeSource` to `true`, like the CLI, because its caller controls the in-process response; `includeSource: false` suppresses source packets and `fileView`. In contrast, MCP `explore` defaults `includeSource` to `false` because source-bearing packets dominate transport responses; anchors and follow-ups identify the focused source request to make next. `includeGraphContext` and `allowSensitive` remain explicit request options and are never enabled automatically.

Use `mode: "sql"` for SQL objects, or pass `from` plus `depth` with `mode: "graph"` to boost matches near a file path, file/chunk/graph handle, symbol handle, SQL handle, or symbol name.

`explainCodegraphTarget()` resolves a file path, symbol name, SQL object name, or search handle into a bounded packet for follow-up agent work. Explanations include the same top-level `analysis` label as search to show backend status and skipped files. SQL object names resolve by exact name first; unqualified basenames resolve only when unique. File and symbol explanations also include bounded medium-or-higher duplicate context that touches the target, with stable handles and conservative repair hints. SQL related objects include a `relation` such as `incoming:reads_from`, `outgoing:writes_to`, or `same_file`. With changed context enabled, the packet includes compact review tasks and candidate tests:

```ts
import { explainCodegraphTarget } from "@lzehrung/codegraph-core/agent";

const explanation = await explainCodegraphTarget({
  root: process.cwd(),
  target: "src/auth.ts",
  maxSymbols: 25,
  maxDependencies: 10,
  maxReferences: 10,
  maxRelatedSqlObjects: 10,
  maxSnippets: 5,
  maxDuplicates: 5,
});

console.log(explanation.summary, explanation.followUps);
```

Reference omission counts are lower bounds only when `referenceCoverage.reasons` includes `truncated`; an exact count at the scan cap remains complete. Snippet omissions follow the bounded reference scan. This keeps small packets cheap for symbols with many references while still signaling incomplete context.

`buildCodegraphArtifact()` writes the same core artifacts agents usually need for offline navigation. Artifact contents exclude the output directory itself when it is inside the repo; hosts that write through a resolved path while indexing through a symlinked root can pass `filterOutDir` with the lexical project-relative output path:

```ts
import { buildCodegraphArtifact } from "@lzehrung/codegraph-core/agent";

const artifact = await buildCodegraphArtifact({
  root: process.cwd(),
  outDir: "codegraph-out",
});

console.log(artifact.manifestPath, artifact.artifacts);
```

The `graph.json` artifact is self-describing (`schemaVersion: 3`, `format: "codegraph.graph-json"`) and uses project-relative file paths and portable symbol handles. It holds `files`, `fileEdges`, `symbols`, and `symbolEdges` once, at the top level, where version 2 repeated them under `graph`. Drift baseline loading reads versions 2 and 3 (from version 3 only `files` and `fileEdges`, in pieces, so a file larger than one string can hold loads); version 1 graph artifacts are rejected and must be regenerated. `questions.json` uses the same stable handles for follow-up commands.

With `force: true`, stale known codegraph artifact files are removed before the selected outputs are written; unrelated files in the directory are preserved. A build that fails removes the files it wrote, and the output directory when the build created it, then throws `Failed to write <artifact>: ...`. A file that cannot be removed is listed in the message as `Not removed: <name> (<code>)`; the message says the partial output was removed only when it was.

`createAgentSession()` (from `@lzehrung/codegraph-core/agent`) keeps one in-process project snapshot warm for repeated explore, orient, search, explain, packet, artifact, and MCP calls. It uses incremental indexing with disk cache by default, auto-enables native workers for large cold builds, and derives top-level analysis metadata from the indexed files, so cached and incremental builds report the same backend and skipped files as a cold build.
With a `memory` or `disk` cache, the session keeps the per-file parts of its last detailed symbol graph build across `invalidate()`, and its next build runs again only the files whose recorded inputs changed when every indexed file is TypeScript, TSX, JavaScript, a Vue or Svelte component, or Python. Any doubt (the first build, a project manifest or `codegraph.config.json` change, a file in another language, a failed incremental build) builds the graph in full, and the result always equals a full build of the same index. The kept parts stay in memory for the session's lifetime (about 50-60 MiB on Django), and a session that loaded the graph from `detailed-symbol-graph.bin` reuses parts only after its first build. `cache: "off"` sessions and one-shot calls such as `findCallers()` or `previewRename()` without a session record and keep nothing; [Caching and graphs](./caching-and-graphs.md#detailed-symbol-graph) has the details.
Session callers can use `freshness: { policy: "check" | "auto" | "manual" }` plus `checkFreshness()` to detect file edits before reusing a warm snapshot. `check` reports stale state without invalidating, `auto` invalidates for bounded changes, and stale results include `changedFileCount`, `omittedChangedFileCount`, `reason`, and a bounded changed-file sample. Freshness checks also validate cached discovery file lists and path-only sessions before full project indexing, reflecting added, deleted, and renamed files under `auto` without forcing semantic graph construction.
Files that disappear between discovery and signature capture remain detectable as deletions on the next freshness check.
On the first `loadProject()` after opening or invalidating a session, `snapshot.files` is the source list used by that build. It does not include files that the index only found as import targets. The first `listFiles()` and each `discoverFiles()` call check current ignore rules before they reuse a disk file list.
An initial Git-backed file listing checks the ignore sources above the Git candidates. For a simple Git project with tracked sources, this can add six Git processes and a probe in each candidate directory to a warm bare listing. Path-only polls that use the disk index to check a saved file list do not validate ignore rules. To pick up an ignore-rule edit, load the index or invalidate the session and list files again.
A host that learns of an edit sooner than the 5-second check interval, for example from its own file watcher, can call `session.markChanged()`. It drops the cached freshness result and any check that is still running, so the next `checkFreshness()` scans again; the call itself does not invalidate the snapshot. A check that started before the call does not cache its result. A check that finishes after `invalidate()` and a rebuild reports `fresh` and leaves the newer snapshot alone.
`manual` checks the index on its first load and does not check for later changes. `checkFreshness()` returns `{ state: "unchecked", reason }`, and the session reuses its snapshot until the caller calls `invalidate()`. Rename previews and refactor plans report `safe: false` for an unchecked session. Because it records no file signatures, a manual session cannot build a SQLite artifact, and `query_sqlite` rejects a stale artifact instead of rebuilding it; rebuild it from a `check` or `auto` session.

If a session query reports `StaleQuerySourceError`, call `session.invalidate()` and retry so the next call builds a new snapshot.

Set `buildOptions.useNativeWorkers` to `false` to opt out. Automatic native workers use the count
and source size of eligible files that need parsing to set a ceiling of at most eight threads.
They reserve at least one quarter of available CPU capacity when more than one CPU is available;
a single-CPU host uses one worker. On larger builds, the pool starts smaller and grows only if
the main thread has time to process more results. `BuildReport.workerPool.threads` counts the
worker slots the pool had when the build ended, and workers start as tasks queue, so fewer may have
run. A `startupError` beside `enabled: true` means the pool could not add the slots it planned and
finished on its first ones.

An explicit `buildOptions.threads` keeps its file concurrency limit and skips adaptive sizing.
Set `buildOptions.nativeThreads` to override the native worker count directly; the pool remains
bounded by the number of eligible files. Use `buildCodegraphArtifactWithSession()` when a host
already has a session and wants SQLite, graph JSON, report, questions, and manifest outputs from
the same snapshot. `createCodegraphMcpHandlers()` (from `@lzehrung/codegraph/mcp`) exposes the
same primitives without starting stdio, which is useful for tests or host applications:

```ts
import { createCodegraphMcpHandlers } from "@lzehrung/codegraph/mcp";

const handlers = createCodegraphMcpHandlers({
  root: process.cwd(),
  artifactPath: "codegraph-out",
  readOnly: true,
});

const search = await handlers.search({ query: "auth user", limit: 5 });
const orient = await handlers.orient({ includeRoots: ["src"], budget: "small" });
const packet = await handlers.packet_get({ target: orient.focus.find((entry) => entry.file)!.file! });
const refs = await handlers.refs({ handle: search.results[0]!.handle });
const rows = await handlers.query_sqlite({ query: "select path from files", limit: 5 });
console.log(search.freshness.state);
console.log(packet.kind, refs.references, rows.rows, rows.freshness.state);
handlers.dispose();
```

Handler sets created without `session` own their session; call `handlers.dispose()` when the host stops using one to release its query-index database and cached analysis. When `session` is supplied, the caller owns its lifecycle: disposing a handler set does not invalidate the shared session, and the caller must call `session.invalidate()` after every consumer is done.

`serveCodegraphMcp()` (from `@lzehrung/codegraph/mcp`) starts an in-process stdio or HTTP server; CLI stdio uses a separate shared owner instead. MCP uses the same analysis engine, with file and artifact paths confined after realpath resolution.

`CodegraphMcpHandlerOptions.useConfig` defaults to `true`, preserving live project/user configuration loading for library and directly managed HTTP sessions. Set it to `false` to use only supplied `buildOptions`; it has no effect with a supplied `session`. Automatic CLI owners use merged startup options with configuration reloading disabled, so changing configuration requires an explicit owner restart.

`CodegraphMcpServerOptions.mcpToolConcurrency` caps concurrent tool calls across all protocol sessions of one server (default `4`); saturation returns a retryable busy error. `httpBodyTimeoutMs` bounds HTTP request-body receipt (default `30_000` ms), returning HTTP 408 on expiry; `mcpToolTimeoutMs` bounds each tool execution on stdio and HTTP (default `300_000` ms, `0` disables), aborting the handler with a deadline error that names the tool and limit. Supplied values must be whole milliseconds from `0` through `2_147_483_647` for `mcpToolTimeoutMs`, or `1` through `2_147_483_647` for `httpBodyTimeoutMs`; startup throws for other values.

`serveCodegraphMcp()` answers `initialize` before the index is built. Its `warmup` option selects the background build that starts once the server is serving: `"base"` (the default when Codegraph creates the session) builds the project index, the symbol graph, and the search index, `"symbols"` also builds the detailed symbol graph, and `"off"` (the default when `session` is supplied) builds when the first tool call needs the index.

`mcpIndexWaitMs` (CLI `--index-wait-ms`; default `15_000`, `0` waits without limit, whole milliseconds up to `2_147_483_647`) bounds how long `search`, `explore`, `orient`, `get_file` with `includeGraphContext`, `review`, `packet_get`, `workspace_symbols`, and `impact` wait for a running index build. Past it the call returns the normal result `{ status: "index_building", tool, message, retryAfterMs, waitedMs, progress }`, the build continues, and the same call succeeds once it ends; see [Cold start and `index_building`](./mcp.md#cold-start-and-index_building). Every other tool waits for the index without a limit, and `createCodegraphMcpHandlers()` has no budget at all: its handlers wait for the build.

`serveCodegraphMcp()` watches the project root and refreshes the index in the background when Codegraph creates the session, on stdio and on HTTP alike; see [File watcher](./mcp.md#file-watcher). It ignores the cache directory that `buildOptions.cacheDir`, `buildOptions.cacheLocation`, or `CODEGRAPH_CACHE_DIR` selects when that directory lies inside the project. The CLI exposes only `--no-watch`; the other options are library-only:

- `watch: false` turns the watcher off. A supplied `session` is never watched.
- `watchDebounceMs` (default `500`): quiet time after the last file event before a background refresh starts.
- `watchMinRefreshIntervalMs` (default `5_000`): minimum time from the end of one background refresh to the start of the next.
- `watchIdleMs` (default `1_800_000`; `0` never pauses): pauses the watcher after this long without a tool call. The next tool call resumes it.

The three millisecond options must be whole numbers from `0` through `2_147_483_647`; startup throws for other values.

Concurrent `refresh_index` calls serialize and each applies its requested `warmup` after the preceding refresh completes; a background refresh of the file watcher, and on Linux each read of the file list for its per-directory watches, takes its turn in the same order. Client cancellation returns promptly but retains its concurrency slot until shared work settles, so cancellation cannot create unbounded background work. The MCP SDK aborts only the individual HTTP request when its response socket closes; the shared protocol session remains usable.

`query_sqlite` is read-only and row- and byte-bounded. It returns freshness metadata for fresh artifact reads, refreshes codegraph-owned SQLite artifacts after small edits when write access is enabled, and rejects stale artifact queries it cannot refresh safely.
`artifact_build` is disabled by default and requires `readOnly: false` or CLI `--allow-build`; it refuses to write outputs from a stale MCP index until `refresh_index` succeeds. MCP `orient` and `packet_get` calls use the server-configured root; they do not accept per-request root overrides.

See [MCP server](./mcp.md) for CLI server setup and client configuration examples.

## Semantic chunking

The root entry point of `@lzehrung/codegraph-core` (and of `@lzehrung/codegraph`) exports the chunkers; MCP has no chunking tool. [Chunking](./chunking.md) describes the layouts, the rules, and the fields, kinds, names and IDs of the `Chunk` objects that they return. This section gives the functions and their options.

- `chunkPath(options): Promise<Chunk[]>` chunks a project file as `codegraph chunk` does.
- `chunkIdAt(options): Promise<string | undefined>` returns the ID of the chunk at a position of a project file. It is library-only: the CLI has no equivalent.
- `chunkFile()`, `chunkTextFile()` and `chunkSFCFile()` chunk a source string: with a grammar, by lines, or as a Vue or Svelte component. They return no chunk for an empty or whitespace-only source.

### Project files

```ts
import { chunkIdAt, chunkPath } from "@lzehrung/codegraph-core";

const options = { root: process.cwd(), file: "src/review.ts", maxTokens: 300 };
const chunks = await chunkPath(options);
const changedChunkId = await chunkIdAt({ ...options, at: { line: 120 } });
```

`chunkPath()` takes `file`, absolute or relative to `root`, and `root`, the project root (default `process.cwd()`). The other options are those of `codegraph chunk` (`language`, `text`, `layout`, `minTokens`, `maxTokens`, `maxChars`), `tokenizer`, and `source`.

- It selects the language as `codegraph chunk` does: from the extension or `language`, Vue and Svelte block by block, and a file without a chunking grammar as text. A `language` that `codegraph chunk --language` does not accept throws a `RangeError`.
- It reads the file as UTF-8 under the path confinement of the root, which resolves links, and throws for a file outside `root`. With `source`, it reads nothing: `file` must still be under `root`, and only names the chunks.
- The `filePath` of each chunk is the `/`-separated path relative to `root`, also through a root alias, and the chunk IDs include it, so each checkout of a project gets the same IDs.

`chunkIdAt()` takes the same options and `at`: `{ offset }`, a UTF-16 offset into the file, or `{ line }`, a 1-based line. On each call it chunks the file and returns the ID of the chunk that holds the offset, or of the first chunk that starts on the line and else of the chunk that covers it; in the `nested` layout, of the innermost such chunk. It returns `undefined` for a position outside the file and for a blank file, and throws for a file outside `root`. IDs depend on the options, so pass the options that the IDs were built with.

### Source strings

```ts
import { chunkFile, chunkTextFile, LANG_CONFIGS } from "@lzehrung/codegraph-core";

const source = `function hello(name) { return "Hello " + name; }`;
const javascript = LANG_CONFIGS.javascript;
if (!javascript) throw new Error("JavaScript chunking configuration is unavailable.");
const chunks = chunkFile({
  language: javascript,
  source,
  filePath: "utils.js",
  minTokens: 150,
  maxTokens: 400,
});

const jsonText = `{"config": {"port": 3000, "host": "localhost"}}`;
const textChunks = chunkTextFile({
  source: jsonText,
  languageId: "json",
  minTokens: 100,
  maxTokens: 200,
});
```

`chunkFile()` takes a `LanguageConfig` from `LANG_CONFIGS`, `chunkTextFile()` a `languageId`, and `chunkSFCFile()` a `framework` (`vue` or `svelte`). The optional `filePath` goes into the chunks and their IDs as it is.

### Options

- `minTokens`: default `150`; `chunkTextFile()` accepts and ignores it.
- `maxTokens`: default `400`.
- `maxChars`: default 16 times `maxTokens` (6,400 at the default `maxTokens`). A value that cannot hold one character throws a `RangeError`.
- `tokenizer`: a token-counting function, default `estimateTokens()`, which the package exports.
- `layout` (`chunkPath()`, `chunkFile()` and `chunkSFCFile()`): `partition` (default) or `nested`.

[Budget](./chunking.md#budget) and [Layouts](./chunking.md#layouts) explain these options.

### Testing and reference

See the test suites for concrete examples:

- `tests/languages/*.test.ts`
- `tests/chunk-file.behavior.test.ts`
- `tests/chunk-path.test.ts`
- `tests/languages/chunk-sfc.test.ts`
- `tests/samples/chunking/integration-example.test.ts`

The integration examples demonstrate semantic chunking with type-based filtering, text-file chunking for configuration processing, intelligent splitting of large blocks, and metadata useful for embeddings or retrieval pipelines.

## Duplicate detection

`findDuplicates()` scans a built `ProjectIndex` for exact, renamed, near, and weak clone candidates.

- It uses indexed symbols, semantic chunks, and text chunks.
- It cuts its units with its own chunker, so they do not follow `chunkFile()`'s declaration, comment and `maxChars` rules.
- It uses AST shape hashes when parser context is available, while keeping normal token and hash fallback behavior.
- It classifies each file with the index's `languageExtensions`, so a suffix that `languages.extensions` maps to a language is compared as that language.
- Grouped duplicate output uses `schemaVersion: 3`.
- Results include grouped findings, confidence, score, clone type, metrics, omission counts, and pair stats.
- Group `variants` are bounded by default and expose hidden evidence through `rawPairCount` and `omittedVariantCount`.
- Raw unit-pair suggestions and full group variants are available when `includeRawPairs` is enabled.
- Paths are project-relative when the index has a project root.

```ts
import { buildProjectIndex, findDuplicateContext, findDuplicates } from "@lzehrung/codegraph-core";

const root = process.cwd();
const index = await buildProjectIndex(root);
const duplicates = await findDuplicates(index, {
  minConfidence: "medium",
  limit: 20,
  similarityHints: [{ leftFile: "src/source.ts", rightFile: "src/copied.ts", similarityIndex: 92 }],
});

console.log(duplicates.groups);

const duplicateContext = await findDuplicateContext(
  index,
  { file: "src/auth.ts" },
  {
    minConfidence: "medium",
    limit: 5,
  },
);
```

Useful options:

- `minConfidence`: `high`, `medium`, or `low`; default `medium`.
- `includeSameFile`: report non-overlapping clones in the same file. Agent explain, packet, and review duplicate context enable this so sibling implementations in one file are still visible.
- `includeSmall`: include units below the default token floor.
- `includeRawPairs`: include low-level symbol/chunk pair evidence as `suggestions`.
- `minTokens` and `maxTokens`: tune unit and fallback chunk bounds.
- `maxCandidatePairs`: upper bound on candidate pairs kept for scoring; default `2000000`, maximum `16000000`. `findDuplicates()`, `findDuplicateContext()`, and `findDuplicateContexts()` accept it. Evidence is kept strongest first (identical text, identical normalized tokens, identical AST shape, Git similarity hints, then shared fingerprints, the pairs that share the largest fraction of their fingerprints first), and pairs that can never be scored (two units of one file in a cross-file run, or two that overlap) take no slot and are never skipped. A pair counts as skipped only once it qualifies on its evidence, in `omittedCounts.candidatePairs` together with the pairs `maxPairs` left uncompared, and `stats.candidatePairBudget` (`limit`, `skipped`) is present only when pairs were skipped.
- `onProgress` and `progressStartedAt`: `onProgress` receives `ProgressUpdate` events for `Collecting duplicate units`, `Finding candidate pairs`, `Scoring candidate pairs`, and `Grouping duplicate findings`, then a `Detected duplicates` completion whose `elapsedMs` counts from `progressStartedAt` (a `performance.now()` value) when it is given. `findDuplicates()` supports both; the CLI sets them.
- `similarityHints`: optional file-pair hints, usually from git copy or rename metadata, that boost matching unit pairs with `gitSimilarity` metrics when the finite similarity index is at least 80.
- `findDuplicateContext`: filters duplicate groups to a target file or line range before applying the result limit.
- `findDuplicateContexts`: answers several targets in one pass and returns one context per target. The targets share one `maxCandidatePairs` bound, so each context reports the whole call's skipped pairs in `omittedCounts.candidatePairs` and `stats.candidatePairBudget`.

Tests:

- `tests/duplicates.test.ts`
- `tests/duplicates-candidates.test.ts`

## Basic index building

Build a full project index and use go-to-definition:

```ts
import { buildProjectIndex, goToDefinition } from "@lzehrung/codegraph-core";

const root = process.cwd();
const index = await buildProjectIndex(root);

const file = `${root}/tests/samples/monorepo/packages/pkg-b/src/index.js`.replace(/\\/g, "/");
const res = await goToDefinition(index, { file, line: 21, column: 18 });
if (res.status === "ok") {
  console.log("Def:", res.definition.file, res.definition.localName, res.definition.range);
}
```

`ProjectIndex.byFile` and `modules` are keyed by file identity. On a case-insensitive volume (Windows, and macOS by default) a key is the lowercased absolute path, so it finds a file and never spells its path. Read paths from `ModuleIndex.file` and `SymbolDef.file`, which keep the case of the file on disk. Report paths such as `changedSymbols[].file` and `markdownLinks.failures[].file` are project-relative and keep the case of the path, so they compare equal to paths from Git.

Find references with the same index:

```ts
import { buildProjectIndex, findReferences } from "@lzehrung/codegraph-core";

const root = process.cwd();
const index = await buildProjectIndex(root);
const file = `${root}/tests/samples/monorepo/packages/pkg-b/src/index.js`.replace(/\\/g, "/");
const refs = await findReferences(index, { file, line: 21, column: 18 });
if (refs.status === "ok") {
  console.log(
    "Refs:",
    refs.references.map((ref) => `${ref.file}:${ref.range.start.line}:${ref.range.start.column}`),
  );
}
```

A successful `FindReferencesResult` always includes `referenceCoverage`. `complete` means that every statically linked candidate known to the current index was checked and the search was not capped. `partial` reports one or more reasons in a fixed order: `parser_degraded`, `parse_error`, `unresolved_import`, `strategy_unavailable`, `name_equivalence_unavailable`, `unindexed_trait`, then `truncated`. It includes `affectedFiles` when a known file caused the incomplete scan. For non-SCSS definitions, any ERROR/MISSING region in a candidate or scanned file makes coverage partial regardless of its contents. `strategy_unavailable` means that an applicable reference strategy could not prove all candidate sites, such as when a required scan did not run or a member access had an unknown receiver type. A strategy that ran and found no uses still counts as executed. `name_equivalence_unavailable` means that a name-equivalence decision could not be verified, as for a PHP reference whose name comparison against the definition stays unverified. `unindexed_trait` means that a PHP class composes a trait no indexed declaration names, which may declare the searched name. The `indexed_candidates` scope does not certify dynamic imports or bare imports that the index cannot associate with the target. Definition-selection `provenance` does not imply complete reference coverage.

`referenceCoverage.affectedFiles` follows the index's deterministic module-path order, independent of file extraction completion order.

The result keeps the definition site as a reference. Import declarations are also references. `Reference.via.importBinding` is `imported` for the source-side name and `local` for a distinct alias or default binding. The root and `indexer` entry points export `ImportBindingRole`, `ReferenceCoverage`, and `ReferenceCoverageReason`.

For Go, an interface method and a same-named concrete method have separate references. `findReferences` includes calls on receivers proven to have the interface type, but reports `partial`: neither reference lookup nor `previewRename` proves which types satisfy the interface.

Implicit candidates also include same-directory package/namespace peers used by `goToDefinition`, plus C# partial and Swift extension members with the same full owner identity. This source-unit relation is not compiler build-target inference. Incomplete unit membership reports `strategy_unavailable`; proven results remain available. See [language parity](./language-parity.md#navigation-and-references) for the directory and visibility limits.

`resolveExport` accepts an optional `referenceIndex` for implicit C# lookup at a UTF-16 use-site offset in the initial file. `goToDefinition` supplies it automatically so one namespace block cannot make a type visible in another block.

C symbol lookup keeps tag and ordinary identifier namespaces separate:

- `goToDefinition` and `findReferences` select the namespace from source syntax, including uses through header includes.
- Lower-level `resolveExport(index, file, name, options)` and `resolveImported(index, importBinding, name, options)` accept `cNamespace: "tag" | "ordinary"`. `preferredKind` alone cannot distinguish an enum tag from a same-spelled typedef.
- `SymbolDef.javaPackagePrivate` is `true` for a Java declaration visible only in its own package: a top-level type without `public`, or a member without `public`, `protected`, or `private`, and also a non-public static member. From another package, a wildcard or static import does not bind it, and a subclass does not inherit it.
- `SymbolDef.jvmStaticMember` is `true` for a Java member declared `static`, or a nested type that is implicitly static. Only these members are bound by `import static`.
- `SymbolDef.javaProtectedMember` is `true` for a Java `protected` member. A subclass in another package inherits it, but a static import from another package does not bind it.
- `SymbolDef.typeParameter` is `true` for a generic type parameter (`<T>`, `[T any]`) that an index records as a symbol. It declares no members, so member lookup never selects it as a type.
- `SymbolDef.functionScoped` is `true` for a declaration inside a function, lambda, or comprehension scope. It is no name of its module, so export lists, `__all__`, member paths, and the local fallback of `resolveExport` skip it, and so does the star import of a Python file; the star import of another language keeps its own rule. The field is absent for every other declaration.
- `SymbolDef.cTag` records `"declaration"`, `"forward"`, or `"reference"` for C tags. A bodyless tag use can introduce an incomplete tag when no visible tag exists. A file-scope forward declaration reuses an included tag; a block-scope forward declaration can hide an outer tag.
- Expanded named C imports retain `ImportBinding.cNamespace`. Symbol lists and compact and detailed symbol graphs keep separate import identities for tag and ordinary namespaces.

Function symbols carry `SymbolDef.callable`, computed when the file is indexed:

- `key`: declarations with the same key are one callable.
  - C++: a prototype and its definition with the same owner path and normalized signature share a key, also across files. A function with internal linkage (`static` at file scope, or in an anonymous namespace) has a key per file.
  - C: declarations of one name in one file share a key. A header prototype and a definition in another file have different keys; navigation joins them through includes.
  - TypeScript: overload signatures and their implementation in one container of one file share a key.
  - Other declarations have their own key.
- `owner`: an opaque grouping value. Do not parse it as a source-level path.
- `kind`: `"function"`, `"instance-method"`, `"class-method"`, or `"static-method"`.
- `arity`: the accepted explicit-argument range `{ minArgs, maxArgs }` (`maxArgs: null` means variadic), or `null` when it is unknown. `unboundArity` is the range when the receiver is passed as the first argument.
- `signature` (C and C++), `role` (TypeScript: `"signature"`, `"implementation"`, or `"other"`), and `definition` (C and C++) are present only for those languages.

Treat `callable` as read-only facts for grouping and arity checks. Keys are stable within one index, but their text is not a public format.

## Incremental indexing

```ts
import { buildProjectIndexIncremental } from "@lzehrung/codegraph-core";

const root = process.cwd();
const incremental = await buildProjectIndexIncremental(root, {
  gitBase: "origin/main",
  gitHead: "HEAD",
});
```

`buildProjectIndexIncremental` loads the cached manifest, reuses unchanged modules and edges, and reparses the files reported as changed by Git flags or an explicit `files` list, plus the importers of a changed file when its public surface changed (see [How it works](./how-it-works.md)). Its result lists modules, graph nodes, and graph edges in the same order as a cold `buildProjectIndex` of the same files, whatever the `cache` mode.

Pass `report: { timings: {} }` to receive optional build timing fields. `sourceDiscoveryMs` measures source-file discovery, `metadataDiscoveryMs` measures project-metadata discovery, `gitListMs` measures Git candidate listing, `filesystemScanMs` measures the glob scan used when Git listing is unavailable, and `cacheProbeMs` measures Git signatures plus per-file cache probes before parse. `steps` lists named discovery durations for finer diagnosis. Each field is present only when the caller supplied `report` and that discovery step ran. Reusing the same report object replaces those discovery fields for the current build.

`changedSince` follows `git diff <rev>` semantics, while `gitBase` and `gitHead` use an explicit `<base>..<head>` range for normal revisions. `gitHead` also accepts `WORKTREE` for staged and unstaged tracked-file changes, or `STAGED`/`INDEX` for the current index.

`BuildOptions.onProgress` reports index lifecycle, check, and file progress. A rebuild emits `phase: "start"` with `mode: "build"` or `"update"`, zero or more `phase: "update"` events, and `phase: "complete"` with `elapsedMs`; a reusable snapshot emits no progress events. An incremental full rebuild first emits check-mode activity. Its `activity` field is a stable display label, such as `"Discovering source files"`, `"Listing Git files"`, `"Scanning project files"`, `"Checking project metadata files"`, or `"Checking file cache"`; `current` and `total` report completed path checks or listing counts when that work has a known total. Do not render `message` as a status line because file progress messages can contain a path.

## Cache location

`BuildOptions.cacheDir` and `BuildOptions.cacheLocation` control where the disk cache
(`cache: "disk"`) is written; they have no effect for `cache: "memory"` or `"off"`. Persisted
cache contents store project-relative paths, so a cache can be moved along with its project.

Anchor selection precedence: `cacheDir`, then `CODEGRAPH_CACHE_DIR`, then `cacheLocation`, then
repository metadata (nearest ancestor `.git`/`.codegraph`), then the project root. `cacheLocation`
accepts `"project"` (anchor at `projectRoot`), `"user"` (anchor at the platform user cache
directory), `"repo"` (the default repository-metadata search), or an absolute path. None of
`cacheDir`, `CODEGRAPH_CACHE_DIR`, or an absolute `cacheLocation` is the final cache directory:
each is an anchor, and the resolved cache lives in a project-namespaced subdirectory underneath
it, since one anchor can be shared by multiple projects. The project root's own default location
(no anchor configured) is the one exception, since only one project can occupy it.

`createAgentSession()` (when `useConfig` is not disabled) and `createCodeReviewSession()` both
read `cache.location` from `codegraph.config.json` (project config, falling back to user
config) the same way they merge `discovery`, `graph`, and `languages.extensions`; an explicit
`buildOptions.cacheLocation`/`cacheDir` always takes precedence over the config value.

## Project file discovery and graph building

`listProjectFiles` defaults to source files plus common project manifests and lockfiles across supported languages, for example `package.json`, `requirements.txt`, `pyproject.toml`, and `Cargo.toml`.
When scanning a child directory with project-root-relative include or ignore globs, pass `globRoot`. `listProjectFiles` returns paths ordered by file path in UTF-16 code-unit order (uppercase before lowercase), whether Git or a filesystem scan found them. An index orders its files, modules, and graph edges the same way, for cold and warm builds.

Directory aliases, including Windows short paths and junctions, use the same Git discovery rules as the real root. Returned paths still use the requested root's spelling. `useGitignore: false` or a different `gitignoreRoot` still opts `listProjectFiles` out of Git's listing.

`discoverProjectFiles` honors Git ignore rules in a Git worktree, including `.gitignore`,
`.git/info/exclude`, configured excludes, and initialized submodule boundaries. It omits ignored
metadata paths. When the requested root is itself Git-ignored, discovery intentionally uses the
filesystem scan so an explicit root does not appear empty; that case can return ignored metadata.
Outside Git, the filesystem scan can also discover empty directory markers such as `*.xcodeproj`.

```ts
import { listProjectFiles, discoverProjectFiles, collectGraph } from "@lzehrung/codegraph-core";

const root = process.cwd();
const files = await listProjectFiles(root);
const tsFilesOnly = await listProjectFiles(root, undefined, {
  includeGlobs: ["src/**/*.ts"],
  ignoreGlobs: ["src/**/*.spec.ts"],
});
const scopedTests = await listProjectFiles(`${root}/tests`, undefined, {
  globRoot: root,
  ignoreGlobs: ["tests/samples/**", "tests/languages/samples/**"],
});
const includeIgnoredFiles = await listProjectFiles(root, undefined, {
  useGitignore: false,
});

const manifests = files.filter((file) => /(?:package\.json|pyproject\.toml|Cargo\.toml)$/.test(file));
console.log(manifests);

const projectFiles = await discoverProjectFiles(root);
const named = projectFiles.filter((file) => file.name);
console.log(named);

const graph = await collectGraph(root, files);
for (const edge of graph.edges) {
  const target = edge.to.type === "file" ? edge.to.path : edge.to.name;
  console.log(`${edge.from} -> ${target} (${edge.raw})`);
}
```

`getUnresolvedImports(graph, { projectRoot })` reports unresolved source imports. It excludes graph-only document/template link edges by default; pass `{ includeGraphOnly: true }` when a custom caller intentionally wants those links included in the same report. It remains a source-import diagnostic and is not the Markdown link checker; use `checkMarkdownLinks()` below for authored Markdown link validation.

## Markdown link checking

`checkMarkdownLinks(projectRoot)` validates links authored in Markdown files with no index build and no network access. It returns the same stable result the `links` CLI command prints with `--json`.

```ts
import { checkMarkdownLinks } from "@lzehrung/codegraph-core";

const result = await checkMarkdownLinks(process.cwd());
for (const failure of result.failures) {
  console.log(failure.file, failure.range.start, failure.reason, failure.raw);
}
```

- Covered syntax: inline links, reference-style links and definitions, autolinks, and raw HTML `a[href]` links.
- Local targets resolve relative to the source file (`/path` resolves from the project root) and are valid when they exist as a file or directory; fragments are checked against the GitHub-style heading anchors of Markdown targets.
- Local targets outside the project root fail with reason `outside_root`; external URLs are counted under `summary.externalSkipped` and never probed.
- Failure `reason` is one of `missing_file`, `missing_reference`, `missing_fragment`, or `outside_root`; failures carry exact source ranges and are sorted by source path and range.
- Validation is limited to `.md` sources, including raw HTML `a[href]` inside Markdown. Images, standalone HTML, MDX, JSX, TSX, other document formats, and custom HTML or site-generator anchors are not validated.

Build an index from an explicit multi-root file list:

```ts
import { listProjectFiles, buildProjectIndexFromFiles } from "@lzehrung/codegraph-core";

const root = process.cwd();
const tsRoot = `${root}/tests/samples/typescript`;
const jsRoot = `${root}/tests/samples/javascript`;
const files = [
  ...(await listProjectFiles(tsRoot, undefined, { globRoot: root })),
  ...(await listProjectFiles(jsRoot, undefined, { globRoot: root })),
];

const index = await buildProjectIndexFromFiles(root, Array.from(new Set(files)));
console.log({ files: index.byFile.size, edges: index.graph.edges.length });
```

Produce a Mermaid diagram string from an in-memory graph:

```ts
import { collectGraph, graphToMermaid, listProjectFiles } from "@lzehrung/codegraph-core";

const root = process.cwd();
const graph = await collectGraph(root, await listProjectFiles(root));
const mermaid = graphToMermaid(graph);
console.log(mermaid);
```

## Read-only SQL from code

```ts
import {
  queryGraphSqliteRaw,
  SqliteQueryCancelledError,
  SqliteQueryDeadlineExceededError,
  SqliteQueryWorkerCleanupCapacityExceededError,
} from "@lzehrung/codegraph-core";

const result = await queryGraphSqliteRaw(
  "./codegraph.sqlite",
  `
  SELECT name, file FROM symbols WHERE kind = 'class' LIMIT 10;
`,
);
console.log(result.columns, result.rows);
```

`queryGraphSqliteRaw()` is intentionally read-only. It accepts result-producing statements such as `SELECT` and `PRAGMA`, rejects mutating SQL, and bounds rows, cells, response bytes, and `{ deadlineMs }`.

`deadlineMs` must be a non-negative integer no greater than `2_147_483_647`; invalid values throw `RangeError` before the worker or fallback execution path is selected.

With the worker asset, the 10-second default deadline rejects the caller promptly and requests worker termination. A native SQLite step already in progress can continue in a bounded cleanup slot until it returns. Degraded installs without the worker asset use a weaker in-process check after each iterator step, so a blocking native step is detected only after it returns.

Callers can catch the exported `SqliteQueryDeadlineExceededError`, `SqliteQueryCancelledError`, and `SqliteQueryWorkerCleanupCapacityExceededError`; cancellation is a stable generic message so it exposes no MCP client details.

## SQL artifact facts

SQL source files participate in normal project indexing through SQL-specific symbols, SQL-to-SQL object edges, and SQL navigation. SQL-to-SQL edges are precise for exact object-name matches, heuristic for unambiguous qualified-to-basename fallback matches, and skipped for ambiguous basename guesses. Navigation is object-level: alias-qualified and table-qualified column uses can resolve to table/view definitions, but not to specific column declarations. These APIs expose the lower-level statement facts and candidate graph for common DDL/DML definitions, reads, writes, constraints, CTEs, renames, truncates, and merges. They do not infer a current schema, and application-code string literals are bridged to SQL only through explicit review-context rules.

```ts
import { extractSqlFactsFromSource, projectSqlFactsToGraph, collectSqlReviewContext } from "@lzehrung/codegraph-core";

const filePath = `${process.cwd()}/db/schema.sql`;
const source = "CREATE TABLE users (id integer);";
const facts = extractSqlFactsFromSource(filePath, source);
const sqlGraph = projectSqlFactsToGraph(facts);

const sqlContext = await collectSqlReviewContext(process.cwd(), {
  changedFiles: [filePath],
});
```

`SqlStatementFact` records the source file, statement line/column/index range, file role, fact kind, object name, related object name, statement text, and truth tier. Review context uses explicit bridge reasons such as `changed_sql_file` and `changed_sql_literal`. `collectSqlReviewContext` reads a file as SQL when it has a built-in SQL suffix (`.sql`, `.ddl`, `.pgsql`, `.mysql`); pass `languageExtensions` (the `languages.extensions` mapping) to include files that the mapping assigns to `sql`.

## Stable symbol handles

Use stable handles instead of cursor positions.

Handle forms:

- `${file}::${localName}::${startIndex}` for a definition
- `${file}::${alias}::import` for an import alias without a language-specific namespace
- `${file}::${alias}::import:tag` or `::import:ordinary` for namespace-specific C includes
- `${file}::${alias}::import:class`, `::import:function`, or `::import:const` for PHP named imports

Use the ID returned by `listSymbols` or `queryWorkspaceSymbols`, rather than constructing it. `goToDefinitionById` and `findReferencesById` preserve the import role; an unknown role returns `not_found`. Qualified C++ aliases can contain `::`. An untyped PHP named import uses the class role.

```ts
import { buildProjectIndex, listSymbols, goToDefinitionById, findReferencesById } from "@lzehrung/codegraph-core";

const root = process.cwd();
const index = await buildProjectIndex(root);
const file = `${root}/tests/samples/monorepo/packages/pkg-b/src/index.js`.replace(/\\/g, "/");
const items = listSymbols(index, { file, includeImports: true });
const handle = items.find((item) => item.name === "aHelper")?.id;

if (handle) {
  const defRes = await goToDefinitionById(index, handle);
  const refsRes = await findReferencesById(index, handle);
  console.log(defRes.status, refsRes.status);
}
```

## Impact analysis from code

Optional request-wide budgets on `ImpactOptions` constrain computation before work is scheduled:

- `maxChangedSymbols`, `maxReferenceLookups`, `maxTotalReferences`, `timeBudgetMs`
- Diagnostics report `changedSymbolsTotal/Analyzed/Omitted`, `referenceLookupsStarted/Omitted`, `referencesRetained/Omitted`, and `deadlineExceeded`
- Leaving budgets unset preserves unlimited library behavior

`ReviewOptions.duplicateTasks: false` skips duplicate analysis entirely.

```ts
import { buildProjectIndex, analyzeImpactFromDiff } from "@lzehrung/codegraph-core";

const root = process.cwd();
const index = await buildProjectIndex(root);

const report = await analyzeImpactFromDiff(root, index, {
  provider: "git",
  base: "main",
  head: "feature-branch",
  ignoreGlobs: ["**/package-lock.json"],
});

if (report.warning) {
  console.warn(`Impact warning: ${report.warning}`);
}

console.log(`Changed symbols: ${report.changedSymbols.length}`);
console.log(`Impacted files: ${report.impacted.length}`);
for (const item of report.impacted.slice(0, 5)) {
  console.log(`${item.file}: ${item.symbols.join(", ")} (${(item.severity * 100).toFixed(1)}% severity)`);
}
```

With `provider: "git"`, `git diff` runs in the `projectRoot` argument; set `cwd` to run it in a different directory. The working directory of the process never selects the repository. This applies to `analyzeImpactFromDiff()`, `analyzeImpactStreaming()`, `tool_impactJSON()`, and the session methods `analyzeImpact()` and `analyzeImpactStream()`.

### Changed Symbol Fields

Each `changedSymbols[]` entry of `analyzeImpactFromDiff()`, each `changedSymbol` chunk of `analyzeImpactStreaming()`, and the compact report (CLI `--compact`, MCP `impact`) names one changed declaration:

- `range` is the identifier of the declaration.
- `exported` is `true` when the module exports the declaration.
- `functionScoped` is `true` only for a local or a parameter of a function, lambda, or comprehension. Only code inside that scope can name it, so skip it when you look up references. A module-level declaration that is not exported, and a member of a type, do not carry it. It mirrors `SymbolDef.functionScoped`; the index does not mark C and C++ parameters.

### Call Compatibility Hints

Changed symbols can include `callCompatibility` when a provider-backed callable signature changed and codegraph resolved high-confidence callsites. These hints compare argument counts only; they are deterministic review leads, not type checking or overload analysis.

Signature extraction and `buildSymbolGraphDetailed` share accepted argument ranges. Defaults and variadics affect the range; generic type commas, Java explicit receivers, and Ruby block capture do not add positional arguments. Python bound and unbound instance calls use different receiver counts. Unknown spread lengths, including Kotlin `*values`, remain unknown.

Use them to prioritize follow-up review:

- `status: "likely_mismatch"` means a resolved callsite now appears to pass too few or too many arguments.
- `reason` explains the direction, such as `argument_count_below_minimum` or `argument_count_above_maximum`.
- `expected` is the changed callable arity after the diff.
- `actual` is the resolved callsite argument count.
- `callsiteFile` and `callsiteRange` identify the location to inspect.

```ts
import { analyzeImpactFromDiff, buildProjectIndex } from "@lzehrung/codegraph-core";

const root = process.cwd();
const index = await buildProjectIndex(root);
const report = await analyzeImpactFromDiff(root, index, {
  provider: "git",
  base: "main",
  head: "feature-branch",
});
const likelyMismatches = report.changedSymbols.flatMap((symbol) =>
  (symbol.callCompatibility ?? []).filter((hint) => hint.status === "likely_mismatch"),
);

for (const hint of likelyMismatches) {
  console.log(`${hint.callsiteFile}:${hint.callsiteRange.start.line} ${hint.reason}`);
}
```

Coverage is intentionally conservative:

- Compatible callsites may be present in structured data but are omitted from human summaries.
- Unsupported languages, unknown signatures, spread calls, ambiguous callsites, and overload sets are skipped until codegraph can prove the call target. JS/TS method-level call compatibility is included only for verified receivers such as `new Service().run()` and `const service = new Service(); service.run()`.
- C++ equivalent prototypes and definitions share argument-count limits, including defaults declared only on a prototype. In-class member declarations and their out-of-line definitions report the same proven member callsites. This uses existing receiver resolution; unrelated same-named members and overload sets remain excluded.

Include reference context snippets when needed:

```ts
import { analyzeImpactFromDiff, buildProjectIndex } from "@lzehrung/codegraph-core";

const root = process.cwd();
const index = await buildProjectIndex(root);
const reportWithLineContext = await analyzeImpactFromDiff(root, index, {
  provider: "git",
  base: "main",
  head: "feature-branch",
  refContext: "line",
  refContextLines: 3,
});

const reportWithBlockContext = await analyzeImpactFromDiff(root, index, {
  provider: "git",
  base: "main",
  head: "feature-branch",
  refContext: "block",
  refBlockMaxLines: 30,
});

console.log(reportWithLineContext.impacted.length, reportWithBlockContext.impacted.length);
```

## Agent tool wrappers

`@lzehrung/codegraph-core/agent` also exports agent-oriented wrappers with explicit status discriminants.

`tool_getFileOverview()` is structured-first. Its `ok` result exposes `overview.imports` and `overview.definitions` directly for agent consumption, while `renderedOverview` remains an optional convenience string for logging or debugging.

```ts
import { buildProjectIndex } from "@lzehrung/codegraph-core";
import { tool_getFileOverview } from "@lzehrung/codegraph-core/agent";

const root = process.cwd();
const index = await buildProjectIndex(root);
const overview = await tool_getFileOverview(root, "src/main.ts", { index });
if (overview.status === "ok") {
  console.log(overview.overview.imports);
  console.log(overview.overview.definitions);
}
```

For bounded graph exploration, prefer the smaller wrappers before requesting the full file graph:

```ts
import { buildProjectIndex } from "@lzehrung/codegraph-core";
import {
  tool_findSymbol,
  tool_getDependencies,
  tool_getReverseDependencies,
  tool_getHotspots,
  tool_goToDefinition,
  tool_findReferences,
  tool_impactJSON,
} from "@lzehrung/codegraph-core/agent";

const root = process.cwd();
const index = await buildProjectIndex(root);
const symbolHits = await tool_findSymbol(root, "collectGraph", { index });
const deps = await tool_getDependencies(root, "src/agent-tools.ts", { depth: 2, limit: 20, index });
const reverseDeps = await tool_getReverseDependencies(root, "src/index.ts", { depth: 2, limit: 20, index });
const hotspots = await tool_getHotspots(root, { limit: 20, index });
const definition = await tool_goToDefinition(root, "src/main.ts", 10, 5, index);
const references = await tool_findReferences(root, "src/main.ts", 10, 5, index);
const impact = await tool_impactJSON(root, { provider: "git", base: "HEAD", head: "WORKTREE" }, { index });
```

### Architecture drift

Use `analyzeArchitectureDrift()` when a caller needs one deterministic architecture-regression report instead of separately comparing cycles, unresolved imports, API surface, duplicates, hotspots, and graph edges.

```ts
import { analyzeArchitectureDrift } from "@lzehrung/codegraph-core";

const report = await analyzeArchitectureDrift(process.cwd(), {
  provider: "git",
  base: "origin/main",
  head: "HEAD",
  includeRoots: ["src"],
  failOn: ["new-cycle", "public-api-removal"],
  graphEdges: "summary",
  publicApi: "removals",
  format: "compact",
});
```

Drift callers can tune noise and payload size without changing the core comparison:

- `graphEdges: "full" | "summary" | "off"` controls graph-edge churn detail. Edge identity includes the type-only flag, so an `import type` flipping to a runtime import (or back) produces a `graph-edge-type-changed` finding (warning when an edge gains runtime weight, info when it becomes type-only) instead of an add/remove pair.
- `publicApi: "all" | "removals" | "off"` controls whether API additions are emitted.
- `format: "compact"` emits bounded example findings plus `summary.byKind` and `summary.bySeverity`.
- Duplicate group identity keys on file, unit kind, symbol name, and content shape rather than line positions, so line shifts above an unchanged clone do not produce false new/resolved top-group deltas.
- Git-backed reports expose logical `base.ref` and `head.ref` values instead of temporary checkout paths.

The API returns `ArchitectureDriftReport` with `schemaVersion: 1`, base/head summaries, bounded findings, and policy state. Drift compares architecture signals only; it does not run code, typecheck, or lint.

### Programmatic review and impact output

Use the exported TypeScript APIs when another program is composing deterministic review packets, file packs, or model prompts. CLI human-readable output is optimized for compact reading by people or models; it is not the stable integration contract.

- `buildReviewReport()` returns a review bundle with `schemaVersion`, changed files, changed symbols, `graphDelta`, candidate tests, `riskSummary`, `reviewTasks`, an offline `markdownLinks` result for Markdown sources in the analysis scope when there are changes, optional duplicate sibling-check tasks, optional `sqlContext`, compatibility hints when available, and diagnostics. Accepts an optional third argument, `{ index?, loadIndex?, duplicateAnalysis?, loadDuplicateAnalysis? }`, so a caller that already holds a warm `ProjectIndex` (or wants to defer loading it until review work actually needs it) and, for repeated review calls, a `DuplicatePreparedAnalysis` from `prepareDuplicateAnalysis()` can skip redundant rebuilds. The MCP `review` tool uses the lazy forms to avoid paying index or duplicate-analysis cost on no-change reviews.
- `analyzeImpactFromDiff()` returns the full or compact impact report shape for batch consumers, including an offline `markdownLinks` result for Markdown sources in the analysis scope when diffs are non-empty and changed-symbol `callCompatibility` hints when available.
- Review file summaries include `modeChanged: true` for metadata-only Git mode changes, and bounded review transports expose `limits` plus accurate `omittedCounts` (including symbols in files omitted by the file cap).
- Impact graph payloads expose detailed-edge bounds as `graph.truncated`, `graph.limits.edges`, and `graph.omittedCounts.edges`; custom `severityWeights` apply to direct and transitive scoring.
- `analyzeImpactStreaming()` emits progress and incremental chunks, then a final `complete.report` summary on success. Streaming always returns `format: "stream-summary"`. By default this includes the same key structured fields needed by pack builders: changed files, changed symbols, impacted items, Markdown link findings, suggestions, export summaries, re-export chains, ranked top impacts, surface area, clusters, cycles, graph edges, diagnostics, and warning text. Set `streamSummary: "light"` to drop suggestions, export summaries, re-export chains, ranked top impacts, graph metadata, cycles, clusters, and surface area from the final report. A bounded queue overflow instead emits terminal `error` without `complete`; ending iteration early cancels later analysis batches, but cannot interrupt a synchronous lookup already in progress.

Review-pack builders should preserve symbol handles, diff snippets, callsites, `callsiteCoverage`, `callCompatibility`, diagnostics, candidate-test confidence, impact reasons, and graph edge metadata. `callsiteCoverage` describes the bounded usage-reference scan after definition, import, and re-export declaration sites are excluded. Render prose only at the final UI or prompt boundary.

Readable `codegraph review` and `codegraph impact` reports are CLI presentation modes. Library callers should use `buildReviewReport()`, `analyzeImpactFromDiff()`, `analyzeImpactStreaming()`, or `tool_impactJSON()` and format only the selected fields they need.

Duplicate leads in impact and review summaries are also presentation-only. Programmatic callers should use `findDuplicates()` when they need grouped clone data, variants, raw pair counts, or duplicate omission counts. `collectDuplicateLeadSummary()` omits groups labeled `import-list-noise` or `barrel-export-noise` from leads by default (identical import lists and barrel files are expected boilerplate, not actionable clones) and reports them under `omittedCounts.byBoilerplate`; pass `includeBoilerplate: true` to opt back in.

Useful wrapper details:

- Build a shared index once and pass it through when an agent will call several wrappers in one pass; otherwise each wrapper may rebuild the same project view.
- `tool_findSymbol()` returns stable `id` handles plus `range`, `exported`, `exactMatch`, and `matchKind`.
- `tool_goToDefinition()` and `tool_findReferences()` surface additive `provenance` metadata when the resolver used imports, namespaces, or other non-local paths. Successful `tool_findReferences()` results also preserve `via.importBinding` and normalized `referenceCoverage`; these fields do not inherit the target provenance confidence.
- `tool_getDependencies()`, `tool_getReverseDependencies()`, and `tool_getHotspots()` ignore non-finite `limit` values and clamp non-positive finite values to empty bounded results instead of returning malformed slices.
- The batch impact wrappers include `schemaVersion` and `format: "full" | "compact"` so downstream agents do not have to infer payload shape; streaming `complete.report` uses `format: "stream-summary"`.

## Related docs

- [docs/installation.md](./installation.md)
- [docs/cli.md](./cli.md)
- [docs/agent-workflows.md](./agent-workflows.md)
- [docs/how-it-works.md](./how-it-works.md)
