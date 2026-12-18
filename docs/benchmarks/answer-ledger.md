# Answer ledger

Run `npm run answers:ledger` to replay changed answers from two [answer snapshot](./paired.md#answer-snapshots-for-reviews) directories. Use the same fixture or corpus bytes for both snapshots. The directories must contain the same named `.txt` files. For pinned snapshots, give `--corpus-dir` to check the pins and reuse the manifest's discovery scope.

```bash
npm run answers:ledger -- --base-dist /checkouts/base/dist --head-dist /checkouts/head/dist \
  --base-answers /review/base-answers --head-answers /review/head-answers \
  --corpus-dir /data/corpora --out /review/ledger --cache-dir /review/query-cache
```

The ledger selects changed goto positions and declarations with changed reference records. It does not enumerate new candidates. `--sample N` adds a deterministic sample of up to N unchanged reference declarations from those snapshots. For fixtures, omit `--corpus-dir`; the tool uses the current checkout's sample and edge-corpus projects.

To compare explicit positions instead, replace the snapshot options with `--root /data/project --targets /review/targets.json`. The target file is a JSON array, for example `[{"file":"main.py","line":7,"column":9}]`. Coordinates are 1-based and paths are relative to `--root`. Keep the project and both builds unchanged while the command runs.

The tool records `goToDefinition`, `findReferences` with exact sites and coverage reasons, and `previewRename` with safety and edits when available. It does not apply edits. Each child runs at most 250 API queries; every differing or timed-out target is checked alone in a fresh child. `--timeout SECONDS` sets the per-query limit after index and graph setup (default 30); `--jobs N` sets the child process limit (default 1).

Keep output and cache directories outside inputs and checkouts. Query results are keyed by the `dist` file hashes, corpus revision, query timeout, and target. Use the same `--cache-dir` to reuse results when either build changes; newly selected targets or newly required solo checks need their own entries. The default cache is `--out/cache`.

Read `ledger.json` for base and head answers, batch and solo evidence, and classification rules. `summary.md` lists counts by rule, query failures, and every regression in full. A failed query does not discard proof from another query, but the report still records the failure. A missing site reported by only one build is a candidate regression if the other build claims that its references are complete or its rename is safe.

The report counts equivalent semantic answers separately from raw differences. It lists changes to metadata and Python declaration anchors when the oracle proves the same binding and the reference and edit sites stay the same. A snapshot change that does not reproduce stays unclear.

The Python oracle uses `python3` on `PATH` and the standard `ast` module. It checks lexical scope, generic headers, and direct module imports where syntax proves the binding. It does not follow import chains or infer dynamic attributes or runtime dispatch. If Python is missing or cannot analyze the source, the ledger gives the reason and uses only language-independent rules.

Review unclear results. A successful run means the reports were written, not that the change is clean.
