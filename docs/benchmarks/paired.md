# Paired source-family benchmark

`npm run bench:paired` answers one question: is a change slower than the code it replaces? It builds nothing itself. It takes two built checkouts, base and head, and times nine operations on pinned real repositories, each in a fresh Node.js process. Every round alternates the order of base and head, so noise from the machine affects both sides the same way. Run it before you merge a change to indexing, caching, graph building, or lookups; other changes do not need it.

## Run

Build both checkouts first and keep them unchanged during the run. Create pinned clean checkouts from [`scripts/benchmarks/corpus.json`](../../scripts/benchmarks/corpus.json). Use the [same heavy lock](../../CONTRIBUTING.md#maintainer-merges) as other jobs so the paired rounds run without concurrent heavy work:

```bash
node scripts/benchmarks/create-pinned-corpora.mjs /data/corpora
npm run heavy -- --exclusive -- npm run bench:paired -- /checkouts/base /checkouts/head \
  --corpus-dir /data/corpora --output /data/results/paired.json
```

The corpus covers `hono`, `humanizer`, `okio`, `cjson`, `flask`, `httpx`, `cpython` (selected `Lib/` modules, not the full standard library), `rubocop`, `guzzle`, `gin`, `ripgrep`, `kingfisher` (directory `Kingfisher`), and `zls`. Entries with `accuracyId` reuse [`scripts/accuracy/corpus.json`](../../scripts/accuracy/corpus.json).

Flags:

| Flag                         | Default                 | Purpose                                                                                                         |
| ---------------------------- | ----------------------- | --------------------------------------------------------------------------------------------------------------- |
| `--corpus-dir <dir>`         | required                | Directory holding pinned corpus checkouts.                                                                      |
| `--corpus-map <paths.json>`  | none                    | Map corpus IDs to custom checkout paths; unspecified IDs use `--corpus-dir`.                                    |
| `--families <list>`          | all                     | Filter families: `ecmascript`, `dotnet`, `jvm`, `c-cpp`, `python`, `ruby`, `php`, `go`, `rust`, `swift`, `zig`. |
| `--rounds <n>`               | `6`                     | Paired rounds (minimum `5`; use an even count for balanced order).                                              |
| `--operations <list>`        | all nine                | Run a subset, such as `search-index,search`.                                                                    |
| `--threads <n\|auto>`        | `1`                     | File concurrency limit for both versions (`auto` enables each version's default sizing).                        |
| `--native-threads <n\|auto>` | `1`                     | Native worker limit for both versions (`auto` lets each version size its pool).                                 |
| `--output <file.json>`       | `paired-benchmark.json` | Output path (gitignored).                                                                                       |
| `--profile-dir <dir>`        | none                    | Capture a separate baseline V8 CPU profile per operation after timing.                                          |
| `--profile-only`             | off                     | Skip timing and capture baseline CPU profiles only (no verdict).                                                |

Each checkout prints `dirty` and `distOlderThanSources` and records them with its revision, version, and host metadata. These are provenance signals, not build attestation.

## What it measures

Each operation runs in a fresh process. Timings exclude process startup and library import.

| Operation      | Timed work                                                                | Untimed setup                              |
| -------------- | ------------------------------------------------------------------------- | ------------------------------------------ |
| `init`         | `initCodegraphLifecycle` with an empty isolated disk cache (library only) | Library import and cache removal           |
| `cold`         | `buildProjectIndexIncremental` with `cache: "off"`                        | Library import                             |
| `nochange`     | `buildProjectIndexIncremental` with a warm disk cache                     | Initial cache warmup                       |
| `onefile`      | `buildProjectIndexIncremental` after adding or removing one declaration   | Source edit                                |
| `graph`        | `buildSymbolGraphDetailed`                                                | Disk-backed index load                     |
| `search-index` | `ensureSessionQueryIndex` creating the search sidecar from source         | Session, index load, and sidecar removal   |
| `search`       | One hybrid `searchCodegraphWithSession` per sampled declaration name      | Session, basic graph, and query-index load |
| `refs`         | `findReferences` for up to 25 fixed declaration positions                 | Disk-backed index load                     |
| `goto`         | `goToDefinition` at reference use-sites of those declarations             | Disk-backed index load                     |

The baseline chooses the declarations, search terms, use-sites, and edited file once: the median-sized source file of the corpus language, outside tests where possible, gets a function or class that nothing calls. Head reuses the exact same positions. Each search term runs once to avoid result-cache hits.

### A sample of the worker output

Each operation runs in a worker, `scripts/benchmarks/measure-operation.mjs`, that prints one JSON result. `npm run bench:paired` accepts only the pinned corpora, so this sample runs the same worker once for five operations on the order service from the [CLI reference](../cli.md#sample-project). `ms` is shown as `<time>` because it differs on every run.

<!-- example:paired-sample:start -->

```json
// Counters of one sample per operation, as stored under samples.base and samples.head
{
  "nochange": { "ms": "<time>", "files": 10 },
  "onefile": { "ms": "<time>", "files": 10 },
  "graph": { "ms": "<time>", "nodes": 92, "edges": 68 },
  "refs": { "ms": "<time>", "sites": 17, "found": 17, "references": 44 },
  "goto": { "ms": "<time>", "sites": 11, "found": 11, "references": 0 }
}
```

<!-- example:paired-sample:end -->

`nochange` and `onefile` report the files indexed. `graph` reports the nodes and edges of the detailed graph, and `refs` and `goto` report how many sites were queried and how many resolved (`refs` also counts the references it returned). Base and head must report equal counters in every round, or the run fails; only `ms` is compared.

## How to read results

Every round must match base and head workload counters (files, nodes, edges, queries, matches, sites, targets, references). Any mismatch fails the run.

The script computes the median `head / base` ratio across rounds and a robust noise estimate (`1.4826 * median(abs(ratio - median))`).

| Verdict        | Rule                                                                                |
| -------------- | ----------------------------------------------------------------------------------- |
| `regression`   | Entire band is above `1.02` and head is slower in most rounds (exits nonzero).      |
| `improvement`  | Entire band is below `0.98` and head is faster in most rounds.                      |
| `within-noise` | Entire band is within `[0.98, 1.02]`.                                               |
| `inconclusive` | All other cases, or contamination guards trigger (2+ outliers or 5+ pt median gap). |

Repeat `inconclusive` runs on an idle machine.

## Limits

- Results represent only the listed source families, not every language or graph-only format.
- `nochange` measures a warm disk snapshot in a fresh process, not an in-memory session.
- OS file caches, antivirus, and background processes are not reset.
- V8 CPU profiles cover only the main isolate, not native extraction workers.
- Timing verdicts do not validate semantics; also check graph and answer snapshots.

For single-operation profiling without a regression verdict, run `scripts/benchmarks/profile-operation.mjs` and map output to `src/` lines with `scripts/benchmarks/summarize-profile.mjs`. See [the performance ROI plan](../plans/2026-11-27-performance-roi.md) for example commands.

## Member goto share on pinned code

`npm run recall -- --check --corpus-dir /data/corpora` replays the checked-in sample against the
current build. It reports the share of sites that get any goto answer, not proof that those answers
are correct. `CODEGRAPH_CORPUS_DIR` or `.local/pinned-corpora` supplies the directory when the flag
is absent. The command does not run in `check:pr`.

The sample is up to 400 member-use positions per pinned project, selected deterministically from
sites whose name has one indexed declaration. The floor records the pins, positions, and which
positions had an answer. `--check` fails if a language drops by more than one percentage point
and prints the lost positions. Use `--write` to regenerate the sample and floor after an
intentional update; review the changed results before committing them.

## Answer snapshots for reviews

`npm run answers:snapshot:check` checks committed answers under `tests/snapshots/answers/` for all sample projects and edge-corpus scenarios. Regenerate with `npm run answers:snapshot` and classify every change against base and head before committing.

Each snapshot records `goToDefinition` targets, `via=`/`prov=` metadata, and `findReferences` results (including `order=` ranks and `affectedFiles` in returned order) with no sampling or cap. Rename previews are excluded. Paths are project-relative POSIX and NFC-normalized; identifier spelling is unchanged.

For real-project comparisons, write base to an external scratch directory and check head against it:

```bash
node scripts/answer-snapshot-corpora.mjs --dist /checkouts/base/dist \
  --corpus-dir /data/corpora --dir /data/review/answers
node scripts/answer-snapshot-corpora.mjs --dist /checkouts/head/dist \
  --corpus-dir /data/corpora --dir /data/review/answers --check
```

Pass `--families <list>` to filter corpora and `--jobs <n>` (default `1`) to run multiple corpora in parallel. `--dist` also works with `scripts/answer-snapshot.mjs` for fixture-only comparisons.
