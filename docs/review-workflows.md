# Review workflows

Codegraph answers questions like "Where is this defined?" A wrong answer can look just like a right one. A change can break answers in a language you did not edit, make a saved index disagree with a fresh one, or slow every update.

A review compares the current build (`base`) with the changed build (`head`) on the same corpus, a set of source files used for the checks. A snapshot records a build's answers or graph links. The ledger reports what each build returns when the review repeats a changed query, and explains how it classified the difference.

Prepare validates the inputs and gathers evidence without an agent. A lane is one part of the review. The regression lane checks answers and graph links, the test-gaps lane looks for missing tests, the cache lane checks saved indexes, and the performance lane checks for extra work and slowdowns.

Open Dynamic Workflows (ODW) runs both workflows. Use `codegraph-fix` to reproduce a problem, make the change, and start a review. Use the read-only `codegraph-pre-merge` to review an existing branch. Fix confirmed findings and recheck them before `npm run merge:pr`; see [Verification order](../CONTRIBUTING.md#verification-order).

```mermaid
flowchart TD
  Start["Change request"] --> Worker["Worker implements on a branch"]
  Start --> Fix["codegraph-fix reproduces and implements"]
  Worker --> Review["codegraph-pre-merge"]
  Fix --> Review
  Review --> Prepare["Deterministic Prepare: validate inputs and collect evidence"]
  Prepare --> Lanes["Run applicable lanes and Verify"]
  Lanes -->|Confirmed findings| Round["Fix round: rerun failing cases and ledger"]
  Lanes -->|Incomplete| Focused["codegraph-pre-merge with fixes mode"]
  Round -->|Other answer changes, new mechanism, cache or memo, or semantic conflict fix| Focused
  Focused --> Prepare
  Round -->|Rechecks pass; no new review required| Merge["npm run merge:pr"]
  Lanes -->|Clean| Merge
```

## Worked example

Follow a change that makes a Python call point to the wrong definition. This example uses real Codegraph answers from a small fixture and simulates a broken head build. The workflow test adapter supplies findings without live agents or the fixed corpus revisions a real review uses.

### Write the review args file

Save the inputs as `review-args.json`. Replace the `/example` paths with absolute paths for your checkouts, corpora, and scratch directory. The test harness ran Prepare on these inputs.

```sh
odw run codegraph-pre-merge --wait --source <worktree> --args @review-args.json --adapter omp --config <tools-config.json>
```

<!-- example:review-args:start -->

```json
{
  "base": "origin/main",
  "head": "HEAD",
  "baseline": "/example/base",
  "goals": "1. Resolve the call inside invoke to its run parameter, not the module function.\n2. Include the call in references to the parameter, not the module function.\n3. Check reference coverage for both definitions.",
  "mode": "change",
  "corpora": ["/example/extra"],
  "pinnedCorpusDir": "/example/corpora",
  "scratch": "/example/scratch"
}
```

<!-- example:review-args:end -->

### Check how the review reads goals

Write one numbered check per line. The workflow gives each check an ID, which the lanes use to report their work. It also accepts `(1)` and `1)`.

<!-- example:review-goals:start -->

```json
[
  {
    "id": "goal-1",
    "text": "1. Resolve the call inside invoke to its run parameter, not the module function."
  },
  {
    "id": "goal-2",
    "text": "2. Include the call in references to the parameter, not the module function."
  },
  {
    "id": "goal-3",
    "text": "3. Check reference coverage for both definitions."
  }
]
```

<!-- example:review-goals:end -->

### Compare snapshot records and replay a changed answer

In this copy of `api.py`, `invoke` takes a parameter named `run`. The function at the top of the file has the same name, but the call inside `invoke` uses the parameter. The `@def` comment marks a test expectation.

<!-- example:review-fixture:start -->

```python
# @def importedRun=run
def run():
    return 1


def invoke(run):
    return run()
```

<!-- example:review-fixture:end -->

Prepare creates a run directory under the scratch path. The workflow writes evidence in the run directory's `deterministic/` subdirectory. For this example, the base snapshot has the built Codegraph answer for the call, and the simulated head snapshot points to the function at the top of the file instead. The workflow compares these two records in `fixture-answers.diff`.

<!-- example:review-snapshot-diff:start -->

```diff
### python.txt: +1 -1
+ goto api.py:7:12 "run" -> ok api.py:2:5-2:8 function "run"
- goto api.py:7:12 "run" -> ok api.py:6:12-6:15 variable "run"
```

<!-- example:review-snapshot-diff:end -->

`npm run answers:ledger` repeats changed queries on both builds to see which answer is correct. Here the classifier uses a Python oracle, a check of what the syntax proves, to compare the observed base answer with the simulated head answer. The call uses the parameter, so a head answer that points to the function at the top of the file is a `regression`.

<!-- example:review-ledger:start -->

```json
{
  "target": "api.py:7:12",
  "baseGoto": "api.py:6:12",
  "simulatedHeadGoto": "api.py:2:5",
  "oracle": {
    "base": "right",
    "head": "wrong"
  },
  "classification": {
    "class": "regression",
    "rule": "python-use-retargets-to-wrong-binding"
  }
}
```

<!-- example:review-ledger:end -->

An `unclear` row means the evidence does not settle which answer is right; check the source and repeat the query. In a real review, use the same fixture bytes for both snapshots and both replays, and use the respective base and head builds. See the [answer ledger](benchmarks/answer-ledger.md) for the command and classification rules.

### Read the result and decide what to do

The simulated review confirms the wrong target as one P0 blocker. `answerChanges` counts records: one correct answer was removed and one wrong answer was added, but both describe the same bug. The test adapter also reports extra directory reads when no file changed. A fingerprint identifies the exact extra work the review reproduced.

<!-- example:review-result:start -->

```json
{
  "clean": false,
  "blockers": [
    {
      "severity": "P0",
      "title": "The call inside invoke resolves to the module function",
      "location": "api.py:7:12"
    }
  ],
  "answerChanges": {
    "added": 1,
    "removed": 1,
    "byClass": {
      "fix": 0,
      "regression": 2,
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

The human report names the blocker and the extra work separately. The hash in this example is a placeholder: use the fingerprint from your own report if you accept a reproduced cost.

<!-- example:review-report:start -->

```text
# Codegraph pre-merge review
- Range: origin/main...HEAD; mode: change.
- Outcome: not clean; confirmed blockers: 1; needs acceptance: 1; unprobed goals: 0; accepted costs: 0; preexisting follow-ups: 0; minor: 0; unconfirmed dropped: 0; duplicates merged: 0.
- Answers: +1 / -1; classes: {"fix":0,"regression":2,"conservative-loss":0,"unclear":0}.
- BLOCKER P0 api.py:7:12 (regression): The call inside invoke resolves to the module function. Base points to the parameter at api.py:6:12; head points to the module function at api.py:2:5.
Verification: Verified Fix: Resolve the call to the local parameter.
- NEEDS ACCEPTANCE work:source-readdir:<hash> P0  (performance): Head adds readdir work on source paths (hono no-change 2->3, humanizer no-change 2->3).
```

<!-- example:review-report:end -->

Fix Codegraph's answer for the call, then rerun the failing case and `npm run answers:ledger` against base. Remove the extra directory reads, or give their fingerprint and a reason in `acceptedCosts`.

### Run a fix round

For a fix round that requires another review, pass the path to the earlier result and the commit it reviewed:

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

Rerun the reviewer's repros and `npm run answers:ledger` on the fixed head. Use `mode: "fixes"` if the fixes change answers outside their findings, add a mechanism, cache or memo, the first review was incomplete, or a merge needed a semantic conflict fix.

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
- `codegraph-pre-merge` is read-only and requires built head and baseline checkouts. The regression lane reads fixture answers, affected pinned answers, graph-edge diffs, and the [answer ledger](benchmarks/answer-ledger.md) under the run's `deterministic/` directory. The workflow runs `npm run answers:ledger` for changed answer targets; the lane investigates regression and unclear rows and probes only affected forms the snapshots do not cover. A missing or failed snapshot or ledger fails the review and is reported as a comparison not executed, never as no changes.
- Prepare runs without an agent. It checks the requested commits, clean runtime sources, built
  dists and native runtimes, pinned corpora, and external scratch paths before producing evidence.
- The ledger confirms changed snapshot targets and differing or failed answers in a second, deterministically reordered batch. A fixed sample of up to 40 targets, disagreements, and failed or timed-out targets also get fresh-process checks. If any sample answer disagrees, all remaining selected targets get fresh-process checks on both builds.

## Corpora, jobs and lane budgets

Set how much code the workflow checks, which lanes run, and how long each can work.

- For extra corpora, compare affected targets plus a seeded sample of up to `extraCorpusSampleSize` other declarations per corpus (default 2,000; `0` compares only affected targets). `extraCorpusSeed` selects the sample (default `"codegraph-pre-merge-v1"`). Do not sweep the entire project's references.
- Pinned answer snapshots and their ledger cover all projects in each affected language family
  (for example, CPython and Flask for Python). A shared-core or unclassifiable diff keeps all pins.
  Fixture answers and graph-edge snapshots always cover every fixture project.
- By default, when both builds need pinned snapshots, they run two corpus jobs each at the same time.
  When only one build needs a pinned snapshot, it runs up to four corpus jobs. The ledger uses six
  query processes. `snapshotJobs` overrides both counts.
- `laneBudgetSeconds` overrides agent deadlines by lane (defaults: `regression` 1800, `test-gaps` 900, `cache` 1800, `performance` 1800). If a deadline or the adapter timeout is reached, the last checkpoint supplies findings and a list of what was covered and skipped. The lane reports `incomplete` and reruns on resume; ODW's adapter timeout is still the hard stop. A lane that reports `incomplete` for another reason is kept the same way: its findings and probed goals count, the report gives its reason, and the outcome is `incomplete`. A lane without a usable result fails the review. A complete or skipped result that breaks a workflow check gets one correction within the same budget; only goal accounting mistakes can survive that correction.
- The cache lane owns session, MCP, watcher, warm/cold, incremental-update, and epoch scenarios;
  test-gaps owns missing tests. For indexing, source, or benchmark changes, timing runs five paired
  rounds on a hot-path edit, a non-overlapping parsed, read, stat, or SQL count range, or when counts
  were not collected or could not be compared. `performance: "skip"` suppresses timing only.
  Each timed project is measured for a cold build, a no-change update, a one-file update, a graph
  build, and `findReferences` at 25 declarations that the base build samples. The one-file update adds an
  uncalled declaration to a median-sized source file.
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

Use these rules to interpret the goals, the matrix results, and the final decision.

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

Keep evidence outside the projects and use Verify to confirm blockers.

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

Choose a mode for the first review, a refactor, or a fix round.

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
- Optional fix arg: `oracle` describes how to run the language reference implementation. Cache-changing fixes follow the [additive epoch-entry rule](../AGENTS.md#path-cache-and-review-safety); numeric epoch reservations are no longer accepted.
- `cache`, `cacheDir`, `cacheMaxBytes`, `snapshotJobs`, `heavyLock`, `priorSnapshots`, `acceptedCosts`, `extraCorpusSampleSize`, `extraCorpusSeed`, `laneBudgetSeconds`, and `performance` pass through to each review round. Correction rounds also fix reproduced matrix candidates that reviewers ruled regressions; explained ones are left for the host with status `needs-acceptance`. An unprobed goal or incomplete lane makes the fix status `incomplete`. `blocked` takes precedence over both.

## Machine lock and worker reuse

Use the shared lock and cache so workers and reviews do not repeat the same evidence runs.

Pass `heavyLock` with the absolute lock path used by `npm run heavy`; do not wrap the whole review in that command. Snapshot cache hits do not take the lock. Snapshot batches and answer replay phases take shared slots (up to three by default), and long replays rejoin the queue between turns. The paired timing session takes the lock exclusively, and the report separates snapshot time under the lock from total snapshot time.

Use `snapshotKeysOnly: true` to read verified output directories in `cached.snapshots` and
`cached.ledgers` after validation, without starting a review. A `null` directory means there is no reusable output.
On a miss, run the snapshot scripts with `--cache-dir <review-cache>` and write the outputs to
separate scratch directories. When `pinned.families` is nonempty, pass that same comma-separated
list as `--families` to the pinned snapshot producer so it publishes the matching subset.
For a changed answer snapshot, run `npm run answers:ledger` with
`--heavy-lock <lock>` and `--review-cache-dir <review-cache>` and the base and head answer directories. It publishes the default replay report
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

## Compile third-party code in a sandbox

Never build, check, test or run corpus code on the host or in WSL; reviews index, read and parse only. To check that a Go or Rust corpus tree still compiles, run `npm run corpus:compile -- <go|rust> <tree>` on a tree made from a pinned commit. It needs Docker: dependencies download in one container that runs no project code, then the tree compiles in a second container with no network, no bind mounts, no capabilities, a read-only root and fixed memory, CPU and process limits. Exit codes are 0 compiled, 1 compile failed (the compiler output is printed), 2 bad usage and 3 environment failure; a missing Docker never falls back to a local build. A pinned commit proves the code did not change, not that it is safe, so the sandbox is the protection.

## Replay an older commit

Use the current review workflow to replay an older built checkout.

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
