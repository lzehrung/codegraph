# Independent Go answers

The Go compiler's own type checker says what every name in these projects refers to. The scorer asks Codegraph the same questions and compares.

## Current results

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
node scripts/accuracy/go/score.mjs [--compile] <dist> <pinned-corpora> <report.json.gz>
```

`--compile` also applies every safe rename of the default build to a copy of its project and compiles the copy in the sealed container. The report lists those that add an error under `breaks`. A project that does not compile without a rename has no such list.

The first command requires Docker and a clean `gin` checkout at the pin in `scripts/benchmarks/corpus.json`. The scorer takes an optional project ID after the report path and uses scratch copies of exactly the files the compiler checked. Maintainers run full corpus work under the shared heavy lock.

## Data and scoring

[`answers/manifest.json`](answers/manifest.json) identifies each source revision, input digest, collector digest and build configuration. The 27 retained gzip documents and manifest total 1,690,001 bytes; the retained documents matched byte-for-byte across two sealed regenerations. The 22 inputs provide 50,214 production and 203,389 test-view positions. A test view includes its production context.

Each document contains a sorted project-relative file table. Positions are triples of file-table index and 1-based physical line and UTF-16 column. Identifier rows label declarations, uses, dual-role embeds, package qualifiers, members, keys, labels, blanks and package clauses.

Negative answers carry explicit reasons; selectors include the full `go/types` index path and the project anchors for its embedded fields. Type-switch case objects have separate case anchors and share the source declaration spelling; implicit import names are anchored at their import literals. Struct tags produce no identifier sites.

The compiler cites separate value/pointer interface implementations for project-declared named types and concrete named instantiations encountered in checked code, with the corresponding project method pairs. The scorer connects those pairs and embedded type/field spellings when checking exact rename edits. An exact safe preview is evidence about the checked input and rename model, not proof for every build, downstream package or dynamic use.

The scorer compares exact declaration positions, not names, lines alone or engine agreement. A complete reference list is checked for a wrong target, missing sites or extraneous sites; an unsafe preview is not charged as a false `safe`. Correct refusal, missing and a project target claimed for a compiler-negative site remain separate. Raw results include positions for every wrong and every false completeness or safety claim.

A source audit selected 30 Gin default production sites by sorting the SHA-256 of `go-truth-826:<file>:<line>:<column>` and taking the first 30. Reading the source at those sites and their target locations confirmed 23 bindings or declarations and seven negatives, including builtins, a package clause, and the external `(*http.Request).ParseForm`. The audited rows match the checked-in archive.

## Sandbox and limits

`corpus:compile -- go-answers` uses the existing sealed runner with a pinned Linux/amd64 image (Go 1.27.5). Dependency preparation archives only `go.sum`, downloads explicit locked versions with checksum verification and runs no project code. The offline stage uses a non-root user, dropped capabilities, no bind mounts, a read-only root and dependency volume, tmpfs scratch and resource limits.

Only the in-repository collector is built and run. It uses `go list` for membership and standard-library `go/types` for checking source, including internal/external test variants. No corpus binary or Go test is built or run; cgo is disabled. Invalid paths, invalid records and stdout beyond 16 MiB fail the command rather than yielding partial answers.

Gin retains the default and `nomsgpack` views, plus `jsoniter` and `sonic`. Each of the latter tags has a distinct wrong position in its own `codec/json/<tag>.go` package clause, and each misbinds the shared clause in `codec/json/api.go`. Dropping `appengine` and `go_json` loses no distinct wrong answer, false completeness claim or false safety claim.

The fixtures also exercise both `small` and `alternate` arms. These are explicit Linux/amd64 views, not all platform, toolchain or tag combinations.

Unchecked packages are recorded with their file set and failure stage, including intentional type errors and the legacy mixed/relative-import Go sample layout. Valid sibling packages and separate sample subsets are retained. There is no truth for unselected or ill-typed files, and the implementation census does not enumerate arbitrary unnamed types or external interfaces.
