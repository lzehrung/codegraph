#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { cachedAnswer, DEFAULT_ANSWER_CACHE, readVerifiedAnswer } from "../shared/answer-cache.mjs";
import { ANSWER_LIMIT, decodeAnswers, FORMAT_VERSION } from "../shared/answers.mjs";
import { openEngine, withEngine } from "../shared/engine.mjs";
import { writeReport } from "../shared/files.mjs";
import { git } from "../shared/projects.mjs";
import { positionKey } from "../shared/scorer.mjs";
import { prepareViewScore } from "../shared/view-scorer.mjs";
import { collectAnswers } from "./answers.mjs";
import { packageSets, withoutFiles } from "./packages.mjs";
import { BATCH, readPrograms, VIEW } from "./programs.mjs";
import { ANSWERS, inputSha, judgeSha, projectInput, projects, runJudge, withSource } from "./projects.mjs";

/** How many sets of files of a large project play the package. */
const MOST_SETS = 6;
/** A container has nine minutes, which is enough for this many checks of a large project. */
const CHECKS = 300;
const { positionals, values } = parseArgs({
  options: {
    "all-renames": { type: "boolean" },
    packages: { type: "boolean" },
    "cache-dir": { type: "string", default: DEFAULT_ANSWER_CACHE },
  },
  allowPositionals: true,
});
const sampleRenames = !values["all-renames"];
const [dist, pinned, output, only, answers = ANSWERS, ...extra] = positionals;
if (!dist || !pinned || !output || extra.length) {
  throw new Error(
    "Usage: node scripts/accuracy/csharp/score.mjs <dist> <pinned-corpora> <report.json[.gz]> [project-id|small|repros|programs] [answers] [--all-renames] [--packages] [--cache-dir <directory>]",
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
const ofTests = only === "programs";
if (!sets.length && !ofTests) throw new Error("No matching C# answer sets.");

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
    const known = { nearby: candidate(at), nearUse: use && candidate(use), member: otherMember, keyword: "class" };
    if (!ofTests) return known;
    // These programs have many declarations on a line. The next two are the ones that a new name can meet.
    const own = declarations.get(at[0]) ?? [];
    const next = own.findIndex((site) => positionKey(site.at) === positionKey(at)) + 1;
    const others = [...own.slice(next), ...own.slice(0, next)].map((site) => site.name);
    const [beside, behind] = new Set(others.filter((other) => other !== name && /^[A-Za-z_]\w*$/.test(other)));
    return { ...known, keyword: undefined, beside, behind };
  };
}

/** Scores what the engine says of the other files while some play the package. A program without them has no renames. */
async function scorePackages(project, input, data) {
  const total = { sets: 0, wrong: 0, claimsNonProject: 0, falseComplete: 0, complete: 0, partial: 0 };
  const problems = [];
  for (const hidden of packageSets(data, MOST_SETS)) {
    const files = project.files.filter((_, at) => !hidden.has(at));
    const finish = await withSource(project, input, (root) =>
      withEngine(engine, root, { table: data.files, files, support: project.support ?? [] }, (probe) =>
        prepareViewScore(withoutFiles(data, hidden), { ...probe, declared: undefined, rename: async () => undefined }),
      ),
    );
    const { counts, refCounts, wrong, falseComplete } = await finish();
    total.sets++;
    for (const key of ["wrong", "claimsNonProject"]) total[key] += counts[key];
    for (const key of ["falseComplete", "complete", "partial"]) total[key] += refCounts[key];
    problems.push(...wrong, ...falseComplete);
  }
  console.log(`${project.id}: files that play a package ${JSON.stringify(total)}`);
  return { ...total, problems };
}

/**
 * What the compiler has to check for the renames of a project, and which of them each part has. Generated programs know
 * nothing of each other, so each is compiled alone.
 */
function partsOf({ input, isApart }) {
  const back = (place) => place;
  if (!isApart) {
    const parts = [];
    for (let start = 0; start < input.renames.length; start += CHECKS) {
      const renames = input.renames.slice(start, start + CHECKS);
      parts.push({ input: { ...input, renames }, own: renames.map((_, at) => start + at), back });
    }
    return parts;
  }
  const byFile = Map.groupBy(input.renames.keys(), (at) => input.renames[at][0].at[0]);
  return Array.from(byFile, ([file, own]) => {
    // An edit in another program has no place here, which the compiler calls a mistake.
    const place = ([of, ...rest]) => [of === file ? 0 : 1, ...rest];
    const renames = own.map((at) =>
      input.renames[at].map((rename) => ({
        ...rename,
        at: place(rename.at),
        edits: rename.edits.map((edit) => ({ ...edit, start: place(edit.start), end: place(edit.end) })),
      })),
    );
    const part = { ...input, id: `${input.id}-${file}`, sources: [input.sources[file]], renames };
    return { input: part, own, back: ([, ...rest]) => [file, ...rest] };
  });
}

