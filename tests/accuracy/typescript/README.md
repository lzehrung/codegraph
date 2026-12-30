# Independent TypeScript answers

The TypeScript compiler gives every identifier in these projects a verdict, and Codegraph's go-to-definition, references and rename preview are scored against it. Comparing one engine with another cannot show an answer that was always wrong; this can.

## How to compare runs

Use the same project selection and answer files on both engines. Keep the first compressed score as the baseline. `small` selects the fixtures and the short programs; `hono`, `zod`, `semver` and `programs` are separate selections.

```sh
node scripts/accuracy/typescript/score.mjs <base-dist> <pinned-corpora> base.json.gz small
node scripts/accuracy/typescript/score.mjs <new-dist> <pinned-corpora> run.json.gz small
node scripts/accuracy/shared/gate.mjs base.json.gz run.json.gz [reviewed.json]
```

The gate works with all three scorers. It prints one JSON object per lost right answer or new wrong claim and exits nonzero if any remain. An optional reviewed file is a JSON array of those exact objects, each with a nonempty `reason`. A reason covers only that project, build tags and view, file, line, column, question and, where present, site or proposed name. One reason can cover many declarations: `places` then holds their lines and columns by file, and the entry counts for them in every build and view and for every proposed name. A win elsewhere never cancels a loss. The older baseline below predates the claim ledger and cannot be used as gate input.

For the current-to-Rust comparison, pass `tests/accuracy/typescript/reviewed.json` as the last argument. It fits a full Rust run against a baseline of today's engine from the same scorer, with `--sample-renames` for `hono` and `zod`. It lists individual decisions, not approved totals or patterns. For example, the compiler resolves the quoted keys of zod's `R["_meta"]` and `R["_schema"]` to the registry fields. Those exact reads are accepted. A different extra site on the same list still fails. Genuine losses, including useful renames now refused, remain visible.

## What counts now

- Check every reported reference, including in a partial list. Omissions are allowed only in partial lists. `wrongPartialSites` counts proven extras; an undecidable same-name use counts in `unknownSites`, not as a proven reference.
- A use can lead to a declaration whose own list in the compiler leaves it out: `type Shape` beside `const Shape` lists only the places that mean the type. The reverse exists as well. Listing such a use is accepted, and an engine neither wins nor loses it.
- Apply every safe preview, even when it matches the compiler's own edits. Compare diagnostics and what every identifier spelling either name refers to in **all** input files, mapping positions back through the edits. New errors, damaged keys, unrelated edits or changed bindings count as `falseSafe`. `exact` and `equivalent` require the effects to pass; `unknownReasons` counts remaining doubts such as an untyped receiver.
- Alongside a fresh name, challenge each declaration with available names from its scope, an intervening scope, a free read it could capture, a sibling file and a shared star export, plus a reserved word. Equal spellings are asked only once. Large projects use 24 declarations ranked by a hash of source position and name, independent of engine answers.
- A response can refuse a rename just because it omitted candidate tests. `safeApartFromTestLimit` counts those offers, fresh-name offers, failures and unknowns separately. The judge requires a fresh or refreshed response, no conflict or omitted edit, and just the candidate-test limit in the unsafe sites. It checks the returned edits without changing the engine or its limits. These are **not** user-visible safe previews: the engine may skip later checks after a refusal. `safe` excludes them; the total `falseSafe` includes failures in both groups. Claims distinguish `rename` from `renameApartFromTestLimit`.
- Small previews run alone. On large projects the judge groups disjoint edits and splits failures. `audit` compares up to 40 hash-selected grouped requests per project with isolated checks and uses the isolated verdicts. Groups can hide interacting errors outside the sample: the two-rename `keyof` control in `breaks.test.ts` exposes two misses out of two.

On each of Hono and zod, the full Rust run and the sampled current-engine run each had zero missed failures in 40 isolated controls. One Hono current-engine control went the other way: a group reported a failure that disappeared in isolation. These are sample counts, not a guarantee for the other groups.

