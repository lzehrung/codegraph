# Incremental detailed symbol graph (ROI item 15)

Status: plan. Phases 0a, 0b, 0c, and 1 are done: debug measurements of the detailed graph build (6.1), the build split
into per-file units plus an ordered assembly with an unchanged graph (6.3), units that read no other unit's writes
(6.4), and the recorder with shadow compare, matrix, seeds, and cost gate (6.5). Source: origin/main `d1d611a5`;
section 6.4 cites the 0c code. Numbers marked "measured" come from section 6 or the
[performance ROI analysis](2026-11-27-performance-roi.md); numbers marked "estimate" are inference.

## Summary

- Today any change to any file changes `projectSnapshotIdentity`, so the persisted graph misses and
  `buildSymbolGraphDetailed` reruns over every file. Measured on Django: cold detailed build 22.2 s CPU (17.0 s wall);
  first detailed-graph tool call after one edit 27.3 s CPU (21.0 s wall).
- The builder is not a pure per-file map. Some per-file passes read state that earlier files wrote. The
  `resolveExport` cache can make answers depend on probe history in star-export cycles. Per-index caches (44 sites
  under `src/indexer` and `src/graphs`, not all on the graph path) and six disk reads sit between a pass and the facts
  it uses. A global phase (receiver calls, alias reconciliation, member implementation edges) reads every file's
  output.
- Recommendation: option (c), a hybrid. Phase 0 splits the build into per-file units plus a deterministic assembly.
  Dependencies are recorded at a few chokepoints, sound by default: a whole-table read becomes a language-wide
  key. Global name tables get name keys, which carry the negative dependencies. Units are reused only when every
  recorded key has the same value. The global phase reruns on every build from cached per-file facts. Any doubt
  falls back to a full rebuild. The first release computes the incremental graph in shadow only; languages are
  then enabled one at a time.
- Item 7 should land first. Item 15 reuses its generation handoff and its identity function, but does not depend on
  it for correctness.
- Expected gain (estimate from the section 6 measurements): Django's first detailed-graph tool call after an edit to a
  leaf file drops from about 19 s to 1.2-1.5 s wall. An edit to a widely re-exported module keeps more work: at most
  about 12.7 s by the file-level proxy, and less once recorded walks replace it.

## 1. Current pipeline

