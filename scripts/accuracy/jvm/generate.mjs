#!/usr/bin/env node
import { encodeAnswers, FORMAT_VERSION } from "../shared/answers.mjs";
import { packText, writeChanged } from "../shared/files.mjs";
import { inputRevision, textDigest } from "../shared/projects.mjs";
import { judgeSha, runJudge, tools } from "./judge.mjs";
import { answers } from "./model.mjs";
import { ANSWERS, inputSha, projects } from "./projects.mjs";

const [toolchain, pinned, destination = ANSWERS, only, ...extra] = process.argv.slice(2);
if (!toolchain || !pinned || extra.length) {
  throw new Error(
    "Usage: node scripts/accuracy/jvm/generate.mjs <toolchain> <pinned-corpora> [answers] [project-id|small]",
  );
}
const selected = projects(pinned, only);
if (!selected.length) throw new Error("No matching JVM projects.");
const start = performance.now();
const fingerprint = judgeSha();
const result = await runJudge(toolchain, "collect", selected);
const output = new Map();
const sets = selected.map((project, index) => {
  const { id, group, files, license, url } = project;
  const data = answers(project, result[index]);
  const text = encodeAnswers({ ...data, tools });
  output.set(`${id}.json.gz`, packText(text));
  const sizes = Object.values(files).reduce((count, source) => count + Buffer.byteLength(source), 0);
  const unknown = { java: 0, kotlin: 0 };
  for (const { at, unknown: unresolved } of data.sites) {
    if (unresolved) unknown[data.files[at[0]].endsWith(".java") ? "java" : "kotlin"]++;
  }
  console.log(
    `${id}: ${data.files.length} files, ${data.sites.length} identifiers, unresolved ${JSON.stringify(unknown)}, ${data.diagnostics.length} errors`,
  );
  return {
    id,
    group,
    commit: inputRevision(project),
    url,
    license,
    inputSha256: inputSha(project),
    answerSha256: textDigest(text),
    files: data.files.length,
    bytes: sizes,
    identifiers: data.sites.length,
    unknown,
    diagnostics: data.diagnostics,
  };
});
if (judgeSha() !== fingerprint) throw new Error("The JVM judge changed while generating answers.");
output.set(
  "manifest.json",
  Buffer.from(`${JSON.stringify({ version: FORMAT_VERSION, ...tools, judgeSha256: fingerprint, sets }, null, 2)}\n`),
);
const { changed, bytes } = writeChanged(destination, output);
console.log(
  `${output.size} outputs (${changed} changed, ${bytes} bytes), ${((performance.now() - start) / 1000).toFixed(1)} s`,
);
