#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import ts from "typescript";
import { ANSWER_LIMIT, decodeAnswers, FORMAT_VERSION } from "../shared/answers.mjs";
import { openEngine, withEngine } from "../shared/engine.mjs";
import { readPacked, writeReport } from "../shared/files.mjs";
import { inputDigest, textDigest, withTempTree } from "../shared/projects.mjs";
import { scoreView } from "../shared/view-scorer.mjs";
import { collect } from "./collect.mjs";
import { ANSWERS, indexedFiles, programs, projects, projectTexts } from "./projects.mjs";
import { createRenameCheck } from "./rename-check.mjs";

const PROGRAMS = "programs";
const SAMPLE = "--sample-renames";
const sampleRenames = process.argv.includes(SAMPLE);
const [dist, pinned, output, only, answers = ANSWERS, ...extra] = process.argv.slice(2).filter((arg) => arg !== SAMPLE);
if (!dist || !pinned || !output || extra.length) {
  throw new Error(
    `Usage: node scripts/accuracy/typescript/score.mjs <dist> <pinned-corpora> <report.json[.gz]> [project-id] [answer-directory] [${SAMPLE}]\n` +
      `The project-id ${PROGRAMS} scores only the small programs in tests/accuracy/typescript/programs.json.`,
  );
}
const manifest = JSON.parse(fs.readFileSync(path.join(answers, "manifest.json"), "utf8"));
if (manifest.version !== FORMAT_VERSION || manifest.typescript !== ts.version) {
  throw new Error("The answers were made by another format or compiler version; regenerate them.");
}
const engine = await openEngine(dist);
const reports = [];

async function score(project, commit, data) {
  const judged = new Set(data.files);
  const texts = new Map([...projectTexts(project)].filter(([file]) => judged.has(file)));
  const indexed = indexedFiles(project).filter((file) => judged.has(file));
  const support = project.files.filter((file) => !indexed.includes(file));
  const checker = createRenameCheck(project.id, project.options, data, texts);
  const started = performance.now();
  try {
    const large = Boolean(project.commit);
    const sampled = large && sampleRenames;
    const found = await withEngine(engine, project.root, { table: data.files, files: indexed, support }, (probe) =>
      scoreView(data, probe, checker.check, { ...checker, large, sampleRenames: sampled, controlSize: 40 }),
    );
    reports.push({ project: project.id, commit, sampleRenames: sampled, ...found });
    const seconds = ((performance.now() - started) / 1000).toFixed(1);
    console.log(
      `${project.id} ${JSON.stringify(found.counts)} ${found.refCounts.falseComplete} false complete, ` +
        `${found.safe} safe, ${found.safeApartFromTestLimit.offered} safe apart from the test limit, ` +
        `${found.renameCounts.falseSafe} false safe (${found.safeApartFromTestLimit.falseSafe} behind the limit), ` +
        `${found.audit.missed} misses in ${found.audit.checked} controls, ${seconds} s`,
    );
    for (const { at, name, errors } of found.breaks) console.log(`  ${at.join(":")} ${name}: ${errors[0].message}`);
  } finally {
    checker.dispose();
  }
}

const small = only === "small";
const sets = manifest.sets.filter(({ id }) => !only || id === only || (small && !["hono", "zod"].includes(id)));
const withPrograms = !only || only === PROGRAMS || small;
if (!sets.length && !withPrograms) throw new Error("No matching TypeScript answer sets.");
const available = new Map(
  sets.length ? projects(small ? undefined : pinned).map((project) => [project.id, project]) : [],
);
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
  await score(project, set.commit, decodeAnswers(text));
}
// The compiler answers for a program of a few lines in no time, so its answers are not stored.
for (const { id, options, texts } of withPrograms ? programs() : []) {
  await withTempTree(async (root) => {
    for (const [file, text] of texts) {
      fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
      fs.writeFileSync(path.join(root, file), text);
    }
    await score({ id, options, root, files: [...texts.keys()] }, undefined, collect(id, options, texts));
  });
}
const total = (count) => reports.reduce((sum, report) => sum + count(report), 0);
console.log(
  `${reports.length} projects: ${total(({ counts }) => counts.wrong)} wrong, ` +
    `${total(({ refCounts }) => refCounts.falseComplete)} false complete, ` +
    `${total(({ renameCounts }) => renameCounts.falseSafe)} false safe of ` +
    `${total(({ safe }) => safe)} safe and ${total(({ safeApartFromTestLimit }) => safeApartFromTestLimit.offered)} safe apart from the test limit`,
);
writeReport(output, { version: 2, typescript: ts.version, reports });
