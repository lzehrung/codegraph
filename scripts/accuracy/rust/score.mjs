#!/usr/bin/env node
import path from "node:path";
import { parseArgs } from "node:util";
import { packageSets, withoutFiles } from "../csharp/packages.mjs";
import { rustPrograms } from "../combos/rust.mjs";
import { DEFAULT_ANSWER_CACHE } from "../shared/answer-cache.mjs";
import { openEngine, withEngine } from "../shared/engine.mjs";
import { writeReport } from "../shared/files.mjs";
import { git } from "../shared/projects.mjs";
import { prepareViewScore } from "../shared/view-scorer.mjs";
import { loadAnswers, readManifest } from "./answers.mjs";
import { judgeSha, projectInput, projects, renameSha, runJudge, withSource } from "./projects.mjs";

const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: {
    "all-renames": { type: "boolean" },
    "cache-dir": { type: "string", default: DEFAULT_ANSWER_CACHE },
    packages: { type: "boolean" },
    slice: { type: "string" },
  },
});
const [dist, pinned, output, only, ...extra] = positionals;
if (!dist || !pinned || !output || extra.length) {
  throw new Error(
    "Usage: node scripts/accuracy/rust/score.mjs <dist> <pinned-corpora> <output.json[.gz]> [all|project|small|programs] [--cache-dir DIR] [--all-renames] [--packages] [--slice N/M]",
  );
}
const manifest = readManifest();
const engine = await openEngine(dist);
const all = [...(await projects(pinned)), ...[...rustPrograms()].map((p) => ({ ...p, id: `program-${p.id}` }))];
const available = new Map(all.map((project) => [project.id, project]));
const selected = manifest.sets.filter(({ id, commit }) => {
  if (!only || only === "all") return true;
  if (only === "small") return !commit && !id.startsWith("program-");
  if (only === "programs") return id.startsWith("program-");
  return id === only;
});
let sets = selected;
if (values.slice) {
  const match = /^([1-9]\d*)\/([1-9]\d*)$/.exec(values.slice);
  const [part, total] = match ? match.slice(1).map(Number) : [0, 0];
  if (!part || part > total || total > selected.length)
    throw new Error("Use --slice N/M with 1 <= N <= M <= set count");
  sets = selected.slice(
    Math.floor(((part - 1) * selected.length) / total),
    Math.floor((part * selected.length) / total),
  );
}
if (!sets.length) throw new Error("No matching Rust answer sets.");

const reports = [];
const pending = [];
const checker = renameSha();
const started = performance.now();
const renameOptions = {
  renamed(name, pick) {
    if (name.startsWith("'")) return `'${pick(name.slice(1))}`;
    if (name.startsWith("r#")) return `r#${pick(name.slice(2))}`;
    return pick(name);
  },
};

function show(project, score) {
  console.log(
    `${project}: ${JSON.stringify(score.counts)}, ${score.refCounts.falseComplete} false complete, ` +
      `${score.renameCounts.falseSafe - score.safeApartFromTestLimit.falseSafe} false safe in ${score.safe} safe offers ` +
      `(${score.safeApartFromTestLimit.falseSafe} more behind Codegraph's cap)`,
  );
}

function record(project, commit, score) {
  reports.push({ project, commit, ...score });
  show(project, score);
}

async function flush() {
  const projects = pending.splice(0);
  const work = [];
  for (const item of projects) {
    const { input, jobs } = item;
    if (!jobs.length) continue;
    const limit = item.commit ? 200 : 120;
    for (let i = 0; i < jobs.length; i += limit) {
      work.push({ item, input: { ...input, before: item.before, renames: jobs.slice(i, i + limit) } });
    }
  }
  const received = new Map();
  for (let i = 0; i < work.length; i += 4) {
    const batch = work.slice(i, i + 4);
    const answer = await runJudge(
      "rename",
      batch.map(({ input }) => input),
    );
    for (const [j, { item }] of batch.entries()) {
      let result = received.get(item);
      if (!result) received.set(item, (result = []));
      result.push(...answer.result[j]);
    }
    if (work.length > 4) console.log(`Rust rename batches ${Math.min(i + batch.length, work.length)}/${work.length}`);
  }
  for (const item of projects) {
    item.defer.resolve(received.get(item) ?? []);
    record(item.input.id, item.commit, await item.finish());
  }
}

for (const set of sets) {
  const { id, commit } = set;
  const project = available.get(id);
  if (!project) throw new Error(`No input for Rust set ${id}`);
  const input = projectInput(project);
  const data = await loadAnswers(manifest, set, input, values["cache-dir"]);
  const support = Object.keys(input.files).filter((file) => !file.endsWith(".rs"));
  const row = {
    input,
    commit,
    before: { files: data.files, sites: data.sites },
    jobs: [],
    defer: Promise.withResolvers(),
  };
  await withSource(input, async (root) => {
    row.finish = await withEngine(engine, root, { table: data.files, files: data.files, support }, (probe) =>
      prepareViewScore(data, probe, undefined, {
        ...renameOptions,
        sampleRenames: !!commit && !values["all-renames"],
        sampleChallenges: !!commit,
        candidates({ name }) {
          const taken = data.sites.find(
            (site) => site.role === "decl" && site.name !== name && /^[a-zA-Z_]\w*$/.test(site.name),
          );
          return { keyword: "fn", taken: taken?.name };
        },
        batch(jobs) {
          row.jobs = jobs.map((group) => group.map(({ at, name, next, edits }) => ({ at, name, next, edits })));
          return row.defer.promise;
        },
      }),
    );
    if (commit && values.packages) {
      const hiddenSets = packageSets(data, 6);
      if (!hiddenSets.length) throw new Error(`No closed hidden file sets for ${id}`);
      for (const [i, hidden] of hiddenSets.entries()) {
        const files = data.files.filter((_, at) => !hidden.has(at));
        const hiddenView = withoutFiles(data, hidden);
        const finish = await withEngine(engine, root, { table: data.files, files, support }, (probe) =>
          prepareViewScore(hiddenView, { ...probe, declared: undefined, rename: async () => null }),
        );
        const score = await finish();
        record(`${id}-hidden-${i + 1}`, commit, { hidden: [...hidden].map((index) => data.files[index]), ...score });
      }
    }
  });
  if (row.jobs.length) console.log(`${id}: ${row.jobs.length} isolated compiler checks queued`);
  pending.push(row);
  if (commit || pending.length === 8) await flush();
}
await flush();
if (checker !== renameSha() || manifest.judgeSha256 !== judgeSha())
  throw new Error("The Rust judge changed while scoring.");
writeReport(output, {
  version: 2,
  revision: git(path.dirname(path.resolve(dist)), "rev-parse", "HEAD"),
  tools: manifest.tools,
  judgeSha256: manifest.judgeSha256,
  renameSha256: checker,
  reports,
});
console.log(`${reports.length} Rust views, ${((performance.now() - started) / 1000).toFixed(1)} s`);
