# Real-code accuracy benchmark

`npm run accuracy` compares Codegraph with a compiler or language-service oracle on pinned open-source repositories. It measures wrong definitions, misses, reference precision and recall, unsupported `complete` claims, and detailed-graph call edges.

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

## Limits

- The oracle sees only indexed files plus the language standard library (no package restore, code generation, or build scripts). Unresolvable sites are excluded, not credited.
- TypeScript uses root `tsconfig.json` compiler options when present without full program type-checking. C# compiles indexed files as one project.
- Compare runs only with the same seed, limits, pinned commits, and oracle versions.
- The C# oracle test runs only with `CODEGRAPH_ACCURACY_ORACLES=1`.
