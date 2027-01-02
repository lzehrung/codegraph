# codegraph

<p align="center">
  <img src="./assets/codegraph-logo.png" alt="codegraph" width="300">
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/@lzehrung/codegraph"><img src="https://img.shields.io/npm/v/%40lzehrung%2Fcodegraph?logo=npm&amp;label=npm" alt="npm version"></a>
  <a href="https://github.com/lzehrung/codegraph/releases/latest"><img src="https://img.shields.io/github/v/release/lzehrung/codegraph?display_name=tag&amp;sort=semver" alt="Release"></a>
  <a href="./LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue.svg" alt="License: MIT"></a>
  <a href="./package.json"><img src="https://img.shields.io/badge/node-%3E%3D22.16-brightgreen.svg" alt="Node.js"></a>
  <a href="./docs/mcp.md"><img src="https://img.shields.io/badge/MCP-server-purple.svg" alt="MCP"></a>
  <a href="./CHANGELOG.md"><img src="https://img.shields.io/badge/changelog-Keep%20a%20Changelog-orange.svg" alt="Changelog"></a>
</p>

**Give your coding agent a map of the repository, not a pile of search results.**

Codegraph is a local CLI, TypeScript library, and MCP server for exploring code structure. It reads a repository once and builds an index (a saved map) of files, symbols, references, and dependencies. A symbol is a named item in code, such as a function, class, type, SQL table, or Terraform resource.

Both people and coding agents use Codegraph. Without a map, an agent spends early steps listing folders, guessing search terms, and opening files to trace links. Codegraph answers those structural questions directly so you can focus on the change.

Codegraph is not a compiler, a linter, or a replacement for text search. Use text search for exact strings and prose, compilers to prove language behavior, and Codegraph for cross-file structure.

