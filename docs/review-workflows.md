# Review workflows

Maintainer reference for the Open Dynamic Workflows (ODW) that implement and review Codegraph changes: `codegraph-fix` and `codegraph-pre-merge` (`.odw/workflows/`). For the order of checks on a change, see [Verification order](../CONTRIBUTING.md#verification-order).

## Setup and inputs

- Install Open Dynamic Workflows (ODW, 0.4.0 or later) and a tools-enabled agent adapter. For example, an `omp` adapter entry must allow shell/file tools; ODW's built-in tools-disabled `omp` entry is not sufficient. Pass your tools-enabled configuration with `--config <tools-config.json>` and choose `--adapter omp`, or use another tools-enabled adapter.
- Run the Node-based ODW CLI on Codegraph's supported Node version (22.16 or later).
- Prepare a dedicated head worktree with `npm ci` and `npm run build`, plus a separate checkout of `base` with its own dependencies and built `dist/`. The workflows do not install dependencies or build the baseline. Start `codegraph-fix` on a clean, non-protected branch.

## What each workflow does

- `codegraph-fix` reproduces every task item on the baseline, triages scope, implements in place, builds and runs focused verification, creates one local commit, then amends it for confirmed introduced review blockers. `maxRounds` defaults to 3; `fullGate: true` adds the final `npm run check` and at most one extra real-failure correction.
- `codegraph-pre-merge` is read-only and requires built head and baseline checkouts. The regression lane reads fixture answers, affected pinned answers, graph-edge diffs, and the [answer ledger](benchmarks/answer-ledger.md) under the run's `deterministic/` directory. The workflow runs `npm run answers:ledger` for changed answer targets; the lane investigates regression and unclear rows and probes only affected forms the snapshots do not cover. A missing or failed snapshot or ledger fails the review and is reported as a comparison not executed, never as no changes.
- Prepare runs without an agent. It checks the requested commits, clean runtime sources, built
  dists and native runtimes, pinned corpora, and external scratch paths before producing evidence.

## Corpora, jobs and lane budgets

- For extra corpora, compare affected targets plus a seeded sample of up to `extraCorpusSampleSize` other declarations per corpus (default 2,000; `0` compares only affected targets). `extraCorpusSeed` selects the sample (default `"codegraph-pre-merge-v1"`). Do not sweep the entire project's references.
- Pinned answer snapshots and their ledger cover all projects in each affected language family
  (for example, CPython and Flask for Python). A shared-core or unclassifiable diff keeps all pins.
  Fixture answers and graph-edge snapshots always cover every fixture project.
- By default, when both builds need pinned snapshots, they run two corpus jobs each at the same time.
  When only one build needs a pinned snapshot, it runs up to four corpus jobs. The ledger uses two
  jobs by default, or four when it reuses a snapshot from either build. `snapshotJobs` overrides the
  snapshot and ledger job counts (up to four for the ledger).
- `laneBudgetSeconds` overrides agent deadlines by lane (defaults: `regression` 1800, `test-gaps` 900, `cache` 1800, `performance` 1800). If a deadline or the adapter timeout is reached, the last checkpoint supplies findings and a list of what was covered and skipped. The lane reports `incomplete` and reruns on resume; ODW's adapter timeout is still the hard stop. Other incomplete results fail the review. A result that breaks a workflow check gets one correction within the same budget; only goal accounting mistakes can survive that correction.
- The cache lane owns session, MCP, watcher, warm/cold, incremental-update, and epoch scenarios;
  test-gaps owns missing tests. For indexing, source, or benchmark changes, timing runs five paired
  rounds on a hot-path edit, a non-overlapping parsed, read, stat, or SQL count range, or when counts
  were not collected or could not be compared. `performance: "skip"` suppresses timing only.
- The cache lane runs for an actual change in cache, discovery, path identity, resolver, session, MCP,
  or watcher code; edits to persisted type files; a prior cache blocker; or `cache: "force"`. Added
  and removed runtime lines also trigger it when they mention `WeakMap`, `memo`, or `cache`
  (case-insensitive, including comments), a module-level `new Map`, or a `parsed-cache` export.
  Adding an epoch record alone is not a cache edit. Unclassifiable runtime edits keep the lane active.
- If the cache lane is skipped, test-gaps owns warm-versus-cold goals. It runs the existing warm
  memory, disk, and reopened-disk parity test for the changed behavior, or reports its absence as
  P1. The report gives the gate reason and any reassignment.
- Timing uses one pinned project per affected language family. CPython represents Python; a
  shared-core diff adds Hono alongside the named families. If no family can be timed, use Hono.
  The report names each timed project and why it was selected.

## Goals and results

- The workflow splits `goals` into items at line breaks and at numbered clauses: `(1)`, `1.`, or `1)` at the start of a line or after a colon, semicolon, or sentence end. Other sentences stay in their item, so write each separate check as a numbered clause or on its own line. Text before the first number is one item. Each lane that completes accounts for each item exactly once, as probed with its own evidence and artifacts or as another lane's.
- A goal accounting mistake that survives the correction round does not fail the review. The lane keeps its findings and measurements, and each item that it did not account for correctly counts as not probed by that lane: a claim without the lane's own evidence and artifacts, a claim from a skipped lane, an item that the lane owns but did not probe, and an item that the lane reported zero or several times. The report lists each one as `Goal accounting`. A lane that was normalized this way is not saved, so a rerun with the same `scratch` runs it again.
- A goal item that no lane probed is unprobed. The report lists it as `UNPROBED GOAL`, the result names it in `unprobedGoals`, the outcome is not clean, and the saved results of the lanes named as its owner are discarded, so a rerun dispatches only them.
- The performance lane and Verify share one added-work rule: extra work that base does not do on an ordinary update (a no-change or one-file update, or a quiet watched session) is a P0 regression even when timing stays within noise, and reproduced base and head counts confirm it. Work counts record file-system calls by category and call site (config, manifest, and source reads; `stat`, `readdir`, `realpath`), with one finding per differing category. The cache lane and Verify probe persisted data with each mutation (delete, rename, edit, restore of every referenced file) as a separate case.
- Both matrices run for actual cache or discovery edits, unclassifiable runtime changes, or
  `performance: "force"`. A goal that explicitly names the work matrix or persisted-data matrix
  runs that matrix. A new epoch record or a generic warm/cold goal does not trigger either matrix
  by itself. The report gives the reason for each skip.
- The deterministic work matrix runs beside the snapshots, at most 2 processes at once. On copies of the pinned Hono and Humanizer corpora, it runs these steps in order: cold build, no-change update, one-file edit, added file, added directory with its own `tsconfig.json` that extends another config, deleted file, and edited config. Each step updates the disk-cached index in a fresh process for each build and counts file-system and SQLite calls, plus the build report's parsed and cached counts.
- Each corpus sequence runs three times per build on fresh copies. Each category and operation where every head run counts more than every base run becomes a candidate with call-site detail; unstable counts and lower counts are reported separately. When the performance lane runs, its reviewer must rule on every candidate. Verify reruns each candidate even when the performance lane skips timing or runs out of time; one that reproduces goes to `needsAcceptance`, and one that does not reproduce is dropped.
- A review is clean (`clean: true`) only with no blocker, pending acceptance, unprobed goal, incomplete lane, or unchecked prior blocker. To accept a reproduced matrix candidate, pass `acceptedCosts`: entries `{ fingerprint, reason }` (the key may also be spelled `id`), with the fingerprint copied from `needsAcceptance` or from the report's NEEDS ACCEPTANCE lines. The fingerprint covers the corpus, scenario, category, operation, call sites, and counts (for persisted cases, the variant, mutation, and differing records), so changed counts need a new acceptance. A matched candidate is listed as accepted with its reason and does not block; put each accepted reason in the PR body. Reviewers never see `acceptedCosts`, and it is not a resume-key input: a rerun with the same `scratch` reuses Prepare and the completed lanes, reruns Verify, and applies the acceptances.
- The matrix also runs persisted-data cases: a Python package whose imported module is ignored, plain and with a legacy project snapshot, with delete, rename, edit, and restore of that module as separate cases. Each case compares the first and second reopen of the disk cache with a cold index. A difference that only head has becomes a candidate that the cache lane and Verify must rule on; differences that both builds have are reported. Matrix counts never include timing, so each build's counts are cached like a snapshot, keyed by the build, the corpus content, the matrix runner, and the runtime.

## Caching, verification and paths

- The workflow and standalone producers use one cache (`cacheDir`, default `codegraph-odw-cache` in
  the OS temporary directory; outside every checkout and corpus). Snapshot keys cover the clean
  build's Git tree, `dist`, native addons, installed dependencies, fixture files or pinned corpus
  revisions and files, Git ignore rules, runtime, and the scoped producer scripts. A dirty checkout
  or an input that cannot be fingerprinted bypasses the cache. Job counts do not change the keys.
  The report key covers both verified answer snapshots, the ledger scripts, and the Python version.
  The ledger's per-build query cache replays only targets without a cached answer. Query failures and
  timeouts are not cached.
- The cache checks the recorded file set and digests before use. It reports `hit`, `stored`, `prior`, `uncached`, or `failed`; `cacheMaxBytes` (default 15 GiB) bounds the snapshot, ledger report, and matrix cache. Entries used in the last 6 hours are kept. The ledger's query cache remains separate under `cacheDir`.
- With `scratch`, Prepare, completed timings, and each completed lane save their checked result to `<scratch>/<name>/result.json`. A rerun reuses them when the commits, builds, evidence inputs, review settings, and workflow code match. Performance timings are never stored under `cacheDir`. `models` and `adapters` are not key inputs; use a new `scratch` to rerun every lane.
- Test-gaps reports P1 only when a changed guarantee has no consumer test or a cache change or
  delegated parity goal has no warm-versus-cold test. An extra permutation, call-form cell, or
  assertion for a tested guarantee is P2. A demonstrated wrong answer still goes to Verify as P0.
- Verify independently checks P0/P1 candidates. It merges duplicate reports from different lanes at the same source location and reports the highest severity, all reporting lanes, and the number of duplicates merged.
- The review result includes `laneCost` with wall time and agent attempts for each phase and lane. Wall time includes time spent waiting for an agent slot. Attempts include ODW schema retries; if the ODW event log is not available, the count is unknown.
- Matching unsupported API outcomes remain explicit baseline limitations, not empty answers. Missing optional language interpreters are reported as limitations. Missing built Codegraph or native prerequisites and unexecuted required comparisons fail the review; a lane that runs out of time reports partial evidence as `incomplete`, not clean. Finished lanes keep their saved results if another lane fails.
- Supply absolute `baseline`, `corpora`, and `scratch` paths. Scratch defaults to a unique directory below the OS temporary directory's `codegraph-odw` folder and must be outside every indexed root. Agents use separate scratch copies for mutable probes; they never edit the baseline or extra projects.

## Modes and fix rounds

- Use `mode: "refactor"` in either workflow to require identical base/head outputs, including graph snapshots. The fix workflow's default mode is `"fix"`; the review workflow's default is `"change"`. Review uses `git diff <base>...<head>` and defaults `head` to `"HEAD"`.
- Require `mode: "fixes"` when a fix round changes answers beyond its findings, adds a mechanism,
  cache or memo, the first review was incomplete, or a merge needed a semantic conflict fix.
  A textual-only conflict does not by itself require another review.
  - Pass the earlier review's `priorHead` and absolute `priorResult`. If the first review failed
    before producing a result JSON, omit `priorResult` and supply the earlier goals again.
  - Each prior blocker goes to its original lane for a rerun. An unfixed blocker is verified again
    and blocks. A previously completed lane looks for new regressions in the fix delta; lanes that
    were incomplete redo their applicable base-to-head work.
  - After a semantic conflict on a new base, pass that base and its built baseline. The workflow
    excludes upstream-only paths from the fix delta but uses the full current diff for its gates.
    Both builds still produce the required snapshots; prior-head diffs use cached evidence where available.
  - Every confirmed regression against base blocks, under unchanged severity rules: unfixed prior blockers, regressions caused by the fix commits, and regressions introduced before `priorHead` that the prior review missed. The report lists the last group separately, and the result also returns it as `missedByPrior`.
  - On the same base, a completed cache or performance check is not repeated for unaffected fix
    commits. A prior performance blocker still needs a recheck; skipping timing cannot mark it fixed.
    A matrix candidate still awaiting acceptance is rerun and still needs acceptance if it reproduces.
- Select models/adapters with `models` and `adapters`: fix accepts `implement` and `review`; pre-merge accepts `review`. Prefer a different model family for `review` than for `implement`. Unset roles use the configured adapter/model; model identifiers depend on that adapter.
- Keep local args/config files under `.odw/` outside `.odw/workflows/` so they remain ignored. The host still owns pushing, PRs, stacking, and merging. Follow-up issue drafts are returned, not published.

## Machine lock and worker reuse

Pass `heavyLock` with the absolute lock path used by `npm run heavy`; do not wrap the whole review in that command. Snapshot cache hits do not take the lock. The snapshot batch, answer ledger runs, and the single paired timing session take it. The report shows the time the snapshot batch spent under the lock separately from total snapshot time.

Use `snapshotKeysOnly: true` to read verified output directories in `cached.snapshots` and
`cached.ledgers` after validation, without starting a review. A `null` directory means there is no reusable output.
On a miss, run the snapshot scripts with `--cache-dir <review-cache>` and write the outputs to
separate scratch directories. When `pinned.families` is nonempty, pass that same comma-separated
list as `--families` to the pinned snapshot producer so it publishes the matching subset.
For a changed answer snapshot, run `npm run answers:ledger` with
`--review-cache-dir <review-cache>` and the base and head answer directories. It publishes the report
if both input snapshots match their cache entries. By default it uses `<review-cache>/answer-ledger`
for individual queries, the same directory the review passes to `--cache-dir`.
To import older standalone outputs, pass `priorSnapshots: [{ "dir": "<absolute output directory>", "key": "<recorded key>" }]`.

## Pinned corpora

Both workflows require an absolute `pinnedCorpusDir`. Before the review lanes start, Prepare checks
that every benchmark corpus is present, clean, and at the commit in `scripts/benchmarks/corpus.json`.
Create the checkouts with:

```sh
node scripts/benchmarks/create-pinned-corpora.mjs /corpora/pinned
```

The script fetches only the pinned commits into bare repositories under `.repos/` and creates detached
checkouts. It keeps clean checkouts at the right commit. Move any dirty or wrong-commit checkout aside
with `git worktree move` for linked checkouts, or use a new directory.

## Run the workflows

Run the fix workflow with an args file (paths in JSON below are portable examples to replace):

```sh
odw run codegraph-fix --wait --source <worktree> --args @args.json --adapter omp --config <tools-config.json>
```

```json
{
  "task": "Fix ordinary method calls resolving to a same-named decoy; pin inclusion, exclusion, and coverage through each consumer.",
  "base": "origin/main",
  "baseline": "/checkouts/codegraph-base",
  "mode": "fix",
  "maxRounds": 3,
  "fullGate": true,
  "corpora": ["/corpora/example-project"],
  "pinnedCorpusDir": "/corpora/pinned",
  "scratch": "/tmp/codegraph-odw"
}
```

- Optional fix arg: `oracle` describes how to run the language reference implementation. Cache-changing fixes follow the additive epoch-entry rule above; numeric epoch reservations are no longer accepted.
- `cache`, `cacheDir`, `cacheMaxBytes`, `snapshotJobs`, `heavyLock`, `priorSnapshots`, `acceptedCosts`, `extraCorpusSampleSize`, `extraCorpusSeed`, `laneBudgetSeconds`, and `performance` pass through to each review round. Correction rounds also fix reproduced matrix candidates that reviewers ruled regressions; explained ones are left for the host with status `needs-acceptance`. An unprobed goal or budget-limited lane makes the fix status `incomplete`. `blocked` takes precedence over both.

Run the read-only review separately:

```sh
odw run codegraph-pre-merge --wait --source <worktree> --args @review-args.json --adapter omp --config <tools-config.json>
```

```json
{
  "base": "origin/main",
  "head": "HEAD",
  "baseline": "/checkouts/codegraph-base",
  "goals": "Resolve ordinary method calls without selecting same-named decoys.",
  "mode": "change",
  "corpora": ["/corpora/example-project"],
  "pinnedCorpusDir": "/corpora/pinned",
  "scratch": "/tmp/codegraph-odw"
}
```

For a fix round, pass the earlier result and the commit it reviewed:

```json
{
  "base": "origin/main",
  "baseline": "/checkouts/codegraph-base",
  "mode": "fixes",
  "priorResult": "/tmp/codegraph-odw/review-1-result.json",
  "priorHead": "<commit reviewed by review 1>",
  "pinnedCorpusDir": "/corpora/pinned",
  "scratch": "/tmp/codegraph-odw/review-2"
}
```

## Replay an older commit

To review an older commit with the current workflow, for example to replay an earlier review, check
the commit out in its own worktree, install and build it there, set `head` to that commit, and run this
checkout's workflow file by path:

```sh
git worktree add --detach /checkouts/replay <commit>
cd /checkouts/replay && npm ci && npm run build
odw run /checkouts/codegraph/.odw/workflows/codegraph-pre-merge.js --wait --source /checkouts/replay --args @replay-args.json --adapter omp --config <tools-config.json>
```

The snapshots and ledger use the source commit's scripts. A replay requires `npm run answers:ledger`
and `graph-edge-snapshot.mjs --dist`; a missing command or flag fails before the review lanes run.
Without `--jobs`, pinned corpora are indexed one at a time. Without `--families`, the workflow
compares all pinned corpora rather than omitting evidence.
