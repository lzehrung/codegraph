#!/usr/bin/env node
import path from "node:path";
import { parseArgs } from "node:util";
import { DEFAULT_ANSWER_CACHE, storeCachedAnswer } from "../shared/answer-cache.mjs";
import { FORMAT_VERSION } from "../shared/answers.mjs";
import { packText, writeChanged } from "../shared/files.mjs";
import { textDigest } from "../shared/projects.mjs";
import { encodeCpp } from "./answers.mjs";
import { ANSWERS, inputSha, judgeSha, projectInput, projects, runJudge } from "./projects.mjs";

const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: { "cache-dir": { type: "string", default: DEFAULT_ANSWER_CACHE } },
});
const [pinned, output, only, ...extra] = positionals;
if (!pinned || !output || extra.length)
  throw new Error(
    "Usage: node scripts/accuracy/cpp/generate.mjs <pinned-corpora|-> <output> [all|small|programs|real|id] [--cache-dir DIR]",
  );
if (path.resolve(output) === path.resolve(ANSWERS)) throw new Error("Generate Clang answers in scratch, not in Git.");
const selected = await projects(pinned, only);
if (!selected.length) throw new Error("No C/C++ projects selected.");
const sets = [];
const outputs = [];
let tools;
const digest = judgeSha();
const real = selected.filter(({ commit }) => commit).map((project) => [project]);
const small = selected.filter(({ commit }) => !commit);
const batches = [...real];
for (let i = 0; i < small.length; i += 40) batches.push(small.slice(i, i + 40));
for (const batch of batches) {
  const inputs = batch.map(projectInput);
  const answer = await runJudge("answers", inputs);
  tools ??= answer.tools;
  if (answer.tools.clang !== tools.clang) throw new Error("Clang changed during generation.");
  for (const [i, { id, commit }] of batch.entries()) {
    const data = answer.result[i];
    const encoded = encodeCpp(data, tools);
    const file = id === "handwritten" ? `${id}.json.gz` : undefined;
    const answerSha256 = file ? textDigest(encoded) : storeCachedAnswer(values["cache-dir"], encoded);
    if (file) outputs.push([file, packText(encoded)]);
    sets.push({
      id,
      commit,
      inputSha256: inputSha(inputs[i]),
      answerSha256,
      file,
      files: data.files.length,
      names: data.sites.length,
      declarations: data.declarations.length,
      unknown: data.sites.filter((site) => site.unknown).length,
      outside: data.sites.filter((site) => !site.unknown && !site.targets.length).length,
      disagreements: data.disagreements.length,
      errors: Object.keys(data.errors).length,
    });
    if (commit) console.log(`${id}: ${JSON.stringify(sets.at(-1))}`);
  }
  console.log(`Clang answers: ${sets.length}/${selected.length}`);
}
if (judgeSha() !== digest) throw new Error("Clang judge changed during generation.");
const manifest = JSON.stringify({ version: FORMAT_VERSION, tools, judgeSha256: digest }, null, 2).slice(0, -2);
const setRows = sets
  .sort((a, b) => (a.id < b.id ? -1 : Number(a.id > b.id)))
  .map((set) => `    ${JSON.stringify(set)}`);
outputs.push(["manifest.json", Buffer.from(`${manifest},\n  "sets": [\n${setRows.join(",\n")}\n  ]\n}\n`)]);
console.log(writeChanged(path.resolve(output), outputs));
