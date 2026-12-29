# AGENT DIRECTIVES

## General

- Never use `any` or `as unknown as`
- Never use nested ternary expressions. Use `if`/`else`, a helper function, or named intermediate values instead.
- Never use `=== true`, `=== false`, etc. in boolean conditions; keep them as terse and simple as possible like `!condition`. Extract conditions to variables when the variable name adds clarity/insight into the reason for the condition.
- Split dense compound conditions into named predicates or guard clauses. Name the domain decision, not the expression. Preserve short-circuit evaluation and avoid extra scans or allocations.
- In boolean condition contexts, use the shortest syntactically equivalent expression. Prefer `items.length` over `items.length > 0`, `!items.length` over `items.length === 0`, and `items?.length` over `items && items.length > 0`.
- Always consider the impact of a change on tests or when more test cases are needed. Never make tests pass for the sake of passing; always exercise real behavior.
- Treat the actual implementation as the only evidence of behavior. Check node names, fields, and
  APIs against the dependency version and runtime actually in use. Parsing without error, or a
  query that compiles, does not prove that it matches or produces the intended result.
- Cover inclusion and exclusion together. Assert what must be found and what must stay absent, and
  include neighboring cases where scope, nesting, comments, or ordinary formatting can change the
  outcome.
- Verify a change through its consumers, not only at the seam you edited. A correct extractor does
  not prove correct discovery, resolution, navigation, or reporting. Keep a shared rule consistent
  across every consumer. Native is required; there is no reduced mode. Keep a valid empty result
  distinct from unsupported, unavailable, or failed work.
- Always keep documentation updated and accurate while being minimal and concise.
- Every PR adds one `changes/unreleased/<unique-slug>.md` fragment; `npm run changes:check` fails when a branch adds or edits none. Slugs match `[a-z0-9]+(-[a-z0-9]+)*`; use front matter `section: Breaking|Added|Changed|Deprecated|Removed|Fixed|Security|Documentation|Internal` between `---` lines, then one entry paragraph.
  - User-visible behavior, CLI output, support, compatibility, and user-facing fixes use the first seven sections.
  - Internal refactors, tests, CI, tooling, and internal performance work use `Internal`. Documentation changes use `Documentation`.
  - Never add notes directly to `CHANGELOG.md`'s empty `[Unreleased]` section. Release preparation consumes every fragment into `CHANGELOG.md` and the GitHub release notes.
- Keep paragraphs to no more than 4 concise sentences. Prefer bullets for dense details.
- Keep `README.md` as the landing page and docs index. Do not turn it back into the only canonical reference for every example and workflow.
- When public-facing install, runtime, CLI, library API, MCP, agent workflow, or release guidance changes, update the relevant canonical docs in the same change: `README.md`, `docs/installation.md`, `docs/cli.md`, `docs/library-api.md`, `docs/mcp.md`, `docs/agent-workflows.md`, `docs/how-it-works.md`, and `PUBLISHING.md` as applicable.
- Write everything that users read for someone who has never seen the project: PR titles and bodies,
  release notes, `README.md`, `docs/`, help, and error messages.
  - Start with what it does or what changes for the user, with a small example. Run the example; for a
    change, run it before and after.
  - Use plain words. Explain a project term, such as "engine" or "language family", at its first use,
    or leave it out.
  - For a setting or environment variable, say what it does, when to use it, and give one command.
  - Put internal detail after the user's part, or in contributor docs. Publish no placeholders.
