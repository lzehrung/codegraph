#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { ANSWER_LIMIT, decodeAnswers, FORMAT_VERSION } from "../shared/answers.mjs";
import { openEngine, withEngine } from "../shared/engine.mjs";
import { readPacked, writeReport } from "../shared/files.mjs";
import { git, textDigest } from "../shared/projects.mjs";
import { positionKey } from "../shared/scorer.mjs";
import { prepareViewScore, scoreView } from "../shared/view-scorer.mjs";
import { hiddenPackages, packageNames, visibleAnswers } from "./views.mjs";
import { judgeSha, runJudge } from "./judge.mjs";
import { applyPreview, comparePreview } from "./model.mjs";
import { ANSWERS, inputSha, projects, withSource } from "./projects.mjs";

const SAMPLE = "--sample-renames";
const sampleArg = process.argv.slice(2).find((arg) => arg.startsWith(`${SAMPLE}=`));
const sampleStride = sampleArg ? Number(sampleArg.slice(SAMPLE.length + 1)) : undefined;
if (sampleArg && (!Number.isSafeInteger(sampleStride) || sampleStride < 2))
  throw new Error("Invalid rename sample stride.");
const [dist, toolchain, pinned, output, only, directory = ANSWERS, ...extra] = process.argv
  .slice(2)
  .filter((arg) => arg !== "--hidden" && arg !== SAMPLE && arg !== sampleArg);
if (!dist || !toolchain || !pinned || !output || extra.length) {
  throw new Error(
    "Usage: node scripts/accuracy/jvm/score.mjs <dist> <toolchain> <pinned-corpora> <report.json.gz> [project-id|small] [answers] [--hidden] [--sample-renames[=<stride>]]",
  );
}

function splitByLanguage(data, score, requests) {
  const language = (file) => (file.endsWith(".java") ? "java" : "kotlin");
  const stats = Object.fromEntries(
    [...new Set(data.files.map(language))].map((lang) => [
      lang,
      { right: 0, wrong: 0, missing: 0, unknown: 0, falseComplete: 0, safe: 0, falseSafe: 0 },
    ]),
  );
  const matched = new Set(
    score.claims.right.filter(([, kind]) => kind === "definition").map(([at]) => positionKey(at)),
  );
  const wrong = new Set(score.claims.wrong.filter(([, kind]) => kind === "definition").map(([at]) => positionKey(at)));
  for (const { at, targets, unknown } of data.sites) {
    const stat = stats[language(data.files[at[0]])];
    const key = positionKey(at);
    if (unknown) stat.unknown++;
    else if (wrong.has(key)) stat.wrong++;
    else if (targets.length && matched.has(key)) stat.right++;
    else if (targets.length) stat.missing++;
  }
  for (const { at } of score.falseComplete) stats[language(at[0])].falseComplete++;
  for (const { at } of score.falseSafe) stats[language(at[0])].falseSafe++;
  for (const group of requests) for (const { at } of group) stats[language(data.files[at[0]])].safe++;
  return stats;
}

const manifest = JSON.parse(fs.readFileSync(path.join(directory, "manifest.json"), "utf8"));
if (manifest.version !== FORMAT_VERSION || manifest.judgeSha256 !== judgeSha())
  throw new Error("JVM judge changed; regenerate answers.");
const available = new Map(projects(pinned, only).map((project) => [project.id, project]));
const selected = manifest.sets.filter(({ id }) => available.has(id));
if (!selected.length || selected.length !== available.size)
  throw new Error("The manifest does not cover the selected JVM projects.");
const checkout = path.dirname(path.resolve(dist));
const engineRevision = git(checkout, "rev-parse", "HEAD");
const engine = await openEngine(dist);
if (git(checkout, "rev-parse", "HEAD") !== engineRevision)
  throw new Error("The engine checkout moved during verification.");
const reports = [];
const pending = [];
const started = performance.now();

