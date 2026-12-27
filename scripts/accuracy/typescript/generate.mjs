#!/usr/bin/env node
import ts from "typescript";
import { encodeAnswers, FORMAT_VERSION } from "../shared/answers.mjs";
import { packText, writeChanged } from "../shared/files.mjs";
import { inputDigest, inputRevision, textDigest } from "../shared/projects.mjs";
import { collect } from "./collect.mjs";
import { ANSWERS, projects, projectTexts } from "./projects.mjs";

const [pinned, destination = ANSWERS, only, ...extra] = process.argv.slice(2);
if (!pinned || extra.length) {
  throw new Error(
    "Usage: node scripts/accuracy/typescript/generate.mjs <pinned-corpora> [answer-directory] [project-id]",
  );
}

const output = new Map();
const sets = [];
const excluded = [];
const selected = projects(pinned, only).filter(({ id }) => !only || id === only);
if (!selected.length) throw new Error("No matching TypeScript projects.");
for (const project of selected) {
  const started = performance.now();
  const data = collect(project.id, project.options, projectTexts(project));
  const source = project.dir ?? project.id;
  if (data.excluded) {
    excluded.push({ id: project.id, source, reason: data.excluded });
    console.log(`${project.id}: excluded (${data.excluded})`);
    continue;
  }
  for (const file of data.broken)
    excluded.push({ id: project.id, source: `${source}/${file}`, reason: "syntax error" });
  const text = encodeAnswers(data);
  const file = `${project.id}.json.gz`;
  const packed = packText(text);
  output.set(file, packed);
  sets.push({
    id: project.id,
    source,
    commit: inputRevision(project),
    inputSha256: inputDigest(project.root, project.files),
    answerSha256: textDigest(text),
    sourceFiles: data.sourceFiles,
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
  const manifest = { version: FORMAT_VERSION, typescript: ts.version, sets, excluded };
  output.set("manifest.json", Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`));
}
const { changed, bytes } = writeChanged(destination, output);
console.log(`${output.size} files (${changed} changed, ${bytes} bytes)`);