- Public PR titles, bodies, comments, and release notes MUST NOT include local paths, machine names, usernames, shell prompts, worktree details, or session details. Describe portable commands and observed behavior instead.
- For repo-understanding flows, start with `node ./dist/cli.js doctor` and `node ./dist/cli.js orient --root . --budget small --json` when `dist` is built; build first if validating the working tree from a fresh checkout.
- For source-checkout validation and contributor examples, prefer `node ./dist/cli.js ...`; reserve bare `codegraph ...` for published/global install guidance.
- When package metadata, install scripts, native dependencies, or the resolved npm graph changes, update `package-lock.json` in the same change and verify with `npm ci --ignore-scripts --dry-run` unless lifecycle scripts are part of the behavior under test. Release-candidate package installs MUST also disable lifecycle scripts unless those scripts are under test.
- Treat `--root` as the project boundary for config lookup, path confinement, and output normalization. Cache/manifests may use the resolved cache anchor (`--cache-dir`/`CODEGRAPH_CACHE_DIR`, repository metadata, or project root); cached contents remain project-relative.
- Keep discovery glob guidance accurate: `codegraph.config.json` globs are project-root-relative, while CLI `--include-glob`/`--ignore-glob` values are one-off filters relative to each active scan root.
- Within any claimed cross-language capability, behavior should stay consistent across all supported languages for that capability. Avoid language-subset branches; if a limitation is intentional, document it in the parity docs and cover it with explicit tests in the same change.
- When language support changes, update `docs/language-parity.md` and `docs/scenario-catalog.md` in the same change so support claims, limitations, and fixture coverage stay aligned.
- When adding or changing a cross-file language scenario, add or update the nearest language test in `tests/languages/*.test.ts` and the shared semantic coverage in `tests/goto.test.ts`, `tests/references.test.ts`, and `tests/native-semantic-parity.test.ts` when the language uses the native runtime.
- Always keep the README.md table of contents updated whenever README sections are added, removed, or renamed.
- Human-readable CLI output is a public contract. User-facing `writeCliOutput(...)` callsites must provide a command-specific formatter unless the output is intentionally scalar or JSON-first, and the same change should add or update a pretty-output test.
- Progress MUST identify the active operation. Show a count only when it is meaningful; do not report zero progress for work with no measurable total.
- When CLI commands, flags, or output contracts change, update both `docs/cli.md` and `codegraph-skill/codegraph/SKILL.md` in the same change.
- Always keep `codegraph-skill/codegraph/SKILL.md` updated when CLI commands, flags, or capabilities change. This file is the skill definition used by agents and must reflect the current tool surface.
- Documentation and tool descriptions MUST name the exact CLI command, MCP tool, or exported API. Do not replace it with vague nouns such as "orientation", "navigation", or "targeted search".
- Describe aggregate operations precisely: name the first-pass retrieval and derived context, and state when planning, subquery decomposition, or runtime proof is absent. Do not describe parser/backend quality as query reasoning.
- Recommend direct primitives before bounded aggregators. Do not label an aggregate tool as the first step when exact symbol, reference, call, or file-dependency tools apply.
- Keep each surface role-specific: help and tool descriptions give the selection rule; CLI/API docs give the contract; skills give command order. Avoid repeating tutorials across surfaces.
- Distinguish library/session-only features from CLI/config features explicitly. If a capability exists only in exported library APIs, docs and types must say so, and CLI/config surfaces must not imply support they do not implement.
- When changing MCP notification, transport, or progress behavior, verify both the protocol seam and the serving seam users actually hit (HTTP/stdio); do not assume protocol-level behavior survives a transport wrapper unchanged.
- Run `npm run check:pr` once per change, on the final rebased head before merging. It runs `npm run test:affected` instead of the full Vitest suite unless the selector requests a full run. Run the full `npm run check` before a release or for a wide change. During iteration and after each fix round, run only the narrowest meaningful tests and `npm run check:fixtures`: targeted Vitest suites for localized changes, `npm run test:fast` for broader TypeScript changes, `npm run test:integration` for CLI/report/output contracts, and `npm run test:native` when touching `packages/codegraph-native`.
- Installation guidance must use `@lzehrung/codegraph` from the public npm registry. Keep detailed install docs in `docs/installation.md`.
- Any persistent storage schema change (e.g. SQLite tables/columns/indexes) MUST include a migration path for existing on-disk data. If using `CREATE TABLE IF NOT EXISTS`, you must also `ALTER TABLE` / backfill as needed (or introduce explicit schema versioning) and add a regression test that starts from an older schema to prove upgrades work.
- DO NOT use curly quote variants or other non-standard characters humans would not type with a standard QWERTY keyboard.
- Duplicate-tokenizer fingerprints must not shift with the toolchain. The TypeScript and native
  identifier grammars are pinned to one Unicode version: the native side through the exact
  `unicode-ident` pin in `packages/codegraph-native/Cargo.toml`, the TypeScript side through the
  generated `src/duplicate-identifier-ranges.ts`. Never resolve that grammar with a Unicode
  property escape, which follows the host Node build's Unicode version. Changing the crate pin
  means rerunning `npm run generate:duplicate-identifier-ranges` and bumping
  `DUPLICATE_TOKENIZER_REVISION` in the same change, so cached duplicate units tokenized by the
  previous grammar are recomputed instead of surviving `DUPLICATE_UNIT_CACHE_MAX_AGE_MS`.
- `packages/codegraph-native/Cargo.lock` is committed because the crate ships prebuilt binaries.
  Update it in the same change as any `Cargo.toml` dependency edit.

## Semantic Accuracy Bar

