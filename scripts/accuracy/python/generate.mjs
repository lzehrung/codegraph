#!/usr/bin/env node
import { encodeAnswers, FORMAT_VERSION } from "../shared/answers.mjs";
import { packText, writeChanged } from "../shared/files.mjs";
import { inputDigest, inputRevision, textDigest } from "../shared/projects.mjs";
import { ANSWERS, collect, projects } from "./projects.mjs";

const [pinned, destination = ANSWERS, only, ...extra] = process.argv.slice(2);
if (!pinned || extra.length) {
  throw new Error("Usage: node scripts/accuracy/python/generate.mjs <pinned-corpora> [answer-directory] [project-id]");
}

const output = new Map();
const sets = [];
let tools;
const selected = projects(pinned).filter(({ id }) => !only || id === only);
if (!selected.length) throw new Error("No matching Python projects.");
for (const project of selected) {
  const started = performance.now();
  const data = collect(project);
  if (data.broken.length) throw new Error(`Files of ${project.id} do not parse: ${data.broken.join(", ")}.`);
  tools = data.tools;
  const text = encodeAnswers(data);
  const file = `${project.id}.json.gz`;
  const packed = packText(text);
  output.set(file, packed);
  sets.push({
    id: project.id,
    source: project.dir ?? project.id,
    commit: inputRevision(project),
    inputSha256: inputDigest(project.root, project.files),
    answerSha256: textDigest(text),
    sourceFiles: data.files.length,
    identifiers: data.sites.length,
    declarations: data.declarations.length,
    diagnostics: data.diagnostics,
  });
  const seconds = ((performance.now() - started) / 1000).toFixed(1);
  console.log(
    `${project.id}: ${data.sites.length} identifiers, ${data.declarations.length} declarations, ` +
      `${packed.length} bytes, ${seconds} s`,
  );
}
// A single project does not replace the manifest of the whole set.
if (!only) {
  const manifest = { version: FORMAT_VERSION, ...tools, sets };
  output.set("manifest.json", Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`));
}
const { changed, bytes } = writeChanged(destination, output);
console.log(`${output.size} files (${changed} changed, ${bytes} bytes)`);
