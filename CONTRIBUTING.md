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

- Run `npm run check:pr` once, on the final rebased head before merging. It runs static checks, builds
  the project, runs affected Vitest tests, and checks fixtures and snapshots. The test step includes
  tracked and untracked changes since the merge base with `origin/main`. If that ref is missing or
  stale, run `git fetch origin main`.
- Run `npm run test:affected -- --dry-run` to see each selected test file and its reason. The selector
  includes changed tests, users of changed test helpers, and tests that directly import changed
  files. It does not follow imports through unchanged source modules. It also selects language
  suites, a fixed set of tests (including the edge corpus) for shared indexing, graph, resolution,
  and native code, and the graph delta test for scope changes. A changed language-owned source file
  (for example `src/languages/definitions/swift.ts` or `src/indexer/scope-binding-policies/csharp-binding.ts`)
  also selects the top-level suites named for that language or its alias (`tests/swift-*.test.ts`,
  `tests/jvm-*.test.ts` for Java and Kotlin). A changed shared scope file (`src/indexer/scope*.ts`)
  selects these suites for every language.
- Native changes select all native-required suites. When an affected run selects any native-required
  suite, it checks that the addon loads and runs the suite in native-required mode. Changes to the
  native package, dependency fields in `package.json`, `package-lock.json`, Vitest config, or a helper
  used by more than half the tests select the full Vitest suite.
- During iteration and after each fix round, run only the tests for the files you change and
  `npm run check:fixtures`.
- Run `npm run check` before a release or for a wide change. It runs the full local gate, including
  Rust tests and unsharded JavaScript coverage.
- CI runs the Linux coverage suite in six shards of two workers each and checks coverage on the
  merged report. It also runs the Windows checks. To run the macOS source lane, start CI manually.
  On a manual run, set `coverage_workers` to change the default of two workers per shard.
- Docs-only pull requests still check formatting and change records but skip builds and tests.

## Maintainer merges

From a clean feature worktree with GitHub CLI authenticated for `origin`, run
`npm run merge:pr -- <branch> "<title>" <pr-body-file>`. Use `--worktree`, `--lock`, and `--log-dir`
or `CODEGRAPH_MERGE_WORKTREE`, `CODEGRAPH_MERGE_LOCK`, and `CODEGRAPH_MERGE_LOG_DIR`. Paths are relative
to the invocation directory. The worktree defaults to the current directory; the lock and logs default
to `codegraph-merge-pr.lock` and `codegraph-merge-pr-logs` in the OS temporary directory. Keep the lock
and logs outside the checkout, and use one shared lock path for maintainer merges on the same host.
`CODEGRAPH_MERGE_CARGO_DIR` sets the parent of the shared and per-worktree Cargo targets (default:
`codegraph-merge-pr-cargo` in the OS temporary directory).

The command takes main's copy only when every rebase conflict is in an output it regenerates (fixture
docs, call-form docs, graph snapshots; never answer snapshots), builds the project, and
regenerates fixture docs, call-form docs, and graph snapshots under the lock. It checks that the
build inputs did not change and the committed files match the generated output. On that head it
runs static checks, affected tests, `fixtures:check-clean`, and `answers:snapshot:check` without
repeating the build, fixture matrix run, or graph snapshot generation.

`npm run check:pr` still runs every check when invoked directly. `--finish` asserts the existing
head already passed the gate; it still checks the change record and runs every fixture check. An
environment exception must be named with
`--accept-env-failure 'tests/file.test.ts::full test title::error text'`; the default is none.

The script pushes with a lease, requires complete green CI on the exact pushed head, waits for
`release.yml` to be idle, and pins the squash merge to that SHA. If a merge conflict requires another
rebase, the new head needs its own gate and CI. Use `--help` for the polling deadlines, `--dry-run` to
print the plan without writes or network, or `--who-holds` to inspect the lock's holder record. A dead
merge runner (no recorded command) is reported, never replaced automatically. A lock file with no holder record (for example one
created by `flock`) is reported as belonging to another lock tool and is never taken.

