#!/usr/bin/env node
import path from "node:path";
import { parseArgs } from "node:util";
import { DEFAULT_ANSWER_CACHE, storeCachedAnswer } from "../shared/answer-cache.mjs";
import { FORMAT_VERSION } from "../shared/answers.mjs";
import { packText, writeChanged } from "../shared/files.mjs";
import { textDigest } from "../shared/projects.mjs";
import { encodeJvmAnswers } from "./answers.mjs";
import { judgeSha, runJudge, tools } from "./judge.mjs";
import { answers } from "./model.mjs";
import { ANSWERS, inputSha, projects } from "./projects.mjs";

// CI reads only these source controls, without Git corpora, a JDK or Docker.
const IN_GIT = new Set(["applications", "interop", "java-navigation", "missing-packages", "sample-java"]);
const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: { "cache-dir": { type: "string", default: DEFAULT_ANSWER_CACHE } },
});
const [toolchain, pinned, output, only, ...extra] = positionals;
if (!toolchain || !pinned || !output || extra.length) {
  throw new Error(
    "Usage: node scripts/accuracy/jvm/generate.mjs <toolchain> <pinned-corpora> <output-directory> [project-id|small] [--cache-dir DIR]",
  );
}
if (path.resolve(output) === path.resolve(ANSWERS)) throw new Error("Generate JVM answers in scratch, not in Git.");
const selected = projects(pinned, only);
if (!selected.length) throw new Error("No matching JVM projects.");
const start = performance.now();
const fingerprint = judgeSha();
const result = await runJudge(toolchain, "collect", selected);
if (judgeSha() !== fingerprint) throw new Error("The JVM judge changed while generating answers.");
const outputs = [];
const sets = selected.map((project, index) => {
  const { id, commit, group, view, files } = project;
  const data = answers(project, result[index]);
  const text = encodeJvmAnswers(data);
  const file = IN_GIT.has(id) ? `${id}.json.gz` : undefined;
  const answerSha256 = file ? textDigest(text) : storeCachedAnswer(values["cache-dir"], text);
  if (file) outputs.push([file, packText(text)]);
  const unknown = { java: 0, kotlin: 0 };
  for (const { at, unknown: unresolved } of data.sites) {
    if (unresolved) unknown[data.files[at[0]].endsWith(".java") ? "java" : "kotlin"]++;
  }
  return {
    id,
    commit,
    group,
    view: view ?? (commit ? "production" : "fixture"),
    inputSha256: inputSha(project),
    answerSha256,
    file,
    files: data.files.length,
    bytes: Object.values(files).reduce((count, source) => count + Buffer.byteLength(source), 0),
    identifiers: data.sites.length,
    unknown,
    diagnostics: data.diagnostics.length,
  };
});
const header = JSON.stringify({ version: FORMAT_VERSION, ...tools, judgeSha256: fingerprint }, null, 2).slice(0, -2);
const rows = sets.map((set) => `    ${JSON.stringify(set)}`).join(",\n");
outputs.push(["manifest.json", Buffer.from(`${header},\n  "sets": [\n${rows}\n  ]\n}\n`)]);
const { changed, bytes } = writeChanged(path.resolve(output), outputs);
console.log(
  `${sets.length} JVM sets; ${bytes} output bytes (${changed} files changed) in ${((performance.now() - start) / 1000).toFixed(1)} s`,
);