codegraph is not a compiler. Every supported language must give correct results for ordinary code,
using syntax and facts proven from source. It must not emulate the full language specification.

- Each resolution decision lives in one place that go-to-definition, references, and the detailed
  graph share:
  - bare-name lookup: `src/indexer/name-resolution.ts` and the hooks in
    `src/indexer/name-lookup-policies/`;
  - member selection: `src/indexer/member-selection.ts`, with language rules in the policies of
    `src/indexer/member-lookup-policies/`;
  - callable identity and accepted argument counts: `src/indexer/callable-identity.ts`, stored as
    `SymbolDef.callable`;
  - import specifier targets: `src/util/resolution/specifier-targets.ts`.
- Never add a resolution rule to one consumer. Add it to the shared module or the language policy, so
  every consumer gives the same answer.
- Compare names only through the language's identifier normalizer
  (`LanguageSupport.normalizeIdentifier`), including map keys, alias tables, Bloom and name-set
  prefilters, and receiver-binding checks. Keep the source spelling for ranges and output. Express
  a language difference as a `LanguageSupport` hook or table entry, not a `sup.id === "..."` branch
  in shared code.
- Each lookup reads only the binding kinds the language allows at that position: value, type, or
  namespace. Where the language separates them, a parameter, local, field, or property hides an
  alias or type only in expression position, and type positions skip value bindings. A
  declaration's own name is not a use, and a type parameter is a type binding scoped to its
  declaration.
- A table or prefilter inside one consumer (graph alias maps, callable-name sets, Bloom filters)
  may only skip candidates that the shared rule would also reject. It never selects a target.
- A new way to reach a declaration (an alias spelling, a mixin, an extension, an inherited member)
  also updates reference candidate collection. Until it does, `findReferences` reports `partial`.
- A fix for a call form adds or updates its cell in `tests/call-form-matrix/`, with the expected
  declaration and a same-named decoy. Regenerate `docs/coverage/call-forms.md` with
  `UPDATE_CALL_FORM_REPORT=1 npx vitest run tests/call-form-matrix.report.test.ts`.
- A fix for a wrong or missed answer adds the form for every supported language that has it,
  with the receiver's type declared in another file. Pin remaining failures with `@known-gap`.
- When a change alters resolved edges, regenerate `tests/snapshots/graph-edges` with
  `npm run graph:snapshot` and review the diff. Both local gates fail while the snapshot is stale.
- Regenerate `tests/snapshots/answers` with `npm run answers:snapshot` when goto/reference answers
  change. Classify every changed answer as fix, regression, conservative-loss, or unclear using
  base/head evidence; never regenerate to bless an unintended change.
- `npm run language-checks:check` (in both local gates) rejects new inline language-identity
  checks and stale entries in `scripts/language-check-baseline.json`. Move the language-specific
  operation into an existing language-owned row or policy, not a new identity wrapper or flag.
  After removing sites, run `node scripts/language-check-inventory.mjs --write-baseline`; it only
  shrinks an existing baseline. Preserve the plan's exact per-site exemptions.

- Required in every language that claims a capability:
  - Resolve common forms: imports and aliases; same-package, module, or namespace peers; members
    through proven receivers (`this`/`self`/`super`, a named type, a constructed local); and
    partial or extension owners where the language has them.
  - Count arguments with the shared callable rules: defaults, variadics, explicit receivers, and
    unknown spreads.
  - Never return a confident wrong answer: a wrong target, a false reference, a false call edge, or
    `complete` coverage when candidates were not checked.
- When proof is missing, return `not_found`, leave the call ambiguous, or report `partial`
  coverage with a reason. A miss is acceptable. A wrong answer is not.
- Out of scope. Document the limit instead of implementing it:
  - Expression type inference, such as C# `value.M()` extension dispatch, inferred return types,
    and generic or union result types. A local typed by the written return annotation of a
    callee that goto resolves (a single nominal type, or the matching position of a written
    result list) is in scope.
  - Overload ranking beyond arity, generic constraint solving, and logical equivalence of
    constraints.
  - Build-system membership (`.csproj`, Maven/Gradle, SwiftPM), macro or preprocessor expansion,
    reflection, and runtime metaprogramming.
- Triage review findings against this bar:
  - Fix in the current change: regressions it introduced, any confident wrong answer, and misses
    on common code.
  - For a rare language form, prefer the conservative fix: exclude the form or report `partial`.
    Do not model the full language rule.
  - A miss on a rare form that returns `not_found` or `partial` goes to its own issue or to the
    limits in `docs/language-parity.md`. It does not block the current change.
  - Before calling a finding a regression, or fixing it, run the same probe on the base build. A
    gap that the base build also shows goes to its own issue, not into the current change.