const started = performance.now();
const pending = [];
const reports = [];
async function flush() {
  const working = pending.splice(0);
  const active = working.filter(({ input }) => input.renames.length);
  if (active.length) {
    const parts = active.flatMap((project) => partsOf(project).map((part) => ({ ...part, project })));
    // The small projects share one container.
    const runs = active.some(({ commit }) => commit) ? parts.map((part) => [part]) : [parts];
    const result = [];
    for (const run of runs) {
      const answer = await runJudge({ action: "rename", projects: run.map(({ input }) => input) });
      if (manifest.roslyn !== answer.roslyn || answer.result.length !== run.length)
        throw new Error("Unexpected C# rename judge response.");
      result.push(...answer.result);
    }
    const verdicts = new Map(active.map((project) => [project, []]));
    for (const [i, { own, back, project }] of parts.entries()) {
      for (const [k, group] of result[i].entries()) {
        verdicts.get(project)[own[k]] = group.map(({ result: verdict, at: changedAt, why, errors }) => ({
          verdict,
          ...(changedAt && { changedAt: back(changedAt) }),
          ...(why && { why }),
          ...(errors && { errors: errors.map((error) => (error.at ? { ...error, at: back(error.at) } : error)) }),
        }));
      }
    }
    for (const project of active) project.deferred.resolve(verdicts.get(project));
  }
  for (const { input, deferred, finish, commit, packages } of working) {
    if (!input.renames.length) deferred.resolve([]);
    const score = await finish();
    reports.push({ project: input.id, commit, ...score, ...(packages && { packages }) });
    if (ofTests) continue;
    console.log(
      `${input.id}: ${JSON.stringify(score.counts)}, ${score.refCounts.falseComplete} false complete, ` +
        `${score.renameCounts.falseSafe - score.safeApartFromTestLimit.falseSafe} false safe in ${score.safe} safe offers ` +
        `(${score.safeApartFromTestLimit.falseSafe} more behind Codegraph's cap)`,
    );
  }
}

/** What is scored: checked-in controls and compiler answers cached by their manifest digest. */
async function* stored() {
  if (ofTests) {
    for (const [at, { texts, ...data }] of readPrograms().entries()) {
      const sources = data.files.map((file, index) => ({ file, text: texts[index] }));
      const project = { id: `program-${at}`, files: data.files, sources, view: VIEW };
      yield { project, input: projectInput(project), data };
    }
    return;
  }
  for (const set of sets) {
    const project = available.get(set.id);
    if (!project) throw new Error(`No source files for ${set.id}.`);
    const input = projectInput(project);
    if (inputSha(input) !== set.inputSha256) throw new Error(`Source changed for ${set.id}; regenerate the answers.`);
    const encoded = set.file
      ? readVerifiedAnswer(path.join(answers, set.file), set.answerSha256, ANSWER_LIMIT)
      : await cachedAnswer(values["cache-dir"], set.answerSha256, ANSWER_LIMIT, async () => {
          const result = await collectAnswers([project], [input]);
          if (manifest.roslyn !== result.roslyn) throw new Error(`The C# compiler differs for ${set.id}.`);
          return result.answers[0].text;
        });
    yield { project, input, data: decodeAnswers(encoded), commit: set.commit };
  }
}

for await (const { project, input, data, commit } of stored()) {
  // There is no identifier at `new` or `[`. Keep their compiler answers for
  // analysis and rename checks, but do not ask the engine to navigate punctuation.
  data.sites = data.sites.filter(({ role }) => role !== "implicit");
  const deferred = Promise.withResolvers();
  const isLarge = Boolean(project.commit) || !!project.isApart;
  const finish = await withSource(project, input, (root) =>
    withEngine(engine, root, { table: data.files, files: project.files, support: project.support ?? [] }, (probe) =>
      prepareViewScore(data, probe, undefined, {
        batch(jobs) {
          input.renames = jobs.map((group) => group.map(({ at, name, next, edits }) => ({ at, name, next, edits })));
          return deferred.promise;
        },
        candidates: challenges(data.sites),
        sampleChallenges: isLarge,
        sampleRenames: isLarge && sampleRenames,
      }),
    ),
  );
  const isJudgedInParts = project.commit && values.packages;
  const packages = isJudgedInParts ? await scorePackages(project, input, data) : undefined;
  pending.push({ input, isApart: project.isApart, deferred, finish, commit, packages });
  if (!ofTests) console.log(`${input.id}: probed engine, ${input.renames.length} isolated compiler checks queued`);
  if (project.commit || pending.length === BATCH) await flush();
}
await flush();
writeReport(output, {
  version: 2,
  revision: git(path.dirname(path.resolve(dist)), "rev-parse", "HEAD"),
  roslyn: manifest.roslyn,
  reports,
});
if (ofTests) {
  const total = {};
  for (const { counts, refCounts, renameCounts, challenges: asked } of reports) {
    for (const [key, count] of Object.entries({ ...counts, ...refCounts, ...renameCounts, ...asked }))
      total[key] = (total[key] ?? 0) + count;
  }
  console.log(`programs: ${JSON.stringify(total)}`);
}
console.log(`${reports.length} projects, ${((performance.now() - started) / 1000).toFixed(1)} s`);
