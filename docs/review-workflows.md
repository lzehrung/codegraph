# Review workflows

Use Open Dynamic Workflows (ODW) to check a Codegraph change before it reaches `main`. A worker can implement the change on a branch, or `codegraph-fix` can reproduce the problem, implement the fix, and start the review. Both paths use the read-only `codegraph-pre-merge` workflow on built base and head checkouts.

The regression lane checks answers and graph edges. The test-gaps lane looks for missing tests, the cache lane checks whether updates and saved data agree with a fresh build, and the performance lane checks for extra work and slowdowns.

Fix confirmed findings and recheck them before you run `npm run merge:pr`. The review reuses saved evidence, so you do not have to repeat every check. See [Verification order](../CONTRIBUTING.md#verification-order).

```mermaid
flowchart TD
  Start["Change request"] --> Worker["Worker implements on a branch"]
  Start --> Fix["codegraph-fix reproduces and implements"]
  Worker --> Review["codegraph-pre-merge"]
  Fix --> Review
  Review -->|Findings| Round["Fix round: rerun repros and ledger"]
  Round -->|New mechanism or other answer changes| Review
  Round -->|"Rechecks pass; no new review needed"| Merge["npm run merge:pr"]
  Review -->|Clean| Merge
```

## Worked example

Follow a change that affects the public name a file imports. This example uses a small TypeScript fixture and the fake adapter in the workflow tests; it does not run live agents or pinned corpora.

### Write the review args file

Save the inputs as `review-args.json`. Replace the `/example` paths with absolute paths for your checkouts, corpora, and scratch directory. The workflow test harness ran the argument checks for these inputs.

```sh
odw run codegraph-pre-merge --wait --source <worktree> --args @review-args.json --adapter omp --config <tools-config.json>
```

<!-- example:review-args:start -->

```json
{
  "base": "origin/main",
  "head": "HEAD",
  "baseline": "/example/base",
  "goals": "Check the public name: (1) Resolve its declaration. Exclude decoys; 2. Check the reference sites.\n3) Check reference coverage.",
  "mode": "change",
  "corpora": ["/example/extra"],
  "pinnedCorpusDir": "/example/corpora",
  "scratch": "/example/scratch"
}
```

<!-- example:review-args:end -->

### Check how the review reads goals

The workflow gives each item an ID. In this example, the introduction before `(1)` is one item, but the sentence about decoys stays with `(1)`.

<!-- example:review-goals:start -->

```json
[
  {
    "id": "goal-1",
    "text": "Check the public name:"
  },
  {
    "id": "goal-2",
    "text": "(1) Resolve its declaration. Exclude decoys;"
  },
  {
    "id": "goal-3",
    "text": "2. Check the reference sites."
  },
  {
    "id": "goal-4",
    "text": "3) Check reference coverage."
  }
]
```

<!-- example:review-goals:end -->

### Compare snapshot records and replay a changed answer

The fixture has a source declaration, a file that re-exports it, and a consumer. The `@` tags in comments mark test expectations. For this demonstration, the snapshot producer runs twice with one build: once on the original fixture and once on a copy where `facade.ts` exposes a different name.

<!-- example:review-fixture:start -->

```diff
  // source.ts
  // @def original @coverage original complete
  export const original = 1;
  // consumer.ts
  import { original } from "./facade";
  const forwarded = original; // @ref original @goto original
  // facade.ts
- export * from "./source";
+ export { original as renamed } from "./source";
```

<!-- example:review-fixture:end -->

Prepare creates a run directory under the scratch path. The workflow writes evidence in the run directory's `deterministic/` subdirectory. This excerpt from `fixture-answers.diff` shows `goto` for the consumer, without provenance. The header counts all added and removed records for the fixture.

<!-- example:review-snapshot-diff:start -->

```diff
### reexports-clean.txt: +8 -6
+ goto consumer.ts:1:10 "original" -> not_found "No matching local or imported definition"
- goto consumer.ts:1:10 "original" -> ok source.ts:2:14-2:22 variable "original"
+ goto consumer.ts:2:19 "original" -> not_found "No matching local or imported definition"
- goto consumer.ts:2:19 "original" -> ok source.ts:2:14-2:22 variable "original"
```

<!-- example:review-snapshot-diff:end -->

`npm run answers:ledger` replays changed positions from the snapshots. Below is one row from `ledger.json`, with only the `goto` status from each answer. Both replays use the same build and the original fixture bytes, so the queries agree and the row is `unclear`: the change in the snapshots did not reproduce.

<!-- example:review-ledger:start -->

```json
{
  "target": {
    "file": "consumer.ts",
    "line": 2,
    "column": 19
  },
  "selection": "changed",
  "baseGoto": "ok",
  "headGoto": "ok",
  "classification": {
    "class": "unclear",
    "rule": "snapshot-change-not-reproduced"
  }
}
```

<!-- example:review-ledger:end -->

In a real review, use the same fixture bytes for both snapshots and both replays, and use the respective base and head builds. See the [answer ledger](benchmarks/answer-ledger.md) for the command and classification rules.

### Read the result and decide what to do

The fake adapter supplies one introduced regression and an increase in directory reads for this example. `answerChanges` counts snapshot records, not ledger queries. The simulated findings below are not findings from the ledger replay above.

<!-- example:review-result:start -->

```json
{
  "clean": false,
  "blockers": [
    {
      "severity": "P1",
      "title": "A forwarded name no longer resolves",
      "location": "consumer.ts:2:19"
    }
  ],
  "answerChanges": {
    "added": 9,
    "removed": 7,
    "byClass": {
      "fix": 0,
      "regression": 16,
      "conservative-loss": 0,
      "unclear": 0
    }
  },
  "needsAcceptance": [
    {
      "fingerprint": "work:source-readdir:<hash>"
    }
  ]
}
```

<!-- example:review-result:end -->

The human report names the confirmed blocker and the separate work candidate. The hash in this example is a placeholder: use the fingerprint from your own report if you accept a reproduced cost.

<!-- example:review-report:start -->

```text
# Codegraph pre-merge review
- Range: origin/main...HEAD; mode: change.
- Outcome: not clean; confirmed blockers: 1; needs acceptance: 1; unprobed goals: 0; accepted costs: 0; preexisting follow-ups: 0; minor: 0; unconfirmed dropped: 0; duplicates merged: 0.
- Answers: +9 / -7; classes: {"fix":0,"regression":16,"conservative-loss":0,"unclear":0}.
- BLOCKER P1 consumer.ts:2:19 (regression): A forwarded name no longer resolves. The base resolves the public name; the head does not.
Verification: Verified Fix: Preserve the public name when following the re-export.
- NEEDS ACCEPTANCE work:source-readdir:<hash> P0  (performance): Head adds readdir work on source paths (hono cold 2->3, hono no-change 2->3, hono edit-file 2->3 and 11 more).
```

<!-- example:review-report:end -->

### Run a fix round

For a fix round on the same base, pass the path to the earlier result and the commit it reviewed:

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

Rerun the reviewer's repros and `npm run answers:ledger` on the fixed head. Run a second review only if the fixes change answers outside the findings they address or add a new mechanism.

### Start with `codegraph-fix` instead

Use `codegraph-fix` if you want ODW to reproduce and implement the change before review. Run it with an args file (replace the example paths):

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

## Setup and inputs

Prepare the runner, head checkout, and baseline before you start either workflow from `.odw/workflows/`.

- Install Open Dynamic Workflows (ODW, 0.4.0 or later) and a tools-enabled agent adapter. For example, an `omp` adapter entry must allow shell/file tools; ODW's built-in tools-disabled `omp` entry is not sufficient. Pass your tools-enabled configuration with `--config <tools-config.json>` and choose `--adapter omp`, or use another tools-enabled adapter.
- Run the Node-based ODW CLI on Codegraph's supported Node version (22.16 or later).
- Prepare a dedicated head worktree with `npm ci` and `npm run build`, plus a separate checkout of `base` with its own dependencies and built `dist/`. The workflows do not install dependencies or build the baseline. Start `codegraph-fix` on a clean, non-protected branch.

## What each workflow does

Use `codegraph-fix` to implement a change and `codegraph-pre-merge` to review it.

- `codegraph-fix` reproduces every task item on the baseline, triages scope, implements in place, builds and runs focused verification, creates one local commit, then amends it for confirmed introduced review blockers. `maxRounds` defaults to 3; `fullGate: true` adds the final `npm run check` and at most one extra real-failure correction.
- `codegraph-pre-merge` is read-only and requires built head and baseline checkouts. The regression lane reads fixture answers, pinned answers (including CPython), graph-edge diffs, and the [answer ledger](benchmarks/answer-ledger.md) under `<scratch>/deterministic/`. The workflow runs `npm run answers:ledger` for changed answer targets; the lane investigates regression and unclear rows and probes only affected forms the snapshots do not cover. A missing or failed snapshot or ledger fails the review and is reported as a comparison not executed, never as no changes.

## Corpora, jobs and lane budgets

Set how much extra code the workflow checks, how many jobs run, and how long each lane can work.

- For extra corpora, compare affected targets plus a seeded sample of up to `extraCorpusSampleSize` other declarations per corpus (default 2,000; `0` compares only affected targets). `extraCorpusSeed` selects the sample (default `"codegraph-pre-merge-v1"`). Do not sweep the entire project's references.
- By default, when both builds need pinned snapshots, they run two corpus jobs each at the same time.
  When only one build needs a pinned snapshot, it runs up to four corpus jobs. The ledger uses two
  jobs by default, or four when it reuses a snapshot from either build. `snapshotJobs` overrides the
  snapshot and ledger job counts (up to four for the ledger).
- `laneBudgetSeconds` overrides agent deadlines by lane (defaults: `regression` 1800, `test-gaps` 900, `cache` 1800, `performance` 1800). If a deadline or the adapter timeout is reached, the last checkpoint supplies findings and a list of what was covered and skipped. The lane reports `incomplete` and reruns on resume; ODW's adapter timeout is still the hard stop. Other incomplete results fail the review. A result that breaks a workflow check gets one correction within the same budget; only goal accounting mistakes can survive that correction.
- The cache lane owns session, MCP, watcher, warm/cold, incremental-update, and epoch scenarios; the test-gaps lane owns missing tests. Changes under `src/`, `packages/`, or `scripts/benchmarks/` trigger work counts. The performance lane times five interleaved base/head rounds if parsed, read, stat, or SQL count ranges do not overlap, or if the diff touches `src/indexer/`, `src/graphs/`, `src/util/resolution/`, `src/native/`, `src/util/project-files.ts`, or `src/util/paths.ts`. Use `performance: "force"` or `"skip"` to override. Skipped performance claims no goals.

## Goals and results

Use these rules to interpret the goal list, the work counts, and the final decision.

- The workflow splits `goals` into items at line breaks and at numbered clauses: `(1)`, `1.`, or `1)` at the start of a line or after a colon, semicolon, or sentence end. Other sentences stay in their item, so write each separate check as a numbered clause or on its own line. Text before the first number is one item. Each lane that completes accounts for each item exactly once, as probed with its own evidence and artifacts or as another lane's.
- A goal accounting mistake that survives the correction round does not fail the review. The lane keeps its findings and measurements, and each item that it did not account for correctly counts as not probed by that lane: a claim without the lane's own evidence and artifacts, a claim from a skipped lane, an item that the lane owns but did not probe, and an item that the lane reported zero or several times. The report lists each one as `Goal accounting`. A lane that was normalized this way is not saved, so a rerun with the same `scratch` runs it again.
- A goal item that no lane probed is unprobed. The report lists it as `UNPROBED GOAL`, the result names it in `unprobedGoals`, the outcome is not clean, and the saved results of the lanes named as its owner are discarded, so a rerun dispatches only them.
- The performance lane and Verify share one added-work rule: extra work that base does not do on an ordinary update (a no-change or one-file update, or a quiet watched session) is a P0 regression even when timing stays within noise, and reproduced base and head counts confirm it. Work counts record file-system calls by category and call site (config, manifest, and source reads; `stat`, `readdir`, `realpath`), with one finding per differing category. The cache lane and Verify probe persisted data with each mutation (delete, rename, edit, restore of every referenced file) as a separate case.
- The deterministic work matrix runs beside the snapshots, at most 2 processes at once. On copies of the pinned Hono and Humanizer corpora, it runs these steps in order: cold build, no-change update, one-file edit, added file, added directory with its own `tsconfig.json` that extends another config, deleted file, and edited config. Each step updates the disk-cached index in a fresh process for each build and counts file-system and SQLite calls, plus the build report's parsed and cached counts.
- Each corpus sequence runs three times per build on fresh copies. Each category and operation where every head run counts more than every base run becomes a candidate with call-site detail; unstable counts and lower counts are reported separately. When the performance lane runs, its reviewer must rule on every candidate. Verify reruns each candidate even when the performance lane skips timing or runs out of time; one that reproduces goes to `needsAcceptance`, and one that does not reproduce is dropped.
- A review is clean (`clean: true`) only with no blocker, pending acceptance, unprobed goal, incomplete lane, or unchecked prior blocker. To accept a reproduced matrix candidate, pass `acceptedCosts`: entries `{ fingerprint, reason }` (the key may also be spelled `id`), with the fingerprint copied from `needsAcceptance` or from the report's NEEDS ACCEPTANCE lines. The fingerprint covers the corpus, scenario, category, operation, call sites, and counts (for persisted cases, the variant, mutation, and differing records), so changed counts need a new acceptance. A matched candidate is listed as accepted with its reason and does not block; put each accepted reason in the PR body. Reviewers never see `acceptedCosts`, and it is not a resume-key input: a rerun with the same `scratch` reuses Prepare and the completed lanes, reruns Verify, and applies the acceptances.
- The matrix also runs persisted-data cases: a Python package whose imported module is ignored, plain and with a legacy project snapshot, with delete, rename, edit, and restore of that module as separate cases. Each case compares the first and second reopen of the disk cache with a cold index. A difference that only head has becomes a candidate that the cache lane and Verify must rule on; differences that both builds have are reported. Matrix counts never include timing, so each build's counts are cached like a snapshot, keyed by the build, the corpus content, the matrix runner, and the runtime.

## Caching, verification and paths

Keep saved evidence outside the projects so the review can reuse it without changing the inputs.

- The workflow and standalone producers use one cache (`cacheDir`, default `codegraph-odw-cache` in
  the OS temporary directory; outside every checkout and corpus). Snapshot keys cover the clean
  build's Git tree, `dist`, native addons, installed dependencies, fixture files or pinned corpus
  revisions and files, Git ignore rules, runtime, and the scoped producer scripts. A dirty checkout
  or an input that cannot be fingerprinted bypasses the cache. Job counts do not change the keys.
  The report key covers both verified answer snapshots, the ledger scripts, and the Python version.
  The ledger's per-build query cache replays only targets without a cached answer. Query failures and
  timeouts are not cached.
- The cache checks the recorded file set and digests before use. It reports `hit`, `stored`, `prior`, `uncached`, or `failed`; `cacheMaxBytes` (default 5 GiB) bounds the snapshot, ledger report, and matrix cache. Entries used in the last 6 hours are kept. The ledger's query cache remains separate under `cacheDir`.
- With `scratch`, Prepare, completed timings, and each completed lane save their checked result to `<scratch>/<name>/result.json`. A rerun reuses them when the commits, builds, evidence inputs, review settings, and workflow code match. Performance timings are never stored under `cacheDir`. `models` and `adapters` are not key inputs; use a new `scratch` to rerun every lane.
- Verify independently checks P0/P1 candidates. It merges duplicate reports from different lanes at the same source location and reports the highest severity, all reporting lanes, and the number of duplicates merged.
- The review result includes `laneCost` with wall time and agent attempts for each phase and lane. Wall time includes time spent waiting for an agent slot. Attempts include ODW schema retries; if the ODW event log is not available, the count is unknown.
- Matching unsupported API outcomes remain explicit baseline limitations, not empty answers. Missing optional language interpreters are reported as limitations. Missing built Codegraph or native prerequisites and unexecuted required comparisons fail the review; a lane that runs out of time reports partial evidence as `incomplete`, not clean. Finished lanes keep their saved results if another lane fails.
- Supply absolute `baseline`, `corpora`, and `scratch` paths. Scratch defaults to a unique directory below the OS temporary directory's `codegraph-odw` folder and must be outside every indexed root. Agents use separate scratch copies for mutable probes; they never edit the baseline or extra projects.

## Modes and fix rounds

Choose a mode for the first review, a refactor, or a fix round.

- Use `mode: "refactor"` in either workflow to require identical base/head outputs, including graph snapshots. The fix workflow's default mode is `"fix"`; the review workflow's default is `"change"`. Review uses `git diff <base>...<head>` and defaults `head` to `"HEAD"`.
- Use review `mode: "fixes"` for a fix round on the same base; after a rebase or a base change, use mode `change`. Set `priorResult` to the absolute path of the earlier review's result JSON and `priorHead` to the commit it reviewed.
  - The first lane that reported each prior blocker reruns its repro and must confirm it fixed; an unfixed prior blocker is verified again and blocks.
  - Lanes look for new regressions only in `priorHead..HEAD`. The deterministic comparison stays complete, with prior-head-to-head diffs added when the cache still holds the prior head's snapshots.
  - Every confirmed regression against base blocks, under unchanged severity rules: unfixed prior blockers, regressions caused by the fix commits, and regressions introduced before `priorHead` that the prior review missed. The report lists the last group separately, and the result also returns it as `missedByPrior`.
  - The performance gate still uses the base-to-head diff. Skipping performance does not mark a prior performance blocker as fixed.
- Select models/adapters with `models` and `adapters`: fix accepts `implement` and `review`; pre-merge accepts `review`. Prefer a different model family for `review` than for `implement`. Unset roles use the configured adapter/model; model identifiers depend on that adapter.
- Keep local args/config files under `.odw/` outside `.odw/workflows/` so they remain ignored. The host still owns pushing, PRs, stacking, and merging. Follow-up issue drafts are returned, not published.
- Optional fix arg: `oracle` describes how to run the language reference implementation. Cache-changing fixes follow the [additive epoch-entry rule](../AGENTS.md#path-cache-and-review-safety); numeric epoch reservations are no longer accepted.
- `cacheDir`, `cacheMaxBytes`, `snapshotJobs`, `heavyLock`, `priorSnapshots`, `acceptedCosts`, `extraCorpusSampleSize`, `extraCorpusSeed`, `laneBudgetSeconds`, and `performance` pass through to each review round. Correction rounds also fix reproduced matrix candidates that reviewers ruled regressions; explained ones are left for the host with status `needs-acceptance`. An unprobed goal or budget-limited lane makes the fix status `incomplete`. `blocked` takes precedence over both.

## Machine lock and worker reuse

Use the shared lock and cache so workers and reviews do not repeat the same evidence runs.

Pass `heavyLock` with the absolute lock path used by `npm run heavy`; do not wrap the whole review in that command. Snapshot cache hits do not take the lock. The snapshot batch, answer ledger runs, and the single paired timing session take it. The report shows the time the snapshot batch spent under the lock separately from total snapshot time.

Use `snapshotKeysOnly: true` to read verified output directories in `cached.snapshots` and
`cached.ledgers` without starting a review. A `null` directory means there is no reusable output.
On a miss, run the snapshot scripts with `--cache-dir <review-cache>` and write the outputs to
separate scratch directories. For a changed answer snapshot, run `npm run answers:ledger` with
`--review-cache-dir <review-cache>` and the base and head answer directories. It publishes the report
if both input snapshots match their cache entries. By default it uses `<review-cache>/answer-ledger`
for individual queries, the same directory the review passes to `--cache-dir`.
To import older standalone outputs, pass `priorSnapshots: [{ "dir": "<absolute output directory>", "key": "<recorded key>" }]`.

## Pinned corpora

Set up these fixed corpus revisions once and reuse them in later reviews.

Both workflows require an absolute `pinnedCorpusDir`. Before the review lanes start, Prepare checks
that every benchmark corpus is present, clean, and at the commit in `scripts/benchmarks/corpus.json`.
Create the checkouts with:

```sh
node scripts/benchmarks/create-pinned-corpora.mjs /corpora/pinned
```

The script fetches only the pinned commits into bare repositories under `.repos/` and creates detached
checkouts. It keeps clean checkouts at the right commit. Move any dirty or wrong-commit checkout aside
with `git worktree move` for linked checkouts, or use a new directory.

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
Without `--jobs`, pinned corpora are indexed one at a time.
