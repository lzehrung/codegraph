#!/usr/bin/env node
import { parseArgs } from "node:util";
import { DEFAULT_ANSWER_CACHE, storeCachedAnswer } from "../shared/answer-cache.mjs";
import { FORMAT_VERSION } from "../shared/answers.mjs";
import { packText, writeChanged } from "../shared/files.mjs";
import { textDigest } from "../shared/projects.mjs";
import { collectAnswers } from "./answers.mjs";
import { ANSWERS, CASES, inputSha, judgeSha, projectInput, projects } from "./projects.mjs";

const { positionals, values } = parseArgs({
  options: { "cache-dir": { type: "string", default: DEFAULT_ANSWER_CACHE } },
  allowPositionals: true,
});
const [pinned, destination = ANSWERS, only, ...extra] = positionals;
if (!pinned || extra.length) {
  throw new Error(
    "Usage: node scripts/accuracy/csharp/generate.mjs <pinned-corpora> [answer-directory] [project-id|small|repros] [--cache-dir <directory>]",
  );
}

const repros = only === "repros";
const selected = (await projects(pinned, { repros })).filter(
  ({ id, commit }) => repros || !only || only === id || (only === "small" && !commit),
);
if (!selected.length) throw new Error("No matching C# projects.");
const input = selected.map(projectInput);
const started = performance.now();
const { roslyn, answers } = await collectAnswers(selected, input);
const outputs = new Map();
const sets = [];
for (const [i, project] of selected.entries()) {
  const { text, diagnostics, identifiers, conditionalChanges } = answers[i];
  const file = project.dir?.startsWith(`${CASES}/`) ? `${project.id}.json.gz` : undefined;
  if (file) outputs.set(file, packText(text));
  const digest = file ? textDigest(text) : storeCachedAnswer(values["cache-dir"], text);
  if (project.dir === `${CASES}/sdk`) {
    const positions = conditionalChanges.map((at) => `  [${at.join(", ")}]`);
    const json = positions.length ? `[\n${positions.join(",\n")}\n]\n` : "[]\n";
    outputs.set("sdk-conditional.json", Buffer.from(json));
  }
  sets.push({
    id: project.id,
    source: project.dir ?? project.id,
    ...(project.commit && { commit: project.commit }),
    inputSha256: inputSha(input[i]),
    answerSha256: digest,
    ...(file && { file }),
  });
  console.log(`${project.id}: ${project.files.length} files, ${identifiers} names, ${diagnostics} diagnostics`);
}
const manifest = { version: FORMAT_VERSION, roslyn, judgeSha256: judgeSha(), sets };
outputs.set("manifest.json", Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`));
const { changed, bytes } = writeChanged(destination, outputs);
console.log(
  `${outputs.size} files (${changed} changed, ${bytes} bytes), ${((performance.now() - started) / 1000).toFixed(1)} s`,
);
