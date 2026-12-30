#!/usr/bin/env node
import assert from "node:assert/strict";
import { runJudge } from "./judge.mjs";
import { applyPreview, comparePreview } from "./model.mjs";

const [toolchain, ...extra] = process.argv.slice(2);
if (!toolchain || extra.length) throw new Error("Usage: node scripts/accuracy/jvm/prove-renames.mjs <toolchain>");

const controls = [
  ["Control.java", "class Control {\n    int next = 20;\n    int run() { int old = 7; return next + old; }\n}\n"],
  ["Control.kt", "class Control {\n    val next = 20\n    fun run(): Int { val old = 7; return next + old }\n}\n"],
  [
    "Range.java",
    "class Choices {\n    static int next = 20;\n    record Range(int old) { Range { if (next < old) throw new IllegalArgumentException(); } }\n}\n",
  ],
];
const jobs = [];
const originals = [];
for (const [file, source] of controls) {
  const project = { id: file, files: { [file]: source } };
  const locations = [...source.split("\n")[2].matchAll(/\bold\b/g)].map(({ index }) => [0, 3, index + 1]);
  const [at] = locations;
  const makeEdit = (start, next) => ({ start, end: [0, start[1], start[2] + 3], before: "old", after: next });
  const original = originals.push(project) - 1;
  for (const [next, sites, expectation, why] of [
    ["fresh", locations, "equivalent", undefined],
    ["next", locations, "falseSafe", "compiler binding changed"],
    ["fresh", [at], "falseSafe", "new compiler error"],
  ]) {
    const request = { at, name: "old", next, edits: sites.map((start) => makeEdit(start, next)) };
    const applied = applyPreview(project, request);
    assert.ok(!applied.verdict);
    jobs.push({ request, applied, original, expectation, why });
  }
}

const result = await runJudge(toolchain, "collect", [...originals, ...jobs.map(({ applied }) => applied.project)]);
for (const [index, { request, applied, original, expectation, why }] of jobs.entries()) {
  const verdict = comparePreview(result[original], result[originals.length + index], request, applied);
  assert.equal(verdict.verdict, expectation);
  assert.equal(verdict.why, why);
}
console.log(
  `${jobs.length} sealed compiler controls passed: fresh rename, silent capture, and missing edit in each language`,
);
