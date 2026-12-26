#!/usr/bin/env node
// A real sealed check, separate from the fast tests which need no Docker.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { REPO, withTempTree } from "../shared/projects.mjs";
import { checkViews } from "./break-check.mjs";

await withTempTree(async (root) => {
  fs.copyFileSync(path.join(REPO, "tests/accuracy/go/repros/capture/main.go"), path.join(root, "main.go"));
  fs.writeFileSync(path.join(root, "go.mod"), "module example.test/sample\n\ngo 1.27.0\n");
  const at = [0, 5, 8];
  const view = { dir: ".", tags: [], tests: false, files: ["main.go"], requests: [at, [0, 8, 2], [0, 12, 12]] };
  const [plan] = await checkViews(root, [view]);
  assert.equal(plan.candidates[0].capture, "next");
  assert.equal(plan.candidates[1].same, "Right");
  assert.equal(plan.candidates[2].same, "Left");
  const jobs = ["next", "fresh", "func"].map((next) => [
    {
      at,
      name: "old",
      next,
      edits: [8, 30].map((column) => ({
        start: [0, 5, column],
        end: [0, 5, column + 3],
        before: "old",
        after: next,
      })),
    },
  ]);
  const [checked] = await checkViews(root, [{ ...view, jobs }]);
  const [capture, fresh, keyword] = checked.results.flat();
  assert.equal(capture.verdict, "falseSafe");
  assert.equal(capture.why, "rebound");
  assert.equal(fresh.verdict, "equivalent");
  assert.equal(keyword.verdict, "falseSafe");
  console.log("Go: captured untouched use, fresh control and reserved name judged correctly");
});