Read the full documentation at [lzehrung.github.io/codegraph](https://lzehrung.github.io/codegraph/).

## Table of contents

- [Install and first commands](#install-and-first-commands)
- [What you can do](#what-you-can-do)
  - [Review local or branch changes](#review-local-or-branch-changes)
  - [Check repository health](#check-repository-health)
  - [Export and visualize a graph](#export-and-visualize-a-graph)
- [What the output looks like](#what-the-output-looks-like)
- [How to trust an answer](#how-to-trust-an-answer)
- [Why codegraph](#why-codegraph)
- [Why not just grep or an LSP?](#why-not-just-grep-or-an-lsp)
- [Agent setup](#agent-setup)
- [Language support](#language-support)
- [Using as a library](#using-as-a-library)
- [How it works](#how-it-works)
- [Limits and tradeoffs](#limits-and-tradeoffs)
- [Documentation](#documentation)
  - [Getting started](#getting-started)
  - [Using Codegraph](#using-codegraph)
  - [Reference](#reference)
  - [Contributing](#contributing)
- [Development](#development)
- [Changelog](./CHANGELOG.md)

## Install and first commands

With Node.js 22.16 or newer, install `@lzehrung/codegraph` from npm:

```bash
npm install -g @lzehrung/codegraph
```

Do not have Node.js or npm? Use the standalone installers in [Installation](./docs/installation.md). That page also covers source-checkout installs, where you run `node ./dist/cli.js` instead of `codegraph`.

Run these commands from the repository root (replace the `buildReviewReport` examples with a symbol from your own project). Start with direct lookups before the broader `explore` command:

```bash
codegraph doctor
codegraph orient --root . --budget small
codegraph symbols "buildReviewReport" --root .
codegraph goto src/review.ts::buildReviewReport
codegraph refs src/review.ts::buildReviewReport
codegraph review
codegraph explore "build review report" --root .
```

Here is what each command shows:

- `doctor` checks the installed version and the required native parser addon. It also checks local artifact status.
- `orient` prints a short map of the repository, key files, and suggested next commands. `--root` sets the folder boundary for config, file reads, and relative paths.
- `symbols` lists matching symbols with exact line locations and stable handles. A handle is a reusable ID such as `symbol:src%2Freview.ts:buildReviewReport:222:23`.
- `goto` jumps to the definition of one symbol.
- `refs` lists every proven use of a symbol (including imports and definitions) and reports coverage.
- `review` summarizes your local Git changes, risk signals, and candidate tests (tests likely worth running).
- `explore` runs one search and bundles context from the top results. Use it after direct lookups when you need a quick reading bundle for a narrow query.

The first index command builds a local disk cache automatically. Later runs reuse unchanged files. Output is readable text by default; add `--json` for structured data and omission counts.

For coding agents, see [Agent setup](#agent-setup) to run `codegraph install`.

## What you can do

Pick the narrowest command for your task. Prefer direct commands (`goto`, `refs`, `callers`, `deps`) over `explore`.

| Task             | Command                                                                           | Returns                                     |
| ---------------- | --------------------------------------------------------------------------------- | ------------------------------------------- |
| Find definitions | `codegraph symbols "<name>" --root .`, `codegraph goto <target>`                  | Declaration range and handle                |
| Find uses        | `codegraph refs src/file.ts:10:5`                                                 | Proven uses and coverage                    |
| Find callers     | `codegraph callers <symbol-target>`, `codegraph callees <symbol-target>`          | Proven callsites (calls only)               |
| Trace types      | `codegraph supertypes <symbol-target>`, `subtypes`, `implementations`             | Extracted `extends` and `implements` links  |
| Dependencies     | `codegraph deps src/file.ts`, `codegraph rdeps src/file.ts --json`                | Outgoing or incoming file edges             |
| Dependency path  | `codegraph path src/a.ts src/b.ts`                                                | Shortest dependency path                    |
| Review a change  | `codegraph review`                                                                | Changed symbols, risks, and candidate tests |
| Impact analysis  | `codegraph impact --base HEAD --head WORKTREE`                                    | Blast radius, severity, and confidence      |
| Affected tests   | `codegraph affected --base HEAD --head WORKTREE --quiet`                          | Test paths from reverse dependencies        |
| Rename preview   | `codegraph rename-preview <symbol-target> <new-name>`                             | Read-only edits and conflicts               |
| Refactor plan    | `codegraph refactor-plan <symbol-target>`                                         | Read-only evidence packet                   |
| Search code      | `codegraph search "<terms>" --json`, `codegraph grep '<regex>'`                   | Ranked hits or regex matches                |
| Query SQLite     | `codegraph sql ./codegraph.sqlite "SELECT ..."`                                   | Read-only SQL rows                          |
| Read a file      | `codegraph file src/file.ts`                                                      | Numbered lines from disk                    |
| Inspect a target | `codegraph explain src/file.ts`, `codegraph packet get src/file.ts`               | Bounded symbols, links, and snippets        |
| Broad context    | `codegraph explore "<terms>" --root .`                                            | One search plus top-hit context and tests   |
| Graphs and UI    | `codegraph graph ./src --json --output codegraph.json`, `codegraph viewer --open` | JSON, Mermaid, DOT, SQLite, or UI           |
| Hotspots         | `codegraph hotspots ./src --limit 20`                                             | Files ranked by edge count                  |
| Duplicates       | `codegraph duplicates ./src --min-confidence medium`                              | Ranked duplicate groups                     |
| Public API       | `codegraph apisurface`, `codegraph apisurface --undocumented`                     | Exported symbols or missing docstrings      |
| Doc links        | `codegraph links --root .`                                                        | Broken local Markdown links                 |
| Chunking         | `codegraph chunk src/file.ts --json`                                              | Stable, token-bounded chunks                |

A dependency graph maps which files import or link to others. A reverse dependency (`rdeps`) imports or depends on your target. A hotspot has many incoming or outgoing edges, not high code complexity.

A reference (`refs`) is any proven use, including imports and type uses. A caller (`callers`) is only a proven function or method call. Blast radius is the set of files and symbols a change can affect.

### Review local or branch changes

```bash
# Summary of staged and unstaged tracked changes
codegraph review

# Broader blast-radius report when you need more detail
codegraph impact --base HEAD --head WORKTREE

# Test paths likely affected by the change
codegraph affected --base HEAD --head WORKTREE --quiet
```

Use `--head STAGED` to compare `HEAD` with the index. Use Git refs such as `--base origin/main --head HEAD` for a branch review.

### Check repository health

```bash
codegraph inspect ./src --limit 20
codegraph cycles --sort priority
codegraph unresolved
codegraph apisurface
codegraph duplicates ./src --min-confidence medium --limit 20
codegraph drift ./src --base origin/main --head HEAD --graph-edges summary --public-api removals

# Check local Markdown links offline (exits 1 on broken links)
codegraph links --root .
```

Drift compares structural changes between two Git refs or snapshots, such as new cycles or removed exports. Run `codegraph artifact --root . --out codegraph-out --json` to write a reusable bundle with SQLite, JSON, and a Markdown report.

### Export and visualize a graph

```bash
codegraph graph --root . ./src --json --output codegraph.json
codegraph graph --root . ./src --mermaid --output graph.mmd
codegraph graph --root . ./src --dot --output graph.dot
codegraph graph --root . ./src --sqlite codegraph.sqlite
```

`codegraph viewer` opens a local graph UI for people. Agents should use graph JSON, SQLite, MCP, or `--json` instead.

![codegraph graph viewer with `src/cli.ts` selected and its immediate dependencies labeled](assets/viewer-selected-node.webp)

```bash
codegraph viewer --root . --open
codegraph viewer --root . --graph codegraph-out/graph.json --open
codegraph viewer --root . --port 4173 --print-url
```

Its flags are `--root <root>`, `--graph <root-confined-json>`, `--host <host>`, `--port <0-65535>`, `--open`, and `--print-url`. The default host is `127.0.0.1` and the default port is `4173`. Without `--graph`, each load builds a current graph from the automatically validated disk cache, so you do not need `init`, `index`, or an exported JSON file first.

With `--graph`, the viewer serves that JSON snapshot at `/graph.json`. `--print-url` prints the URL and exits. The UI loads Sigma, Graphology, and ForceAtlas2 from bundled `src/viewer/vendor/` files, so it works offline.

## What the output looks like

Direct lookups print exact locations. `refs` lists every proven use as `file:line:column` (abbreviated):

```text
$ codegraph refs src/review.ts::buildReviewReport
src/agent/explain.ts:35:10
src/cli/review.ts:94:91
src/index.ts:363:3
src/mcp/handlers.ts:1257:30
src/review.ts:222:23
tests/review.test.ts:38:26
...
```

`explore` bundles one search with context from the top results. This excerpt is from Codegraph's own repository, with long lists cut:

```text
$ codegraph explore "build review report" --root .
Summary
- Found 5 anchor(s) for "build review report".
- Included 3 bounded source packet(s).
- Found 42 reverse dependencies across primary anchors.
- Detected 10 candidate test file(s).

Anchors
- buildReviewReport [symbol] src/review.ts
- ReviewBuildReport [symbol] src/review/types.ts
...

Relevant source
- symbol:src%2Freview.ts:buildReviewReport:222:23 [symbol]
  - buildReviewReport is defined in src/review.ts.
  - 20 reference(s), 20 direct dependency file(s), 8 direct dependent file(s).
...

Blast radius
- src/review.ts: src/agent/explain.ts, src/agent/packet.ts, src/cli/review.ts, ..., at least 1 omitted

Candidate tests
- tests/review.test.ts
- tests/review-audit-regressions.test.ts
...

Follow-ups
- codegraph goto src/review.ts:222:23
- codegraph refs src/review.ts:222:23
- codegraph rdeps src/review.ts --json
...

Limits
- anchors: 5
- packets: 3
- candidateTests: 10
```

Here is how to read each section:

- **Summary** counts what was found.
- **Anchors** lists the top matching files, symbols, or chunks (pieces of a file) found by search.
- **Relevant source** gives each top anchor's handle and a short context summary.
- **Blast radius** shows files that depend on each anchor file.
- **Candidate tests** lists test files linked to the anchors.
- **Follow-ups** prints copyable commands you can run next.
- **Limits** shows the caps that bounded the result. Add `--json` to see omission counts.

A worktree `codegraph review` output focuses on change triage:

```text
Review Summary
==============
Status: ok
Files changed: 5
Symbols changed: 22
Candidate tests: 1 (high: 1, medium: 0, low: 0)
Risk: high (80)
Signals: exported-symbols-changed, many-symbols-changed
```

`Risk` and `Signals` highlight why a change needs attention, such as changed exports or many edited symbols. With `--json`, `review` returns the full changed files, symbols, graph edges, reasons, diagnostics, snippets, and candidate-test confidence.

## How to trust an answer

Codegraph resolves links from scopes, imports, packages, and receivers that it can prove from source. It does not guess from names alone.

When you run `codegraph refs --json`, check the `referenceCoverage` field:

| Value       | Meaning                                                                                 | What to do                                                                                                              |
| ----------- | --------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| `complete`  | Every known static candidate in the index was checked without hitting a cap.            | Trust the list for static code. Unknown dynamic loading is still out of scope.                                          |
| `partial`   | Some candidates could not be checked. The response lists `reasons` and `affectedFiles`. | Treat the list as incomplete. Do not claim a symbol is unused. Check with `codegraph grep`, text search, or a compiler. |
| `not_found` | Codegraph could not prove the target exists or resolve it from source (exit code `1`).  | Check the file path, handle, or spelling. Inspect ignored files, syntax errors, or dynamic code.                        |

Common reasons for `partial` coverage include `parse_error`, `parser_degraded`, `unresolved_import`, `strategy_unavailable`, `name_equivalence_unavailable`, `unindexed_trait`, and `truncated`. Check `truncated` and `omittedCounts` on other commands too, because capped output hides extra items.

See the [`refs` coverage contract](./docs/cli.md#symbols-navigation-grep-and-chunking) and [Why answers can be `partial` or `not_found`](./docs/how-it-works.md#why-answers-can-be-partial-or-not_found) for details. Check the [language parity matrix](./docs/language-parity.md) for tested per-language limits.

## Why codegraph

### Spend context on the problem, not repository discovery

`explore` runs one search and bundles bounded context around the top hits: source, dependency paths, dependents, candidate tests, and next commands. It is a starting point for reading, and it is only as good as your search terms. MCP omits source by default.

### Ground the next action

Results include file paths, symbol ranges, stable handles, rank reasons, graph links, confidence, and omission counts. An agent can check why a hit ranked, jump to its definition or uses, and continue from an exact target instead of guessing.

### Trust the answer, or know why not

Definitions, references, and call edges come from source-proven scopes, imports, packages, and receivers. When proof is missing, Codegraph returns `not_found` or `partial` coverage with a reason. That lets you act on `complete` static answers and fall back to text search or a compiler for the rest.

### Reuse one map from discovery through review

Search, navigation, dependencies, impact, and review all read the same graph and symbol index. A target found in discovery passes directly into `explain`, `refs`, `deps`, `impact`, and candidate-test selection.

### Work across the repository an agent actually has

One repository model can cover source code, SQL, workspace packages, documentation links, stylesheets, templates, and single-file components. Support claims stay language-specific instead of promising full compiler parity everywhere.

### Keep the evidence local and reusable

Codegraph runs locally as a CLI, library, or MCP server. People get readable output. Agents and programs get JSON, stable handles, warm sessions, SQLite exports, and graph files without parsing display text.

## Why not just grep or an LSP?

Codegraph works alongside both.

- Use text search for exact strings, logs, config keys, and prose.
- Use a compiler or language server (LSP) for compiler-grade type checking, overload resolution, dynamic dispatch, or editor refactors.
- Use Codegraph when a question crosses files, languages, dependency edges, a Git diff, or an agent context budget.

Each tool gives a different shape of evidence. None replaces the others.

## Agent setup

MCP (Model Context Protocol) lets a coding agent query one warm Codegraph session instead of starting a new CLI process each time.

Run `codegraph install` in an interactive terminal to detect supported clients, preview changes, and confirm once. Use `--all` to select the full client catalog without detection:

```bash
codegraph install
codegraph install --target codex,claude --dry-run
codegraph install --target codex,claude --yes
codegraph install --all --dry-run
codegraph install --all --yes
codegraph install --print-config codex
```

Supported target IDs are `codex`, `claude`, `cursor`, `gemini`, `opencode`, `omp`, `kilo`, and `agents`. Interactive writes default to no. Noninteractive writes require `--yes`.

To install the bundled agent skill without MCP config:

```bash
codegraph skill install --agent codex
codegraph skill install --agent claude
codegraph skill install --agent cursor
```

Default stdio MCP clients share one compatible project owner's index, workers, and watcher. Use `codegraph server status --root . --json` and `codegraph server stop --root .` to inspect or stop it. Use an [explicit workspace](./docs/mcp.md#select-multiple-repositories) when you launch from a folder that contains several repositories.

See [Agent workflows](./docs/agent-workflows.md) for command order, warm sessions, and review loops. See [MCP server](./docs/mcp.md) for server and client settings.

## Language support

- **Source languages (15):** JavaScript, TypeScript, TSX, Python, PHP, Go, Java, C#, Ruby, Rust, Kotlin, Swift, Zig, C, and C++.
- **SQL:** statement chunking, object symbols, common table, view, and query facts, SQL-to-SQL edges, and navigation to tables, columns, functions, aliases, and variables, in the order in which migrations run.
- **Terraform:** module symbols, edges to local module sources, and navigation for `var`, `local`, `module`, data source, and resource references, and for the variables of `for` and `dynamic`.
- **Graph-first formats:** HTML, Astro, Handlebars, Markdown, MDX, reStructuredText, AsciiDoc, CSS, SCSS, and Less. SCSS also supports symbols, go-to-definition, and references. Razor, XAML, and Terraform variable files (`.tfvars`) are indexed without symbols.
- **Single-file components:** Vue and Svelte script blocks join dependency graphs and chunking; navigation is narrower.

See [Language parity](./docs/language-parity.md) for the capability matrix and [Scenario catalog](./docs/scenario-catalog.md) for the fixtures behind these claims.

## Using as a library

Install `@lzehrung/codegraph-core` when you need the library without the CLI, MCP server, installer, or viewer:

```ts
import { buildProjectIndex, getHotspots } from "@lzehrung/codegraph-core";

const index = await buildProjectIndex(process.cwd());
console.log(getHotspots(index.graph, { limit: 10 }));
```

`chunkPath()` chunks (splits) a project file for embeddings, and `chunkIdAt()` finds the ID of the chunk at a line:

```ts
import { chunkIdAt, chunkPath } from "@lzehrung/codegraph-core";

const chunks = await chunkPath({ root: process.cwd(), file: "src/review.ts" });
const chunkId = await chunkIdAt({ root: process.cwd(), file: "src/review.ts", at: { line: 120 } });
```

See the [Library API reference](./docs/library-api.md) for navigation, review, agent sessions, and artifacts. See [Chunking](./docs/chunking.md) for chunk layouts, fields, and IDs.

## How it works

Codegraph runs one analysis pipeline:

1. Discover supported files under the project root and include roots.
2. Parse source languages with Tree-sitter (a syntax parser) and extract imports, exports, definitions, bindings, and scopes.
3. Resolve module specifiers to project files or explicit external nodes.
4. Build forward and reverse dependency graphs plus a symbol index.
5. Reuse those indexes for navigation, exploration, impact, review, and exports.

With Git and without `--cache-strict`, a clean diff reuses the saved snapshot without reading tracked files. [Caching and graphs](./docs/caching-and-graphs.md) lists the cache and graphs for each command. [How it works](./docs/how-it-works.md#cache-and-session-behavior) covers incremental updates, native failure reporting, and performance choices.

## Limits and tradeoffs

Know these limits before you rely on a result:

- Codegraph is not a compiler or type checker. Reflection, generated code, macros, overload behavior, and dynamic dispatch can be missed. When a result needs expression type inference, overload ranking beyond arity, or build-system membership, Codegraph reports `not_found` or `partial` instead of guessing.
- Source parsing requires the native addon (`@lzehrung/codegraph-native`). A missing addon is an error; see [Installation](./docs/installation.md#requirements). Oversized files are skipped as `sourceTooLarge`, and failed native queries report `queryFailure` with no regex fallback. Document and stylesheet graph-only extraction still runs.
- Call-compatibility findings are conservative review hints, not compiler diagnostics.
- Duplicate matches and candidate tests are ranked leads that still need human or agent judgment.
- The checked `explore` benchmark is a narrow evidence-retrieval benchmark, not a general performance claim.
- The fixture matrix and parity docs show what Codegraph has been tested against. Absence there means untested, not guaranteed.

Codegraph tracks these limits openly:

- The repo keeps real-language fixtures and native parity tests for definitions, references, dependencies, chunking, and MCP.
- A generated [fixture test matrix](./docs/benchmarks/fixture-snapshot.md) shows `tests/languages/*.test.ts` status and test counts per language.
- Structured output keeps freshness, confidence, and omission counts visible instead of hiding unsupported cases.

Use `--report` on `graph`, `index`, `search`, `inspect`, or `review` when you need backend and cache diagnostics.

## Documentation

### Getting started

- [Installation](./docs/installation.md) -- Requirements, npm, standalone, and source installs.
- [CLI reference](./docs/cli.md) -- Commands, flags, exit codes, and config.
- [Agent workflows](./docs/agent-workflows.md) -- Command orders, trust checks, and sessions.
- [MCP server](./docs/mcp.md) -- Server setup, client configs, and workspaces.

### Using Codegraph

- [Vectorless search](./docs/search.md) -- Deterministic search modes and ranking rules.
- [Chunking](./docs/chunking.md) -- Token-bounded chunks, layouts, and IDs.
- [Library API](./docs/library-api.md) -- TypeScript APIs for indexing, navigation, and MCP.
- [Caching and graphs](./docs/caching-and-graphs.md) -- Cache modes, locations, and command usage.
- [How it works](./docs/how-it-works.md) -- Pipeline, resolution rules, and non-goals.

### Reference

- [Language parity](./docs/language-parity.md) -- Per-language capability matrix and limits.
- [Scenario catalog](./docs/scenario-catalog.md) -- Fixtures behind language and API claims.
- [Coverage reports](./docs/coverage/README.md) -- Index of generated coverage reports.
- [Call-form coverage matrix](./docs/coverage/call-forms.md) -- Cross-language agreement on call forms.
- [JavaScript/TypeScript coverage](./docs/coverage/js.md) -- Local JS/TS LCOV summary.
- [Rust native coverage](./docs/coverage/native.md) -- Local Rust LCOV summary.
- [Changelog](./CHANGELOG.md) -- Release history by version.

### Contributing

- [Contributing](./CONTRIBUTING.md) -- Local checks, CI lanes, and merge steps.
- [Adding language support](./docs/adding-language-support.md) -- Checklist for new or updated languages.
- [Review workflows](./docs/review-workflows.md) -- Automated `codegraph-fix` and `codegraph-pre-merge` workflows.
- [Documentation benchmarks](./docs/benchmarks/README.md) -- Benchmark index and reproduction steps.
- [Real-code accuracy benchmark](./docs/benchmarks/accuracy.md) -- Accuracy against compiler oracles.
- [Answer ledger](./docs/benchmarks/answer-ledger.md) -- Classifying changed `goto` and `refs` answers.
- [Fixture test matrix](./docs/benchmarks/fixture-snapshot.md) -- Generated `tests/languages/*.test.ts` results.
- [Paired benchmark](./docs/benchmarks/paired.md) -- Paired base-versus-head timing benchmark.
- [Publishing](./PUBLISHING.md) -- npm publishing guide for all three packages.

## Development

```bash
npm install
npm run build
npm run check
```

Use the narrowest relevant test while iterating. Run `npm run check:pr` once on a final rebased branch before merging. Run `npm run check` before a release or for a wide change; native workspace changes also need `npm run build:native` and `npm run test:native`.

Codegraph is MIT licensed.
