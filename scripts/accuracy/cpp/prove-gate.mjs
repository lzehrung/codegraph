#!/usr/bin/env node
import assert from "node:assert/strict";
import { loadAnswers, readManifest } from "./answers.mjs";
import { contradictions, marks } from "./marks.mjs";
import { projectInput, projects, runJudge } from "./projects.mjs";
import { positionKey } from "../shared/scorer.mjs";

export function mutants(data, marked) {
  const ambiguous = marked.assertions.find((mark) => mark.names.length === 2);
  const outside = marked.assertions.find((mark) => mark.kind === "^");
  const unknown = marked.assertions.find((mark) => mark.kind === "?");
  const changed = (mark, change) => ({
    ...data,
    sites: data.sites.map((site) =>
      positionKey(site.at) === positionKey(mark.at) ? { ...site, ...change(site) } : site,
    ),
  });
  return {
    "drops a header context": changed(ambiguous, ({ targets }) => ({ targets: targets.slice(0, 1) })),
    "turns an unavailable name into an outside name": changed(unknown, () => ({ unknown: false })),
    "claims a project target for a library name": changed(outside, () => ({ targets: [marked.anchors.get("row")] })),
  };
}

async function proveRenames() {
  const files = {
    "main.cpp":
      "int /*#original*/outside = 5;\n" +
      "int f(int same) { return /*@original*/outside; }\n" +
      "int main() { return f(5) - 5; }\n",
  };
  const { anchors, assertions } = marks(files, ["main.cpp"]);
  const at = anchors.get("original");
  function rename(next, sites) {
    return [
      {
        at,
        name: "outside",
        next,
        edits: sites.map(([file, line, column]) => ({
          start: [file, line, column],
          end: [file, line, column + "outside".length],
          before: "outside",
          after: next,
        })),
      },
    ];
  }
  const all = [at, assertions[0].at];
  const {
    result: [checks],
  } = await runJudge("rename", [
    {
      ...projectInput({ id: "rename-control", files, language: "cpp", run: true }),
      renames: [rename("replacement", all), rename("same", all), rename("replacement", [at])],
    },
  ]);
  assert.deepEqual(
    checks.map(([{ verdict }]) => verdict),
    ["equivalent", "falseSafe", "falseSafe"],
  );
  assert.equal(checks[1][0].why, "target changed");
  assert.equal(checks[2][0].why, "compile error");
}

if (import.meta.main) {
  const [mode, directory] = process.argv.slice(2);
  if (mode !== "--mutants")
    throw new Error("Usage: node scripts/accuracy/cpp/prove-gate.mjs --mutants [answers-directory]");
  const manifest = readManifest(directory);
  const set = manifest.sets.find(({ id }) => id === "handwritten");
  const [project] = await projects("-", "handwritten");
  const data = await loadAnswers(manifest, set, projectInput(project), undefined, directory);
  const marked = marks(project.files, data.files);
  assert.deepEqual(contradictions(data, marked), []);
  for (const [name, mutated] of Object.entries(mutants(data, marked))) {
    assert.equal(contradictions(mutated, marked).length, 1, name);
    console.log(`caught: ${name}`);
  }
  await proveRenames();
  console.log("accepted the working rename; caught the compiling capture and the omitted edit");
}