| Stage                                              | Location                                      | Notes                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| -------------------------------------------------- | --------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Entry, member policy per file, PHP namespace index | `src/graphs/symbol-graph-detailed.ts:215-237` | The PHP index parses every PHP file and reads Composer files (`php-namespace-symbols.ts:561-640`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| Base graph                                         | `:238`, `symbol-graph.ts:120-267`             | Nodes for every local in file order, then import nodes; import and re-export edges; own dedup `seenEdges`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| Edge bookkeeping                                   | `:242-290`                                    | `added` dedup set (key includes site), `maxEdges` truncation                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| Callable-name sets                                 | `:381-434`                                    | Initial set: Function locals of all modules, built lazily; grows through `noteCallableName`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| Per-file loop, `index.byFile` order                | `:439-854`                                    | Skip unsupported (`:453`); parse (`:456`); scope (`:483`); alias maps (`:484-490`, `import-aliases.ts:73-260`); C# hidden aliases and owner-chain warmup (`:495-498`); declarations (`:516-522`, `ast.ts`); generated members (`:523-548`); member chains (`:551-601`, `member-chains.ts`); callable alias groups (`:605-606`); preload of import and include targets (`:608-616`); context (`:718-835`); passes (`:839-843`): function bodies (`edge-passes.ts:1410-2108`), ownership (`:503-569`), inheritance (`:2548-2627`), specialized rows (`:1360-1408`); a failing file logs and continues (`:844-853`) |
| Global phase B                                     | `:855-1069`                                   | Kotlin property arities (`:855-896`); callable filter (`:897-899`); Python instance receivers through per-file resolvers (`:900-916`); TS overload targets (`:917-950`); member identities, trailing lambdas (`:952-1002`); inherited signatures (`:1003-1013`); receiver edges, which also remove conflicting per-file call edges (`:1014-1069`, `receiver-calls.ts:1760-1997`)                                                                                                                                                                                                                                 |
| Alias reconciliation                               | `:1070-1115`                                  | Merges node properties into canonical nodes, rewrites and dedups all edges                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| Member implementation edges                        | `:1116`, `edge-passes.ts:2649-2696`           | From all `member_of` and hierarchy edges                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| Result                                             | `:1126-1138`                                  | `nodeAliases` as a non-enumerable property                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |

- Session: `createAgentSession` (`src/agent/session.ts:361-397`) caches the base and graph promises. `skip`, `basic`,
  and `eager` modes (`:40-47`, `:548-581`). `loadSymbolGraph` (`:508-534`) tries the sidecar, else builds and
  writes it. `invalidate()` drops everything, including the graph (`:381-397`).
- Sidecar: `detailed-graph-snapshot.ts:51-52` (version 29, `detailed-symbol-graph.bin`); written only for disk
  caches (`:1101-1132`). Load checks version (`:1152`), checksum (`:1161`), implementation fingerprint (`:1162`), and
  `projectSnapshotIdentity` (`:1166`). The identity hashes every manifest entry's `sig` (mtime:size), `gitSig` and
  SQL signature, C# project usings, graph options, and the native and implementation fingerprints
  (`project-snapshot.ts:185-220`, set at `:1041`). An mtime-only touch therefore also misses.
- MCP: auto freshness (`src/mcp/handlers.ts:399`); default warmup `base`, without the detailed graph (`:415-444`);
  `refresh_index` (`:427-434`); readiness loads (`index-readiness.ts:262-277`). The watcher rebuilds only the base
  (`project-watcher.ts:699-736`). The detailed graph is loaded by `call-hierarchy.ts:66`, `rename-preview.ts:198`,
  `refactor-plan.ts:78`, `type-hierarchy.ts:86/125`, `explain.ts:227/240`, `artifact.ts:125`, and the viewer.
- When it is rebuilt today: the first eager load in a process without a matching sidecar, and the first eager load
  after every `invalidate()` (freshness `session.ts:684`, watcher `project-watcher.ts:712,734`). CLI `graph` and the
  impact context and report builders pass options and never use the sidecar (`cli/graph.ts:357,410`,
  `impact/context.ts:158`, `impact/report.ts:91`).
- Order (#616): `index.byFile` is path-sorted. Output is base nodes, then per-file edges in file order, then phase B
  edges in candidate order, then reconciliation, then implementation edges. Node property order is persisted
  (`detailed-graph-snapshot.ts:111-124` plus stored key orders), so it must match too.

## 2. Inputs read from other files

### 2.1 Shared state inside one build (equality hazards)

|   # | State                                                                                                | Written / read                                                                                                                             | Hazard                                                  | Action (phase in section 6)                                                                                                   |
| --: | ---------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
|   1 | `node.callable`                                                                                      | written `edge-passes.ts:1500-1503`; read through `isCallTarget` (`:993-995`) by `recordImportTypeCall` (`:1088`) for another file's export | The edge exists only if the target file sorts earlier   | Cross-file targets count only `kind === Function` (conservative loss, epoch)                                                  |
|   2 | Callable-name set                                                                                    | grows at `edge-passes.ts:1502` (JS-like bindings); Ruby reads it mid-pass (`:1387`, `symbol-graph-detailed.ts:831`)                        | Mixed Ruby/JS projects: Ruby skips depend on file order | Per-file reads use the initial set only; notes feed only the phase B filter (`:899`)                                          |
|   3 | Node mutations (`memberArity`, `implementationTarget`, `kind`, `callable`)                           | `edge-passes.ts:238-257,2453-2456`; C++ out-of-line definitions write header nodes (`:517-565`)                                            | Last writer wins; key order                             | Replay ordered logs                                                                                                           |
|   4 | Last-writer maps: member scopes and arities, shared-owner anchors, `nodeAliases`, PHP adapted traits | `edge-passes.ts:284-296,538,649-654,2570`                                                                                                  | Order                                                   | Replay                                                                                                                        |
|   5 | `ensureNode` insertion                                                                               | `edge-passes.ts:233-237`                                                                                                                   | First reference fixes node position                     | Replay                                                                                                                        |
|   6 | Edge dedup                                                                                           | `symbol-graph-detailed.ts:276-290`; removals `:1068-1069`                                                                                  | First wins; sited edges are file-local                  | Replay; phase B stays global                                                                                                  |
|   7 | `index.exportCache`                                                                                  | clear at size limit `navigation-resolve.ts:412`; cycle cut `:492-508`; stated in `reference-query-index.ts:194-199`                        | Answers depend on probe history in star-export cycles   | A unit whose lookups cut a walk is history-sensitive and forces a full build (M5 found no cuts on Django, Hono, or Humanizer) |
|   8 | C# owner chains                                                                                      | peek `navigation-goto.ts:4724-4743` reads whatever is warmed; warmup `symbol-graph-detailed.ts:498`                                        | Cache-state read                                        | Prove a peek only reads chains its own module warmed; else history-sensitive                                                  |
|   9 | Python receiver cache                                                                                | `symbol-graph-detailed.ts:367,784-786`; `navigation-goto.ts:6110-6117`                                                                     | Cross-file memo hides dependencies                      | Recording memo                                                                                                                |
|  10 | Phase B per-file closures                                                                            | `symbol-graph-detailed.ts:365,836-838,900-916`                                                                                             | Needs the per-file context of reused files              | Compute receiver targets inside the unit                                                                                      |
|  11 | Warnings, skipped count                                                                              | `:852`, `:1118-1124`                                                                                                                       | Not replayed                                            | Store in the unit                                                                                                             |
|  12 | `maxEdges`, `files`, `scope`, `membersOnly`                                                          | `:239-275,438-450`                                                                                                                         | Global truncation and filters                           | Incremental only without options                                                                                              |

### 2.2 Per pass

| Pass                                             | Reads from other files                                                                                                                                                                        | Bound                          |
| ------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------ |
| Base graph                                       | Target exports; re-export and star walks (`resolveExport`, `resolveImported`, `resolveModuleExports`)                                                                                         | Modules visited                |
| Import alias maps                                | Import targets, star-expanded bindings (`expand-star-imports.ts:116-124`), PHP explicit imports, Rust module namespaces, CJS class values, default containers                                 | Modules visited; PHP name keys |
| Declarations, generated members, callable groups | Own file                                                                                                                                                                                      | Own                            |
| Member chains                                    | Namespace-import targets, transitively (`symbol-graph-detailed.ts:310-349`)                                                                                                                   | Modules visited                |
| Bare names                                       | `resolveBareName` (`name-resolution.ts:167-257`): scope, imports, unit peers, stars, C# global-using view (`:172-173`), policy hooks; sync syntax only from the preload set (`:551-557`)      | Modules, unit keys, preloads   |
| Member access                                    | Receiver proofs, owner chains across bases and partial parts, other trees through `loadParsedFile`                                                                                            | Modules, syntax, memo caches   |
| Receiver candidates                              | None in the unit; phase B resolves them against all `member_of` and hierarchy edges                                                                                                           | Global                         |
| Ownership                                        | C++ owners in headers, Go receiver types, Kotlin extension receivers, Rust impl self types, C# and Swift shared owners (`edge-passes.ts:599-761`)                                             | Modules, syntax, unit keys     |
| Inheritance                                      | Base resolution (bare, qualified, Ruby constants, Swift aliases, C++ qualified); declaration syntax of bases (`:2245-2306,2441-2456`); PHP traits                                             | Modules, syntax, names         |
| Phase B                                          | Every unit's candidates and maps; Kotlin variable declarations; TS overload siblings and parse success; trailing-lambda acceptance; `sameParameterTypes`; Java package of member and use file | Recomputed each build          |

### 2.3 Per language

| Language                               | Cross-file reads in the detailed passes                                                                                                                                                                                                                                                                                                                                                                                                                                                     | Keys                                                                             | Unbounded or order-dependent reads    |
| -------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------- | ------------------------------------- |
| TS, TSX, JS, SFC scripts               | Named, default, namespace, CJS imports (`navigation-resolve.ts:353`); re-export and `export *` walks (`:404-700`); star copies; namespace member chains; overload siblings in import targets (`name-lookup-policies/index.ts:70-79`); `typeof import()` receivers through file-graph edges (`navigation-resolve.ts:374-402`)                                                                                                                                                                | module, syntax (overloads), fileEdge                                             | Hazard 1                              |
| Python                                 | Absolute, relative, dotted, positioned imports (`navigation-goto.ts:1489,1600`; `python-dotted-imports.ts`); last-wins stars (`import-aliases.ts:227-257`); class attributes and bases in other files (`navigation-goto.ts:6158`); decorators (`edge-passes.ts:445-496`); instance receivers (phase B)                                                                                                                                                                                      | module, syntax                                                                   | Hazards 9, 10                         |
| Go                                     | Package peers by directory and package clause (`compilation-units.ts:840-863`); clause read from disk when not retained (`:111-119`); receiver types (`edge-passes.ts:764-773`); embedded fields (`:888-945`); peer visibility of receiver targets (`:1735`)                                                                                                                                                                                                                                | unit, module, syntax                                                             | Disk clause read                      |
| Java, Kotlin                           | Single, wildcard, static imports; same-package peers with group-wide completeness (`compilation-units.ts:811-862`); qualified names (`navigation-goto.ts:1250-1281`); Kotlin callables (`kotlin-callable-index.ts:20-43`) and extension candidates (`kotlin-receiver-members.ts:85`); lambda receivers (`symbol-graph-detailed.ts:772-782`); property arities and trailing lambdas (phase B); package-private visibility (`:1049-1058`)                                                     | unit, unitGroup, name (jvm-package, kotlin-callable, kotlin-extension), syntax   | None after keys                       |
| C#                                     | Usings to namespace directories through file-graph edges (`navigation-resolve.ts:875-926`); shadowed usings (`:936-951`); project-wide global usings (`csharp-global-usings.ts:226-269`); namespace peers (`compilation-units.ts:865-884`); project boundary from the nearest `.csproj` on disk (`:743-776`); partial owners and owner chains (`edge-passes.ts:599-656`, `navigation-goto.ts:4537-4777`); owner files parsed from disk outside the syntax cache (`csharp-owner.ts:267-285`) | csharpProject, unit, unitGroup, fileEdge, syntax, fs                             | `.csproj` probe, disk parse, hazard 8 |
| Swift                                  | Directory modules with group-wide completeness (`compilation-units.ts:886-889`); extensions and shared owners; typealias heritage (`edge-passes.ts:2245-2306`, `navigation-goto.ts:5191`); callable candidates (`swift-callable.ts:49`); associated types (`swift.ts:289`); property witnesses by name (`swift-property-witness.ts:384-395`); operator scan over every Swift tree (`swift-enum.ts:121-140`)                                                                                 | unit, unitGroup, name (swift-property), global:swift                             | Operator scan                         |
| PHP                                    | Namespace symbol index over all PHP files; Composer configs and autoload lists from disk (`php-namespace-symbols.ts:590-610`); role imports (`edge-passes.ts:1535-1552`); traits (`:2568-2575`, `navigation-php.ts:27`, `navigation-goto.ts:2582`)                                                                                                                                                                                                                                          | name (php class, function, const), syntax, fs                                    | Composer                              |
| Ruby                                   | Undirected load graph and components (`ruby-imports.ts:24-107`); visible constants through those load-order rules (`navigation-goto.ts:5103`); constant paths (`:1186-1205`); reopened types (`edge-passes.ts:1191-1196`, `reference-query-index.ts:277-293`); mixins (`edge-passes.ts:2612-2623`); cross-file bare calls read the target declaration (`:1252-1263`); callable-name sets (`:1241,1387`)                                                                                     | ruby-loadgraph, name (ruby-const, local-export, callable, free-function), syntax | None after keys                       |
| Rust                                   | Use paths and module namespaces (`import-aliases.ts:174-180`); crate root from disk (`edge-passes.ts:381-408`, `util/resolution/rust.ts:949`); impl self types (`edge-passes.ts:721-731`); trait impls (`:2629-2647`)                                                                                                                                                                                                                                                                       | module, syntax, fs                                                               | Crate-root probe                      |
| C, C++                                 | Transitive include preloads (`name-lookup-policies/c-family.ts:171`); out-of-line members write header nodes (`edge-passes.ts:686-761`); qualified owners (`navigation-cpp.ts:918-932`); include-star closure (`:295-301`); reverse includes (`navigation.ts:2414-2430`); callable groups (`symbol-graph-detailed.ts:131-197`)                                                                                                                                                              | module, syntax, name (c-included-by)                                             | None after keys                       |
| Zig                                    | `@import` bindings (`name-lookup-policies/index.ts:111-133`); qualified type receivers (`edge-passes.ts:853-876`)                                                                                                                                                                                                                                                                                                                                                                           | module                                                                           | None                                  |
| CSS family, SQL, Terraform, JSON, YAML | Base graph only; detailed passes skip them (`symbol-graph-detailed.ts:453`)                                                                                                                                                                                                                                                                                                                                                                                                                 | module                                                                           | None                                  |

Out-of-index inputs: `receiver-calls.ts:1637-1666` (source slice, used only for candidates without `memberScope`),
`csharp-owner.ts:275`, `compilation-units.ts:115` and `:757`, `php-namespace-symbols.ts:590-610`, and
`edge-passes.ts:400`. Phase 0 routes the two source reads through the syntax cache, so they become `syntax` keys.
The others become `fs` keys plus the manifest fallback in 4.4.

## 3. Invalidation models

|                                                          | (a) Static closure                                                                                                                                       | (b) Recorded dependencies                                                     | (c) Hybrid (recommended)                                                                                |
| -------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| Rule                                                     | Rebuild Delta plus its reverse transitive closure over imports, re-exports, includes, unit peers, heritage, plus language-wide classes for global tables | Rebuild Delta plus every unit that recorded a key whose value changed         | (b) where keys are registered; language-wide keys where a table is not keyed yet; full rebuild triggers |
| Correctness argument                                     | Sound if the closure relation covers every read; it is a second model of resolution                                                                      | Sound if every read is recorded and units are deterministic (verified traces) | (b)'s argument; a coarse key is sound because it changes whenever a finer one would                     |
| Implicit reads through caches                            | Missed unless the model knows them                                                                                                                       | Recording memos store and replay entry dependencies                           | Same as (b), plus a registry audit                                                                      |
| Name-lookup fallbacks, not found then found after an add | Needs a language-wide class for every lookup a new file can satisfy                                                                                      | The lookup records a key whose value was `absent` or empty; an add changes it | Same as (b)                                                                                             |
| Ordering                                                 | Still needs Phase 0                                                                                                                                      | Still needs Phase 0                                                           | Still needs Phase 0                                                                                     |
| Memory                                                   | Small                                                                                                                                                    | Units plus a few MiB of keys (estimate)                                       | Same as (b)                                                                                             |
| Cold-build overhead                                      | None                                                                                                                                                     | Recording, about 2-5% CPU (estimate)                                          | Same; zero when no consumer can reuse                                                                   |
| Complexity                                               | Medium, but it drifts as resolution changes                                                                                                              | High at first, mechanical and auditable                                       | High, staged per language                                                                               |
| Invalidation for a one-file edit                         | Reverse transitive readers: large in dense Python and TS graphs (measure M3)                                                                             | Direct readers, including re-export walkers                                   | Direct readers; language-wide where unkeyed                                                             |

Negative dependencies get no special case in (b) and (c). An export, peer, or name-table lookup records its key even
when it finds nothing. A file absent from `byFile` is recorded as `absent`. An add or rename changes that value, and
the recorder rebuilds. Unresolved imports are re-resolved by the index build: the importer's module facts change, so
the importer is in Delta. Real edits also shift declaration ranges, and node ids embed start offsets
(`symbol-graph.ts:89-93`). So a module-level key changes for nearly every edit. The win comes from skipping files
that never read the edited one, not from early cutoff.

## 4. Recommended design

### 4.1 Units and assembly

- A `FileUnit` per file holds: path spelling, content signature, module hash; the base-graph section (import
  nodes and edges); an ordered op log (add node, set node property, edge, map set, set add, receiver candidate);
  phase B facts (Python receiver targets for its own candidates, Kotlin property facts, parse success);
  contributions to registered name tables; warnings; dependency key ids; and a `historySensitive` flag.
- Assembly builds base nodes from current modules, replays units in `index.byFile` order, then runs phase B,
  reconciliation, and implementation edges unchanged. The graph is a deterministic function of the ordered units,
  so equal units give a byte-identical graph, including node key order and #616 order.

### 4.2 Dependency keys

| Key                        | Value hashed                                                                                  | Recorded at                                                                | Changes when                                                                     |
| -------------------------- | --------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------- | -------------------------------------------------------------------------------- |
| `module:<file>`            | Canonical hash of the module view lookups read (star copy, C# global-using view), or `absent` | `RecordingModuleTable` (a `Map` subclass for `index.byFile`): `get`, `has` | Facts or ranges change; add, delete, rename                                      |
| `syntax:<file>`            | Content signature plus path spelling, or `absent` or `unparsable`                             | Parsed-cache entry points, `loadParsedFile`, preloads, disk parsers        | Content edit, add, delete, case-only rename                                      |
| `unit:<group>:<dir>`       | Peer list and identities                                                                      | `getCompilationUnitPeers`                                                  | Add, delete, move in the directory; package or namespace edits                   |
| `unitGroup:<group>`        | Completeness inputs                                                                           | Same                                                                       | Group membership or identity change                                              |
| `name:<table>:<key>`       | Hash of the table entry                                                                       | Registered table lookups (2.3)                                             | Entry hash differs; only names a Delta file contributes, old or new, are checked |
| `fileEdge:<from>:<raw>`    | Target path                                                                                   | `fileEdgeTargetsFor`, `csharpNamespaceImportDirectories`                   | Importer re-resolved                                                             |
| `csharpProject:<boundary>` | Global and project usings, namespace facts                                                    | `withCsharpGlobalUsings`, project peers                                    | Any C# fact or project file change in the boundary                               |
| `ruby-loadgraph`           | Hash of all require, load, autoload edges                                                     | Load components                                                            | Any Ruby require edit                                                            |
| `fs:<path>`                | Stat or listing hash                                                                          | Disk probes                                                                | Re-stat differs                                                                  |
| `global:<language>`        | Hash of every module of the language                                                          | Any `byFile` iteration or unregistered scan                                | Any change in the language                                                       |

- The recorder lives in `AsyncLocalStorage`, so concurrent lookups inside a unit cannot misattribute memo entries.
  Outside a unit, recording is one branch.
- `recordingMemo`: computing an entry records into a nested recorder that is stored with the entry; a hit replays
  it. It covers `exportCache` (including root entries), `scopeCache`, the Python receiver cache, C# owner chains,
  C++ resolution caches, Kotlin and Swift caches, and `sharedOwnerPeers`.
- Name tables are built with recording suspended, and each lookup records its name key. Without a registration, a
  whole-index iteration under a recorder records `global:<language>`.
- Registry audit: `scripts/graph-dependency-audit.mjs --check` type-checks `src/indexer`, `src/graphs`, and
  `src/util/resolution` with the TypeScript compiler API and lists collections keyed by or hung on a `ProjectIndex`,
  module-level and returned-closure state that a function mutates, `byFile`/`modules` scans through any alias,
  file-graph reads, and `node:fs` reads in any import style. It fails on sites missing from
  `scripts/graph-dependency-registry.json`, stale entries, and keys naming no language-wide family; 278 sites, about
  2 s.

### 4.3 Incremental build

1. Preconditions: no build options (12); previous state with equal base identity (implementation and native
   fingerprints, graph options, language extension map, config hash, discovery options, C# project usings).
2. Per file, compute the content signature (`cacheSig` or `gitSig`, not mtime) and the module hash. Reuse the old
   hash when the module object is identical.
3. Delta = added, deleted, renamed (spelling included), content or module changed.
4. Changed keys: `syntax` and `module` of Delta; name keys from Delta's old and new contributions; unit keys of
   Delta directories and groups; `fileEdge` of Delta importers; `csharpProject` of Delta C# and project files;
   failing `fs` re-stats; `global` of Delta languages.
5. Invalidated = Delta plus the recorders of changed keys. A history-sensitive unit, old or new, forces a full build.
   No size threshold applies: 6.6 measured the incremental build faster than a full one even when a hub edit
   invalidated 24% of Django's units.
6. Recompute invalidated units in index order with fresh recorders, run `assertQuerySourceForIndex` for every file
   as the cold loop does (`symbol-graph-detailed.ts:443`), assemble, and serve.
7. Report `{ mode, filesTotal, filesRebuilt, keysChanged by kind, fallbackReason, ms by step }` at debug level. MCP
   progress text: "Updating detailed symbol graph: N changed or dependent files".

### 4.4 Full-rebuild triggers

- No previous state, or the base identity differs.
- Delta contains `codegraph.config.json` or a project manifest: `package.json`, `tsconfig*.json`, `jsconfig.json`,
  `go.mod`, `Cargo.toml`, `composer.json`, `*.csproj`, `*.props`, `*.targets`, `pyproject.toml`, `setup.cfg`,
  `Gemfile`, `*.gemspec`, `Package.swift`, Gradle and Maven files. A `.gitignore` edit that only adds or removes
  files stays incremental (adds and deletes); a change of discovery options is a base-identity change.
- Delta or the invalidated set reaches a language not yet enabled, or a file kind with no model.
- A history-sensitive unit, or a recorder above its key cap (no size threshold; see 6.6).
- Inconsistency: a unit missing for an unchanged file; unit order disagrees with index order; an op names a node
  that is absent; a missing phase B fact; a stale-source error; any exception in the incremental path. Each falls
  back once and logs the reason.
- A shadow mismatch: serve the cold graph, disable incremental for the session, log the diff summary.

### 4.5 Storage, epochs, session, MCP, disk

- Memory first. On `invalidate()` the session moves the graph state to `previousDetailedState` instead of dropping
  it, and releases it after the next build.
- Disk (Phase 4): `detailed-symbol-graph-units.bin` beside the sidecar, in the same container (magic, header with
  version, implementation fingerprint, base identity, `projectSnapshotIdentity`, SHA-256 over all bytes, brotli
  columns). It is read only when the graph sidecar misses, and written after the graph is served. The sidecar
  format and checks stay as they are.
- Epochs: Phases 1 and 2 change no output, so they add no epoch. Each Phase 0 behavior fix adds an
  `epochs/core/<slug>.txt` entry and, following the history in `detailed-graph-snapshot.ts:24-51`, bumps
  `DETAILED_SYMBOL_GRAPH_SNAPSHOT_VERSION`. The units store keeps its own format version, and its fingerprint field
  invalidates it after any epoch.
- MCP: the watcher still rebuilds the base. The first `calls`, `rename_preview`, or `refresh_index` with symbols
  runs the incremental path. Phase 4 may precompute it in the background when the invalidated set is small.
- A process that served the graph from the sidecar has no units before Phase 4. Its first post-edit build is full
  and records; later builds are incremental.
- Recording runs only where reuse is possible: long-lived sessions, and from Phase 4 disk-cache sessions that persist
  units. `cache: "off"` builds and option-filtered builds (CLI `graph`, impact context and report) keep recording off.

### 4.6 Relation to item 7

Item 15 should build on item 7 but not depend on it for correctness. Item 7 cuts the cost of what 15 still pays: the
full fallback, recomputing invalidated units (parse, scope), and the global tables that parse a whole language
(PHP namespace index, Swift operator scan). It also builds the generation handoff keyed by file identity that 15
reuses. One hazard is shared by both items. A scope index depends on module imports and, for C#, the project's
global usings (`navigation-local.ts:137-162`), so reuse must be keyed by content signature, module hash, and the C#
global-using view, never by content alone. Both items should use one identity function.

## 5. Verification plan

### 5a. Shadow compare

- `CODEGRAPH_DEBUG_DETAILED_GRAPH_SHADOW_COMPARE=1`, for tests and opt-in diagnosis only, never on by default.
- Warm shadow (a session with the flag, `npm run check`, the harness default): the full graph and the incremental
  graph are built on the same index, one after the other, so the incremental build sees per-index caches the full
  build filled.
- Cold oracle (`detailed-graph-shadow-matrix.mjs --oracle cold`, weekly): the full graph is built on one fresh
  recording index loaded from the disk cache and the incremental graph on a second one, so the incremental build
  starts with empty export, scope, and per-index caches. Index-build staleness is outside both; the warm-equals-cold
  index tests cover it.
- Compared: every node with its map key and key order, every edge, the alias table, and the flags (SHA-256), plus the
  sidecar body digest; a mismatch reports the first differing record. A compare that throws reports
  `incremental-error`, and the session still serves the full graph.
- Unit shadow: every reused unit's writes are compared with the full build's unit of its file, and every rebuilt
  unit's recorded keys with the full build's.
- Not implemented: recomputing each recorded key's value against the propagation (trace check). The matrix and the
  key tests cover the value functions instead.

### 5b. Mutation matrix

| Operation                                                                                                                                                                                            | Expected path            | Assertion besides byte equality        |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------ | -------------------------------------- |
| Comment at end of file; body edit; edit then revert                                                                                                                                                  | Incremental              | Rebuilt = file plus its syntax readers |
| Insert lines at top (range shift)                                                                                                                                                                    | Incremental              | Rebuilt includes module readers        |
| Rename a declaration (and same-file uses; or leaving other files dangling)                                                                                                                           | Incremental              | Readers rebuilt                        |
| Add, delete, move file (same and other directory, case-only, symlinked path)                                                                                                                         | Incremental              | Unit and peer keys changed             |
| Change an import; add, remove, retarget a re-export or `export *`                                                                                                                                    | Incremental              | Walkers rebuilt                        |
| Add or remove a base class, interface, mixin, trait, extension, partial part                                                                                                                         | Incremental              | Phase B output changes                 |
| Add a file that supplies a missing name, per lookup class (import target, package peer, Ruby constant, PHP class, Swift module type, C# namespace type, JVM package class, C header), then delete it | Incremental              | Not-found recorders rebuilt            |
| Two-file edit; edit during a build                                                                                                                                                                   | Incremental, stale error | Stale error propagates                 |
| Config, graph options, language extensions, project manifests (incl. tsconfig paths, Composer autoload, csproj global usings)                                                                        | Full                     | Reason reported                        |
| `.gitignore` ignore or unignore; mtime-only touch                                                                                                                                                    | Incremental              | Zero rebuilt for the touch             |

- Projects: every `tests/samples` language project and every `tests/edge-corpus` scenario.
- Real corpora, pinned commits: Django and Flask (Python), Hono and Zod (TS), Humanizer and Spectre.Console (C#),
  gson (Java), Okio (Kotlin), gin (Go), ripgrep (Rust), Sinatra and RuboCop (Ruby), Slim and Guzzle (PHP), vapor
  and Kingfisher (Swift), cJSON (C), zls (Zig). A C++ corpus is still to be pinned.
- Targets per corpus: the top hubs by importer count, the median-importer file (as `profile-operation.mjs prepare`
  picks it), a leaf, a base class with subclasses in other files, and a star-export or barrel target.

### 5c. Randomized operation sequences

A seeded generator in the harness draws operations from 5b and targets from the index (declarations, imports,
files). It edits through per-language templates, inserts A to B to A restores, and checks every step at the unit and
graph level. A failure prints the seed, step, and operation list; `--replay` and `--shrink` reduce it. `npm run check`
runs no seeded sequence (5f). The weekly workflow runs one seed x 12 steps per pinned corpus and oracle, the ISO week
number, so the seeds rotate; a local run before enabling a language takes seeds 1-3 (6.5).

### 5d. Modes

| Mode                                                                                       | Covers                               |
| ------------------------------------------------------------------------------------------ | ------------------------------------ |
| Library memory session, disk session (MCP default)                                         | Both cache kinds under the session   |
| MCP watcher: edit, watcher base rebuild, then `calls`; `refresh_index` with symbols warmup | Serving seam and protocol seam       |
| Persisted units in a new process (Phase 4)                                                 | Store round trip and identity checks |
| Native workers on and off; threads 1 and default                                           | Index-build scheduling               |
| Windows case-insensitive paths, case-only renames, symlinked root (#619)                   | Path identity versus spelling        |
| Concurrent `goto`/`refs` during the incremental build                                      | Shared caches under concurrency      |
| `manual` freshness with explicit `invalidate()`                                            | State handoff without scans          |

### 5e. Cost gates

Measurements use paired, interleaved base and head medians, with at least five alternating rounds, as AGENTS.md
requires.

| Metric                                                                                            | Corpora                 | Budget                                                                                              |
| ------------------------------------------------------------------------------------------------- | ----------------------- | --------------------------------------------------------------------------------------------------- |
| Cold detailed build CPU, recording on                                                             | Django, Hono, Humanizer | At most +5%                                                                                         |
| Cold detailed build CPU, recording off (CLI)                                                      | Same                    | Within noise                                                                                        |
| Peak RSS, cold build                                                                              | Same                    | At most +10%                                                                                        |
| Retained state                                                                                    | Django session          | At most 1x the materialized graph heap (64 MiB measured)                                            |
| Units store (Phase 4)                                                                             | Django                  | At most 2x sidecar size; write at most 10% of a cold build                                          |
| First detailed call after the plan's one-file edit (comment toggle at end of file, the best case) | Django, Hono, Humanizer | Incremental, `filesRebuilt` reported, wall at most 30% of a cold build (target; set after M1 to M3) |
| Same after a range-shifting edit (lines inserted at the top of the same file)                     | Same                    | Incremental; `filesRebuilt` reported; budget set after M3                                           |
| No change                                                                                         | All                     | Sidecar hit, 0 rebuilt                                                                              |

### 5f. CI

- `npm run check` runs `tests/detailed-graph-shadow-projects.test.ts` (one shift edit on the most imported file of
  each `tests/samples` project and `tests/edge-corpus` scenario, 77 in about 13 s; any fallback fails),
  `tests/detailed-graph-shadow-keys.test.ts` (one fixture per key kind, doubt reason, and compare behavior), and the
  registry audit (`graph-deps:check`). `graph:snapshot:check` and `answers:snapshot:check` stay cold.
- A GitHub workflow runs the corpus mutation matrix and one seed weekly (Sunday) and on `workflow_dispatch`, one job
  per corpus, alternating the warm shadow (even ISO weeks) and the cold oracle (odd weeks), and uploads timings and
  rebuilt counts. It skips the run when `main` has no commit touching `src/`, `packages/`, the harness, or the workflow
  since its last successful run. There are no per-PR or nightly corpus runs.
- Before a phase enables reuse for a language, that language's corpus matrix runs locally, one heavy process at a
  time.
- PRs that touch graph or indexer code run the paired gate with a new `graph-onefile` operation in
  `scripts/benchmarks/paired-benchmark.mjs`.

## 6. Phased rollout

| Phase | Separate reviewed PR                                                                                                                                                                                      | Default      | Gain                                                                               | Measure first          |
| ----- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------ | ---------------------------------------------------------------------------------- | ---------------------- |
| 0a    | Debug phase timers, export-cut counter (M5)                                                                                                                                                               | n/a          | None                                                                               | M1-M5                  |
| 0b    | Units plus assembly, byte-identical; differential against the base build on every corpus                                                                                                                  | On           | None (at most +2% CPU)                                                             | Paired `graph`         |
| 0c    | Hazards 1, 2, 11 fixed, hazard 10 confirmed order-independent, hazard 8 audited; epoch; snapshot diff classified                                                                                          | On           | None                                                                               | `graph:snapshot` diff  |
| 1     | Recorder, keys, recording memos (hazard 9), history flag (hazards 7, 8), Python receiver targets inside units (hazard 10), registry audit, shadow compare, matrix, seeds; incremental runs only in shadow | Off          | None                                                                               | Cold gate              |
| 2     | Memory-session incremental for TS, TSX, JS, SFC, Python                                                                                                                                                   | On for those | Django leaf edit about 19 s to 1.2-1.5 s; Hono 1.3 s to 0.2-0.3 s (estimates, 6.1) | M2 after               |
| 3.x   | One PR per language: Go, Rust, Zig, C and C++, JVM, C#, Swift, PHP, Ruby, after keying its tables and a clean matrix                                                                                      | Per language | Humanizer 5.5-10.7 s to 0.4-1.3 s (estimate, 6.1)                                  | Per corpus             |
| 4     | Persisted units store; optional background precompute                                                                                                                                                     | On           | New process after an edit skips the full rebuild                                   | Store size, write time |

### 6.1 Phase 0a measurements

Django `a1f2b45c`, Hono `f6fbaf02`, Humanizer `4574b938`; `--threads 2 --native-threads 1`, one process at a time,
Windows x64, Node 22. Commands (Django shown):

```bash
P="--root /work/django --plan /work/perf/django.plan.json --cache-dir /work/perf/cache/django --threads 2 --native-threads 1"
# Once per corpus: warm the disk cache; the plan names the touch file (median importer count) and the shift file
# (median size among files with importers)
node scripts/benchmarks/profile-operation.mjs --checkout . $P --op prepare --out /work/perf/django-prepare
# M1, M4, M5: one cold detailed build with stage and pass timers, the heap of a copy of the graph, and cut walks
node scripts/benchmarks/profile-operation.mjs --checkout . $P --op graph-detailed --out /work/perf/django-m1 \
  --profile cpu --detailed-timings --export-cuts --graph-heap
# M2: the first detailed call after an edit: end-of-file comment toggle, then two lines inserted at the top
for edit in comment shift; do
  node scripts/benchmarks/profile-operation.mjs --checkout . $P --op refresh --edit $edit --out /work/perf/django-m2-$edit \
    --profile cpu --profile-phase after-edit:rename_preview --detailed-timings
  git -C /work/django checkout -- .
done
# M3: invalidation-size proxies for 50 evenly spaced files, priced with M1's per-file times; --files adds the plan's
# touch and shift files
node scripts/benchmarks/invalidation-estimate.mjs --checkout . --root /work/django --cache-dir /work/perf/cache/django \
  --out /work/perf/django-m3.json --samples 50 --file-costs /work/perf/django-m1.json \
  --files django/tasks/backends/dummy.py,django/core/files/utils.py
```

Cold detailed build (M1, M5): CPU and wall seconds of one build with CPU profiling, stage timings, and cut counting on.

| Corpus    | Files | Nodes / edges     | Build CPU (wall) | Per-file loop CPU | Global phase CPU (share) | Base graph CPU | Cut walks |
| --------- | ----: | ----------------- | ---------------- | ----------------: | ------------------------ | -------------: | --------: |
| Django    | 3,487 | 150,631 / 243,744 | 22.1 (16.8)      |              19.0 | 2.45 (11.1%)             |           0.59 |         0 |
| Hono      |   515 | 20,708 / 6,172    | 2.20 (1.34)      |              2.14 | 0.03 (1.4%)              |           0.03 |         0 |
| Humanizer | 2,525 | 28,722 / 13,436   | 7.42 (5.36)      |              7.34 | 0.02 (0.2%)              |           0.05 |         0 |

- Django's global phase is Python instance receiver targets (1.73 s), receiver edges (0.42 s), implementation edges
  (0.28 s), and member identities (0.02 s). Its build has 60,575 receiver candidates, 26,633 after the callable-name
  filter, 24,090 of them Python instance receivers.
- Per-file passes, wall seconds summed over files:

| Corpus    | Parse | Scope | Aliases | Declarations | Before module | Function bodies | Ownership | Inheritance | Per-file p50 / p90 / max (ms) |
| --------- | ----: | ----: | ------: | -----------: | ------------: | --------------: | --------: | ----------: | ----------------------------- |
| Django    |  4.11 |  1.64 |    0.12 |         0.34 |          0.70 |            7.13 |      0.17 |        0.25 | 0.7 / 7.3 / 932               |
| Hono      |  0.60 |  0.26 |    0.01 |         0.05 |          0.00 |            0.31 |      0.00 |        0.01 | 1.1 / 5.5 / 57                |
| Humanizer |  1.44 |  0.67 |    0.28 |         0.06 |          0.00 |            2.71 |      0.05 |        0.02 | 0.0 / 3.6 / 280               |

First detailed-graph tool call after an edit (M2), CPU (wall) seconds. "Comment" toggles a line at the end of the
touch file; "shift" inserts two lines at the top of the shift file, so its declarations move. A snapshot load that
misses took at most 3 ms.

| Corpus    | Edit and file                             | Watcher index rebuild | First detailed call | Graph build in it | Snapshot write (encode + write) |
| --------- | ----------------------------------------- | --------------------- | ------------------- | ----------------- | ------------------------------- |
| Django    | comment, `django/tasks/backends/dummy.py` | 2.6 (2.0)             | 23.7 (19.1)         | 22.3 (18.4)       | 0.27 + 0.13 s, 2.2 MB           |
| Django    | shift, `django/core/files/utils.py`       | 4.6 (3.3)             | 23.8 (19.7)         | 22.4 (19.0)       | 0.34 + 0.11 s, 2.2 MB           |
| Hono      | comment                                   | 0.5 (1.0)             | 1.6 (1.3)           | 1.4 (1.1)         | 0.03 + 0.09 s, 0.19 MB          |
| Hono      | shift                                     | 1.1 (1.2)             | 3.0 (2.4)           | 2.9 (2.2)         | 0.05 + 0.07 s, 0.19 MB          |
| Humanizer | comment                                   | 4.2 (3.2)             | 8.4 (10.7)          | 8.2 (9.8)         | 0.05 + 0.81 s, 0.38 MB          |
| Humanizer | shift                                     | 3.2 (4.5)             | 6.95 (5.46)         | 6.27 (4.96)       | 0.04 + 0.11 s, 0.38 MB          |

These are single runs on a machine that other workloads shared, so both wall and CPU vary with load: the Hono shift
and the Humanizer comment runs met more of it than their counterparts.

Invalidation proxies (M3) for 50 evenly spaced files, priced with M1's per-file wall times:

| Corpus    | Direct readers p50 / p90 / max (p90 share of files) | Transitive p50 / p90 / max (p90 share) | Direct cost p90 (share of per-file time) | Transitive cost p90 (share) |
| --------- | --------------------------------------------------- | -------------------------------------- | ---------------------------------------- | --------------------------- |
| Django    | 1 / 665 / 2,011 (19.1%)                             | 1 / 2,083 / 2,083 (59.7%)              | 5.27 s (36%)                             | 13.1 s (90%)                |
| Hono      | 2 / 17 / 81 (3.3%)                                  | 2 / 198 / 250 (38.4%)                  | 0.10 s (7.9%)                            | 0.64 s (49.8%)              |
| Humanizer | 11 / 72 / 80 (2.9%)                                 | 11 / 86 / 96 (3.4%)                    | 0.70 s (13.2%)                           | 0.84 s (15.8%)              |

The edited files themselves:

| Corpus    | File (importers)                                                  | Direct readers (cost) | Transitive readers (cost) |
| --------- | ----------------------------------------------------------------- | --------------------- | ------------------------- |
| Django    | `django/tasks/backends/dummy.py` (2)                              | 3 (12 ms)             | 3 (12 ms)                 |
| Django    | `django/core/files/utils.py` (5)                                  | 1,495 (11.2 s)        | 2,089 (13.1 s)            |
| Hono      | `src/adapter/service-worker/handler.ts` (2)                       | 3 (4 ms)              | 3 (4 ms)                  |
| Hono      | `adapters/cloudflare-workers/src/utils.ts` (2)                    | 3 (4 ms)              | 8 (11 ms)                 |
| Humanizer | `src/Humanizer/Localisation/Formatters/ProfiledFormatter.cs` (32) | 39 (88 ms)            | 39 (88 ms)                |
| Humanizer | `src/Humanizer/DateToOrdinalWordsExtensions.cs` (32)              | 80 (272 ms)           | 96 (416 ms)               |

- The direct proxy follows re-exports by file, and a Python `from x import y` is a re-export of `y`, so on Django it
  counts readers that never look up a name of the edited file. It is an upper bound there; Phase 1's recorder reports
  the real sets.
- Graph heap (M4): a structured clone of the nodes and edges adds 157 MiB on Django, 10.6 MiB on Hono, and 22.8 MiB on
  Humanizer, an upper bound because the clone copies strings the graph shares. Dropping the graph frees less than
  0.1 MiB on all three, also outside the profiling script: something the index keeps reaches it, so the graph lives as
  long as its index. Phase 1 names that retainer before it sets the retained-state budget.

### 6.2 Decision rules

- Direct readers at p90 stay below 30% of files (Django 19.1%, Hono 3.3%, Humanizer 2.9%), so finer (export-level)
  keys stay a later option. Weighted by cost, Django's p90 set is 36% of per-file time: hub readers are heavy files.
  The Django shift file alone reaches 43% by the proxy, an upper bound for Python (6.1); Phase 1's shadow counts
  decide whether export-level keys move earlier.
- The global phase stays below 25% of the build (Django 11.1%, Hono 1.4%, Humanizer 0.2%), so phase B stays global.
  Hazard 10's fix (Python receiver targets inside units) also removes 71% of Django's global phase.
- No cold build cut a walk on any corpus, so cuts are not common: the full-rebuild fallback stands and `resolveExport`
  keeps its answers.
- Gain floor (estimate from the measured parts): a reuse build still pays the global phase without Python receivers,
  the snapshot write, assembly, and change detection, plus the invalidated units. Assembly and change detection are
  not measured yet; the estimate below adds 0.2-0.5 s on Django and 0.05-0.2 s on the others. The watcher's index
  rebuild and freshness check before the call (2.0-3.3 s and 0.7-0.9 s on Django) are outside item 15.

| Corpus    | First call today, CPU (wall) | Global phase without Python receivers + snapshot write | Units: comment edit | Units: shift edit                 | Estimated first call (wall)             |
| --------- | ---------------------------- | ------------------------------------------------------ | ------------------- | --------------------------------- | --------------------------------------- |
| Django    | 23.7-23.8 (19.1-19.7)        | 0.55 + 0.40-0.45 s                                     | 3 files, 12 ms      | 1,495 files, 11.2 s (upper bound) | 1.2-1.5 s comment; at most 12.7 s shift |
| Hono      | 1.6-3.0 (1.3-2.4)            | 0.02 + 0.12 s                                          | 3 files, 4 ms       | 3 files, 4 ms                     | 0.2-0.3 s                               |
| Humanizer | 7.0-8.4 (5.5-10.7)           | 0.02 + 0.15-0.86 s                                     | 39 files, 88 ms     | 80 files, 272 ms                  | 0.4-1.3 s                               |

No rule asks for a plan change.

### 6.3 Phase 0b: units and assembly

- `symbol-graph-detailed/file-units.ts`: `FileUnitWriter` collects one file's writes (new nodes, node properties,
  edges, receiver candidates, side tables, proven callable names, the Python resolver, skips, failures) into a
  `FileUnit`. Its reads answer from the graph the earlier units built plus the unit's own writes.
  `DetailedGraphAssembly.replay` applies a unit collection by collection; each collection keeps its write order.
- `symbol-graph-detailed.ts`: `buildFileUnit` runs one file's passes and returns its unit, which the loop replays
  before the next file starts, in `index.byFile` order. The global phase then runs unchanged. A failing file keeps the
  writes made before the failure and its warning, as before.
- `symbol-graph.ts`: `assembleBaseGraph` builds each file's import section and replays the sections in file order,
  after every local's node and before any unit.
- Not yet in a unit (Phase 1): content signature, module hash, name-table contributions, dependency keys, and the
  history flag. Hazard 10 is unchanged: the unit carries the Python resolver closure. Warnings and skips (hazard 11)
  now replay from the unit.
- Reads of another unit's writes kept their answers and were recorded per unit (`FileUnitHazard`, counted under the
  debug flags): `callable-flag` (hazard 1) and `callable-name-set` (hazard 2). Phase 0c removes both reads and the
  counter (6.4). Index-level memos (hazards 7 to 9) are not recorded.

Differential against the base build (main `4efc59a3`, `--threads 2 --native-threads 1`): nodes and edges in order with
each object's key order, the alias table, the sidecar payload bytes and header (implementation fingerprint and snapshot
identity masked), `calls` both ways for 50 functions per corpus, and 30 Django rename previews. Every project under
`tests/samples` and `tests/edge-corpus` (77) is identical too.

| Corpus          |   Nodes |   Edges | Sidecar bytes | Graph, sidecar, `calls` | Units with `callable-name-set` |
| --------------- | ------: | ------: | ------------: | ----------------------- | -----------------------------: |
| Django          | 150,631 | 243,744 |     2,204,266 | identical (+ renames)   |                              0 |
| Hono            |  20,708 |   6,172 |       186,109 | identical               |                              0 |
| Humanizer       |  28,722 |  13,436 |       381,844 | identical               |                              0 |
| Spectre.Console |  13,636 |   4,643 |       174,184 | identical               |                              0 |
| Sinatra         |   2,379 |   3,821 |        41,011 | identical               |                             69 |
| RuboCop         |  22,163 |  25,342 |       397,147 | identical               |                            912 |
| gson            |  15,427 |  11,082 |       261,340 | identical               |                              0 |
| Okio            |  14,649 |   5,637 |       173,191 | identical               |                              0 |
| ripgrep         |   9,299 |   8,031 |       190,954 | identical               |                              0 |
| Slim            |   1,936 |   3,265 |        37,725 | identical               |                              0 |
| Vapor           |   9,408 |   3,136 |       107,760 | identical               |                              0 |

- No corpus records `callable-flag` or cuts an export walk. Sinatra and RuboCop prove no callable name, so their
  `callable-name-set` reads are all answered by indexed names alone. In a project that mixes Ruby with JavaScript the
  read's answer depends on file order, yet no output difference was found: Ruby receiver calls reach only
  function-kind members, whose names the initial table already holds. A Ruby and JavaScript fixture in both file
  orders pins this in `tests/detailed-graph-units.test.ts`.
- Cold detailed build, paired and interleaved medians of 5 rounds (CPU profile on, RSS sampled in the build window):

| Corpus    | Process CPU, main / head (ms) | Main-thread CPU (ms) | Wall (ms)       | Window peak RSS (MiB) |
| --------- | ----------------------------- | -------------------- | --------------- | --------------------- |
| Django    | 18,187 / 17,969 (-1.2%)       | 12,971 / 12,915      | 13,392 / 13,324 | 1,259.5 / 1,251.5     |
| Hono      | 2,202 / 2,109 (-4.2%)         | 1,234 / 1,242        | 1,299 / 1,307   | 270.9 / 272.2         |
| Humanizer | 7,734 / 7,782 (+0.6%)         | 5,206 / 5,158        | 5,346 / 5,293   | 430.8 / 431.0         |

### 6.4 Phase 0c: order-independent units

A file unit now reads only the base graph, the index, and its own writes (`FileUnitWriter` in
`symbol-graph-detailed/file-units.ts`), so the units can be built in any order and still replay to one graph. Each read
of another unit's writes was removed rather than recorded:

- Hazard 1 (`callable-flag`): `definitionIsProvenCallable` answers only for a definition of the unit's own file, from
  that unit's own proof (`file-units.ts:367-374`), so `isCallTarget` (`edge-passes.ts:958-966`) counts another file's
  binding only when it is a function. A `typeof import()` member call to another file's function-valued constant gets
  no `calls` edge (the approved conservative loss, listed in `docs/language-parity.md`); `goToDefinition` and
  `findReferences` still resolve it. The proof of the assignment form needs the file's scope and name lookup, so a
  pre-pass over every file would not be a cheap per-file fact.
- Hazard 2 (`callable-name-set`): `mayNameCallable` reads indexed function names and the unit's own proofs
  (`file-units.ts:446-452`). Other units' proofs still feed the global callable filter (`symbol-graph-detailed.ts:568`).
- Two more reads, found by auditing the writer: `hasNode` and the node lookup answer from base graph nodes and the
  unit's own new nodes (`file-units.ts:341-343,471-473`, through `hasBaseNode` and `baseNode` at `:223-231`), so every
  unit adds the nodes the base graph lacks and replay keeps the first in file order. `hasSharedOwnerAccessibleMembers`
  reads the unit's own writes (`:400-403`); only the owner's file writes them. Replay copies new nodes and member sets
  (`:237-244,263`), so replaying a unit never changes it.
- Hazard 10: the Python resolver reads what its own unit captured, the build's parse memo, the Python receiver cache,
  and index memos, none of which another unit writes, and phase B calls it in candidate order after every unit has
  replayed. The order check confirms it on Django's 24,090 Python instance receivers. Reusing a unit (Phase 2) still
  needs the receiver targets computed inside the unit, because the closure holds its build's per-file context.
- Hazard 11: done in 0b. The tests now also check one failure warning per build in every unit order.
- The debug `unitHazards` counter is removed, since no read remains for it to count. On main, RuboCop recorded 912 and
  Sinatra 69 `callable-name-set` reads; no corpus recorded `callable-flag`.
- The epoch entry `detailed-graph-order-independent-units` invalidates saved graphs through the implementation
  fingerprint; the sidecar format is unchanged, so its version stays 29.

Hazard 8 audit of the caches a unit reads. "Order" means within one build; "history" means across queries that share
one index, such as `goto` before the first detailed-graph call of a session.

| Cache                                                                           | Key                                                                             | Can its answer depend on which files ran first?                                                                                                                                                                                                                                                                                                                            | Phase 1                                                                   |
| ------------------------------------------------------------------------------- | ------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------- |
| `index.exportCache` (`navigation-resolve.ts:405-520`)                           | module, options, name; `root\|` entries                                         | An uncut interior entry is a pure function of its key. A walk that cuts a star-export cycle caches only a root entry, and its answer depends on what earlier lookups cached (hazard 7): order and history. No build cut a walk, in any order, on the samples or the corpora.                                                                                               | History flag: a unit that cuts forces a full build                        |
| C# owner chains (`navigation-goto.ts:4537-4777`)                                | file and container span                                                         | Chains are pure functions of their owner. A peek reads whether chains of its own file's containers exist, and inside a build only that file's unit creates them, so not on order. An earlier `goto` or `refs` can create a chain the warm loop skips (a container with no member-declaring local), and the peek then answers instead of deferring: history.                | Warm every container a peek can reach, or record the peek's presence read |
| Python receiver cache (`navigation-goto.ts:6110-6117`, `python-owner.ts:37-48`) | class identity; class identity, member, two flags                               | No: every input is in the key, the loader is the build's one parse memo, and the cache lives for one build.                                                                                                                                                                                                                                                                | Recording memo (hazard 9)                                                 |
| `sharedOwnerPeers` (`edge-passes.ts:588-604`)                                   | owner file and container span                                                   | No: only the owner file's unit reads or writes its keys, for one build.                                                                                                                                                                                                                                                                                                    | None                                                                      |
| Base graph `exportResolutions` (`symbol-graph.ts:155-196`)                      | target, name, PHP role, fallback mode, JVM owner, static wildcard, same package | The key omits binding fields the lookup reads: `cNamespace` (C and C++ include copies) and `jvmPackageLanguageId` and `jvmPackageIncomplete` (JVM package wildcard copies). An importer whose binding differs only there gets the first importer's answer. A full build assembles base sections in file order, so its answers are fixed and unit order never reaches them. | Key by those fields before base sections are reused                       |
| Build parse memo (`ownershipParsedContexts`)                                    | file                                                                            | Which parse object a unit gets can depend on order; its content cannot.                                                                                                                                                                                                                                                                                                    | None                                                                      |

Order check: `buildSymbolGraphDetailedWithUnitOrder` in `symbol-graph-detailed.ts` (test only; the package does not
export it) builds the units in reverse, in three seeded shuffles, and each against the base graph alone, then replays
them in file order. Each build loads a fresh index. Graph bytes (nodes and edges in order with key order, the alias
table, flags) and the debug build counts equal the file-order build in all six orders on every project:

| Project                                       | Files | Nodes / edges     | Receiver candidates (callable) | Units with a cut walk |
| --------------------------------------------- | ----: | ----------------- | ------------------------------ | --------------------: |
| 77 sample and edge-corpus projects            |       | identical         | identical                      |                     0 |
| Django                                        | 3,487 | 150,631 / 243,744 | 60,575 (26,633)                |                     0 |
| Hono                                          |   515 | 20,708 / 6,172    | 348 (308)                      |                     0 |
| Humanizer                                     | 2,525 | 28,722 / 13,436   | 540 (531)                      |                     0 |
| Sinatra                                       |   167 | 2,379 / 3,821     | 54 (54)                        |                     0 |
| RuboCop                                       | 2,248 | 22,163 / 25,342   | 156 (156)                      |                     0 |
| gson                                          |   293 | 15,427 / 11,082   | 2,265 (2,255)                  |                     0 |
| ripgrep                                       |   139 | 9,299 / 8,031     | 1,595 (1,422)                  |                     0 |
| Ruby and JavaScript fixture, both file orders |     2 | 12 / 11           | 5 (5)                          |                     0 |

- Differential against main `d1d611a5`: the file-order graph is byte-identical on all 77 projects and all corpora, so no
  edge changed, and `graph:snapshot:check` and `answers:snapshot:check` pass unchanged. Only units changed: in the
  fixture whose JavaScript file sorts first, the Ruby unit keeps 5 receiver candidates instead of 6, and the sixth never
  produced an edge.
- `tests/detailed-graph-units.test.ts` pins the callable-flag, callable-name-set, and node reads, each with a small
  fixture whose order check fails when that read is put back. A shared-owner member set has only one writer, so no
  fixture can tell its two reads apart.
- Cold detailed build, paired and interleaved medians of 5 rounds (CPU profile on, RSS sampled in the build window):

| Corpus    | Process CPU, main / head (ms) | Main-thread CPU (ms) | Wall (ms)       | Window peak RSS (MiB) |
| --------- | ----------------------------- | -------------------- | --------------- | --------------------- |
| Django    | 17,968 / 17,985 (+0.1%)       | 12,747 / 12,842      | 13,109 / 13,178 | 1,251.0 / 1,251.2     |
| Hono      | 2,062 / 2,031 (-1.5%)         | 1,245 / 1,239        | 1,299 / 1,303   | 268.6 / 272.5         |
| Humanizer | 7,672 / 7,766 (+1.2%)         | 5,075 / 5,078        | 5,217 / 5,224   | 430.3 / 432.6         |

### 6.5 Phase 1: recorder and shadow compare

- `src/indexer/dependency-recorder.ts`: an `AsyncLocalStorage` recorder per unit; a recording index's `byFile` is a
  `RecordingModuleMap` (a lookup records `module`, a miss included; a scan records `module-scan`). Keys are values:
  `fileGenerationIdentity` (`syntax`, and a new `graph` level that adds re-export targets to `module`), name keys
  (`callable-exact`, `callable-free`), `file-edge`, disk probes, and one language-wide key per unit for the languages
  whose tables are not keyed yet (C#, JVM, Go, Rust, C and C++, Ruby, PHP, Swift, Zig).
- Memos keep each entry's recorder and link it on a hit: `exportCache`, `resolveModuleExports`, the Python receiver
  cache (hazard 9). Doubts force a full build: a cut `export *` walk (hazard 7) and a C# owner-chain peek at a chain the
  unit never asked for (hazard 8). Python instance receivers resolve inside their unit (hazard 10).
- `CODEGRAPH_DEBUG_DETAILED_GRAPH_SHADOW_COMPARE=1` (debug only): a session serves the full graph and compares an
  incremental build (base identity, changed keys, reused units, phase B) node by node, edge by edge, alias by alias,
  by sidecar payload digest, and unit by unit. `npm run graph-deps:check` audits 174 sites against
  `scripts/graph-dependency-registry.json`.
- Measured (memory session, `--threads 2 --native-threads 1`, comment, two-line shift, restore per file; 0 mismatches,
  0 unit or key-set mismatches): Hono `handler.ts` 508/515 units reused, `src/utils/url.ts` 494/515; Django
  `dummy.py` 3,484/3,487, `django/core/files/utils.py` 3,477/3,487 (the 6.1 proxy counted 1,495 direct readers). The
  incremental build took 42-96 ms on Hono and about 1.0 s on Django.
- Default output: on Django, Hono, Humanizer, Sinatra, and gson the cold detailed graph (nodes and edges in order with
  key order, alias table, flags) and the sidecar payload are identical to main `9f7afe2c`, with recording off and with
  the shadow flag set, after the fill fix below.
- Harness: `scripts/benchmarks/detailed-graph-shadow-matrix.mjs` runs the 5b matrix per target (hub, median importer,
  leaf, base class, barrel: comment, shift, rename-decl, import-change, export-add, export-remove, delete, rename-file,
  each undone) plus star-export, base-remove, add-file, touch, gitignore, two-file, config, and a C# global using, and
  5c seeded sequences (`--seeds 1,2,3 --steps 12`), in a scratch clone, with the warm shadow or the cold oracle
  (`--oracle cold`, 5a). It fails on a graph, unit, or key-set mismatch or an `incremental-error`, and reports reuse
  and fallbacks per edit kind. Pins: `scripts/benchmarks/detailed-graph-corpus.json`. The cold oracle passed the
  matrix and seed 1 on Hono (94 steps) and Sinatra (67), with only the two manifest fallbacks each.

  Local full run before a phase enables a language: matrix and seeds 1-3 on the five pinned corpora, about 95 minutes
  here (Django 52, Humanizer 24, gson 14, Hono 4, Sinatra 2).

  ```bash
  for corpus in django humanizer gson hono sinatra; do
    node --max-old-space-size=8192 scripts/benchmarks/detailed-graph-shadow-matrix.mjs --checkout . --corpus "$corpus" \
      --corpus-dir /work/corpora --out "/work/shadow/$corpus.json" --matrix --seeds 1,2,3 --steps 12
  done
  ```

- Found by the key-set check (Sinatra, gson, Humanizer; the graphs matched): tables filled lazily inside a unit charged
  their reads to whichever unit asked first, so a rebuilt unit recorded fewer keys than the full build's. The fills now
  run with recording suspended and every read records the covering key (reference-query tables, the JVM package index,
  C# namespace and shadowed-import tables, compilation units, C include edges); C# owner chains became a recording memo;
  parse-cache bookkeeping peeks at modules. A cold build and a second build on one index now record identical keys on
  all 77 projects and the five corpora, and in reverse unit order.
- `npm run check` runs `tests/detailed-graph-shadow-projects.test.ts`: one shift edit on each project's most imported
  file, 77 projects in 12.5 s of test time (17 s with transform and import, one worker); every project must build
  incrementally, so a fallback fails.
- Mutants (`tests/detailed-graph-shadow-keys.test.ts`, run against broken `dist` copies through
  `CODEGRAPH_SHADOW_TEST_DIST`): each of these fails at least one fixture: dropping name keys, negative lookups, global
  table keys, the free-name key, the family key a unit records when it starts, the `file-edge` key, the C# owner-chain
  peek flag, the history flag, the identity module view, the graph level's re-export targets, memo replay, the export
  cache link, or suspended fills; ignoring node map keys in the compare, an unwrapped compare, and a constant family
  digest for parser-degraded modules. Three survive: the base-node read and the `loadParsedFile` syntax read, which the
  unit's `module` keys of the same files cover (also redundant on 25 projects under a cold oracle in review), and the
  Python member-memo link, which a fixture where a second unit reaches a base class only through the cached lookup did
  not expose.
- Matrix and seeds 1-3 (memory session, `--threads 2 --native-threads 1`; reuse is the share of units reused per step,
  incremental time the median of the shadow's incremental build):

  | Corpus    | Units | Steps | Mismatches (graph / unit / key set) | Reuse per edit kind                                        | Fallbacks                   | Incremental build              |
  | --------- | ----: | ----: | ----------------------------------- | ---------------------------------------------------------- | --------------------------- | ------------------------------ |
  | Django    | 3,487 |   132 | 0 / 0 / 0                           | Code edits 90-96%; touch, gitignore, add-file 100%         | Base identity x2 (manifest) | 1.2 s comment, 1.5 s shift     |
  | Humanizer | 2,525 |   108 | 0 / 0 / 0                           | C# edits 68-75% (the C# key rebuilds 759 units); touch 99% | Base identity x2 (manifest) | 2.8-3.0 s C# edit, 58 ms touch |
  | Hono      |   515 |   120 | 0 / 0 / 0                           | Code edits 88-97%; touch 99%                               | Base identity x2 (manifest) | 50 ms comment, 62 ms shift     |
  | Sinatra   |   167 |    93 | 0 / 0 / 0                           | Code edits 9-10% (Ruby key); touch 100%                    | Base identity x4 (manifest) | 97 ms                          |
  | gson      |   293 |   114 | 0 / 0 / 0                           | Code edits 8% (JVM key); touch 99.7%                       | Base identity x2 (manifest) | 1.25 s                         |

  No step fell back for a doubt. The Django hub `django/test/__init__.py` rebuilt 832 units (24%); the median-importer
  and shift edits rebuilt 10-15.

- Cost gate (5e): paired, interleaved rounds against main `9f7afe2c`, a fresh process per sample, disk session. "Cold"
  is the detailed build plus sidecar write on a warm index; "first call" is the first detailed call after the 6.1
  comment edit, with recording on but no previous state to compare (what a user pays before Phase 2 reuses units).
  Paired median of head/main; 7 rounds, Hono 15 (its CPU noise is 6-8%).

  | Corpus    | Cold CPU, recording on | Cold CPU, recording off | Peak RSS, recording on | First call, recording on: CPU / wall |
  | --------- | ---------------------- | ----------------------- | ---------------------- | ------------------------------------ |
  | Django    | +1.6% (21.5 s main)    | +2.7% (4 of 7 slower)   | +3.0% (1,286 MiB main) | +1.4% / +1.9% (26.1 / 18.5 s main)   |
  | Humanizer | +4.6% (7.95 s)         | +0.6%                   | +3.8% (426 MiB)        | +3.4% / +3.2% (11.1 / 8.0 s)         |
  | Hono      | +2.1% (2.20 s)         | -0.6%                   | +0.4% (266 MiB)        | +1.7% / +0.4% (2.72 / 2.17 s)        |

  Recording on stays within the budgets (+5% CPU, +10% RSS) with 1.5 million recorder calls per Django build and 0.97
  million per Humanizer build. Recording off is not consistently slower on any corpus.

- Retained heap (two forced GCs per generation; a comment edit, a second comment edit, then both restored; heap MiB at
  generations 0 / 1 / 2 / 3). "Recording on" keeps each build's state without a compare, which is what Phase 2 keeps
  when its served graph comes from the same units; "and compare" is the debug shadow.

  | Corpus | Main, recording off           | Head, recording off           | Head, recording on                  | Head, recording on and compare       |
  | ------ | ----------------------------- | ----------------------------- | ----------------------------------- | ------------------------------------ |
  | Django | 661.5 / 674.8 / 673.7 / 675.8 | 661.9 / 675.0 / 674.0 / 674.2 | 723.7 / 732.9 / 733.5 / 734.0 (+58) | 723.8 / 803.5 / 805.3 / 804.3 (+129) |
  | Hono   | 105.9 / 107.1 / 107.5 / 108.0 | 106.0 / 107.3 / 107.6 / 108.1 | 108.0 / 109.3 / 109.7 / 110.1 (+2)  | 108.0 / 112.0 / 112.5 / 113.1 (+5)   |

  Django, recording on (by dropping each part): units 42 MiB (receiver call candidates 29, edge arrays 7, node patches
  3), recorded keys 1.1 MiB, key values none (their strings are the index's), memo recorders held by the index 14 MiB.
  With the compare the units hold 102 MiB: the kept units come from the compare build, so their candidates and edge
  strings are not shared with the served full graph; that is the one-time step at the first edit. A file handle close
  request kept the last unit's recorder as its async store and through it the whole index after the session let it
  go; the store is now a slot cleared when the unit ends, and dropping the index frees it (451 MiB).

- Phase 2 entry criteria from Phase 1: retained state at most 64 MiB on Django with the served graph assembled from the
  kept units (measured 58 MiB without that sharing check); receiver call candidates are the first item to compact if
  it is exceeded. `detailedGraphBaseIdentity` re-reads and hashes every project manifest, lockfiles included, on each
  build; Phase 2 should key it on the manifests' signatures instead.
- Recording off, counted by V8 precise coverage on Hono: `graph --symbols-detailed` (cold and warm, also with the
  shadow flag set) and `refs`, unbundled and bundled CLI, and a `cache: "off"` library session with and without the
  flag call no recording function (0 calls to every `record*`, memo-recorder, unit-recorder, and state-capture
  function). As a positive control, a disk session with the flag makes 59,179 calls by V8's count of those functions;
  the recorder's own counter (`dependencyRecording.calls`, chokepoints only) reads 54,657 for the same build.
- `.github/workflows/detailed-graph-shadow-matrix.yml` runs on Sundays and on demand, one job per corpus: the matrix
  and one seed, the ISO week number, with the warm shadow on even weeks and the cold oracle on odd weeks (a manual run
  picks the oracle). Estimate from the local times (matrix plus one seed, warm: Django 42 minutes, Humanizer 18, gson
  10, Hono 3, Sinatra 1; the cold oracle takes 1.2-1.45 times as long per step, so Django about 60) plus about 5
  minutes of setup per job (CI install 32 s, build 227 s): about 50 minutes of wall time in a warm week and 65 in a
  cold week, set by the Django job, and about 100-130 runner-minutes per run. A scheduled run is skipped when main has
  no commit touching `src/`, `packages/`, the harness, or the workflow since the last successful run.
- Decision rules (6.2):
  - Readers: recorded rebuild sets are far below the 6.1 proxy on Django (10 units for the `utils.py` shift against
    1,495 direct readers), so export-level keys stay a later option.
  - Global phase: phase B stays global. With nothing rebuilt, Django's incremental build still takes 1.0-1.2 s (phase
    B, assembly, change detection), inside the 1.2-1.5 s comment estimate.
  - Cuts: no doubt fallback in 567 steps, so the full-rebuild fallback stands and `resolveExport` keeps its answers.
  - Gain floor: measured incremental builds match the estimates on Django (1.2 s) and Hono (50-62 ms). Humanizer C#
    edits take 2.8-3.0 s against 0.4-1.3 s, because C# units carry the language key until Phase 3 keys the C# tables.
  - No rule fails, so Phase 2 can follow.

### 6.6 Phase 2: incremental detailed graph in sessions

- `src/graphs/detailed-graph-reuse.ts` serves the incremental graph. A session with a `memory` or `disk` cache
  (`createAgentSession()`, the MCP server; not request sessions, `cache: "off"`, CLI one-shots, lifecycle commands, or
  the viewer) records units when every indexed file's family is `js` (TS, TSX, JS, Vue, Svelte, Astro) or `python`, or
  the detailed passes skip the file (CSS, HTML, Markdown, SQL, Terraform, JSON). Units survive `invalidate`. A build
  reuses each kept unit whose recorded keys all kept their values, rebuilds the others, and serves the assembled graph.
- Full builds: no previous state, a base-identity change (project manifest, `codegraph.config.json`, language map, C#
  project usings), a doubt in a kept or rebuilt unit, a file in another family (the session then records nothing and
  drops its units), a reused Python unit whose instance receiver needs the global phase, or an exception in the
  incremental path; stale-source and missing-native errors still propagate. The base identity reads a manifest again
  only when its stat signature (mtime in ns, size, inode) changes.
- Shadow compare (debug): the session serves the incremental graph after a match. A graph, reused-unit, or rebuilt-unit
  key-set mismatch serves the full graph and turns incremental builds off for the rest of the session (4.4).
- No size threshold: the 4.3 rule (more than max(64, 30%) of units invalidated builds in full) is reported as
  `thresholdExceeded` only. On the matrix hub edits (paired, 5 rounds, disk session, first call after a comment edit)
  the incremental graph was faster than main's full build in every round:

  | Corpus | Hub file                  | Rebuilt units   | Incremental build | First call, head / main (wall) | CPU, head / main |
  | ------ | ------------------------- | --------------- | ----------------- | ------------------------------ | ---------------- |
  | Django | `django/test/__init__.py` | 832/3,487 (24%) | 8.4-9.0 s         | 17.5 / 19.7 s (0.88)           | 23.8 / 25.8 s    |
  | Hono   | `src/context.ts`          | 81/515 (16%)    | 177-187 ms        | 1.25 / 1.66 s (0.71)           | 1.25 / 1.59 s    |

- Matrix and seeds 1-3 (`--threads 2 --native-threads 1`): 0 graph, unit, or key-set mismatches in 864 steps; the only
  fallbacks are the manifest steps (base identity).

  | Corpus                 | Units | Steps (warm / cold) | Served incremental | Reuse per edit kind           | Incremental build (warm / cold) |
  | ---------------------- | ----: | ------------------- | ------------------ | ----------------------------- | ------------------------------- |
  | Django                 | 3,487 | 132 / 132           | 130 / 130          | Code edits 90-96%; touch 100% | 1.6 / 1.8 s median              |
  | Hono                   |   515 | 120 / 120           | 118 / 118          | Code edits 88-97%; touch 99%  | 61 / 115 ms median              |
  | Vue and Svelte samples |    12 | 90 / 90 each        | 90 / 90 each       | Code edits 75-93%             | 1 ms                            |

- Answer differential (`--answers`, every matrix step): goto at identifier sites, references with coverage and order,
  rename previews, callers, and callees from the served session equal a request session's full build: Django 93 steps,
  32,597 answers; Hono 81 steps, 40,319 answers; 0 differ, and every served graph equals the cold one.
- Disabled languages: on Humanizer, Sinatra, and gson the head session records nothing and serves full builds; the
  graph, the sidecar payload, 20 `calls`, 10 rename previews, and the graph after an edit are identical to main
  `cd6b9c0c`. `graph:snapshot:check` and `answers:snapshot:check` pass.
- Mutants (broken `dist` copies through `CODEGRAPH_SHADOW_TEST_DIST`): each of 16 fails a test: reuse ignoring module,
  syntax, table, or disk-probe keys; serving or planning past a disabled language; ignoring a kept or a rebuilt unit's
  doubt; ignoring the Python receiver fallback; a base identity without manifests or that trusts any kept digest;
  recording in request sessions, `cache: "off"`, or disabled languages; a mismatch that keeps reuse on; and a key-set
  mismatch counted as a match. Syntax and disk-probe keys rarely decide alone (a file's graph identity contains its
  syntax identity, and the index re-extracts an importer when a submodule is added), so their tests give one unit a
  single key of that kind.
- Retained heap (Django memory session, two forced GCs per generation, head minus main): after 3 edits +60.6 / +50.6 /
  +54.1 / +51.1 MiB at generations 0-3, within 64 MiB. Over 10 generations (5 files edited in turn, then restored):
  +60.5, 51.0, 54.1, 62.5, 54.6, 53.5, 53.5, 56.2, 64.2, 55.5, 67.8. Units surviving many generations add no growth;
  the peaks are the generations that rebuild 832-853 units (hub edits, restore) and fall back at the next leaf edit.
  Kept state (attribution run): receiver candidates 30 MiB, edge arrays 7.1, node patches 2.9, key values 2.9, recorded
  keys 1.7, member scopes 1.2, rest 2.3. A peak adds the current index's memo entries and recorders for that
  generation's rebuilt units. Kept member names were V8 slices that held whole source files (21 MiB in a library run);
  they are now detached copies.
- Gains and cost (paired, 5 rounds, disk session, fresh process per sample; first call includes the index update):

  | Corpus | First call after a leaf edit | `rename_preview` after an edit | `calls` after an edit | Cold build CPU / peak RSS |
  | ------ | ---------------------------- | ------------------------------ | --------------------- | ------------------------- |
  | Django | 4.3 s, main 13.8 s (0.30)    | 5.1 s, main 14.7 s (0.35)      | 4.7 s, main 14.7 s    | +3.1% / +2.7%             |
  | Hono   | 1.27 s, main 1.83 s (0.72)   | 1.51 s, main 1.64 s (0.93)     | 1.14 s, main 1.59 s   | +2.0% / +0.9%             |

  A Django leaf edit rebuilds 1 unit (`tests/m2m_intermediary/tests.py`; its graph build takes 1.1-1.3 s of the 4.3 s
  call, which also updates the index and writes the sidecar), Hono 5 units. The Hono rows predate the member-name detach.

- Recording off, by V8 precise coverage on Hono: `graph --symbols-detailed` (cold, warm, and with the shadow flag),
  `refs`, `callers`, `rename-preview`, the bundled CLI, and `cache: "off"` library sessions call no recording or reuse
  function. A default disk session makes 61,280 such calls (recorder counter 54,657).
- Known index limit seen by a probe, not by reuse: a gitignored Python submodule that appears on disk changes the cold
  index's import facts (namespace import) but not a warm index's; the served graph equals a full build on the same index.
- Review fixes:
  - A unit whose passes failed or found no syntax tree is never reused, and a failed read of another file's tree
    (other than a missing parser or unsupported input) records the `failed-read` doubt. One `EBUSY` on a file during a
    build used to leave its unit reused without its edges; the next generation now equals the cold graph in disk and
    memory sessions.
  - After a Python receiver fallback, later builds skip the incremental attempt until the base identity changes. On
    Django with a TypeScript arrow constant that proves a Python receiver's name callable, the generation with the
    attempt built in 10.6 s and the following full-only ones in 9.4-10.1 s.
  - The base identity no longer hashes the language extension map: a session reads it from `codegraph.config.json`,
    whose digest a test pins, and each file's syntax identity names its language.
- Long sessions (Django memory session, two forced GCs, head / main): over 40 leaf-edit generations the heap stays at
  762-769 / 710-716 MiB (+54 MiB at generation 40) and each generation takes 7.1-7.9 s from generation 10 on (main
  14.8-22.6 s), with no growth in time or memory. Over 20 generations that alternate a leaf edit and a manifest edit,
  the heap is 762-765 MiB after incremental generations and 774-776 MiB after full ones, flat from generation 12, while
  main drifts by 2 MiB as well; full generations take 15.5-16.4 s against main's 14.8-16.0 s.
- Query cost with recording on for the session's lifetime (paired, 5 rounds, median CPU head / main). A read outside
  any unit or memo frame skipped no context lookup at first; it now checks a count of open frames before reading the
  asynchronous context, with the same recording.

  | Corpus | Query            | Before the frame count        | After                         |
  | ------ | ---------------- | ----------------------------- | ----------------------------- |
  | Hono   | `goto`           | 312 / 282 ms, 3 of 5 slower   | 251 / 250 ms, 3 of 5 slower   |
  | Hono   | `findReferences` | 1281 / 1125 ms, 5 of 5 slower | 1093 / 1172 ms, 2 of 5 slower |
  | Django | `goto`           | 500 / 485 ms, 2 of 5 slower   | 438 / 421 ms, 3 of 5 slower   |
  | Django | `findReferences` | 11.6 / 11.0 s, 5 of 5 slower  | 9.58 / 9.59 s, 3 of 5 slower  |

  The first call after a Django leaf edit is unchanged (4.5 s, main 14.5 s), and the Hono matrix with seed 1 (warm
  oracle, 94 steps) has no mismatch.

- Two checks stay without a test because no public call reaches them: the stale-source rethrow in the incremental
  build's catch and the stale check on a reused unit's file. Both are defensive: they fire only for a source the index
  already knows left its snapshot.

## 7. Decisions and remaining risks

Decisions (2026-11-28):

- The phased plan in section 6 is adopted. Work stops before the next phase only when a section 6 decision rule fails.
- AGENTS.md gains a rule that every new per-index cache or global table registers its dependency key, checked in
  `npm run check`. It lands in Phase 1 with the registry.
- `resolveExport` keeps today's answers. An incremental build falls back to a full rebuild when a star-export cycle
  cut is seen; the history fix waits unless M5 shows that cuts are common.
- Phase 0c may drop the conservative edges of hazards 1 and 2 (`typeof import()` calls to function-valued
  constants, some Ruby fallback edges), with an epoch entry and a classified snapshot diff.
- Cost budget with recording on in sessions: cold detailed build CPU at most +5% and peak RSS at most +10%. CLI
  one-shots stay unchanged.
- Reuse starts inside the MCP session. Persisted units for CLI processes come in Phase 4.
- Language order: TS, JS, SFC, and Python first; Ruby and PHP last.
- The corpus workflow runs weekly and on demand (5f).

Remaining risks, ranked:

1. Missed dependency: a read through an unaudited cache, closure, or disk path yields a confident wrong graph and
   an unsafe `rename_preview`. Mitigations: sound defaults, recording memos, the registry audit, unit-level shadow
   checks, the matrix, seeds, default off, and enabling languages one at a time.
2. History-dependent `resolveExport` answers (hazard 7). Section 6 records how often cuts occur.
3. The global phase caps what reuse can save until phase B is incremental (section 6 measures it).
4. Maintenance: every new resolution cache needs a key, which reviewers must enforce. The audit shrinks this risk
   but does not remove it.
5. Persisted units (Phase 4): disk size and write time on every detailed build.
