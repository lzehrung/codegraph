# Independent C# answers

Roslyn's `SemanticModel` binds the names. The scorer asks Codegraph at the same positions; it does not use Codegraph to generate the answers. It checks every definition query and reference list, and applies the actual edit ranges of every preview it asks for and the engine calls safe.

## Baseline

TypeScript engine `7187c5e42a6dacfeb76a914123be64b403ee4e29`, Roslyn 5.9.0, with `--all-renames`, in 217 seconds:

| Input                 |  Right | Wrong | Missing | Undecided names | False complete | Safe previews | False safe |
| --------------------- | -----: | ----: | ------: | --------------: | -------------: | ------------: | ---------: |
| 50 small projects     |  1,298 |    15 |     322 |              25 |             16 |           929 |         32 |
| 85 generated programs | 10,867 |   357 |     771 |               4 |              0 |             0 |          0 |
| Humanizer (212 files) | 38,519 |    52 |   5,877 |             443 |              0 |             0 |          0 |
| NCalc.Core (43 files) |  3,016 |    31 |     358 |             651 |              0 |             0 |          0 |

The small set includes repository samples, the C# edge corpus, 22 C# scenario cells and the handwritten cases.

Wrong includes a project target for an outside name. Missing means no answer where Roslyn has a project target, not a deliberate refusal at an unknown site. Neither pinned project received a complete reference list or a safe preview; their zero false claims are not proof of safety.

### Causes

Counts are distinct definition queries, reference lists and rename requests, respectively. A wrong definition that Codegraph itself calls unproven (`confidence: "low"`) counts as `unlucky` and not as wrong. The [repros](repros/) are excluded from the baseline counts.

| Cause                                                                                      | Wrong | False complete | False safe |
| ------------------------------------------------------------------------------------------ | ----: | -------------: | ---------: |
| [Constructor declarations](repros/constructor) treated as the owning type                  |    75 |              6 |          0 |
| [A type and a value of the same name](repros/type-and-value)                               |     6 |              3 |          4 |
| [Receiver or interface cast](repros/receiver) ignored in favor of a nearby member          |     3 |              1 |          2 |
| [Wrong overload](repros/overload), including mixed static and instance calls               |     2 |              0 |          6 |
| [New spelling already taken](repros/collision) by a member or local                        |     0 |              0 |          9 |
| [Another part of a partial type or method](repros/partial) left out                        |     0 |              2 |          3 |
| [Qualified generic owner](repros/generic-owner) left out                                   |     0 |              1 |          3 |
| [Alias spelling](repros/alias) mistaken for a different binding                            |     2 |              1 |          1 |
| [External receiver member](repros/external-receiver) mistaken for a project member         |     4 |              0 |          0 |
| [External base member](repros/outside-base) mistaken for one in the enclosing class        |     3 |              2 |          2 |
| [Hidden base member](repros/base-member) mistaken for the hiding member                    |     1 |              0 |          0 |
| [Extension dispatch](repros/extension) mistaken for a same-name method                     |     1 |              0 |          0 |
| [Projected anonymous property](repros/anonymous-projection) changes with the renamed local |     0 |              0 |          2 |
| [Inactive declaration](repros/conditional) returned in the net10.0 view                    |     1 |              0 |          0 |

The runtime generator ran 50 programs and replayed all 575 safe previews. Ten no longer compiled (a record got the name of its positional property); eleven still ran but [printed a different name](repros/nameof). The latter may be desired by a human, but are not behavior-preserving.

## Forms and packages

- [`forms.mjs`](../../../scripts/accuracy/csharp/forms.mjs) makes one small program for each form of syntax, because no two projects have all of them. Each program has a type `Box` and a decoy `Lid` with the same members, both under names that no other program has. Roslyn says which kinds of syntax exist, and generating the answers fails for a kind that has neither a program nor a stated reason.
- `--packages` hides sets of files of the two large projects, six of each, as if a package that nobody reads had them. A name of theirs is then an outside name, and a complete list still has to be complete. No set uses a file outside of it, so the rest means what it meant before.
- [`programs.json.gz`](programs.json.gz) keeps 793 compiling variations from the C# regression suites and Roslyn's answers at every identifier. The Rust engine's CI suite uses it without Docker: unlike the original tests, which pick particular reads or callers, it also catches wrong answers and missing references at unmarked positions. Scoring `programs` additionally asks for and checks rename previews. `programs.mjs [more.json]` judges the names again and adds others.