Run other heavy local jobs (builds, test suites, benchmarks) under the same lock with
`npm run heavy -- <command> [args...]` (or `node scripts/maintainer/heavy-lock.mjs -- <command> [args...]`),
passing the same `--lock` or `CODEGRAPH_MERGE_LOCK` that `merge:pr` uses. It waits for the lock
(`--wait-seconds`, default 14400), passes stdio and the exit code through, forwards `SIGINT`/`SIGTERM`
to the command, and always releases the lock. Do not use `flock` on the same path: the two
protocols cannot exclude each other. `npm run heavy -- --who-holds` reports the holder.
`npm run heavy` records the PID and start time of the command it starts in the holder record. A waiter
(and `--clear-stale`) takes over a holder automatically, printing one line that names it, only when the holder is on this host,
the runner PID is dead and the recorded command PID is dead too (or alive with a different start time, so a reused PID
does not count). Descendants of the command are not checked. Anything unverifiable is refused with the reason: another host,
a record without a command (an older runner, or `merge:pr`), a failed process lookup. Cancelling a job that wraps
`npm run heavy` therefore no longer needs a manual `--clear-stale`. `--clear-stale` removes a stale lock without a recorded command
only when no live process has the holder's command line.

Waiters take the lock in arrival order. Each writes a ticket (a holder record) into `<lock>.queue/` and may take the
lock only while no live ticket sorts before its own, so a job that polls less often is no longer overtaken by newer ones.
A ticket is dropped when its waiter is provably gone (same host and PID dead, or the PID belongs to a process started
after the ticket was written); a ticket from another host, or one that cannot be checked, keeps blocking and is
printed. A ticket is removed when its waiter acquires the lock, times out or is interrupted. `--who-holds` lists the
queue in order after the holder.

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

1. The implementer runs the targeted tests and `npm run check:fixtures`. After building the clean head,
   write fixture answers, pinned answers, and graph edges to scratch with `--cache-dir <review-cache>`.
   Run `npm run answers:ledger` against base with `--review-cache-dir <review-cache>` for each changed
   answer snapshot. Use the same `cacheDir` for the review. Time the change only when no review will run.
