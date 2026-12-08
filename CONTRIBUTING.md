# Contributing

- Follow [AGENTS.md](AGENTS.md), including its Semantic Accuracy Bar and verification requirements.
- See [agent workflows](docs/agent-workflows.md) for Codegraph CLI and library-session guidance.
- Edit documentation in `docs/` and the root Markdown files, never in `site/src/content/`: the [docs site](site/README.md) generates that directory from them.
- If you change answers, use `npm run answers:snapshot` to regenerate the snapshot. Classify each changed
  answer against base/head evidence before committing.
  `npm run answers:snapshot:corpora -- --help` describes scratch-only comparisons of pinned benchmark corpora.

## Local checks and CI

- Run `npm run check:pr` before opening a pull request. It runs the static checks, builds the project,
  runs the native-required tests, runs Vitest tests related to your changes, and checks fixtures and
  snapshots. The related run includes changed test files and local edits since the merge base with
  `origin/main`. If that ref is missing or stale, run `git fetch origin main`.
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

- Install Open Dynamic Workflows (ODW, 0.4.0 or later) and a tools-enabled agent adapter. For example, an `omp` adapter entry must allow shell/file tools; ODW's built-in tools-disabled `omp` entry is not sufficient. Pass your tools-enabled configuration with `--config <tools-config.json>` and choose `--adapter omp`, or use another tools-enabled adapter.
- Run the Node-based ODW CLI on Codegraph's supported Node version (22.16 or later).
- Prepare a dedicated head worktree with `npm ci` and `npm run build`, plus a separate checkout of `base` with its own dependencies and built `dist/`. The workflows do not install dependencies or build the baseline. Start `codegraph-fix` on a clean, non-protected branch.
- `codegraph-fix` reproduces every task item on the baseline, triages scope, implements in place, builds and runs focused verification, creates one local commit, then amends it for confirmed introduced review blockers. `maxRounds` defaults to 3; `fullGate: true` adds the final `npm run check` and at most one extra real-failure correction.
- `codegraph-pre-merge` is read-only: it compares detailed-graph edges, goto and references (including coverage), checks test gaps and cache invalidation, measures applicable performance paths, then independently verifies P0/P1 candidates. Both head and baseline must already be built. An incomplete lane fails the review rather than reporting a clean result.
- Verify merges duplicate reports from different lanes at the same source location. The report shows the highest severity, all reporting lanes, and the number of duplicates merged.
- The review result includes `laneCost` with wall time and agent attempts for each phase and lane. Wall time includes time spent waiting for an agent slot. Attempts include ODW schema retries; if the ODW event log is not available, the count is unknown.
- Matching unsupported API outcomes remain explicit baseline limitations, not empty answers. Missing optional language interpreters are reported as limitations; missing built Codegraph/native prerequisites or unexecuted required comparisons fail the review.
- Supply absolute `baseline`, `corpora`, and `scratch` paths. Scratch defaults to a unique directory below the OS temporary directory's `codegraph-odw` folder and must be outside every indexed root. Agents use separate scratch copies for mutable probes; they never edit the baseline or extra projects.
- Use `mode: "refactor"` in either workflow to require identical base/head outputs, including graph snapshots. The fix workflow's default mode is `"fix"`; the review workflow's default is `"change"`. Review uses `git diff <base>...<head>` and defaults `head` to `"HEAD"`.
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