## What the judge knows

- `Invoke` of a delegate and `Item1` of a tuple element without a name are written nowhere, although Roslyn gives them a place.
- Partial declarations share their anchors. Distinct overloads and override/interface slots are distinct bindings. A named `new T(...)` may open its constructor or the type; an alias use may open its alias or original declaration. The ref list separates required uses from those optional conventions.
- UTF-16 positions are physical, even in XML `cref`. Names in strings, comments and XML tags are not identifier queries. Inferred `var`, target-typed `new` and indexer calls retain compiler answers; tokens with no identifier are not scored as navigation requests.
- A rename fails on new compiler errors or hiding warnings, a changed binding at any known site, or a changed override/interface implementation. Pre-existing diagnostics are compared at their original positions with the rename's spelling normalized. Existing unknown same-name sites remain undecided.
- Humanizer and NCalc.Core use their checked-in net10.0 Release settings, including SDK usings and project-specific using items. Framework reference assemblies come from the SDK; package references and source generators are not restored or run. The SDK test keeps its own changed positions for the DEBUG view.

The sealed proof checks handwritten source assertions, rename controls including silent capture and default interface dispatch, and generated programs that must compile and print the expected values. Its optional `--mutants` run tests whether the controls detect changes to the judge.

## Commands

Use Docker and clean checkouts at the commits in [`scripts/accuracy/corpus.json`](../../../scripts/accuracy/corpus.json). Pull the Linux/amd64 SDK image by the `CSHARP_IMAGE` digest in [`compile-corpus.mjs`](../../../scripts/maintainer/compile-corpus.mjs). The runner has no network, host mounts or dependency restore for corpus projects. It compiles the judge itself from the SDK's Roslyn assemblies. Only repository-generated combination programs run.

```sh
node scripts/accuracy/csharp/generate.mjs <pinned-corpora>
node scripts/accuracy/csharp/prove-gate.mjs --mutants
node scripts/accuracy/csharp/score.mjs <dist> <pinned-corpora> <report.json.gz> --all-renames --packages
node scripts/accuracy/combos/combos.mjs <dist> <runtime.json.gz> --language csharp --engine typescript
CODEGRAPH_ENGINE=typescript node scripts/accuracy/csharp/score.mjs <released-dist> <pinned-corpora> <released.json.gz> --all-renames --packages
node scripts/accuracy/shared/gate.mjs <released.json.gz> <report.json.gz>
node node_modules/vitest/vitest.mjs run tests/accuracy/csharp/scorer.test.ts --maxWorkers=1
```

Without `--all-renames`, the daily scorer samples fresh rename questions on large projects before asking Codegraph. Every offered safe preview is still checked by itself. Use `small`, `programs`, `humanizer` or `ncalc` to run a single set; the claim gate expects the same sets on both sides. Maintainers use the heavy lock for corpus runs.

Only the controls used by CI are stored in Git. The manifest records the input and answer digests; `score.mjs` runs Roslyn for missing answers and refuses answers that do not match. The default cache is `.cache/codegraph/accuracy-answers` under your home directory. To choose a different external directory, pass `--cache-dir <directory>` to `generate.mjs` and `score.mjs`. To check against a release, score that release's built checkout with the same current inputs and options; the gate compares the two reports.

For a repro-only run, pass a separate answer directory and `repros` to `generate.mjs`, then pass `repros <answer-directory>` to `score.mjs`.

This checks the selected build, not other framework APIs, dynamic dispatch, reflection, or names a downstream project uses. The old sampled benchmark retains its separate input and output format.