This checks the selected sources, not external consumers, generated names or arbitrary runtime behavior. Diagnostics are compared by code and mapped location; an existing error can mask another of the same code there.

## Historical main baseline

Engine revision `1ce207c2f665ddb04be989886c6a0c78318731bf`, judged by TypeScript 5.9.3.

### Go to definition

| Project                            | Identifiers |  Right | Wrong | Missing | Correct refusal | Project claim for no project target | Compiler cannot say |
| ---------------------------------- | ----------: | -----: | ----: | ------: | --------------: | ----------------------------------: | ------------------: |
| hono `src`, with tests             |     134,813 | 79,486 |   372 |  17,048 |          15,321 |                                  13 |              22,573 |
| zod `packages/zod/src`, with tests |     172,592 | 70,819 | 3,179 |  68,519 |           8,252 |                                   1 |              21,822 |
| 64 small scenarios of this repo    |       2,087 |  1,546 |    44 |     144 |             113 |                                   0 |                 240 |

- **Wrong** is an answer the compiler rejects. 2,894 of the 3,595 wrong answers are one choice: an `import * as ns` name answers with the module's first export. `tests/handles.test.ts` asserts that behaviour, but `docs/language-parity.md` does not document it, so it counts as wrong here.
- **Missing** is no answer where the compiler has one: 42,759 property accesses, 16,500 declarations (such as object and type-literal properties), 12,560 other uses, 8,075 object keys, 3,288 type names, 2,218 JSX tags and 311 others. These are coverage gaps and are not grouped by cause.
- **Compiler cannot say** covers values typed `any`, names from packages that are not installed, and similar cases. They are never counted as right or wrong.

### References and renames

A reference list is **false complete** when Codegraph calls it complete and it differs from the compiler's list. A rename preview is **false safe** when Codegraph calls it safe and applying it breaks or changes the program.

The compiler's own rename can break a program as well: `keyof`, a mapped type or an assignment between two types can need a member that nothing there spells. The historical report lists new errors under `breaks`. It checked disjoint edits together and split only groups with errors.

| Project  | Complete lists | False complete | Exact renames | Harmless differences | Refused | No handle | Compiler cannot say | False safe |
| -------- | -------------: | -------------: | ------------: | -------------------: | ------: | --------: | ------------------: | ---------: |
| hono     |         17,397 |            106 |             0 |                    0 |  18,044 |     6,697 |                   0 |          0 |
| zod      |         11,927 |            571 |             0 |                    0 |  18,498 |    13,672 |                   0 |          0 |
| fixtures |            694 |             26 |           614 |                   19 |     108 |       148 |                   2 |         10 |

**Rename preview never says safe on hono or zod.** A project with more than 100 test files makes every preview unsafe with `Candidate test scan exceeded the response limit`, even for a local variable (`src/agent/candidate-tests.ts`, `limit = 100`). To see what that hides, the two projects were scored again with the limit removed from a scratch copy of the engine. This is a diagnostic, not the score:

| Without the limit | Exact renames | Harmless differences | Refused | No handle | Compiler cannot say | False safe |
| ----------------- | ------------: | -------------------: | ------: | --------: | ------------------: | ---------: |
| hono              |        15,676 |                   78 |   2,249 |     6,697 |                   7 |         34 |
| zod               |        10,648 |                    2 |   7,406 |    13,672 |                   0 |        442 |

Fixing the limit without fixing the causes below would turn 476 refusals into false safe answers.

## Causes

Positions are counted once per project. The rows start with the most ordinary code.

