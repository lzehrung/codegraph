#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { ANSWER_LIMIT, decodeAnswers, FORMAT_VERSION } from "../shared/answers.mjs";
import { openEngine, withEngine } from "../shared/engine.mjs";
import { readPacked, writeReport } from "../shared/files.mjs";
import { git, textDigest } from "../shared/projects.mjs";
import { positionKey } from "../shared/scorer.mjs";
import { prepareViewScore } from "../shared/view-scorer.mjs";
import { ANSWERS, inputSha, judgeSha, projectInput, projects, runJudge, withSource } from "./projects.mjs";

const ALL = "--all-renames";
const sampleRenames = !process.argv.includes(ALL);
const [dist, pinned, output, only, answers = ANSWERS, ...extra] = process.argv.slice(2).filter((arg) => arg !== ALL);
if (!dist || !pinned || !output || extra.length) {
  throw new Error(
    "Usage: node scripts/accuracy/csharp/score.mjs <dist> <pinned-corpora> <report.json[.gz]> [project-id|small|repros] [answers] [--all-renames]",
  );
}
const manifest = JSON.parse(fs.readFileSync(path.join(answers, "manifest.json"), "utf8"));
if (manifest.version !== FORMAT_VERSION || manifest.judgeSha256 !== judgeSha())
  throw new Error("The C# judge changed; regenerate the answers.");
const engine = await openEngine(dist);
const repros = only === "repros";
const available = new Map((await projects(pinned, { repros })).map((project) => [project.id, project]));
const sets = manifest.sets.filter(({ id }) => {
  if (repros) return available.has(id);
  return !only || only === id || (only === "small" && !available.get(id)?.commit);
});
if (!sets.length) throw new Error("No matching C# answer sets.");

function challenges(sites) {
  const declarations = Map.groupBy(
    sites.filter(({ role }) => role === "decl"),
    ({ at }) => at[0],
  );
  const byPlace = new Map(sites.map((site) => [positionKey(site.at), site]));
  const members = [...new Set(sites.filter(({ role }) => role === "member-call").map(({ name }) => name))].slice(0, 2);
  return ({ at, name }, _, uses) => {
    const candidate = (place) =>
      declarations.get(place[0])?.reduce((best, site) => {
        if (site.name === name || !/^[A-Za-z_][\w]*$/.test(site.name) || site.at[1] === place[1]) return best;
        if (!best || Math.abs(site.at[1] - place[1]) < Math.abs(best.at[1] - place[1])) return site;
        return best;
      }, undefined)?.name;
    const otherMember = members.find((member) => member !== name);
    const use = uses.find((place) => byPlace.get(positionKey(place))?.role !== "cref");
    return { nearby: candidate(at), nearUse: use && candidate(use), member: otherMember, keyword: "class" };
  };
}

const started = performance.now();
const pending = [];
const reports = [];
async function flush() {
  const working = pending.splice(0);
  const active = working.filter(({ input }) => input.renames.length);
  if (active.length) {
    const { roslyn, result } = await runJudge({ action: "rename", projects: active.map(({ input }) => input) });
    if (manifest.roslyn !== roslyn || result.length !== active.length)
      throw new Error("Unexpected C# rename judge response.");
    active.forEach(({ deferred }, i) =>
      deferred.resolve(
        result[i].map((group) =>
          group.map(({ result: verdict, at: changedAt, why, errors }) => ({
            verdict,
            ...(changedAt && { changedAt }),
            ...(why && { why }),
            ...(errors && { errors }),
          })),
        ),
      ),
    );
  }
  for (const { input, deferred, finish, commit } of working) {
    if (!input.renames.length) deferred.resolve([]);
    const score = await finish();
    reports.push({ project: input.id, commit, ...score });
    console.log(
      `${input.id}: ${JSON.stringify(score.counts)}, ${score.refCounts.falseComplete} false complete, ` +
        `${score.renameCounts.falseSafe - score.safeApartFromTestLimit.falseSafe} false safe in ${score.safe} safe offers ` +
        `(${score.safeApartFromTestLimit.falseSafe} more behind Codegraph's cap)`,
    );
  }
}

for (const set of sets) {
  const project = available.get(set.id);
  if (!project) throw new Error(`No source files for ${set.id}.`);
  const input = projectInput(project);
  if (inputSha(input) !== set.inputSha256) throw new Error(`Source changed for ${set.id}; regenerate the answers.`);
  const encoded = readPacked(path.join(answers, `${set.id}.json.gz`), ANSWER_LIMIT);
  if (textDigest(encoded) !== set.answerSha256) throw new Error(`Answers for ${set.id} do not match the manifest.`);
  const data = decodeAnswers(encoded);
  // There is no identifier at `new` or `[`. Keep their compiler answers for
  // analysis and rename checks, but do not ask the engine to navigate punctuation.
  data.sites = data.sites.filter(({ role }) => role !== "implicit");
  const deferred = Promise.withResolvers();
  const finish = await withSource(project, input, (root) =>
    withEngine(engine, root, { table: data.files, files: project.files, support: [] }, (probe) =>
      prepareViewScore(data, probe, undefined, {
        batch(jobs) {
          input.renames = jobs.map((group) => group.map(({ at, name, next, edits }) => ({ at, name, next, edits })));
          return deferred.promise;
        },
        candidates: challenges(data.sites),
        sampleChallenges: Boolean(project.commit),
        sampleRenames: Boolean(project.commit) && sampleRenames,
      }),
    ),
  );
  pending.push({ input, deferred, finish, commit: set.commit });
  console.log(`${input.id}: probed engine, ${input.renames.length} isolated compiler checks queued`);
  if (project.commit) await flush();
}
await flush();
writeReport(output, {
  version: 2,
  revision: git(path.dirname(path.resolve(dist)), "rev-parse", "HEAD"),
  roslyn: manifest.roslyn,
  reports,
});
console.log(`${reports.length} projects, ${((performance.now() - started) / 1000).toFixed(1)} s`);