2. One `codegraph-pre-merge` review reads these outputs, computes missing evidence, and measures performance once.
3. Each fix round is verified by rerunning the reviewer's repros and `npm run answers:ledger` against base. A second review runs only when the round changes answers outside its findings or adds a new mechanism.
4. The [maintainer merge script](#maintainer-merges) runs the PR gate on the final rebased head, then waits for green CI on that exact head.

- Install Open Dynamic Workflows (ODW, 0.4.0 or later) and a tools-enabled agent adapter. For example, an `omp` adapter entry must allow shell/file tools; ODW's built-in tools-disabled `omp` entry is not sufficient. Pass your tools-enabled configuration with `--config <tools-config.json>` and choose `--adapter omp`, or use another tools-enabled adapter.
- Run the Node-based ODW CLI on Codegraph's supported Node version (22.16 or later).
- Prepare a dedicated head worktree with `npm ci` and `npm run build`, plus a separate checkout of `base` with its own dependencies and built `dist/`. The workflows do not install dependencies or build the baseline. Start `codegraph-fix` on a clean, non-protected branch.
- `codegraph-fix` reproduces every task item on the baseline, triages scope, implements in place, builds and runs focused verification, creates one local commit, then amends it for confirmed introduced review blockers. `maxRounds` defaults to 3; `fullGate: true` adds the final `npm run check` and at most one extra real-failure correction.
- `codegraph-pre-merge` is read-only and requires built head and baseline checkouts. The regression lane reads fixture answers, pinned answers (including CPython), graph-edge diffs, and the [answer ledger](docs/benchmarks/answer-ledger.md) under `<scratch>/deterministic/`. The workflow runs `npm run answers:ledger` for changed answer targets; the lane investigates regression and unclear rows and probes only affected forms the snapshots do not cover. A missing or failed snapshot or ledger fails the review and is reported as a comparison not executed, never as no changes.
- For extra corpora, compare affected targets plus a seeded sample of up to `extraCorpusSampleSize` other declarations per corpus (default 2,000; `0` compares only affected targets). `extraCorpusSeed` selects the sample (default `"codegraph-pre-merge-v1"`). Do not sweep the entire project's references.
- By default, when both builds need pinned snapshots, they run two corpus jobs each at the same time.
  When only one build needs a pinned snapshot, it runs up to four corpus jobs. The ledger uses two
  jobs by default, or four when it reuses a snapshot from either build. `snapshotJobs` overrides the
  snapshot and ledger job counts (up to four for the ledger).
- `laneBudgetSeconds` overrides agent deadlines by lane (defaults: `regression` 1800, `test-gaps` 900, `cache` 1800, `performance` 1800). If a deadline or the adapter timeout is reached, the last checkpoint supplies findings and a list of what was covered and skipped. The lane reports `incomplete` and reruns on resume; ODW's adapter timeout is still the hard stop. Other incomplete results fail the review. A result that breaks a workflow check gets one correction within the same budget; only goal accounting mistakes can survive that correction.
- The cache lane owns session, MCP, watcher, warm/cold, incremental-update, and epoch scenarios; the test-gaps lane owns missing tests. Changes under `src/`, `packages/`, or `scripts/benchmarks/` trigger work counts. The performance lane times five interleaved base/head rounds if parsed, read, stat, or SQL count ranges do not overlap, or if the diff touches `src/indexer/`, `src/graphs/`, `src/util/resolution/`, `src/native/`, `src/util/project-files.ts`, or `src/util/paths.ts`. Use `performance: "force"` or `"skip"` to override. Skipped performance claims no goals.
- The workflow splits `goals` into items at line breaks and at numbered clauses: `(1)`, `1.`, or `1)` at the start of a line or after a colon, semicolon, or sentence end. Other sentences stay in their item, so write each separate check as a numbered clause or on its own line. Text before the first number is one item. Each lane that completes accounts for each item exactly once, as probed with its own evidence and artifacts or as another lane's.
- A goal accounting mistake that survives the correction round does not fail the review. The lane keeps its findings and measurements, and each item that it did not account for correctly counts as not probed by that lane: a claim without the lane's own evidence and artifacts, a claim from a skipped lane, an item that the lane owns but did not probe, and an item that the lane reported zero or several times. The report lists each one as `Goal accounting`. A lane that was normalized this way is not saved, so a rerun with the same `scratch` runs it again.
- A goal item that no lane probed is unprobed. The report lists it as `UNPROBED GOAL`, the result names it in `unprobedGoals`, the outcome is not clean, and the saved results of the lanes named as its owner are discarded, so a rerun dispatches only them.
- The performance lane and Verify share one added-work rule: extra work that base does not do on an ordinary update (a no-change or one-file update, or a quiet watched session) is a P0 regression even when timing stays within noise, and reproduced base and head counts confirm it. Work counts record file-system calls by category and call site (config, manifest, and source reads; `stat`, `readdir`, `realpath`), with one finding per differing category. The cache lane and Verify probe persisted data with each mutation (delete, rename, edit, restore of every referenced file) as a separate case.
- The deterministic work matrix runs beside the snapshots, at most 2 processes at once. On copies of the pinned Hono and Humanizer corpora, it runs these steps in order: cold build, no-change update, one-file edit, added file, added directory with its own `tsconfig.json` that extends another config, deleted file, and edited config. Each step updates the disk-cached index in a fresh process for each build and counts file-system and SQLite calls, plus the build report's parsed and cached counts.
- Each corpus sequence runs three times per build on fresh copies. Each category and operation where every head run counts more than every base run becomes a candidate with call-site detail; unstable counts and lower counts are reported separately. When the performance lane runs, its reviewer must rule on every candidate. Verify reruns each candidate even when the performance lane skips timing or runs out of time; one that reproduces goes to `needsAcceptance`, and one that does not reproduce is dropped.
- A review is clean (`clean: true`) only with no blocker, pending acceptance, unprobed goal, incomplete lane, or unchecked prior blocker. To accept a reproduced matrix candidate, pass `acceptedCosts`: entries `{ fingerprint, reason }` (the key may also be spelled `id`), with the fingerprint copied from `needsAcceptance` or from the report's NEEDS ACCEPTANCE lines. The fingerprint covers the corpus, scenario, category, operation, call sites, and counts (for persisted cases, the variant, mutation, and differing records), so changed counts need a new acceptance. A matched candidate is listed as accepted with its reason and does not block; put each accepted reason in the PR body. Reviewers never see `acceptedCosts`, and it is not a resume-key input: a rerun with the same `scratch` reuses Prepare and the completed lanes, reruns Verify, and applies the acceptances.
- The matrix also runs persisted-data cases: a Python package whose imported module is ignored, plain and with a legacy project snapshot, with delete, rename, edit, and restore of that module as separate cases. Each case compares the first and second reopen of the disk cache with a cold index. A difference that only head has becomes a candidate that the cache lane and Verify must rule on; differences that both builds have are reported. Matrix counts never include timing, so each build's counts are cached like a snapshot, keyed by the build, the corpus content, the matrix runner, and the runtime.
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
- Use `mode: "refactor"` in either workflow to require identical base/head outputs, including graph snapshots. The fix workflow's default mode is `"fix"`; the review workflow's default is `"change"`. Review uses `git diff <base>...<head>` and defaults `head` to `"HEAD"`.
- Use review `mode: "fixes"` for a fix round on the same base; after a rebase or a base change, use mode `change`. Set `priorResult` to the absolute path of the earlier review's result JSON and `priorHead` to the commit it reviewed.
  - The first lane that reported each prior blocker reruns its repro and must confirm it fixed; an unfixed prior blocker is verified again and blocks.
  - Lanes look for new regressions only in `priorHead..HEAD`. The deterministic comparison stays complete, with prior-head-to-head diffs added when the cache still holds the prior head's snapshots.
  - Every confirmed regression against base blocks, under unchanged severity rules: unfixed prior blockers, regressions caused by the fix commits, and regressions introduced before `priorHead` that the prior review missed. The report lists the last group separately, and the result also returns it as `missedByPrior`.
  - The performance gate still uses the base-to-head diff. Skipping performance does not mark a prior performance blocker as fixed.
- Select models/adapters with `models` and `adapters`: fix accepts `implement` and `review`; pre-merge accepts `review`. Prefer a different model family for `review` than for `implement`. Unset roles use the configured adapter/model; model identifiers depend on that adapter.
- Keep local args/config files under `.odw/` outside `.odw/workflows/` so they remain ignored. The host still owns pushing, PRs, stacking, and merging. Follow-up issue drafts are returned, not published.

Pass `heavyLock` with the absolute lock path used by `npm run heavy`; do not wrap the whole review in that command. Snapshot cache hits do not take the lock. The snapshot batch, answer ledger runs, and the single paired timing session take it. The report shows the time the snapshot batch spent under the lock separately from total snapshot time.

Use `snapshotKeysOnly: true` to read verified output directories in `cached.snapshots` and
`cached.ledgers` without starting a review. A `null` directory means there is no reusable output.
On a miss, run the snapshot scripts with `--cache-dir <review-cache>` and write the outputs to
separate scratch directories. For a changed answer snapshot, run `npm run answers:ledger` with
`--review-cache-dir <review-cache>` and the base and head answer directories. It publishes the report
if both input snapshots match their cache entries. By default it uses `<review-cache>/answer-ledger`
for individual queries, the same directory the review passes to `--cache-dir`.
To import older standalone outputs, pass `priorSnapshots: [{ "dir": "<absolute output directory>", "key": "<recorded key>" }]`.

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
- `cacheDir`, `cacheMaxBytes`, `snapshotJobs`, `heavyLock`, `priorSnapshots`, `acceptedCosts`, `extraCorpusSampleSize`, `extraCorpusSeed`, `laneBudgetSeconds`, and `performance` pass through to each review round. Correction rounds also fix reproduced matrix candidates that reviewers ruled regressions; explained ones are left for the host with status `needs-acceptance`. An unprobed goal or budget-limited lane makes the fix status `incomplete`. `blocked` takes precedence over both.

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

The snapshots and ledger use the source commit's scripts. A replay requires `npm run answers:ledger`
and `graph-edge-snapshot.mjs --dist`; a missing command or flag fails before the review lanes run.
Without `--jobs`, pinned corpora are indexed one at a time.