| Code                                                                                | Wrong or unsupported project claim | False complete | False safe | False safe on hono and zod without the limit | Minimal project                                                         |
| ----------------------------------------------------------------------------------- | ---------------------------------: | -------------: | ---------: | -------------------------------------------: | ----------------------------------------------------------------------- |
| Two `for` loops use the same variable name; uses go to the other loop               |                                 56 |              2 |          0 |                                            2 | [for-loop-variable](repros/for-loop-variable)                           |
| A value and a type share a name (`const x` and `type x = typeof x`)                 |                                  6 |            213 |          1 |                                          418 | [value-and-type-same-name](repros/value-and-type-same-name)             |
| A member of an inline type literal goes to the enclosing or another declaration     |                                437 |            345 |          2 |                                            0 | [type-literal-member](repros/type-literal-member)                       |
| `import * as ns` or `export * as ns` answers with the first export                  |                              2,894 |             14 |          0 |                                            0 | [namespace-name](repros/namespace-name)                                 |
| An export renamed with `as` and used through a namespace (`z.string()`) is left out |                                  0 |             63 |          0 |                                            0 | [export-alias-through-namespace](repros/export-alias-through-namespace) |
| The name before `as` goes to a same-named binding of the importing file             |                                 21 |              0 |          0 |                                            0 | [specifier-source-name](repros/specifier-source-name)                   |
| A parameter name inside a function type is taken for an outer variable              |                                 21 |             14 |          0 |                                            0 | [signature-parameter-name](repros/signature-parameter-name)             |
| A lower-case JSX tag goes to a local variable of the same name                      |                                 78 |             23 |          0 |                                           23 | [jsx-intrinsic-tag](repros/jsx-intrinsic-tag)                           |
| `B` in `A.B` goes to another `B` in a type or `extends` clause                      |                                 89 |              8 |          0 |                                            8 | [qualified-type-name](repros/qualified-type-name)                       |
| Overload signatures: lists miss calls and a rename changes one signature            |                                  0 |             10 |          2 |                                           14 | [overload-signatures](repros/overload-signatures)                       |
| Declarations merged by module augmentation or a reopened namespace are split        |                                  0 |              5 |          2 |                                            6 | [merged-declarations](repros/merged-declarations)                       |
| A CommonJS export is renamed on one side of its key                                 |                                  0 |              0 |          2 |                                            0 | [commonjs-destructured-rename](repros/commonjs-destructured-rename)     |
| `const { a } = namespaceObject` is not counted as a use                             |                                  0 |              3 |          0 |                                            3 | [namespace-member-destructuring](repros/namespace-member-destructuring) |
| Keys of a parameter's default object go to the function                             |                                  2 |              0 |          0 |                                            0 | [parameter-default-key](repros/parameter-default-key)                   |
| A class expression's own name captures the variable it is assigned to               |                                  1 |              2 |          0 |                                            2 | [class-expression-name](repros/class-expression-name)                   |
| A class inside a `namespace` captures a top-level or imported name                  |                                  2 |              1 |          1 |                                            0 | [sibling-namespace-class](repros/sibling-namespace-class)               |
| Nested namespaces declare a function of the same name                               |                                  1 |              0 |          0 |                                            0 | [nested-namespace-member](repros/nested-namespace-member)               |
| A function's name equals its parameter's name                                       |                                  1 |              0 |          0 |                                            0 | [function-name-and-parameter](repros/function-name-and-parameter)       |

Each directory under `repros/` shows the failure on the baseline, with two exceptions that only refuse: [type-reexport-rename](repros/type-reexport-rename) (`export type { X } from` makes the preview unsafe) and [rename-test-cap](repros/rename-test-cap) (add 101 files named `t0.test.ts` to `t100.test.ts`, of any content, to see the refusal).

### The ten false safe renames, applied

Each preview was applied to a copy of its fixture, and the copy was type-checked before and after.

