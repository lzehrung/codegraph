#!/usr/bin/env node
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { scoreCppRelease } from "../../maintainer/compile-corpus.mjs";
import { DEFAULT_ANSWER_CACHE } from "../shared/answer-cache.mjs";
import { openEngine } from "../shared/engine.mjs";
import { writeReport } from "../shared/files.mjs";
import { withTempTree } from "../shared/projects.mjs";
import { loadAnswers, readManifest } from "./answers.mjs";
import { contradictions, marks } from "./marks.mjs";
import { ANSWERS, projectInput, projects, runJudge } from "./projects.mjs";
import { finishViews, planViews } from "./views.mjs";

const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: {
    answers: { type: "string", default: ANSWERS },
    "cache-dir": { type: "string", default: DEFAULT_ANSWER_CACHE },
    released: { type: "string" },
    "no-renames": { type: "boolean" },
    "no-references": { type: "boolean" },
    hidden: { type: "boolean" },
  },
});
const [dist, pinned, output, only, ...extra] = positionals;
if (!dist || !pinned || !output || extra.length)
  throw new Error(
    "Usage: node scripts/accuracy/cpp/score.mjs <dist> <pinned-corpora|-> <report.json[.gz]> [group|id] [--released 3.17.0] [--hidden] [--answers DIR] [--cache-dir DIR]",
  );
const manifest = readManifest(values.answers);
const sets = new Map(manifest.sets.map((set) => [set.id, set]));
const selected = await projects(pinned, only);
if (!selected.length) throw new Error("No C/C++ projects selected.");
const thirdParty = selected.some(({ commit }) => commit);
if (thirdParty && values.released !== "3.17.0")
  throw new Error("Real projects require the sealed 3.17.0 release image.");
const expectedIndexSha = thirdParty
  ? createHash("sha256")
      .update(fs.readFileSync(path.join(dist, "index.js")))
      .digest("hex")
  : undefined;
const reports = [];
const pending = [];
const options = { renames: !values["no-renames"], references: !values["no-references"], hidden: false, large: false };
let engine;

function record(rows) {
  for (const score of rows) {
    reports.push(score);
    console.log(
      `${score.project}: ${JSON.stringify(score.counts)}; ${score.refCounts.falseComplete} false complete; ${score.renameCounts.falseSafe - score.safeApartFromTestLimit.falseSafe}/${score.safe} false safe`,
    );
  }
  writeReport(output, {
    version: 1,
    release: values.released,
    languageEngine: values.released ? "typescript" : undefined,
    clang: manifest.tools.clang,
    judgeSha256: manifest.judgeSha256,
    referencesChecked: options.references,
    renamesChecked: options.renames,
    reports,
  });
}

async function flush() {
  if (pending.length)
    record(await finishViews(pending.splice(0), async (requests) => (await runJudge("rename", requests)).result));
}

for (const project of selected) {
  const set = sets.get(project.id);
  if (!set) throw new Error(`No answer manifest row for ${project.id}`);
  const input = projectInput(project);
  const data = await loadAnswers(manifest, set, input, values["cache-dir"], values.answers);
  if (project.run) {
    const failures = contradictions(data, marks(input.files, data.files));
    if (failures.length || Object.keys(data.errors).length)
      throw new Error(
        `Clang could not prove the generated ${project.id} program: ${JSON.stringify(failures.slice(0, 3))}`,
      );
  }
  if (project.commit) {
    await flush();
    record(
      await withTempTree(async (root) => {
        const request = {
          input,
          data,
          expectedIndexSha,
          released: values.released,
          options: { ...options, hidden: values.hidden, large: true },
        };
        fs.writeFileSync(path.join(root, "request.json"), JSON.stringify(request));
        return scoreCppRelease(root, import.meta.dirname, {
          renames: options.renames,
          signal: AbortSignal.timeout(16 * 60_000),
        });
      }),
    );
    continue;
  }
  engine ??= await openEngine(dist, { released: values.released });
  pending.push(...(await planViews(engine, input, data, options)));
  if (pending.length >= 8) await flush();
}
await flush();
