# Real-code accuracy benchmark

`npm run accuracy` compares Codegraph with a compiler or language-service oracle on pinned open-source repositories. Fixture tests show that known forms work; this benchmark shows how often real code breaks the answers, so a loss of correctness appears as a number. It measures wrong definitions, misses, reference precision and recall, unsupported `complete` claims, and detailed-graph call edges. Run it after a change to resolution, and compare runs only as described under Limits.

## Run

```sh
npm run accuracy -- --language ts
npm run accuracy -- --language csharp
npm run accuracy -- --language all --seed 1 --max-sites 400 --max-declarations 80
npm run accuracy -- --repo zod --corpus-dir /tmp/accuracy-corpus --output .accuracy --json
```

Requirements:

- Node.js 22.16+, Git, and network access for the first clone.
- C# requires the .NET 10 SDK. The Roslyn oracle restores pinned packages on first run.

Flags:

| Flag                 | Default                                   | Purpose                                         |
| -------------------- | ----------------------------------------- | ----------------------------------------------- |
| `--language`         | `all`                                     | Select `ts`, `csharp`, or `all`.                |
| `--repo <id>`        | all matching                              | Run one repository from the manifest.           |
| `--seed`             | `1`                                       | Seed deterministic sampling (mulberry32).       |
| `--max-sites`        | `400`                                     | Cap sampled definition and call sites.          |
| `--max-declarations` | `80`                                      | Cap sampled reference declarations.             |
| `--corpus-dir`       | `<os.tmpdir()>/codegraph-accuracy/corpus` | Store pinned checkouts (must match the commit). |
| `--output`           | `.accuracy/`                              | Write results (gitignored).                     |
| `--json`             | off                                       | Print the aggregate summary to stdout.          |

[`scripts/accuracy/corpus.json`](../../scripts/accuracy/corpus.json) pins Zod, Hono, Spectre.Console, and Humanizer with include and exclude globs.

## How to read results

The harness indexes one language, runs the oracle, and queries Codegraph at deterministically sampled sites.

- **Correct, wrong, missed:** `goToDefinition` matches an oracle file and line, returns another project target, or returns nothing. Any overload or partial declaration counts as a match.
- **Constructors:** A constructor site accepts the constructed type's declarations (including merged or partial parts) and explicit constructors, for definitions and `instantiates` edges. TypeScript expands only class symbols.
- **External OK:** The oracle resolves outside the project and Codegraph returns no project target.
- **Excluded:** The oracle cannot resolve the site.
- **Refs P / R:** `findReferences` precision and recall by exact position, excluding the declaration and related declarations (overloads, merged or partial declarations, C# constructors).
- **Overclaims:** Codegraph reports `complete` coverage when recall is below `1`.
- **Edges:** Checks whether `buildSymbolGraphDetailed` has a `calls` or `instantiates` edge from the enclosing function to the oracle target.

Each run writes `<repo>.request.json`, `<repo>.oracle.json`, `<repo>.json` (every sampled answer), and `summary.md` (rates plus the first 20 wrong answers per repository).

## Sample output

The harness needs its pinned repositories and a network clone, so this sample runs the same TypeScript oracle and the same scoring and report functions on the order service from the [CLI reference](../cli.md#sample-project). It scores `goto` at the sites that the oracle sampled and `refs` at the declarations that it sampled. It leaves the call-edge columns out, so they show zeros.

<!-- example:accuracy-sample:start -->

```text
| Scope | Scored | Correct | Wrong | Missed | External OK | Excluded | Correct rate | Wrong rate | Miss rate | Refs P / R | Overclaims | Edges C / W / M / external | Edge correct / wrong / miss |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- | ---: | --- | --- |
| doc-tour | 123 | 108 | 0 | 2 | 13 | 4 | 98.4% | 0.0% | 1.6% | 100.0% / 81.1% | 4 | 0 / 0 / 0 / 0 | n/a / n/a / n/a |

### First 20 wrong answers (source order)
None in this sample.
```

<!-- example:accuracy-sample:end -->

There are no wrong answers. In `order.lines.map((line) => ...)`, Codegraph offers a likely definition for `line.sku`. The score counts a suggestion that points to the right declaration as correct, but the reference list stays `partial`. The two misses are `line.unitPrice` and `line.quantity` in `order.lines.reduce((sum, line) => ...)`, where Codegraph does not know the type of the second callback parameter.

The 4 `Overclaims` are a difference in what a list holds. The oracle joins an interface method and the method that implements it. Codegraph keeps a list for each: the call `this.repository.save(order)` stands in the list of `OrderRepository.save`, and not in that of `InMemoryOrderRepository.save`. A rename preview edits both.

## Limits

- The oracle sees only indexed files plus the language standard library (no package restore, code generation, or build scripts). Unresolvable sites are excluded, not credited.
- TypeScript uses root `tsconfig.json` compiler options when present without full program type-checking. C# compiles indexed files as one project.
- Compare runs only with the same seed, limits, pinned commits, and oracle versions.
- The C# oracle test runs only with `CODEGRAPH_ACCURACY_ORACLES=1`.