| Renamed                                     | Errors before → after | What breaks                                                                     |
| ------------------------------------------- | --------------------: | ------------------------------------------------------------------------------- |
| `count`, CommonJS export                    |                 4 → 4 | No error (unchecked JavaScript). The importer reads a key that is not exported. |
| `localFunction`, CommonJS export            |                 0 → 0 | No error (unchecked JavaScript). The imported function is `undefined`.          |
| `A`, a namespace declared twice             |                 1 → 1 | No new error. Only one of the two declarations is renamed.                      |
| `OrderLine`, a merged interface             |                 2 → 4 | `Property 'itemKey' does not exist on type 'ChildLine'`                         |
| `B`, a reopened namespace                   |                 1 → 2 | `Property 'one' does not exist on type 'typeof B'`                              |
| `Repo`, beside a class in another namespace |                 0 → 1 | `Cannot find name 'Repo'`                                                       |
| `save`, a type-literal member               |                 0 → 1 | `Property 'save' does not exist`                                                |
| `close`, a type-literal member              |                 0 → 1 | `Property 'close' does not exist`                                               |
| `format`, first overload signature          |                 4 → 6 | `Function implementation is missing`                                            |
| `format`, second overload signature         |                 4 → 6 | `Function implementation name must be ...`                                      |

## Judge and conventions

The judge is the `typescript` package this repository pins, used only as a type checker: one program per project with an explicit file list and explicit options, reading source text from disk. It runs no emit, plugin or project script, and sees no installed dependencies.

- Any declaration of a merged or overloaded name is a right answer.
- For an imported name the original declaration is right, which is what Codegraph documents (`via.importedFrom`). The import binding is also accepted. The report counts which one each answer used (`conventions`).
- A property that forwards a value (`{ value }`, `exports.name = value`) also accepts the value's declaration.
- For a quoted property such as `const a = { "x": 1 }; a.x++`, TypeScript starts the declaration at the quote and the reference at `x`. Either position identifies the same property.
- References and rename edits are compared with the compiler's `findReferences` and `findRenameLocations`. Agreement is not itself a passing verdict.

A random sample of 30 sites and up to three sites of every cause were read against the source. All 30 sample verdicts were right.

## Inputs and files

- `answers/`: the verdicts, 69 gzip files and `manifest.json`, 1.79 MB. Two regenerations are byte-identical. `manifest.json` records each input's commit and digest, and the compiler diagnostics of each project.
- `programs.json`: 61 programs of a few lines, one for each way to depend on a name. Their verdicts are not stored. The project-id `programs` scores only these.
- `main-828.json.gz` (127 kB): the baseline report, with every failure record under `reports`, the grouping by cause under `causes`, and the run without the limit under `renameWithoutTestCap`.
- Projects: every TypeScript, TSX and JavaScript scenario under `tests/edge-corpus/typescript` and `tests/samples` (two files with syntax errors are left out), the scorer's own `cases/navigation`, and hono `f6fbaf0299c48eea9e656e03e2ffe7ac755e8823` and zod `19c40d2072288b4cafec851e9d056a72a88e5973` from `scripts/accuracy/corpus.json`. [semver](https://github.com/npm/node-semver) `a25789b09b1192fa8414c35f2cd679ae2e1d5192` without its tests is the CommonJS project (`projects.mjs`).

## Commands

`<pinned-corpora>` holds clean checkouts of `hono`, `zod` and `semver` at those commits. Scoring one project needs only its own.

`node scripts/accuracy/combos/combos.mjs` judges renames in generated programs by running them ([how](../../../CONTRIBUTING.md#combine-the-forms-of-a-name)).

```sh
node scripts/accuracy/typescript/generate.mjs <pinned-corpora>
node scripts/accuracy/typescript/score.mjs <dist> <pinned-corpora> <report.json.gz> [project-id] [answer-directory] [--sample-renames]
```

The default scores every fresh-name question. For expensive pinned projects, `--sample-renames` selects about one in eleven declarations for fresh names by hashing the path, line, column and spelling **before** asking the engine. It keeps the same 24-declaration challenge set, all definitions and reference lists, and checks every offered edit set. `sampleRenames` records this choice on the project. Match the option on both sides of the gate. It has no effect on the small projects.
