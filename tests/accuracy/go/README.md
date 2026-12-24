# Independent Go answers

Regenerate the corpus and compare a built engine against it:

```sh
node scripts/accuracy/go/generate.mjs <pinned-corpora>
node scripts/accuracy/go/score.mjs <dist> <pinned-corpora> <report.json.gz>
```

The first command requires Docker and a clean `gin` checkout at the pin in `scripts/benchmarks/corpus.json`. The scorer takes an optional project ID after the report path and uses scratch copies of exactly the files the compiler checked. Maintainers run full corpus work under the shared heavy lock.

## Data and scoring

[`answers/manifest.json`](answers/manifest.json) identifies each source revision, input digest, collector digest and build configuration. The 29 gzip documents and manifest total 2,525,594 bytes and were identical across two complete regenerations. The 22 inputs provide 75,050 production and 305,237 test-view positions; a test view includes its production context, and positions are counted separately in each configuration.

Each document contains a sorted project-relative file table. Positions are triples of file-table index and 1-based physical line and UTF-16 column. Identifier rows label declarations, uses, dual-role embeds, package qualifiers, members, keys, labels, blanks and package clauses.

Negative answers carry explicit reasons; selectors include the full `go/types` index path and the project anchors for its embedded fields. Type-switch case objects have separate case anchors and share the source declaration spelling; implicit import names are anchored at their import literals. Struct tags produce no identifier sites.

The compiler cites separate value/pointer interface implementations for project-declared named types and concrete named instantiations encountered in checked code, with the corresponding project method pairs. The scorer connects those pairs and embedded type/field spellings when checking exact rename edits. An exact safe preview is evidence about the checked input and rename model, not proof for every build, downstream package or dynamic use.

The scorer compares exact declaration positions, not names, lines alone or engine agreement. A complete reference list is checked for a wrong target, missing sites or extraneous sites; an unsafe preview is not charged as a false `safe`. Correct refusal, missing and a project target claimed for a compiler-negative site remain separate. Raw results include positions for every wrong and every false completeness or safety claim.

A source audit selected 30 Gin default production sites by sorting the SHA-256 of `go-truth-826:<file>:<line>:<column>` and taking the first 30. Reading the source at those sites and their target locations confirmed 23 bindings or declarations and seven negatives, including builtins, a package clause, and the external `(*http.Request).ParseForm`. The audited rows match the checked-in archive.

## Sandbox and limits

`corpus:compile -- go-answers` uses the existing sealed runner with a pinned Linux/amd64 image (Go 1.27.5). Dependency preparation archives only `go.sum`, downloads explicit locked versions with checksum verification and runs no project code. The offline stage uses a non-root user, dropped capabilities, no bind mounts, a read-only root and dependency volume, tmpfs scratch and resource limits.

Only the in-repository collector is built and run. It uses `go list` for membership and standard-library `go/types` for checking source, including internal/external test variants. No corpus binary or Go test is built or run; cgo is disabled. Invalid paths, invalid records and stdout beyond 16 MiB fail the command rather than yielding partial answers.

Gin has default, `appengine`, `go_json`, `jsoniter`, `nomsgpack` and `sonic` configurations. The fixtures also exercise both `small` and `alternate` arms. These are explicit Linux/amd64 views, not all platform, toolchain or tag combinations.

Unchecked packages are recorded with their file set and failure stage, including intentional type errors and the legacy mixed/relative-import Go sample layout. Valid sibling packages and separate sample subsets are retained. There is no truth for unselected or ill-typed files, and the implementation census does not enumerate arbitrary unnamed types or external interfaces.

## Main baseline

The [26,998-byte report](main-826.json.gz) scores engine revision `cd744f467d98548254b89f9ebcf858d36b3438a3`. It contains all 36 scored views, with the full wrong-answer, false-complete and false-safe records under `reports` and the deduplicated positions and their affected views under `groups`.

| Scope                     |       Right |   Wrong |    Missing | Correct refusal | Project claim for no project target | False complete | False safe |
| ------------------------- | ----------: | ------: | ---------: | --------------: | ----------------------------------: | -------------: | ---------: |
| Gin default, production   |       8,572 |      36 |        928 |           2,868 |                                  12 |              7 |          5 |
| Gin default, tests        |      29,703 |     116 |      7,862 |          13,182 |                                  59 |             41 |         32 |
| Gin, all production views |      51,369 |     216 |      5,549 |          17,175 |                                  76 |             42 |         30 |
| Gin, all test views       |     177,971 |     696 |     47,098 |          78,959 |                                 357 |            246 |        192 |
| Repository fixtures       |         546 |      19 |         39 |             217 |                                   0 |             29 |          2 |
| **All views**             | **229,886** | **931** | **52,686** |      **96,351** |                             **433** |        **317** |    **224** |

Of 65,811 reference queries, 55,527 claimed complete, 5,388 were partial and 4,896 were unavailable. Of 61,540 rename queries, 53,987 safe previews matched the checked edit set, 224 safe previews did not, 5,200 refused, and 2,129 were unavailable. No preview threw an unexpected error.

| Cause                                        | Wrong or unsupported project claim | False complete | False safe | Minimal reproduction on the baseline                                                                                                                                      |
| -------------------------------------------- | ---------------------------------: | -------------: | ---------: | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Reused short-declaration variable replaced   |                                852 |            192 |        192 | [`short-declarations`](repros/short-declarations): the `err` in `value, err := read()` opens the LHS instead of the named result.                                         |
| External import matched a project file       |                                425 |              0 |          0 | [`external-qualifier`](repros/external-qualifier): `path/filepath` matches `path.go`, then `filepath.Dir` opens `fs.go`; `errors.New` opens the `New` in `errors.go`.     |
| Embedded field conflated with its type       |                                 60 |             93 |          0 | [`relations`](cases/relations): the key in `Outer{Middle: ...}` opens the `Middle` type, not the embedded field declared on `Outer`.                                      |
| Short declaration visible in its initializer |                                 19 |             32 |         32 | [`lexical`](cases/lexical): `compute := compute(x)` opens the new local from the RHS; the former function's reference list misses the call and both renames claim safety. |
| Package clause treated as a variable use     |                                  8 |              0 |          0 | [`package-clause`](repros/package-clause): `package same` opens `var same` although the clause binds no object.                                                           |

The `filepath.Dir` error reproduces at Gin `context.go:744:18` and `context_test.go:253:32`. The smaller [no-path-decoy control](cases/external-selector) correctly refuses the selector; the extra file match, not just the existence of a same-named function, is material. The same-name parameter/type claim did not reproduce: in the lexical fixture, both written `*Token` annotations open the top-level type, and the body uses open the parameter.