- Before adding a language-specific rule, confirm that it affects common code and fits an existing
  capability table or shared helper. If it needs type inference or cross-file data flow, stop and
  document the limit.
- When a gap is fixed in one language, check the same capability in the other supported languages.
- Include this bar in review acceptance criteria, so reviewers report wrong answers and
  common-code misses, not every language-specification gap.
- Add or widen a resolution rule only with evidence from real code: wrong or missed answers measured
  on a real-corpus differential, or a confident wrong answer (including a `safe` rename that breaks
  the program) in an ordinary form. A form found only by synthetic or adversarial probes gets the
  conservative answer (`partial` coverage, unsafe rename, or `not_found`) and a line in
  `docs/language-parity.md`, never a new rule. Reviews report such forms as P2 limits, not
  blockers, unless the change made the answer worse than the base build.
- Dynamic languages (Ruby, Python, PHP, JavaScript): do not model runtime dispatch, such as open or
  reopened classes, eigenclasses, mixin order, `method_missing`/`__getattr__`/`__call`, monkey
  patching, `send`/`getattr`/dynamic property access, or definition order. Resolve what syntax
  proves (lexical bindings, imports, a proven receiver's own declaration); where the receiver or
  owner is not proven, return `not_found` and keep the method's references `partial` with an
  unsafe rename.
- Stop a fix after one review round when the remaining findings are rare forms. Merge what is
  proven and record the rest as limits.

## Parsing and Language Support

- Tree-sitter is the only parser. Do not write TypeScript that decides whether text is a string,
  comment, escape, or block; those are tree nodes.
- Extract facts with tree-sitter queries (`.scm`). Prefer the upstream capture conventions
  (`tags.scm`: `@definition.*`, `@reference.*`; `locals.scm`: `@local.scope`, `@local.definition`,
  `@local.reference`). Limit per-language TypeScript to what queries cannot express, such as module
  path mapping and package units. That code works on nodes, never raw text.
- A query compiles once per process, and nesting a pattern under parents with many children costs
  compile time in every process that indexes the language (a nested Ruby `attr_*` pattern added
  about 20 ms). Prefer a root pattern with a predicate, and check the surrounding structure in the
  language hook.
- Before writing code for a syntax form, check whether the grammar parses it (ERROR/MISSING census).
  A clean parse: use the tree. An ERROR in a rare form: give the conservative answer (`partial`,
  `not_found`, rename unsafe). An ERROR in the feature's core syntax: choose explicitly between a
  pinned grammar fork (as with `tree-sitter-cpp`) and a scanner. A new text scanner needs explicit
  approval.
  The Rust engine has one: `facts/arms.rs` reads the arms of `#if` for C#, and may do so for C, C++ and Swift. Build
  nothing else on it without asking.
- A review fix must not add a new mechanism (a new scope model, classifier, or scanner) to cover a
  rare form. Use the conservative answer and add the form to the language's sample/edge corpus.
- Check semantics against the language's reference implementation (compiler, interpreter, or
  database) where one exists.
- The full local gate runs all native-required JavaScript tests. `npm run check:pr` runs selected
  native suites in native-required mode and selects them all for changes to the native code, package,
  or runner. `npm run test:fast` alone skips native-required coverage and is not a PR gate.

## Path, Cache, and Review Safety

- Path-bearing code MUST keep the requested logical root, resolved physical root, and owning Git
  repository distinct. Use logical paths for output, cache-relative values, and caller-facing
  results; use physical paths only for confinement and symlink validation.
- Carry the operation's path context: use logical spellings for output and diffs, verified physical
  paths for confinement, file keys for lookups, and the owning scope's relative codec for persisted
  keys and digests. Preserve the selected spelling beside its identity; never introduce a private
  case fold, realpath policy, or path-keyed cache outside the shared identity API. Any change in key
  meaning must prove warm/cold parity and invalidate or migrate incompatible persisted data.
  For deliberate identity operations not expressed by a shared helper, declare the identity a key
  uses with `// path-identity: KIND -- REASON` on the preceding line. `npm run path-identity:check`
  rejects new undeclared sites, stale annotations, and stale baseline entries.
- A path from Git MUST be classified as absolute or relative before resolving it. Preserve Git's
  path spelling when the Git cwd is an alias, and test aliases to repository roots and subdirectories.
- Git ignore changes MUST respect `.gitignore`, repository and configured excludes, nested
  submodule boundaries, source precedence, ignored ignore files, and directory rules. Extend the
  existing matcher rather than adding a second one, and test logical and physical paths.
