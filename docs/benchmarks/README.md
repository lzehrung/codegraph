# Documentation benchmarks

Codegraph's benchmarks answer three questions: is a change faster or slower, is it still correct on real code, and did any answer change? The table below names the command for each question, what it measures, and where the result lives. Run the ones that match what you changed. The workflow benchmark has a result committed in this repository, so you can read real output here without running anything.

| Benchmark or snapshot  | Command                    | What it measures                                                | Where results live                                         |
| ---------------------- | -------------------------- | --------------------------------------------------------------- | ---------------------------------------------------------- |
| Workflow doc benchmark | `npm run bench:docs`       | Local `explore` latency, step counts, and anchor completeness   | [`results.example.json`](./results.example.json) and below |
| Query substrate        | `npm run bench:query`      | Warm CLI and MCP search latency on one repo                     | stdout                                                     |
| Paired performance     | `npm run bench:paired`     | Base vs head timing across nine operations on real repos        | `paired-benchmark.json` (see [`paired.md`](./paired.md))   |
| Real-code accuracy     | `npm run accuracy`         | Codegraph vs compiler oracles (TS and C#)                       | `.accuracy/` (see [`accuracy.md`](./accuracy.md))          |
| Answer ledger          | `npm run answers:ledger`   | Classifies changed snapshot targets                             | see [`answer-ledger.md`](./answer-ledger.md)               |
| Fixture test matrix    | `npm run bench:fixtures`   | Per-language status and counts from `tests/languages/*.test.ts` | [`fixture-snapshot.md`](./fixture-snapshot.md)             |
| Graph edge snapshot    | `npm run graph:snapshot`   | File-level and detailed symbol graph edges                      | `tests/snapshots/graph-edges/`                             |
| Answer snapshot        | `npm run answers:snapshot` | `goto` targets and `refs` results on fixtures                   | `tests/snapshots/answers/`                                 |

## Reproduce locally

Run the workflow doc benchmark from the repository root:

```bash
npm run bench:docs
```

This command rebuilds stale `dist/` output, runs all scenarios and variants serially, requires complete anchors, updates `results.example.json`, and rewrites the table below. Run `npm run bench:docs:check` to detect drift without rewriting.

For warm query latency on any repository:

```bash
npm run build
npm run bench:query -- --root . --cli-samples 5 --mcp-samples 10
```

Add `--include-baseline` for same-machine `--cache off` rows. Compare runs only with the same root, revision, query, Node.js version, and machine state.

## What the workflow benchmark measures

Each scenario in [`scenarios.json`](./scenarios.json) runs on a tiny local fixture with four variants:

- **Baseline:** three direct file reads from preselected paths.
- **Cold CLI (`codegraph`):** one `codegraph explore <query> --root <fixture> --cache off --json` call in a new process.
- **Warm CLI (`warm-cli`):** same command in a new process with a prewarmed temporary disk cache.
- **Warm MCP (`warm-mcp`):** one `explore` call through a reused in-process MCP handler session.

Medians are reported separately per scenario and variant. **File reads** counts baseline read steps or unique paths returned in `packets` or `fileView`. **Completeness** checks whether expected anchors and declared ordering rules appear in the output.

## Checked results

[`results.example.json`](./results.example.json) stores the raw runs and host metadata (Node.js, platform, CPU, memory) with a SHA-256 digest of `scenarios.json`.

<!-- benchmark-results:start -->

| Scenario                         | Variant   | Samples | Median tool calls | Median file reads | Median wall time (ms) | Complete runs | Minimum completeness | Reviewed relationships                              |
| -------------------------------- | --------- | ------: | ----------------: | ----------------: | --------------------: | ------------: | -------------------: | --------------------------------------------------- |
| repo-orientation-small-ts        | baseline  |       3 |                 3 |                 3 |                 2.528 |             3 |                 100% | -                                                   |
| repo-orientation-small-ts        | codegraph |       3 |                 1 |                 3 |               750.271 |             3 |                 100% | -                                                   |
| repo-orientation-small-ts        | warm-cli  |       3 |                 1 |                 3 |               761.233 |             3 |                 100% | -                                                   |
| repo-orientation-small-ts        | warm-mcp  |       3 |                 1 |                 0 |                 0.899 |             3 |                 100% | -                                                   |
| python-import-reference          | baseline  |       3 |                 3 |                 3 |                 2.113 |             3 |                 100% | -                                                   |
| python-import-reference          | codegraph |       3 |                 1 |                 3 |               762.438 |             3 |                 100% | -                                                   |
| python-import-reference          | warm-cli  |       3 |                 1 |                 3 |               768.556 |             3 |                 100% | -                                                   |
| python-import-reference          | warm-mcp  |       3 |                 1 |                 0 |                 0.618 |             3 |                 100% | -                                                   |
| sql-migration-application-review | baseline  |       3 |                 3 |                 3 |                 2.381 |             3 |                 100% | -                                                   |
| sql-migration-application-review | codegraph |       3 |                 1 |                 3 |               809.596 |             3 |                 100% | -                                                   |
| sql-migration-application-review | warm-cli  |       3 |                 1 |                 3 |                749.54 |             3 |                 100% | -                                                   |
| sql-migration-application-review | warm-mcp  |       3 |                 1 |                 0 |                 0.478 |             3 |                 100% | -                                                   |
| mixed-docs-source-graph          | baseline  |       3 |                 3 |                 3 |                 1.884 |             3 |                 100% | -                                                   |
| mixed-docs-source-graph          | codegraph |       3 |                 1 |                 3 |               746.868 |             3 |                 100% | -                                                   |
| mixed-docs-source-graph          | warm-cli  |       3 |                 1 |                 3 |               744.929 |             3 |                 100% | -                                                   |
| mixed-docs-source-graph          | warm-mcp  |       3 |                 1 |                 0 |                 0.856 |             3 |                 100% | -                                                   |
| installer-preservation-ranking   | baseline  |       3 |                 3 |                 3 |                 2.066 |             3 |                 100% | -                                                   |
| installer-preservation-ranking   | codegraph |       3 |                 1 |                 3 |               760.986 |             3 |                 100% | 4 exact observations; ranks in results.example.json |
| installer-preservation-ranking   | warm-cli  |       3 |                 1 |                 3 |               762.427 |             3 |                 100% | 4 exact observations; ranks in results.example.json |
| installer-preservation-ranking   | warm-mcp  |       3 |                 1 |                 0 |                 0.284 |             3 |                 100% | 4 exact observations; ranks in results.example.json |

<!-- benchmark-results:end -->

In the first scenario, the baseline takes 3 tool calls and 3 file reads. One `codegraph explore` call returns the same anchors, and a warm MCP session reads no files itself. Wall times are in the table too, but only the counts are stable from run to run.

## How to read the table

- **Do not divide Codegraph rows by baseline rows.** Baseline reads run in-process on preselected paths; CLI rows include process startup, discovery, indexing, and JSON output.
- **Warm CLI includes process startup.** On tiny fixtures, startup and cache validation exceed saved index work.
- **Warm MCP isolates session reuse.** It runs in-process and excludes transport framing.
- **Completeness is not answer quality.** It checks only declared anchors and ordering rules, not tokens, relevance, or general correctness.
- **Three samples are modest.** Fixtures are tiny and synthetic, and OS file caches are not cleared.

For a focused TypeScript regression guard on refactor plans, see `tests/refactor-plan-performance.test.ts` and `tests/fixtures/refactor-plan-performance`.

## Snapshots

- **`tests/snapshots/graph-edges/`:** plain-ASCII, sorted file-level and detailed symbol graph edges for `tests/samples/` and `tests/edge-corpus/`. Regenerate with `npm run graph:snapshot` and verify with `npm run graph:snapshot:check`.
- **`tests/snapshots/answers/`:** `goToDefinition` targets, `via`/`prov` metadata, and `findReferences` results in returned order. Regenerate with `npm run answers:snapshot` and verify with `npm run answers:snapshot:check`. See [the answer snapshot review guide](./paired.md#answer-snapshots-for-reviews).
- **`fixture-snapshot.md`:** generated from `tests/languages/*.test.ts`. Regenerate with `npm run bench:fixtures` and verify with `npm run bench:fixtures:check`.

## Related docs

- [How it works](../how-it-works.md)
- [Agent workflows](../agent-workflows.md)
