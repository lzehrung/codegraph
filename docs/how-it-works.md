# How It Works

Codegraph turns a repository into a dependency graph and a searchable index, so a command can answer "where is this defined, who uses it, what breaks" from parsed facts instead of text matching. It parses your files with Tree-sitter, resolves imports and symbols, and reuses the result across commands. Every answer says how complete it is, and it says `partial` or `not_found` when it cannot prove more.

This guide gives the user mental model and follows one answer through it. For cache files, graph rules, and contributor details, see [Caching and graphs](./caching-and-graphs.md).

## The pipeline in five steps

1. **Discover** source files under the project root.
2. **Parse** supported languages with Tree-sitter and extract imports, exports, definitions, and scopes.
3. **Resolve** each import or link to a project file or an `external` target.
4. **Query** one shared model for navigation, search, calls, dependencies, impact, and review.
5. **Reuse** unchanged results through the disk cache or a running session.

Two engines share steps 2 and 3. The Rust engine in the native addon reads C, C++, Go, Python, C#, CSS, Java, Kotlin, Less, Ruby, Rust, SCSS, SQL, Terraform, Zig, JavaScript, and TypeScript, and the TypeScript engine reads every other language. Both feed the same model, so commands and answers look alike. [Engines](./language-parity.md#engines) says which languages both can read.

The first index-backed command builds the index and reports progress on stderr after one second. Later compatible commands reuse the disk cache.

## Follow one answer

