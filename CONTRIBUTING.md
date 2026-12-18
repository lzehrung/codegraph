# Contributing

- Follow [AGENTS.md](AGENTS.md), including its Semantic Accuracy Bar and verification requirements.
- See [agent workflows](docs/agent-workflows.md) for Codegraph CLI and library-session guidance.
- Edit documentation in `docs/` and the root Markdown files, never in `site/src/content/`: the [docs site](site/README.md) generates that directory from them.
- If you change answers, use `npm run answers:snapshot` to regenerate the snapshot. Classify each changed
  answer against base/head evidence before committing.
  `npm run answers:snapshot:corpora -- --help` describes scratch-only comparisons of pinned benchmark corpora.
  `node scripts/graph-edge-snapshot.mjs --dist <checkout>/dist --dir <scratch>` records another build's graph
  edges for this checkout's fixtures, so base and head builds compare on identical input bytes.

## Local checks and CI

- Run `npm run check:pr` once, on the final rebased head before merging. It runs the static checks, builds the project,
  runs the native-required tests, runs Vitest tests related to your changes, and checks fixtures and
  snapshots. The related run includes changed test files and local edits since the merge base with
  `origin/main`. If that ref is missing or stale, run `git fetch origin main`.
- During iteration and after each fix round, run only the tests for the files you change and
  `npm run check:fixtures`. The merge gate runs the related tests once.
- Run `npm run check` before a release or for a wide change. It runs the full local gate, including
  Rust tests and unsharded JavaScript coverage.
- CI runs the Linux coverage suite in six shards of two workers each and checks coverage on the
  merged report. It also runs the Windows checks. To run the macOS source lane, start CI manually.
  On a manual run, set `coverage_workers` to change the default of two workers per shard.
- Docs-only pull requests still check formatting and change records but skip builds and tests.

## Inline language checks

`npm run language-checks:check` runs before tests in both local gates and in CI. It compares
non-exempt identity checks against `scripts/language-check-baseline.json`, using file, function,
and normalized condition/expression fingerprints rather than line numbers; duplicate sites are counted.
New checks fail, and removed checks require regeneration.

Move the language-specific operation into the existing language-owned data row or policy hook
instead of adding an identity wrapper, singleton-language flag, or baseline entry. After removing
sites, run `node scripts/language-check-inventory.mjs --write-baseline`; regeneration refuses
additions to an existing baseline. See the [migration plan](docs/plans/2026-11-24-language-checks-to-hooks.md)
for the narrow format, registry, and target-file grammar-safety exemptions, and the
[stage plan](docs/plans/2026-11-25-language-stage-strategies.md) for how the remaining sites move.

## Path identity guard

For a failure from `npm run path-identity:check`, prefer the shared path API in `src/util/paths.ts`
and keep the caller's spelling separate from lookup keys. If the operation deliberately needs a
specific identity, put a standalone comment immediately before it, for example
`// path-identity: spelling -- Retain distinct caller spellings in this memo.` Use `spelling`,
`file-key`, `physical`, or `relative`, and explain why that identity is needed. Remove the comment
when the guard no longer flags the operation.

After retiring baseline sites, run `node scripts/path-identity-inventory.mjs --write-baseline`.
This only removes entries or reduces counts; pull request CI checks against the base branch's
baseline. For initial adoption only, `--write-baseline --bootstrap` can record new entries when
the base branch has no baseline and `src/` is unchanged from that branch.

## Change records

Every pull request adds one uniquely named Markdown file under `changes/unreleased/`, not an
edit to `CHANGELOG.md`. Slugs match `[a-z0-9]+(-[a-z0-9]+)*`. The fragment has one section and
one entry paragraph (without a bullet):

```markdown
---
section: Fixed
---

Describe the observable fix.
```

