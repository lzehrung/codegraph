#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import ts from "typescript";
import { ANSWER_LIMIT, decodeAnswers, FORMAT_VERSION } from "../shared/answers.mjs";
import { openEngine, withEngine } from "../shared/engine.mjs";
import { readPacked, writeReport } from "../shared/files.mjs";
import { inputDigest, textDigest } from "../shared/projects.mjs";
import { scoreView } from "../shared/view-scorer.mjs";
import { ANSWERS, indexedFiles, projects, projectTexts } from "./projects.mjs";
import { createRenameCheck } from "./rename-check.mjs";

const [dist, pinned, output, only, answers = ANSWERS, ...extra] = process.argv.slice(2);
if (!dist || !pinned || !output || extra.length) {
  throw new Error(
    "Usage: node scripts/accuracy/typescript/score.mjs <dist> <pinned-corpora> <report.json[.gz]> [project-id] [answer-directory]",
  );
}
const manifest = JSON.parse(fs.readFileSync(path.join(answers, "manifest.json"), "utf8"));
if (manifest.version !== FORMAT_VERSION || manifest.typescript !== ts.version) {
  throw new Error("The answers were made by another format or compiler version; regenerate them.");
}
const engine = await openEngine(dist);
const available = new Map(projects(pinned).map((project) => [project.id, project]));
const reports = [];
const sets = only ? manifest.sets.filter(({ id }) => id === only) : manifest.sets;
if (!sets.length) throw new Error("No matching TypeScript answer sets.");
for (const set of sets) {
  const project = available.get(set.id);
  if (!project) throw new Error(`No input project for answer set ${set.id}.`);
  if (inputDigest(project.root, project.files) !== set.inputSha256) {
    throw new Error(`Source changed for ${set.id}; regenerate the answers.`);
  }
  const archive = path.join(answers, `${set.id}.json.gz`);
  if (!fs.existsSync(archive)) throw new Error(`No answers for ${set.id}; run generate.mjs first.`);
  const text = readPacked(archive, ANSWER_LIMIT);
  if (textDigest(text) !== set.answerSha256) throw new Error(`Answers for ${set.id} do not match the manifest.`);
  const data = decodeAnswers(text);
  const judged = new Set(data.files);
  const texts = new Map([...projectTexts(project)].filter(([file]) => judged.has(file)));
  const indexed = indexedFiles(project).filter((file) => judged.has(file));
  const support = project.files.filter((file) => !indexed.includes(file));
  const checker = createRenameCheck(project.id, project.options, data, texts);
  const started = performance.now();
  try {
    const score = await withEngine(engine, project.root, { table: data.files, files: indexed, support }, (probe) =>
      scoreView(data, probe, checker.check),
    );
    reports.push({ project: set.id, commit: set.commit, ...score });
    const seconds = ((performance.now() - started) / 1000).toFixed(1);
    console.log(
      `${set.id} ${JSON.stringify(score.counts)} ${score.refCounts.falseComplete} false complete, ` +
        `${score.renameCounts.falseSafe} false safe, ${seconds} s`,
    );
  } finally {
    checker.dispose();
  }
}
writeReport(output, { version: 1, typescript: ts.version, reports });
