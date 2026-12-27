#!/usr/bin/env node
import fs from "node:fs";
import { availableParallelism } from "node:os";
import path from "node:path";
import { ANSWER_LIMIT, decodeAnswers, FORMAT_VERSION } from "../shared/answers.mjs";
import { openEngine, withEngine } from "../shared/engine.mjs";
import { readPacked, writeReport } from "../shared/files.mjs";
import { inputDigest, textDigest } from "../shared/projects.mjs";
import { scoreView } from "../shared/view-scorer.mjs";
import { ANSWERS, createRenameCheck, projects, renamed } from "./projects.mjs";

const ALL = "--all-renames";
const sampleRenames = !process.argv.includes(ALL);
const [dist, pinned, output, only, answers = ANSWERS, ...extra] = process.argv.slice(2).filter((arg) => arg !== ALL);
if (!dist || !pinned || !output || extra.length) {
  throw new Error(
    "Usage: node scripts/accuracy/python/score.mjs <dist> <pinned-corpora> <report.json[.gz]> [project-id] [answer-directory] [--all-renames]",
  );
}
const manifest = JSON.parse(fs.readFileSync(path.join(answers, "manifest.json"), "utf8"));
if (manifest.version !== FORMAT_VERSION) throw new Error("The answers have another format; regenerate them.");
const engine = await openEngine(dist);
const available = new Map(projects(pinned).map((project) => [project.id, project]));
const reports = [];
const sets = manifest.sets.filter(({ id }) => !only || only === id || (only === "small" && !available.get(id)?.commit));
if (!sets.length) throw new Error("No matching Python answer sets.");
async function scoreProject(set) {
  const project = available.get(set.id);
  if (!project) throw new Error(`No input project for answer set ${set.id}.`);
  if (inputDigest(project.root, project.files) !== set.inputSha256) {
    throw new Error(`Source changed for ${set.id}; regenerate the answers.`);
  }
  const text = readPacked(path.join(answers, `${set.id}.json.gz`), ANSWER_LIMIT);
  if (textDigest(text) !== set.answerSha256) throw new Error(`Answers for ${set.id} do not match the manifest.`);
  const data = decodeAnswers(text);
  const checker = createRenameCheck(project);
  const started = performance.now();
  try {
    const input = { table: data.files, files: data.files, support: [] };
    const candidates = await checker.choices(data);
    const large = project.id === "cpython";
    const score = await withEngine(engine, project.root, input, (probe) =>
      scoreView(data, probe, checker.check, {
        ...checker,
        renamed,
        large,
        candidates,
        sampleChallenges: Boolean(project.commit),
        sampleRenames: large && sampleRenames,
      }),
    );
    reports.push({ project: set.id, commit: set.commit, ...score });
    const seconds = ((performance.now() - started) / 1000).toFixed(1);
    console.log(
      `${set.id} ${JSON.stringify(score.counts)} ${score.refCounts.falseComplete} false complete, ` +
        `${score.renameCounts.falseSafe} false safe (${score.safeApartFromTestLimit.falseSafe} behind the limit), ` +
        `checked ${score.safe} safe and ${score.safeApartFromTestLimit.offered} safe apart from the test limit, ${seconds} s`,
    );
  } finally {
    await checker.dispose();
  }
}
// The fixtures have independent caches and a 1 GiB worker ceiling.
// Start the longest first so a single busy worker cannot hold up the rest.
const small = sets.filter(({ id }) => !available.get(id)?.commit);
const pending = small.sort((a, b) => b.declarations - a.declarations).values();
await Promise.all(
  Array.from({ length: Math.min(10, availableParallelism(), small.length) }, async () => {
    for (const set of pending) await scoreProject(set);
  }),
);
for (const set of sets) if (available.get(set.id)?.commit) await scoreProject(set);
reports.sort((a, b) => (a.project < b.project ? -1 : Number(a.project > b.project)));
writeReport(output, { version: 2, python: manifest.python, mypy: manifest.mypy, reports });
