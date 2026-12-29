# Output comparison

```sh
node scripts/accuracy/outputs/compare.mjs PROJECT PLAN.json LEFT_DIST LEFT_ENGINE RIGHT_DIST RIGHT_ENGINE
```

Use two builds, two engine modes (`typescript` and `rust`), or both. Each build's receipt, loaded addon and per-family index route must agree. The tool edits only a temporary copy; it never builds or runs the project.

Copy a plan from `tests/accuracy/outputs/`. Set `edit.file` to a project-relative file and `edit.before`/`edit.after` to a unique replacement. `views`, `paths`, `queries`, and `hierarchy` select bounded queries; hierarchy targets use the same handles as the CLI. File dependencies and symbol edges are counted across the project.

The [Rust plan](../../../tests/accuracy/outputs/rust-plan.json) edits a call through a typed receiver. A same-named method on another type remains in the project, so a change in its call list is visible.

Output groups rows by surface and edge kind, with counts, examples and a digest of all changed rows. Timing and freshness bookkeeping are omitted; refusals are answers, not empty lists. A warm or reopened result that differs from a cold build makes the command fail. Cross-engine differences are evidence to review, not a claim that either engine is right.
