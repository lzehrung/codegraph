# Independent Rust answers

Rust-analyzer says where Rust names lead. The scorer asks Codegraph the same questions, then checks the edits a safe rename actually offers. For example, a rename that still compiles but now reads a different shadowed local is not safe.

## Run the judge

Use the pinned source checkouts from [corpus.json](../../../scripts/accuracy/rust/corpus.json). The [image recipe](../../../scripts/accuracy/rust/Dockerfile) installs the official rust-analyzer and rust-src for rustc 1.100.0. Use the local image with the exact content ID recorded as `RUST_JUDGE_IMAGE` in [compile-corpus.mjs](../../../scripts/maintainer/compile-corpus.mjs). Transfer it to another machine with `docker save` and `docker load`; rebuilding the recipe does not guarantee the same image ID. The sandbox starts the recorded ID with no network, mounts, or image pulls.

```sh
node scripts/accuracy/rust/generate.mjs <pinned-corpora> <manifest-directory>
node scripts/accuracy/rust/prove-gate.mjs --mutants --runtime
CODEGRAPH_ENGINE=typescript node scripts/accuracy/rust/score.mjs <dist> <pinned-corpora> <report.json.gz> all --packages
node scripts/accuracy/combos/combos.mjs <dist> <runtime.json.gz> --language rust --engine typescript
node scripts/accuracy/shared/gate.mjs <baseline.json.gz> <report.json.gz>
node scripts/accuracy/rust/audit.mjs <pinned-corpora>
```

Only the handwritten answers used by the tests are checked in. The other answers are cached by digest under `~/.cache/codegraph/accuracy-answers`; the scorer regenerates an answer when it is absent and verifies the result against the checked-in manifest. Pass `--cache-dir <directory>` to generation, scoring, or auditing to share or move that cache. Keep reports out of Git.

`generate.mjs` accepts an optional project ID, `small`, or `programs`. `score.mjs` accepts those selections or `all`, and `--slice N/M` bounds a run without changing its questions. By default the scorer samples fresh rename questions on large projects, then applies every safe offer. Keep the project, rename, and `--packages` selections the same when comparing claims.

The [Rust output plan](../outputs/rust-plan.json) is a separate check for file and symbol graphs, call lists, and other printed results. See the [output comparison commands](../../../scripts/accuracy/outputs/README.md).

## Released 3.16.0 TypeScript baseline

| Input                     |   Right | Wrong | Missing | False complete | False safe |
| ------------------------- | ------: | ----: | ------: | -------------: | ---------: |
| 66 small projects         |   1,511 |    74 |     298 |             13 |         16 |
| CSV                       |   9,756 |    97 |   4,076 |             15 |          2 |
| CSV, six hidden views     |  14,617 |    55 |   4,699 |             28 |          0 |
| ripgrep                   |  36,801 |   445 |  19,607 |             49 |          3 |
| ripgrep, six hidden views | 177,144 | 2,284 | 100,702 |            247 |          0 |
| 132 generated sets        |   8,798 |     0 |   2,792 |             12 |        504 |

Wrong destinations occurred at imports (1,205), other uses (886), macro names or arguments (77), and declarations or same-line token collisions (32). Another 755 answers pointed into the project for a name known to be outside it. The false complete lists contained extra uses only (203), missed uses only (160), or both (1).

Unsafe offers broke trait implementations (512), changed bindings (9), caused type mismatches (3), or left a module unresolved (1). Missing dependencies and build scripts prevented the judge from deciding another 199 CSV and 641 ripgrep offers. The hidden views ask no rename questions.

The separate execution check ran all 132 programs before replaying 7,194 safe offers from 10,746 rename questions. Of those, 756 no longer compiled: 396 broke `Deref::Target`, and 360 split `Contents::contents` from its trait. This check proposes three names per declaration; the score table uses different rename questions.

The source audit found no disagreements in 100 sampled names; two remain undecided. The judge decided 96.8% of CSV names and 93.9% of ripgrep names. See the [audit](audit.md) for the draw and the two missing dependency contracts.

## What the tools decide

- The samples, edge cases, call-form matrix, and annotated workspace cover both ordinary declarations and ambiguous-looking near misses. The workspace checks library, binary, example, integration, test-gated, and feature-gated code. The manifest records exact sources, answer digests, tool versions, and how many names were or were not decided.
- Rust-analyzer's LSIF export supplies target and use positions without matching textual symbol IDs. Its editor protocol provides intra-doc links and local operator dispatch. Positions are physical UTF-16 columns. A shorthand field can have both a field and a local binding; a module use can lead to the module file.
- The editor protocol locates implicit format arguments, including raw strings and named widths. Positional arguments, format types, escaped braces, and explicit formatting keys are not local captures. ripgrep has 133 resolved capture sites. If the analyzer does not locate and bind a name, for example inside an unexpanded macro body, the judge does not score it.
- Projects are viewed on Linux x86-64 with default Cargo features and test code enabled. `cargo metadata --no-deps` supplies target roots and checked-in path dependencies. Rust-analyzer analyzes that graph and the official standard library sources without running build scripts or procedural macros. Arbitrary feature selections, platform-specific branches, generated files, and absent dependency APIs are not guessed.
- Unresolved names are distinct from names proved to lead outside the project. The package views hide self-contained groups of files while retaining the known answers about the remaining code. A source target removed from a view is outside it, not a new same-named declaration.
- For a safe offer, Cargo checks the original and the exact edited tree with identical features, and compares new errors as a multiset at relocated positions. The editor checks whether the edited names and their uses still bind to the corresponding declarations. This catches silent capture as well as an incomplete trait or re-export rename. If Cargo cannot check an otherwise unchanged binding because dependencies or build scripts are missing, the rename verdict remains undecided.
- The combination programs print a value before and after each safe offer. Their holder and use forms are crossed, and a missing, non-running, or incorrectly printing original program stops the run. Only repository-generated programs are executed.