The walk below uses the small order service from the [CLI reference](./cli.md#sample-project). Its `renderInvoice` function calls a price helper, and each step shows what Codegraph holds for that call.

**1. The source line.** Line 1 imports `priceWithTax`, and line 6 calls it.

<!-- example:how-source:start -->

```typescript
// src/invoice.ts
 1  import { priceWithTax, TAX_RATE } from "./pricing.js";
// ...
 6      const total = priceWithTax(line.unitPrice * line.quantity, TAX_RATE);
```

<!-- example:how-source:end -->

**2. The symbol.** Parsing extracts the import binding and the call, and resolution links the import to `src/pricing.ts`. `goto` on the call (line 6, column 19) returns the declaration and how it was proven:

<!-- example:how-goto:start -->

```console
$ codegraph goto src/invoice.ts:6:19 --json
{
  "status": "ok",
  "definition": {
    "file": "src/pricing.ts",
    "localName": "priceWithTax",
    "kind": "function",
    "range": { "start": { "line": 3, "column": 17 } }
  },
  "via": { "importedFrom": "src/pricing.ts", "exportedName": "priceWithTax" },
  "provenance": { "backend": "native", "resolution": "import", "confidence": "high" }
}
```

<!-- example:how-goto:end -->

`resolution: "import"` means the import binding led to the declaration.

**3. The references.** The same facts give [`refs`](./cli.md#refs) five results for this declaration: the declaration, the two imports, and the calls in `src/invoice.ts` and `src/order-service.ts`.

**4. The graph edge.** The detailed symbol graph stores the link as edges between symbols. The JSON numbers every file and symbol, so this view replaces the numbers with names. The `calls` edge carries the call site from step 1:

<!-- example:how-edges:start -->

```json
// codegraph graph --symbols-detailed --json: edges from src/invoice.ts into priceWithTax
[
  {
    "from": "priceWithTax (import, src/invoice.ts)",
    "to": "priceWithTax (function, src/pricing.ts)",
    "label": "priceWithTax"
  },
  {
    "from": "renderInvoice (function, src/invoice.ts)",
    "to": "priceWithTax (function, src/pricing.ts)",
    "label": "calls",
    "site": "src/invoice.ts:6:19"
  },
  {
    "from": "renderInvoice (function, src/invoice.ts)",
    "to": "priceWithTax (function, src/pricing.ts)",
    "label": "uses"
  }
]
```

<!-- example:how-edges:end -->

**5. The answer.** [`callers`](./cli.md#callers-and-callees) reads the `calls` edges into `priceWithTax`. Its first entry is the call from step 1, `src/invoice.ts:6:19`:

<!-- example:how-callers:start -->

```console
$ codegraph callers src/pricing.ts::priceWithTax
Target: priceWithTax [function] src/pricing.ts:3:17
Callers: 2
depth 1: renderInvoice [function] src/invoice.ts:4:17
   src/invoice.ts:6:19-6:31
depth 1: orderTotal [function] src/order-service.ts:22:3
   src/order-service.ts:26:12-26:24
```

<!-- example:how-callers:end -->

## What Codegraph reads

### Discovery and ignore rules

- In Git repositories, Codegraph reads tracked and non-ignored untracked files. Outside Git, it walks the filesystem.
- It keeps supported extensions, honors `.gitignore` by default, and applies project and CLI include or ignore globs.
- Default discovery ignores common dependency and build folders such as `node_modules/`, `.git/`, `.codegraph/`, `dist/`, `build/`, `target/`, Python virtual environments, and `Pods/`.
- See [Project config](./cli.md#project-config) to exclude generated, vendored, or fixture folders.

Source languages use Tree-sitter. Documentation and template formats use simpler link or specifier extractors; see the [language parity matrix](./language-parity.md).

### Required native runtime

Tree-sitter parsing runs in the required native addon (`@lzehrung/codegraph-native`). If it cannot load, Codegraph returns an error instead of switching to a reduced mode. Run `codegraph doctor` to diagnose install or runtime issues.

- A file over the native size limit is skipped and reported as `sourceTooLarge`.
- A failed native query is reported as `queryFailure` and never falls back to regex matching.
- The `analysis` summary counts skipped and degraded files across the whole index, including cached files.

## Resolution and graph construction

After parsing, Codegraph turns raw import strings into dependency edges:

- Relative and absolute-like paths match discovered files using language extension and index-file rules.
- TypeScript `paths` and `baseUrl`, workspace packages, and package metadata apply where configured.
- `node_modules` resolution is opt-in (`--resolve-node-modules`).
- Dynamic-import heuristics and resolution hints are opt-in because guesses can add false positives.
- Unresolved imports stay visible as `external` nodes instead of disappearing.

Mermaid, DOT, JSON, and SQLite exports are all views of this same dependency graph. See [Caching and graphs](./caching-and-graphs.md#graphs) for the full list of graphs.

## Semantic navigation and impact

`goto`, `refs`, `symbols`, call and type hierarchies, implementations, and `impact` all read one shared index so they stay consistent. For ordinary code, Codegraph checks local scopes first, then imports, peers, and known member owners. Every candidate reference is verified through `goto`. When Codegraph cannot prove a target, it reports `not_found`, ambiguity, or `partial` instead of guessing.

- `rename_preview` and `refactor_plan` are read-only evidence tools. They never edit files and mark uncertain, conflicting, or truncated plans as unsafe.
- `impact` maps changed symbols to resolved references and reverse dependencies. It separates `severity` (effect size) from `confidence` (resolution certainty).
- If `diagnostics.memberResolutionCoverage` lists a language, member calls like `obj.method()` may be missing for that language.

### Why answers can be `partial` or `not_found`

Missing or partial results are honest limits, not silent errors. In the sample project, `refs` on `createOrder` lists three references and says why it cannot promise more:

<!-- example:how-partial:start -->

```console
$ codegraph refs src/order-service.ts::createOrder
src/handler.ts:27:25
src/order-service.ts:15:3
tests/order-service.spec.ts:8:27
note: reference coverage partial (unaccounted_occurrence); skipped scripts/seed.js; unaccounted at scripts/seed.js:2:11
```

<!-- example:how-partial:end -->

`scripts/seed.js` calls `service.createOrder(...)` on a parameter with no declared type, so Codegraph cannot prove which class `service` holds and does not list the call. Pretty output names the reason, the skipped file, and the place of the call; `--json` lists every skipped file in `referenceCoverage.affectedFiles`, as the [MCP example](./mcp.md#read-a-partial-answer) shows. Common causes and what to do:

| Cause                                    | What you see                                                                              | What to do                                                                           |
| ---------------------------------------- | ----------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------ |
| Parse error or oversized file            | `parse_error`, `parser_degraded`, or `sourceTooLarge` in `analysis` / `referenceCoverage` | Fix syntax errors or inspect the file directly with `codegraph file` or text search. |
| Unresolved import or missing declaration | `unresolved_import`, `unindexed_trait`, or `not_found`                                    | Check ignored files, missing generated code, or dynamic imports.                     |
| Unknown receiver type                    | `unaccounted_occurrence`, `strategy_unavailable`, or missing `obj.method()` hits          | Read the place that the answer names, or search for the member name.                 |
| Hit a result cap                         | `truncated: true` or non-zero `omitted` / `omittedCounts`                                 | Narrow the query or raise `--limit` before claiming all matches were found.          |
| Outside project boundary                 | File omitted or error                                                                     | Confirm `--root`, `.gitignore`, and `codegraph.config.json`.                         |

See the [language parity matrix](./language-parity.md) and [call-form coverage matrix](./coverage/call-forms.md) for per-language details.

## Cache and session behavior

Updates use Git to find changes. A few rare Git states wait for the next cold build. Use `--cache-strict` or `--cache off` when you need certainty. Warm builds match cold builds in content and order.

CLI commands validate the disk cache on each run. Long-lived library sessions and MCP servers keep a snapshot in memory; see [Session management](./agent-workflows.md#session-management) and [Session lifecycle](./mcp.md#session-lifecycle).

For Git edge cases, importer re-extraction rules, and internal caching details, see [Contributor notes](./caching-and-graphs.md#contributor-notes).

## What Codegraph does not do

Codegraph is a fast static analyzer, not a compiler or runtime tracer:

- **No full type inference:** It does not infer arbitrary expression types, unannotated return types, generic constraints, or union narrowing.
- **No overload ranking beyond arity** or logical constraint solving.
- **No build-system emulation:** It does not evaluate `.csproj`, Maven/Gradle scripts, or SwiftPM graphs.
- **No macro expansion, reflection, or metaprogramming.**
- **No dynamic runtime modeling:** In Ruby, Python, PHP, and JavaScript, it skips open classes, monkey patching, `method_missing` / `__getattr__`, and `send` / `getattr`.
- **No automatic edits:** Rename previews and refactor plans never modify files.
- **No vector embeddings:** Search is deterministic and vectorless; see [Vectorless search](./search.md).

## Performance choices

1. **Narrow discovery first.** Exclude generated, vendored, and fixture trees in `codegraph.config.json`.
2. **Keep the disk cache on** for repeated CLI and agent runs. Use `--cache off` only for clean cold runs.
3. **Tune `--threads N`** for parallel file I/O, starting near your CPU count.
4. **Use `--workers`** for parallel native extraction on large builds.

Run with `--report` to check cache, backend, and worker stats instead of guessing.

## Related docs

- [CLI reference](./cli.md)
- [Caching and graphs](./caching-and-graphs.md)
- [Agent workflows](./agent-workflows.md)
- [MCP server](./mcp.md)
- [Library API](./library-api.md)
- [Vectorless search](./search.md)
- [Adding language support](./adding-language-support.md)
- [Scenario catalog](./scenario-catalog.md)
