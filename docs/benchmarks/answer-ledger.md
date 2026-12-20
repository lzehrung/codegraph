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

If a snapshot declaration exists in only one build, the ledger automatically replays `findReferences` and `previewRename` at its position in both builds. The row records those positional answers as `base` and `head` and keeps the exact queries under `exactDeclaration`. The oracle classifies whether the head still resolves the binding; without proof the row stays unclear.

When `goToDefinition` at a use moves to another declaration, the ledger classifies the new target, not the differences between the two declarations' reference or rename sets. It compares those sets on each declaration's own row. Without oracle evidence for the new target, the retarget stays unclear.

The report counts equivalent semantic answers separately from raw differences. It lists metadata changes and changes to Python anchors that the oracle proves refer to the same binding. A snapshot change that does not reproduce stays unclear.

The Python oracle uses `python3` on `PATH` and the standard `ast` module. It checks lexical scope, generic headers, and direct module imports where syntax proves the binding. It does not follow import chains or infer dynamic attributes or runtime dispatch. If Python is missing or cannot analyze the source, the ledger gives the reason and uses only language-independent rules.

For a function-local name with several stores, `goToDefinition` at a read checks statement order. A completed store in the same suite, or in an enclosing suite before entry, rules out older stores. An assignment takes effect after its right-hand side. If another store could reach the read through a compound statement or a loop iteration, a single possible target stays unclear.

A read of the cell in a nested function, lambda, or comprehension can see any store. If the target changes to one of these possible stores, the result stays unclear. When a build replaces a target for a multi-store read with `not_found`, the ledger reports `conservative-loss`, not a regression.

This check does not execute code or evaluate conditions. It does not prove exact exception paths, expression order, or when a call makes a `nonlocal` store. It does not change single-store, module, or class-body lookup, or which sites count as references or rename edits.

Review unclear results. A successful run means the reports were written, not that the change is clean.
