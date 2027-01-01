#!/usr/bin/env node
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { scoreCalls } from "../cpp/views.mjs";
import { usesByDeclaration } from "../shared/answers.mjs";
import { positionKey } from "../shared/scorer.mjs";
import { scoreView } from "../shared/view-scorer.mjs";
import { loadAnswers, readManifest, verify } from "./answers.mjs";
import { projectInput, projects, runJudge } from "./projects.mjs";

export function mutants(data) {
  const method = data.sites.find(
    (s) => s.name === "deliver" && s.role === "call" && data.files[s.at[0]] === "Types.swift",
  );
  const label = data.sites.find(
    (s) => s.name === "to" && s.role === "argument-label" && data.files[s.at[0]] === "main.swift",
  );
  const inactive = data.sites.find((s) => s.name === "inactive");
  const other = data.sites.find(
    (s) => s.name === "deliver" && s.declares && !method.targets.some((at) => positionKey(at) === positionKey(s.at)),
  );
  const change = (at, patch) => ({
    ...data,
    sites: data.sites.map((site) => (site === at ? { ...site, ...patch } : site)),
  });
  return {
    "wrong owner": change(method, { targets: [other.at] }),
    "lost label": change(label, { targets: [] }),
    "inactive as outside": change(inactive, { unknown: false }),
  };
}

async function proveLists(data) {
  const uses = usesByDeclaration(data.sites);
  const target = data.sites.find((site) => site.name === "title" && site.declares);
  const byAt = new Map(data.sites.map((site) => [positionKey(site.at), site]));
  const probe = (bad) => ({
    async definition(at) {
      return byAt.get(positionKey(at)).targets[0] ?? null;
    },
    async references(at) {
      const refs = uses.get(positionKey(at)) ?? [];
      return {
        target: at,
        complete: true,
        sites: bad && positionKey(at) === positionKey(target.at) ? refs.slice(1) : refs,
      };
    },
    async rename() {
      return null;
    },
  });
  assert.equal((await scoreView(data, probe(false))).refCounts.falseComplete, 0);
  assert.equal((await scoreView(data, probe(true))).refCounts.falseComplete, 1);
}

export async function proveRenames() {
  const input = projectInput({
    id: "rename-proof",
    files: { "main.swift": "func value() -> Int { 7 }\nprint(value())\n" },
    run: true,
    expected: "7",
  });
  const preview = (n) => {
    const edit = (line, column) => ({
      start: [0, line, column],
      end: [0, line, column + 5],
      before: "value",
      after: "newValue",
    });
    return { at: [0, 1, 6], name: "value", next: "newValue", edits: [edit(1, 6), edit(2, 7)].slice(0, n) };
  };
  const captured = projectInput({
    id: "capture-proof",
    files: { "main.swift": "let total = 7\nfunc report(_ other: Int) -> Int {\n    return total + other\n}\n" },
  });
  const edit = (line, column) => ({
    start: [0, line, column],
    end: [0, line, column + 5],
    before: "total",
    after: "other",
  });
  const { result } = await runJudge("rename", [
    { ...input, renames: [[preview(2)], [preview(1)]] },
    { ...captured, renames: [[{ at: [0, 1, 5], name: "total", next: "other", edits: [edit(1, 5), edit(3, 12)] }]] },
  ]);
  assert.equal(result[0][0][0].verdict, "equivalent");
  assert.equal(result[0][1][0].why, "new Swift compiler error");
  assert.equal(result[1][0][0].why, "Swift binding changed after typechecking");
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  assert.equal(process.argv[2], "--mutants");
  const directory = process.argv[3];
  const manifest = readManifest(directory);
  const input = projectInput((await projects("-", "handwritten"))[0]);
  const data = await loadAnswers(
    manifest,
    manifest.sets.find(({ id }) => id === input.id),
    input,
    undefined,
    directory,
  );
  assert.deepEqual(verify(input, data), []);
  for (const [name, mutant] of Object.entries(mutants(data))) {
    assert.equal(verify(input, mutant).length, 1, name);
    console.log(`caught: ${name}`);
  }
  await proveLists(data);
  console.log("caught: incomplete list marked complete");
  const [[at, from, [to]]] = data.calls;
  assert.equal(scoreCalls(data, new Set(), [[at, from, to]]).right, 1);
  assert.equal(scoreCalls(data, new Set(), [[at, from, from]]).wrong.length, 1);
  console.log("caught: wrong call edge");
  await proveRenames();
  console.log("accepted a working rename; caught a missing edit and a compiling capture");
}