Sections are `Breaking`, `Added`, `Changed`, `Deprecated`, `Removed`, `Fixed`, `Security`, `Documentation`,
and `Internal`, in that release order. Use the first seven for changes that users see: behavior, CLI
output, support, compatibility, and fixes. Use `Documentation` for documentation changes. Use `Internal`
for refactors, tests, CI, tooling, and performance work that users do not see. Entries within a section
sort by filename using code-unit order.

`npm run changes:check` runs in both local gates and in CI. It rejects malformed fragments and nonempty
`[Unreleased]` content. It also fails when the branch adds or edits no fragment:

- The comparison starts at the merge base of `HEAD` and `origin/$GITHUB_BASE_REF` in pull request CI, or
  `origin/main` when `GITHUB_BASE_REF` is not set.
- Commits, staged and unstaged edits, and untracked files all count. An added fragment counts, and so does
  an edit to a fragment that the base already has. A deleted fragment does not count.
- The check prints a notice and skips the comparison on a push to `main`, on a release commit with no
  edits on top (a subject that starts with `release: @lzehrung/codegraph`, as the release workflow and
  `npm run release:*` write it), and when the branch has no changes. It also skips with a notice when
  `GITHUB_BASE_REF` is not set and `origin/main` or a merge base is missing; run `git fetch origin main`.
- When `GITHUB_BASE_REF` is set, as in pull request CI, a missing base branch or merge base, or a Git
  failure during the comparison, fails the check, so that CI never skips the rule unseen.
- The `static` CI job fetches the full history that the comparison needs.

See [PUBLISHING.md](PUBLISHING.md) for non-mutating previews and fragment consumption.

Cache-changing work adds a uniquely named `.txt` file with a one-line invalidation reason under
`src/indexer/build-cache/epochs/core/`; behavior-hook changes also add one under `epochs/language/`.
Epoch filenames use the same slug rule. Entries are permanent: never rename, delete, or reuse them,
and never edit the legacy seeds. No reservations or merge-order renumbering are needed; add a new
record even after another branch's record merges.

`npm run build` and `npm run typecheck` derive safe-integer equality tokens from each sorted filename
set and its legacy seed (core 175, language 30) into the ignored `epochs.generated.ts`, which the
library, core package, and bundled CLI compile in; worker bundles do not use epochs, and runtime code
never reads entry files. Run `npm run generate:cache-epochs` before a bare `npx vitest` command or an
IDE typecheck in a fresh checkout; the npm build, typecheck, and test commands already generate it.
Fragment and epoch directories ignore dotfiles such as `.DS_Store` and `.gitkeep` but reject
dot-prefixed names ending in `.md` or `.txt`.

## Agent workflows (ODW)

Verification order for a change that needs a review:

1. The implementer runs the targeted tests and `npm run check:fixtures`, and times the change only when no review will run.
2. One `codegraph-pre-merge` review. It reads the deterministic snapshots and the answer ledger and measures performance once.
3. Each fix round is verified by rerunning the reviewer's repros and `npm run answers:ledger` against base. A second review runs only when the round changes answers outside its findings or adds a new mechanism.
4. The merge gate: `npm run check:pr` on the final rebased head, then green CI on that exact head.

