# Independent Go answers

The Go compiler's own type checker says what every name in these projects refers to. The scorer asks Codegraph the same questions and compares.

## What counts now

Every listed site of a partial reference list must belong to its target; missing uses are allowed. `wrongPartialSites` counts wrong sites, not lists. A safe preview must cover its linked declarations and uses, still type-check and preserve every binding of both spellings, including in unedited files. A different binding or new error is `falseSafe`; `unknownReasons` counts checks the judge cannot decide, such as a declaration outside the checked build.

The judge chooses available names from the same scope, intervening scopes, free reads, other files or packages and dot imports, plus a builtin and a keyword. It also tries a fresh name. Small projects get all challenges and each safe preview runs alone. Gin gets challenges at 24 hash-selected declarations per view; disjoint previews run together with up to five hash-selected isolated controls per view. The isolated verdict wins. The audit measures misses on these controls only, not a bound on other interactions.

On Gin's four builds, each in production and test views, the grouped checks missed zero false-safe requests in 40 isolated controls on the current engine and zero in 40 on the Rust engine. Both found the same four method renames that break external interface contracts in each test view.

## Historical results

Gin, default build with tests:

|  Right | Wrong | Missing | Correct refusal | Project claim for no project target | False complete | False safe |
| -----: | ----: | ------: | --------------: | ----------------------------------: | -------------: | ---------: |
| 29,817 |     5 |   7,859 |          13,241 |                                   0 |              9 |          0 |

- **Wrong:** go-to-definition opens another declaration. **Missing:** it finds nothing where the compiler has an answer.
- **False complete:** a reference list is called complete but differs from the compiler's. **False safe:** a rename is called safe but would not edit every use.

Remaining causes, as distinct source positions over all projects and build configurations:

| Cause                                  | Wrong | False complete | Smallest example                                                                                                   |
| -------------------------------------- | ----: | -------------: | ------------------------------------------------------------------------------------------------------------------ |
| Embedded field conflated with its type |    17 |             24 | [`relations`](cases/relations): the key in `Outer{Middle: ...}` opens the type `Middle`, not the field of `Outer`. |
| Package clause treated as a name use   |     3 |              0 | [`package-clause`](repros/package-clause): `package same` opens `var same`.                                        |

The projects under `repros` and `cases` also hold forms that were wrong before and are fixed now: a reused variable in `value, err := read()`, `compute := compute(x)`, and a standard-library import that matched a project file.

## Regeneration

Regenerate the corpus and compare a built engine against it:

```sh
node scripts/accuracy/go/generate.mjs <pinned-corpora>
node scripts/accuracy/go/prove-gate.mjs
node scripts/accuracy/go/score.mjs <dist> <pinned-corpora> <report.json.gz> [small|gin|project-id]
node scripts/accuracy/shared/gate.mjs <base.json.gz> <report.json.gz> [reviewed.json]
```

Both generation and scoring require Docker and the pinned `gin` checkout in `scripts/benchmarks/corpus.json`. The scorer checks every selected build in the sealed runner, not just the default one. `prove-gate.mjs` checks an untouched capture, a fresh control and a keyword. Maintainers run corpus work under the shared heavy lock.

Keep a compressed score for the same inputs as the baseline. The [claim gate](../typescript/README.md#how-to-compare-runs) exits nonzero on each unreviewed lost right answer or new wrong claim; totals do not matter. `reviewed.json` has the decisions for the current-to-Rust comparison of the small set and of `gin`.

## Data and scoring

[`answers/manifest.json`](answers/manifest.json) identifies each source revision, input digest, collector digest, build configuration and SHA-256 of the uncompressed answer text. The scorer rejects a substituted answer even if its shape and counts still fit. The 27 retained gzip documents cover 22 inputs with 50,214 production and 203,389 test-view positions. A test view includes its production context.

Each document contains a sorted project-relative file table. Positions are triples of file-table index and 1-based physical line and UTF-16 column. Identifier rows label declarations, uses, dual-role embeds, package qualifiers, members, keys, labels, blanks and package clauses.

Negative answers carry explicit reasons; selectors include the full `go/types` index path and the project anchors for its embedded fields. Type-switch case objects have separate case anchors and share the source declaration spelling; implicit import names are anchored at their import literals. Struct tags produce no identifier sites.

The compiler cites separate value/pointer interface implementations for project-declared named types and concrete named instantiations encountered in checked code, with the corresponding project method pairs. The scorer connects those pairs and embedded type/field spellings when checking exact rename edits. An exact safe preview is evidence about the checked input and rename model, not proof for every build, downstream package or dynamic use.

The scorer compares exact declaration positions, not names, lines alone or engine agreement. A complete reference list is checked for a wrong target, missing sites or extraneous sites; an unsafe preview is not charged as a false `safe`. Correct refusal, missing and a project target claimed for a compiler-negative site remain separate. Raw results include positions for every wrong and every false completeness or safety claim.

A source audit selected 30 Gin default production sites by sorting the SHA-256 of `go-truth-826:<file>:<line>:<column>` and taking the first 30. Reading the source at those sites and their target locations confirmed 23 bindings or declarations and seven negatives, including builtins, a package clause, and the external `(*http.Request).ParseForm`. The audited rows match the checked-in archive.

## Sandbox and limits

`corpus:compile -- go-answers` uses the existing sealed runner with a pinned Linux/amd64 image (Go 1.27.5). Dependency preparation archives only `go.sum`, downloads explicit locked versions with checksum verification and runs no project code. The offline stage uses a non-root user, dropped capabilities, no bind mounts, a read-only root and dependency volume, tmpfs scratch and resource limits.

Only the in-repository collector is built and run. It uses `go list` for membership and standard-library `go/types` for checking source, including internal/external test variants. No corpus binary or Go test is built or run; cgo is disabled. `go-run` does run a tree, and is only for the [programs that this repository generates](../../../CONTRIBUTING.md#combine-the-forms-of-a-name). Invalid paths, invalid records and stdout beyond 16 MiB fail the command rather than yielding partial answers.

The rename check accepts identifier replacements, not arbitrary rewrites. It changes the parsed identifiers, preserving source positions, and repeats checking of the selected packages against the unchanged dependency set. It compares `go/types` definitions and uses, not runtime reflection, downstream callers, link output or the behavior of tests.

Gin retains the default and `nomsgpack` views, plus `jsoniter` and `sonic`. Each of the latter tags has a distinct wrong position in its own `codec/json/<tag>.go` package clause, and each misbinds the shared clause in `codec/json/api.go`. Dropping `appengine` and `go_json` loses no distinct wrong answer, false completeness claim or false safety claim.

The fixtures also exercise both `small` and `alternate` arms. These are explicit Linux/amd64 views, not all platform, toolchain or tag combinations.

Unchecked packages are recorded with their file set and failure stage, including intentional type errors and the legacy mixed/relative-import Go sample layout. Valid sibling packages and separate sample subsets are retained. There is no truth for unselected or ill-typed files, and the implementation census does not enumerate arbitrary unnamed types or external interfaces.
