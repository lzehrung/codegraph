#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { openEngine, withEngine } from "../shared/engine.mjs";
import { readPacked, writeReport } from "../shared/files.mjs";
import { copyInput, inputDigest, withTempTree } from "../shared/projects.mjs";
import { sample } from "../shared/breaks.mjs";
import { positionKey } from "../shared/scorer.mjs";
import { checkViews } from "./break-check.mjs";
import { ANSWERS, lockFiles, projects, withProject } from "./projects.mjs";
import { ANSWER_LIMIT, readAnswer, sourceFiles } from "./schema.mjs";
import { declarationsOf, prepareView } from "./scorer.mjs";

const positional = process.argv.slice(2).filter((arg) => arg !== "--compile");
const [dist, pinned, output, only, answers = ANSWERS, ...extra] = positional;
if (!dist || !pinned || !output || extra.length) {
  throw new Error(
    "Usage: node scripts/accuracy/go/score.mjs <dist> <pinned-corpora> <report.json[.gz]> [project-id|small] [answer-directory]",
  );
}
const engine = await openEngine(dist);
const manifest = JSON.parse(fs.readFileSync(path.join(answers, "manifest.json"), "utf8"));
const available = new Map(projects(pinned).map((project) => [project.id, project]));
const reports = [];
const sets = manifest.sets.filter(({ id }) => !only || id === only || (only === "small" && id !== "gin"));
if (!sets.length) throw new Error("No matching Go answer sets.");

await withTempTree(async (tree) => {
  const tasks = [];
  for (const set of sets) {
    const project = available.get(set.id);
    if (!project) throw new Error(`No input project for answer set ${set.id}.`);
    await withProject(project, async (source) => {
      const files = sourceFiles(source);
      const support = lockFiles(source);
      if (inputDigest(source, [...files, ...support]) !== set.inputSha256)
        throw new Error(`Source changed for ${set.id}; regenerate the answers.`);
      const large = Boolean(project.commit);
      // The runner fetches locked dependencies from go.sum at the root. All
      // fixture modules are self-contained and can share that offline run.
      const dir = large ? "." : `fixtures/${project.id}`;
      const root = path.join(tree, dir);
      copyInput(source, root, [...files, ...support]);
      for (const variant of set.variants) {
        if (!project.tags.includes(variant.tags)) throw new Error(`Unexpected build tags for ${set.id}.`);
        const archive = path.join(answers, `${set.id}.${variant.tags || "default"}.json.gz`);
        const data = readAnswer(readPacked(archive, ANSWER_LIMIT), files, variant);
        for (const label of ["production", "tests"]) {
          const view = data[label];
          if (!view?.files.length) continue;
          const candidates = [...declarationsOf(view)].map(({ p, n }) => ({ at: p, name: n }));
          const selected = large ? sample(candidates, data.files) : candidates;
          const requests = [...selected].map(({ at }) => at);
          const spec = { dir, tests: label === "tests", tags: data.tags, files: data.files, requests };
          tasks.push({ spec, root, large, set, label, view, data, support });
        }
      }
    });
  }
  const plans = await checkViews(
    tree,
    tasks.map(({ spec }) => spec),
  );
  for (const [i, task] of tasks.entries()) {
    const { data, root, large, support, view, spec } = task;
    const choices = plans[i].candidates;
    if (choices.length !== spec.requests.length) throw new Error("Missing Go rename candidates");
    const names = new Map(spec.requests.map((p, j) => [positionKey(p), choices[j]]));
    const input = { table: data.files, files: view.files.map((index) => data.files[index]), support };
    const completion = Promise.withResolvers();
    task.resolve = completion.resolve;
    task.finish = await withEngine(engine, root, input, (probe) =>
      prepareView(data, view, probe, {
        large,
        candidates: (_decl, key) => ({ ...names.get(key), builtin: "len", reserved: "func" }),
        batch(jobs) {
          spec.jobs = jobs.map((group) => group.map(({ name, next, at, edits }) => ({ name, next, at, edits })));
          return completion.promise;
        },
      }),
    );
  }
  const checked = await checkViews(
    tree,
    tasks.map(({ spec }) => spec),
  );
  for (const [i, { set, spec, label, resolve, finish }] of tasks.entries()) {
    resolve(checked[i].results);
    const score = await finish();
    reports.push({ project: set.id, commit: set.commit, tags: spec.tags, view: label, ...score });
    console.log(
      `${set.id}/${spec.tags.join(",") || "default"}/${label} ${JSON.stringify(score.counts)} ` +
        `${score.refCounts.falseComplete} false complete, ${score.refCounts.wrongPartialSites} wrong partial sites, ` +
        `${score.renameCounts.falseSafe} false safe (${score.safeApartFromTestLimit.falseSafe} behind the limit), ` +
        `${score.safe} safe and ${score.safeApartFromTestLimit.offered} safe apart from the test limit`,
    );
  }
});
writeReport(output, { version: 2, reports });
