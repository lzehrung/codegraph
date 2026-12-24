#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import { openEngine, scoreEngineView } from "./engine.mjs";
import { ANSWERS, inputDigest, projects, withProject } from "./projects.mjs";
import { ANSWER_LIMIT, parseAnswer, sourceFiles } from "./schema.mjs";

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
    if (inputDigest(root, files) !== set.inputSha256)
      throw new Error(`Source changed for ${set.id}; regenerate the answers.`);
    for (const variant of set.variants) {
      if (!project.tags.includes(variant.tags)) throw new Error(`Unexpected build tags for ${set.id}.`);
      const tags = variant.tags ? variant.tags.split(",") : [];
      const archive = path.join(answers, `${set.id}.${variant.tags || "default"}.json.gz`);
      const text = gunzipSync(fs.readFileSync(archive), { maxOutputLength: ANSWER_LIMIT }).toString("utf8");
      const data = parseAnswer(text, files, tags);
      const views = data.tests
        ? [
            ["production", data.production],
            ["tests", data.tests],
          ]
        : [["production", data.production]];
      for (const [label, view] of views) {
        if (!view.files.length) continue;
        const score = await scoreEngineView(engine, root, data, view);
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
const json = `${JSON.stringify({ version: 1, reports })}\n`;
fs.writeFileSync(output, output.endsWith(".gz") ? gzipSync(json, { level: 9 }) : json);