for (const set of selected) {
  const project = available.get(set.id);
  if (set.inputSha256 !== inputSha(project)) throw new Error(`Source changed for ${set.id}; regenerate answers.`);
  const text = readPacked(path.join(directory, `${set.id}.json.gz`), ANSWER_LIMIT);
  if (set.answerSha256 !== textDigest(text)) throw new Error(`Answer bytes changed for ${set.id}.`);
  const data = decodeAnswers(text);
  if (process.argv.includes("--hidden")) {
    const packages = await packageNames(dist, project.files);
    await withSource(project, async (root) => {
      for (const hidden of hiddenPackages(data, packages)) {
        const visible = data.files.filter((_, i) => !hidden.has(i));
        const view = visibleAnswers(data, hidden);
        const score = await withEngine(engine, root, { table: data.files, files: visible, support: [] }, (probe) =>
          scoreView(view, { ...probe, rename: () => null }),
        );
        const id = set.id + ":" + [...hidden].sort((a, b) => a - b).join(",");
        reports.push({
          project: id,
          group: set.group,
          commit: set.commit,
          languages: splitByLanguage(view, score, []),
          ...score,
        });
        console.log(id, score.counts, score.refCounts);
      }
    });
    continue;
  }
  const files = Object.keys(project.files);
  const deferred = Promise.withResolvers();
  let requests;
  const finish = await withSource(project, (root) =>
    withEngine(engine, root, { table: data.files, files, support: [] }, (probe) =>
      prepareViewScore(
        data,
        {
          ...probe,
          async rename(at, next) {
            const preview = await probe.rename(at, next);
            // A cap-limited preview is explicitly unsafe; do not score it as an offer.
            return preview?.safeApartFromTestLimit ? { safe: false } : preview;
          },
        },
        undefined,
        {
          sampleRenames: Boolean(project.commit) && (sampleStride ?? process.argv.includes(SAMPLE)),
          batch(groups) {
            requests = groups;
            return deferred.promise;
          },
        },
      ),
    ),
  );
  pending.push({ set, project, data, deferred, finish, requests });
  console.log(`${set.id}: ${requests.length} independent safe-preview checks`);
}

// Reuse the original attribution per project, not the result of another rename.
const originals = pending.filter(({ requests }) => requests.length);
const before = new Map();
if (originals.length) {
  const values = await runJudge(
    toolchain,
    "collect",
    originals.map(({ project }) => project),
  );
  originals.forEach(({ set }, index) => before.set(set.id, values[index]));
}
const tasks = [];
for (const row of pending) {
  row.results = row.requests.map((group, index) =>
    group.map((request, slot) => {
      const applied = applyPreview(row.project, request);
      if (applied.verdict) return applied;
      tasks.push({ row, request, applied, index, slot });
      return null;
    }),
  );
}
const BATCH = 32;
for (let start = 0; start < tasks.length; start += BATCH) {
  const batch = tasks.slice(start, start + BATCH);
  const results = await runJudge(
    toolchain,
    "collect",
    batch.map(({ applied }) => applied.project),
  );
  for (const [index, { row, request, applied, index: group, slot }] of batch.entries()) {
    row.results[group][slot] = comparePreview(before.get(row.set.id), results[index], request, applied);
  }
  console.log(`Rebound ${start + batch.length} of ${tasks.length} edited previews`);
}
for (const { set, data, deferred, finish, requests, results } of pending) {
  deferred.resolve(results);
  const score = await finish();
  const languages = splitByLanguage(data, score, requests);
  reports.push({ project: set.id, group: set.group, commit: set.commit, languages, ...score });
  console.log(`${set.id}: ${JSON.stringify(languages)}`);
}
writeReport(output, {
  version: FORMAT_VERSION,
  engine: engineRevision,
  reports,
});
console.log(`${reports.length} projects scored in ${((performance.now() - started) / 1000).toFixed(1)} s`);