- Install Open Dynamic Workflows (ODW, 0.4.0 or later) and a tools-enabled agent adapter. For example, an `omp` adapter entry must allow shell/file tools; ODW's built-in tools-disabled `omp` entry is not sufficient. Pass your tools-enabled configuration with `--config <tools-config.json>` and choose `--adapter omp`, or use another tools-enabled adapter.
- Run the Node-based ODW CLI on Codegraph's supported Node version (22.16 or later).
- Prepare a dedicated head worktree with `npm ci` and `npm run build`, plus a separate checkout of `base` with its own dependencies and built `dist/`. The workflows do not install dependencies or build the baseline. Start `codegraph-fix` on a clean, non-protected branch.
- `codegraph-fix` reproduces every task item on the baseline, triages scope, implements in place, builds and runs focused verification, creates one local commit, then amends it for confirmed introduced review blockers. `maxRounds` defaults to 3; `fullGate: true` adds the final `npm run check` and at most one extra real-failure correction.
- `codegraph-pre-merge` is read-only: it compares detailed-graph edges, goto and references (including coverage), checks test gaps and cache invalidation, measures applicable performance paths, then independently verifies P0/P1 candidates. Both head and baseline must already be built. An incomplete lane fails the review rather than reporting a clean result. A lane result that breaks a workflow check, such as goal or prior-blocker accounting, goes back to that lane once with the problem; if the corrected result still breaks a check, the review fails, except for goal accounting alone (see the goal items below). Only results that pass every check are saved for resume.
- The review workflow itself runs the source checkout's `scripts/answer-snapshot.mjs`, `scripts/answer-snapshot-corpora.mjs`, and `scripts/graph-edge-snapshot.mjs` for both builds, on the head fixture revision and every pinned corpus, and writes per-file record diffs under `<scratch>/deterministic/`. The regression lane classifies every diff record in `answerChanges` and `edgeChanges`; counts below the diffs fail the review. A snapshot run that fails is listed as unavailable, and the regression lane completes that comparison itself.
- `snapshotJobs` (default 2) is passed as `--jobs` to `scripts/answer-snapshot-corpora.mjs` when the source script accepts it. Base and head run at the same time, so a first review can start twice that many corpus processes.
- Each lane owns separate checks and does not repeat another lane's probes. The regression lane classifies the deterministic diffs, runs the comparisons they do not cover, and probes consumers of the shared resolution modules the diff touches. The cache lane owns session, MCP, watcher, warm/cold, incremental-update, and epoch scenarios; the test-gaps lane owns missing tests; the performance lane owns timings. `goals` stays one text, and each lane takes only its own part.
- The workflow splits `goals` into items at line breaks and at numbered clauses: `(1)`, `1.`, or `1)` at the start of a line or after a colon, semicolon, or sentence end. Other sentences stay in their item, so write each separate check as a numbered clause or on its own line. Text before the first number is one item. Every lane accounts for each item exactly once, as probed with its own evidence and artifacts or as another lane's, and a skipped lane probes no item.
- A goal accounting mistake that survives the correction round does not fail the review. The lane keeps its findings and measurements, and each item that it did not account for correctly counts as not probed by that lane: a claim without the lane's own evidence and artifacts, a claim from a skipped lane, an item that the lane owns but did not probe, and an item that the lane reported zero or several times. The report lists each one as `Goal accounting`. A lane that was normalized this way is not saved, so a rerun with the same `scratch` runs it again.
- A goal item that no lane probed is unprobed. The report lists it as `UNPROBED GOAL`, the result names it in `unprobedGoals`, the outcome is not clean, and the saved results of the lanes named as its owner are discarded, so a rerun dispatches only them.
- The performance lane and Verify share one added-work rule: extra work that base does not do on an ordinary update (a no-change or one-file update, or a quiet watched session) is a P0 regression even when timing stays within noise, and reproduced base and head counts confirm it. Work counts record file-system calls by category and call site (config, manifest, and source reads; `stat`, `readdir`, `realpath`), with one finding per differing category. The cache lane and Verify probe persisted data with each mutation (delete, rename, edit, restore of every referenced file) as a separate case.
- The workflow also runs a deterministic work matrix, beside Prepare and the snapshots, at most 2 processes at once. On copies of the pinned Hono and Humanizer corpora, it runs these steps in order: cold build, no-change update, one-file edit, added file, added directory with its own `tsconfig.json` that extends another config, deleted file, and edited config. Each step updates the disk-cached index in a fresh process for each build and counts every file-system call by category (config, manifest, source, directory, ignore, other, cache, outside), operation (read, stat including handle stat, readdir, realpath, open, access, write), path, and call site, plus the build report's parsed and cached counts. `WORK_SCENARIOS` and `WORK_CORPORA` in the workflow are data tables, so you can add steps and corpora there.
- Each corpus sequence runs three times per build on fresh copies, because a few counts vary between runs of one build. Each category and operation where every head run counts more than every base run becomes a work candidate with per-path and call-site detail; the report shows the full base/head table, with ranges for counts that vary. A count that varies between runs is reported as unstable, not as a candidate, and a count where head is below base is reported only. The performance lane must rule on every candidate, as a regression or as explained with a reason and evidence, and Verify reruns every candidate. Reviewers cannot accept a candidate: one that Verify reproduces goes to `needsAcceptance`, one that does not reproduce is dropped, and an ignored one fails the review.
- A review is clean (`clean: true`) only with no blocker, nothing in `needsAcceptance`, and no unprobed goal item. To accept a reproduced matrix candidate, pass `acceptedCosts`: entries `{ fingerprint, reason }` (the key may also be spelled `id`), with the fingerprint copied from `needsAcceptance` or from the report's NEEDS ACCEPTANCE lines. The fingerprint covers the corpus, scenario, category, operation, call sites, and counts (for persisted cases, the variant, mutation, and differing records), so changed counts need a new acceptance. A matched candidate is listed as accepted with its reason and does not block; put each accepted reason in the PR body. Reviewers never see `acceptedCosts`, and it is not a resume-key input: a rerun with the same `scratch` reuses Prepare and the lanes, reruns Verify, and applies the acceptances.
- The matrix also runs persisted-data cases: a Python package whose imported module is ignored, plain and with a legacy project snapshot, with delete, rename, edit, and restore of that module as separate cases. Each case compares the first and second reopen of the disk cache with a cold index. A difference that only head has becomes a candidate that the cache lane and Verify must rule on; differences that both builds have are reported. Matrix counts never include timing, so each build's counts are cached like a snapshot, keyed by the build, the corpus content, the matrix runner, and the runtime.
- The workflow caches each snapshot run in `cacheDir` (absolute; default `codegraph-odw-cache` in the OS temporary directory; outside every checkout and corpus). The key is the exact build (its `dist` bytes, every native addon it can resolve, and npm's installed-dependency record), the fixture and pinned-corpus contents with their Git ignore settings, the source `scripts/` directory, the Node and Git versions, the platform, `CODEGRAPH_*` and `NODE_PATH` variables, and `--jobs`. One entry serves a build as base, head, or prior head, so a shared baseline, a rerun of the same head, and a merged head reuse it. Snapshot processes run without `NODE_OPTIONS`.
- An entry is published with one rename once it is complete, and an entry whose files differ from its record is never served. The report gives `hit`, `stored`, `uncached`, or `failed` for each snapshot and side. `cacheMaxBytes` (default 5 GiB) bounds the cache: the least recently used entries are evicted first, but entries used in the last 6 hours are kept. Performance timings are never cached.
- With `scratch`, Prepare and each lane save their checked result to `<scratch>/<name>/result.json` (`prepare`, `regression`, `test-gaps`, `cache`, `performance`) with a key: the base and head commits, both build identities and snapshot keys, a hash of `mode`, `goals`, `corpora` (with their Git state), and `pinnedCorpusDir`, and a hash of the workflow code. A rerun with the same `scratch` and key reuses each saved result, and the report marks it reused; any key change reruns every step. `models` and `adapters` are not key inputs, so a review that failed on one provider can resume on another; use a new `scratch` to rerun every lane. A failed lane still fails the review, before timing starts, and the finished lanes keep their results.
- Verify merges duplicate reports from different lanes at the same source location. The report shows the highest severity, all reporting lanes, and the number of duplicates merged.
- The review result includes `laneCost` with wall time and agent attempts for each phase and lane. Wall time includes time spent waiting for an agent slot. Attempts include ODW schema retries; if the ODW event log is not available, the count is unknown.
- Matching unsupported API outcomes remain explicit baseline limitations, not empty answers. Missing optional language interpreters are reported as limitations; missing built Codegraph/native prerequisites or unexecuted required comparisons fail the review.
- Supply absolute `baseline`, `corpora`, and `scratch` paths. Scratch defaults to a unique directory below the OS temporary directory's `codegraph-odw` folder and must be outside every indexed root. Agents use separate scratch copies for mutable probes; they never edit the baseline or extra projects.
- Use `mode: "refactor"` in either workflow to require identical base/head outputs, including graph snapshots. The fix workflow's default mode is `"fix"`; the review workflow's default is `"change"`. Review uses `git diff <base>...<head>` and defaults `head` to `"HEAD"`.
- Use review `mode: "fixes"` for a fix round on the same base; after a rebase or a base change, use mode `change`. Set `priorResult` to the absolute path of the earlier review's result JSON and `priorHead` to the commit it reviewed.
  - The first lane that reported each prior blocker reruns its repro and must confirm it fixed; an unfixed prior blocker is verified again and blocks.
  - Lanes look for new regressions only in `priorHead..HEAD`. The deterministic comparison stays complete, with prior-head-to-head diffs added when the cache still holds the prior head's snapshots.
  - Every confirmed regression against base blocks, under unchanged severity rules: unfixed prior blockers, regressions caused by the fix commits, and regressions introduced before `priorHead` that the prior review missed. The report lists the last group separately, and the result also returns it as `missedByPrior`.
  - The performance lane is skipped only when `priorHead..HEAD` changes nothing under `src/`, `packages/`, or `scripts/benchmarks/` and no prior blocker belongs to it.
- Select models/adapters with `models` and `adapters`: fix accepts `implement` and `review`; pre-merge accepts `review`. Prefer a different model family for `review` than for `implement`. Unset roles use the configured adapter/model; model identifiers depend on that adapter.
- Keep local args/config files under `.odw/` outside `.odw/workflows/` so they remain ignored. The host still owns pushing, PRs, stacking, and merging. Follow-up issue drafts are returned, not published.

Both workflows require an absolute `pinnedCorpusDir`. Before the review lanes start, Prepare checks
that every benchmark corpus is present, clean, and at the commit in `scripts/benchmarks/corpus.json`.
Create the checkouts with:

```sh
node scripts/benchmarks/create-pinned-corpora.mjs /corpora/pinned
```

The script fetches only the pinned commits into bare repositories under `.repos/` and creates detached
checkouts. It keeps clean checkouts at the right commit. Move any dirty or wrong-commit checkout aside
with `git worktree move` for linked checkouts, or use a new directory.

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
- `cacheDir`, `cacheMaxBytes`, `snapshotJobs`, and `acceptedCosts` pass through to each review round. The review rounds use the `review` subdirectory of the fix run's scratch directory. Correction rounds also fix reproduced matrix candidates that reviewers ruled regressions; explained ones are left for the host, and the fix result's status is `needs-acceptance` while any remain. The status is `incomplete` while the review leaves a goal item unprobed, and `blocked` takes precedence over both.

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

To review an older commit with the current workflow, for example to replay an earlier review, check
the commit out in its own worktree, install and build it there, set `head` to that commit, and run this
checkout's workflow file by path:

```sh
git worktree add --detach /checkouts/replay <commit>
cd /checkouts/replay && npm ci && npm run build
odw run /checkouts/codegraph/.odw/workflows/codegraph-pre-merge.js --wait --source /checkouts/replay --args @replay-args.json --adapter omp --config <tools-config.json>
```

The snapshots use the source commit's scripts. With scripts older than `graph-edge-snapshot.mjs --dist`,
the graph snapshot is reported unavailable and the regression lane compares graphs itself; without
`--jobs`, pinned corpora are indexed one at a time.
