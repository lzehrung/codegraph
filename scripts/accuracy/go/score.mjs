#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { openEngine, withEngine } from "../shared/engine.mjs";
import { readPacked, writeReport } from "../shared/files.mjs";
import { inputDigest } from "../shared/projects.mjs";
import { ANSWERS, lockFiles, projects, withProject } from "./projects.mjs";
import { ANSWER_LIMIT, parseAnswer, sourceFiles } from "./schema.mjs";
import { scoreView } from "./scorer.mjs";

const [dist, pinned, output, only, answers = ANSWERS, ...extra] = process.argv.slice(2);
if (!dist || !pinned || !output || extra.length) {
  throw new Error(
    "Usage: node scripts/accuracy/go/score.mjs <dist> <pinned-corpora> <report.json[.gz]> [project-id] [answer-directory]",
  );
}
const engine = await openEngine(dist);
const manifest = JSON.parse(fs.readFileSync(path.join(answers, "manifest.json"), "utf8"));
const available = new Map(projects(pinned).map((project) => [project.id, project]));
const reports = [];
const sets = only ? manifest.sets.filter(({ id }) => id === only) : manifest.sets;
if (!sets.length) throw new Error("No matching Go answer sets.");
for (const set of sets) {
  const project = available.get(set.id);
  if (!project) throw new Error(`No input project for answer set ${set.id}.`);
  await withProject(project, async (root) => {
    const files = sourceFiles(root);
    if (inputDigest(root, [...files, ...lockFiles(root)]) !== set.inputSha256)
      throw new Error(`Source changed for ${set.id}; regenerate the answers.`);
    for (const variant of set.variants) {
      if (!project.tags.includes(variant.tags)) throw new Error(`Unexpected build tags for ${set.id}.`);
      const tags = variant.tags ? variant.tags.split(",") : [];
      const archive = path.join(answers, `${set.id}.${variant.tags || "default"}.json.gz`);
      const data = parseAnswer(readPacked(archive, ANSWER_LIMIT), files, tags);
      const views = data.tests
        ? [
            ["production", data.production],
            ["tests", data.tests],
          ]
        : [["production", data.production]];
      for (const [label, view] of views) {
        if (!view.files.length) continue;
        const input = { table: data.files, files: view.files.map((i) => data.files[i]), support: lockFiles(root) };
        const score = await withEngine(engine, root, input, (probe) => scoreView(data, view, probe));
        const record = { project: set.id, commit: set.commit, tags, view: label, ...score };
        reports.push(record);
        console.log(
          `${set.id}/${variant.tags || "default"}/${label} ${JSON.stringify(score.counts)} ` +
            `${score.refCounts.falseComplete} false complete, ${score.renameCounts.falseSafe} false safe`,
        );
      }
    }
  });
}
writeReport(output, { version: 1, reports });
