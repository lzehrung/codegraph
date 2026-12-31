#!/usr/bin/env node
import { parseArgs } from "node:util";
import { DEFAULT_ANSWER_CACHE } from "../shared/answer-cache.mjs";
import { sample } from "../shared/breaks.mjs";
import { describePosition } from "../shared/scorer.mjs";
import { loadAnswers, readManifest } from "./answers.mjs";
import { projectInput, projects } from "./projects.mjs";

const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: { answers: { type: "string" }, "cache-dir": { type: "string", default: DEFAULT_ANSWER_CACHE } },
});
const [pinned] = positionals;
if (!pinned)
  throw new Error("Usage: node scripts/accuracy/cpp/audit.mjs <pinned-corpora> [--answers DIR] [--cache-dir DIR]");
const manifest = readManifest(values.answers);
for (const project of await projects(pinned, "real")) {
  const input = projectInput(project);
  const set = manifest.sets.find(({ id }) => id === project.id);
  const data = await loadAnswers(manifest, set, input, values["cache-dir"], values.answers);
  const lines = Object.fromEntries(Object.entries(input.files).map(([file, text]) => [file, text.split("\n")]));
  const show = (at) => {
    const [file, line, column] = describePosition(data.files, at);
    const text = lines[file][line - 1] ?? "";
    return `${file}:${line}:${column} ${text.trim()}`;
  };
  let row = 0;
  for (const site of sample(data.sites, data.files, 20)) {
    console.log(`${project.id} ${++row} ${site.role} ${site.name}: ${show(site.at)}`);
    if (site.targets.length) for (const target of site.targets) console.log(`  => ${show(target)}`);
    else console.log(`  => ${site.reason ?? "outside"}`);
  }
}
