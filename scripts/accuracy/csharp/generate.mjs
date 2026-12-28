#!/usr/bin/env node
import { encodeAnswers, FORMAT_VERSION } from "../shared/answers.mjs";
import { packText, writeChanged } from "../shared/files.mjs";
import { inputRevision, textDigest } from "../shared/projects.mjs";
import { requireEveryForm } from "./forms.mjs";
import {
  ANSWERS,
  declarationRecords,
  FORMS,
  inputSha,
  judgeSha,
  projectInput,
  projects,
  runJudge,
} from "./projects.mjs";

const [pinned, destination = ANSWERS, only, ...extra] = process.argv.slice(2);
if (!pinned || extra.length) {
  throw new Error(
    "Usage: node scripts/accuracy/csharp/generate.mjs <pinned-corpora> [answer-directory] [project-id|small|repros]",
  );
}

const repros = only === "repros";
const selected = (await projects(pinned, { repros })).filter(
  ({ id, commit }) => repros || !only || only === id || (only === "small" && !commit),
);
if (!selected.length) throw new Error("No matching C# projects.");
const input = selected.map(projectInput);
const started = performance.now();
const { result, roslyn, kinds } = await runJudge({ action: "collect", projects: input });
if (result.length !== input.length) throw new Error("The C# collector did not return every project.");
const outputs = new Map();
const sets = [];
for (const [i, project] of selected.entries()) {
  const { sites, diagnostics, conditionalChanges } = result[i];
  if (project.dir === FORMS) requireEveryForm(kinds, result[i]);
  const declarations = declarationRecords(sites);
  const text = encodeAnswers({ tools: { roslyn }, files: project.files, sites, declarations });
  const packed = packText(text);
  const file = `${project.id}.json.gz`;
  outputs.set(file, packed);
  sets.push({
    id: project.id,
    source: project.dir ?? project.id,
    commit: inputRevision(project),
    inputSha256: inputSha(input[i]),
    answerSha256: textDigest(text),
    view: project.view,
    sourceFiles: project.files.length,
    identifiers: sites.length,
    declarations: declarations.length,
    diagnostics,
    conditionalChanges,
  });
  console.log(
    `${project.id}: ${project.files.length} files, ${sites.length} names, ${declarations.length} declarations, ${diagnostics.length} diagnostics, ${packed.length} bytes`,
  );
}
const manifest = { version: FORMAT_VERSION, roslyn, judgeSha256: judgeSha(), sets };
outputs.set("manifest.json", Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`));
const { changed, bytes } = writeChanged(destination, outputs);
console.log(
  `${outputs.size} files (${changed} changed, ${bytes} bytes), ${((performance.now() - started) / 1000).toFixed(1)} s`,
);