- If a derived cached field changes behavior, invalidate existing snapshots by version or by
  fingerprinting every new input. Legacy snapshot migration MUST drop or recompute affected
  derived fields rather than relabel stale data as current.
- When indexed facts, graph construction, scope, resolution, classification, or export visibility
  changes, add `src/indexer/build-cache/epochs/core/<unique-slug>.txt` with a one-line reason;
  epoch slugs also match `[a-z0-9]+(-[a-z0-9]+)*`.
  A function-valued language behavior hook change also adds a record under `epochs/language/`.
  Never edit, remove, rename, or reuse an existing epoch entry or change the legacy numeric seeds.
  `npm run build` and `npm run typecheck` generate the ignored `epochs.generated.ts`; do not commit it.
  Epochs are equality tokens, not ordered counters. Library, core-package, and CLI builds embed the same values.
- Persist each per-file fact with its module and combine facts across files at query time. Never
  store an answer that depends on other files in one file's cache entry. A change to indexed facts
  needs a test that a warm build (disk and memory) matches a cold build after an edit, a delete, a
  rename back, and a restore.
- Every new per-index cache or global table that a detailed-graph pass can read registers its dependency key:
  record a per-file `module`/`syntax` key, a name key per lookup (misses included), a memo entry recorder, a
  language-wide key, or a doubt (`src/indexer/dependency-recorder.ts`), then classify the site in
  `scripts/graph-dependency-registry.json`. `npm run graph-deps:check` (in both local gates) type-checks `src/indexer`,
  `src/graphs`, and `src/util/resolution` and fails on an unregistered site: a collection keyed by or hung on a
  `ProjectIndex` (or keyed by one of its field types at module level), module-level or returned-closure state that a
  function mutates, a scan of `byFile` or `modules` (aliases included), a file-graph read, or a `node:fs` read in any
  import style; and on a stale entry or an unknown key kind or language family. State reached only through `this`
  and disk reads outside `node:fs` still need a reviewer.
- Performance must not regress. A change to indexing, incremental update, graph build, or reference
  lookup reports paired, interleaved base and head medians (at least five alternating rounds) on a
  large real project: cold build, no-change update, one-file update, and graph build. A head that
  is consistently slower beyond run-to-run noise blocks the change, like a wrong answer. Incremental
  work must grow with the changed files, not with project size. Measure once per change: in the
  review's performance lane, or by the implementer when the change has no review. Time nothing
  while another heavy job runs, and do not time changes that touch none of these paths.
- Before extracting an archive, validate its verified location, entry paths, and entry types.
  Reject links and special files before extraction. Report a missing executable as an environment
  failure, not invalid input.
- A worker-pool test MUST build `dist` first and verify the actual worker path. A bare
  `npx vitest run` can silently disable workers when the compiled worker file is absent.
- Review every PR that changes answers, resolution, indexing, caching, incremental updates, graph
  output, or a hot path with the `codegraph-pre-merge` workflow (see `CONTRIBUTING.md`), using
  `mode: "refactor"` for behavior-preserving refactors. Docs-only, test-only, CI, release-tooling,
  and lockfile changes need `npm run check:pr` and a diff read, not that workflow. Maintain the
  workflow like code: fix its defects and cost, and add a check to it when it misses a real defect.
- Measure each answer change once and reuse the result. The answer and graph snapshots (fixtures and
  pinned corpora) are the record of what changed; the answer ledger (`npm run answers:ledger`)
  reruns and classifies only the changed targets. Workers, review lanes and maintainers read these
  results; they do not enumerate answers again or build ad hoc copies of a corpus.
- Never build, check, test or run third-party project code on the host or in WSL: no `cargo`, `go`, `dotnet`,
  `npm install`, `make`, `cmake`, corpus scripts or built binaries. Index, read and parse only. A compile check
  goes through `npm run corpus:compile -- <go|rust> <tree>` on a tree from a pinned commit.
- Run one `codegraph-pre-merge` review per change. Verify a fix round by rerunning the reviewer's
  repros and the answer ledger against base on the fixed head. Also run a focused `mode: "fixes"`
  review if the round changes answers outside its findings, adds a mechanism, cache or memo, the
  first review was incomplete, or a merge needed a semantic conflict fix.
- A textual-only rebase needs the merge gate (`npm run check:pr`) and green CI on the exact head,
  not a new review unless snapshots or the ledger differ outside generated documentation. Build
  one baseline checkout per base commit and reuse it; never rebuild a checkout a running job reads.
