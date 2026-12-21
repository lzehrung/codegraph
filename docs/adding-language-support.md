# Adding language support

Follow this checklist in order when adding or changing a supported language. For semantic accuracy, parsing, and epoch rules, follow [AGENTS.md](../AGENTS.md) instead of repeating them here.

## 1. Define scope and grammar census

- Choose full source-language support or graph-only support.
- Check how the Tree-sitter grammar parses target syntax forms (ERROR and MISSING census) before writing rules. Run `npm run census:edge-corpus` for existing edge corpora.
- List claimed syntax forms and intentional limits in `docs/language-parity.md` and `docs/scenario-catalog.md`.

## 2. Add fixtures and edge corpus

- Add edge-corpus scenarios under `tests/edge-corpus/<language>/` first, including the rare forms you will not support (markers in [tests/edge-corpus/README.md](../tests/edge-corpus/README.md)).
- Add realistic sample files under `tests/samples/<language>/`.
- Add or extend `tests/languages/<language>.test.ts` with inclusion and exclusion cases (including a same-named decoy).
- For syntax permutations, extend `tests/import-binding-regressions.test.ts` or `tests/resolution.test.ts`.
- Update `tests/project-file-discovery.test.ts` if file discovery patterns change.

## 3. Wire registration and native grammar

- Add the grammar dependency in `packages/codegraph-native/Cargo.toml` and update `packages/codegraph-native/Cargo.lock`.
- Register the language ID in `packages/codegraph-native/src/languages.rs` (`lib.rs` only delegates) and add a smoke test.
- Add `src/languages/definitions/<language>.ts` and register it in `src/languages/all.ts`.
- Export support from `src/languages.ts` when needed on the public surface.
- Add file extensions to `DEFAULT_PROJECT_PATTERNS` in `src/util/project-files.ts`.
- Confirm `src/bootstrap/tree-sitter-languages.ts` derives the chunking config.
- Update CLI help in `src/cli/help.ts`, `src/cli/chunk.ts`, or `src/cli/options.ts` only if a language override cannot derive from registered configs.
- Rebuild the native addon and project before running parity tests:

```bash
npm run build:native
npm run build
```

## 4. Write queries

- Add `imports`, `exports`, `locals`, and `importBindings` Tree-sitter queries in the language definition, matching real grammar node names.
- Use the capture vocabulary in `src/languages/graph-captures.ts` (`@stmt` and `@from` required; optional `@alias`, `@wild`, `@iname`, `@def`, `@ns`, `@type_kw`).
- Reuse helpers in `src/languages/definitions/shared.ts`, `js-family.ts`, and `c-family.ts` before adding new code.
- Keep cross-language data in subsystem tables, not inline language-ID checks:
  - `src/util/trivia-tables.ts`
  - `src/util/member-access-tables.ts`
  - `src/util/dynamic-import-tables.ts`
  - `src/indexer/scope-nodes.ts`
  - `src/indexer/declaration-visibility.ts`
  - `src/indexer/import-resolution-tables.ts`
  - `src/indexer/imports/import-binding-tables.ts`
  - `src/languages/callable-arity.ts`
  - `src/document-links/html-forms.ts`
- Set `membersAreImplicitlyInScope: true` only when bare member names resolve inside a type body.
- Pass `ParsedFileContext.sup` or its language ID after parsing; do not re-infer language from the file extension (`.h` can be C or C++).

## 5. Wire policies, hooks, and resolution

- Add `classifyDefinition`, `isDeclarationName`, and scope helpers in the language definition.
- Add statement parsers in `src/languages/import-statement-parsers.ts` only when a query captures whole statements.
- Put bare-name lookup rules in `src/indexer/name-lookup-policies/` (called by shared `src/indexer/name-resolution.ts`).
- Put member lookup rules in `src/indexer/member-lookup-policies/` (using `MemberLookupDeps`, no navigation imports).
- Normalize import bindings into `ImportBinding` behind `src/indexer.ts`. Store external names in `ExportEntry.exportedAs` and short names in `target.localName`.
- Extend `src/graphs.ts` or `src/util.ts` only where resolution needs it. For wildcard imports, expand to multiple edges; for single-target picks, sort deterministically.
- For statically provable dynamic loaders, add an adapter in `src/util/dynamic-import-tables.ts` (run by `src/util/specifiers.ts`).
- If a language allows multiple packages or namespaces per file, index per package or namespace entry.
- Add cache epoch records under `src/indexer/build-cache/epochs/core/` and, for behavior-hook changes, `epochs/language/`. See [AGENTS.md](../AGENTS.md#path-cache-and-review-safety).

## 6. Run shared semantic and native tests

Add coverage in:

- `tests/goto.test.ts`
- `tests/references.test.ts`
- `tests/native-semantic-parity.test.ts`
- `tests/native-parser-ownership.test.ts`
- `tests/graph-navigation-parity.test.ts` (verifies navigation and detailed graph agree)

Verify `sourceTooLarge` skips, `queryFailure` reports, missing-addon errors, and cold vs warm cache parity. Run:

```bash
npx vitest run tests/languages/<language>.test.ts
npx vitest run tests/goto.test.ts tests/references.test.ts tests/native-semantic-parity.test.ts tests/native-parser-ownership.test.ts tests/graph-navigation-parity.test.ts
npm run graph:snapshot
npm run answers:snapshot
```

The maintainer merge runs `npm run check:pr` on the final head; see [CONTRIBUTING.md](../CONTRIBUTING.md#local-checks-and-ci).

Review every diff in `tests/snapshots/graph-edges/` and `tests/snapshots/answers/`. Classify answer changes against base and head before committing.

## 7. Update documentation

Update in the same change:

- `docs/language-parity.md`
- `docs/scenario-catalog.md`
- `README.md` (supported language lists)
- `codegraph-skill/codegraph/SKILL.md` (if agent-facing capabilities changed)

Do not claim support until docs, fixtures, and checks agree.
