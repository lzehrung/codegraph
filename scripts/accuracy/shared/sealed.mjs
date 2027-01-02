// What the checkers share whose judge runs in a sealed container: a manifest of digests in Git, the answers of real
// projects in a cache, and scores. A release is asked about real projects inside the container too, and a build of a
// checkout outside of it, because its addon is one for this machine.
import fs from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { DEFAULT_ANSWER_CACHE, cachedAnswer, readVerifiedAnswer, storeCachedAnswer } from "./answer-cache.mjs";
import { ANSWER_LIMIT, FORMAT_VERSION, decodeAnswers, encodeAnswers } from "./answers.mjs";
import { sample } from "./breaks.mjs";
import { distDigest } from "../../conform/engine-evidence.mjs";
import { openEngine, requireRelease } from "./engine.mjs";
import { packText, writeChanged, writeReport } from "./files.mjs";
import { textDigest, withTempTree } from "./projects.mjs";
import { describePosition } from "./scorer.mjs";

const HANDWRITTEN = "handwritten";
const pick = (value, keys) => Object.fromEntries(keys.map((key) => [key, value[key]]));

/**
 * @typedef {number[]} Place
 * @typedef {{ at: Place, name: string, role: string, targets: Place[], alternates: Place[], reason?: string, unknown?: boolean, declares?: boolean }} Site
 * @typedef {{ files: string[], sites: Site[], declarations: { at: Place, optional?: Place[], linked?: Place[] }[], relations: unknown[][], disagreements: unknown[][], errors: unknown, hasUnseen?: boolean, spelled?: (site: Site) => string, renamed?: (sites: Site[]) => Site[], calls?: [Place, Place, Place[]][] }} Answers
 */

/**
 * @param checker {{
 *   language: string, folder: string, judge: string, tool: string, release: string, answers: string, extra: string[],
 *   projects: Function, projectInput: Function, inputSha: Function, judgeSha: () => string, runJudge: Function,
 *   scoreRelease: Function, planViews: Function, finishViews: Function, verify: Function, count?: Function, hasUnseen?: boolean, spelled?: (site: Site) => string, renamed?: (sites: Site[]) => Site[], named?: boolean | "prefixes" | "schemas", calls?: boolean,
 * }}
 * `extra` names what the judge says beside the answers. `verify` returns what contradicts a generated program.
 * `count` adds numbers of the language to a report. `hasUnseen`: the project uses names in places that the judge has no site for. `spelled`: the name of a site as the language looks for it, if that is not its text. `renamed`: open uses that can mean a declaration with another name. `named`: a definition of the engine can
 * start before its name.
 */
export function createChecker(checker) {
  const { folder, judge, tool, extra } = checker;
  const usage = (text) => new Error(`Usage: node scripts/accuracy/${folder}/${text}`);

  const encode = (data, tools) => encodeAnswers({ ...data, tools: { ...tools, ...pick(data, extra) } });

  function readManifest(directory = checker.answers) {
    const manifest = JSON.parse(fs.readFileSync(path.join(directory, "manifest.json"), "utf8"));
    if (manifest.version !== FORMAT_VERSION || manifest.judgeSha256 !== checker.judgeSha())
      throw new Error(`The ${judge} judge changed; regenerate its answer manifest.`);
    return manifest;
  }

  /** @returns {Promise<Answers>} */
  async function loadAnswers(manifest, set, input, cache, directory = checker.answers) {
    if (checker.inputSha(input) !== set.inputSha256)
      throw new Error(`Source changed for ${set.id}; regenerate ${judge} answers.`);
    const encoded = set.file
      ? readVerifiedAnswer(path.join(directory, set.file), set.answerSha256, ANSWER_LIMIT)
      : await cachedAnswer(cache, set.answerSha256, ANSWER_LIMIT, async () => {
          const {
            tools,
            result: [data],
          } = await checker.runJudge("answers", [input]);
          if (tools[tool] !== manifest.tools[tool]) throw new Error(`${judge} version changed.`);
          return encode(data, tools);
        });
    return {
      ...decodeAnswers(encoded),
      ...pick(JSON.parse(encoded), extra),
      hasUnseen: checker.hasUnseen,
      spelled: checker.spelled,
      renamed: checker.renamed,
    };
  }

  async function generate() {
    const { positionals, values } = parseArgs({
      allowPositionals: true,
      options: { "cache-dir": { type: "string", default: DEFAULT_ANSWER_CACHE } },
    });
    const [pinned, output, only, ...rest] = positionals;
    if (!pinned || !output || rest.length)
      throw usage("generate.mjs <pinned-corpora|-> <output> [all|small|programs|real|id] [--cache-dir DIR]");
    if (path.resolve(output) === path.resolve(checker.answers))
      throw new Error(`Generate ${judge} answers in scratch, not in Git.`);
    const selected = await checker.projects(pinned, only);
    if (!selected.length) throw new Error(`No ${checker.language} projects selected.`);
    const sets = [];
    const outputs = [];
    let tools;
    const digest = checker.judgeSha();
    const small = selected.filter(({ commit }) => !commit);
    const batches = selected.filter(({ commit }) => commit).map((project) => [project]);
    for (let i = 0; i < small.length; i += 40) batches.push(small.slice(i, i + 40));
    for (const batch of batches) {
      const inputs = batch.map(checker.projectInput);
      const answer = await checker.runJudge("answers", inputs);
      tools ??= answer.tools;
      if (answer.tools[tool] !== tools[tool]) throw new Error(`${judge} changed during generation.`);
      for (const [i, { id, commit }] of batch.entries()) {
        const data = answer.result[i];
        const encoded = encode(data, tools);
        const file = id === HANDWRITTEN ? `${id}.json.gz` : undefined;
        const answerSha256 = file ? textDigest(encoded) : storeCachedAnswer(values["cache-dir"], encoded);
        if (file) outputs.push([file, packText(encoded)]);
        sets.push({
          id,
          commit,
          inputSha256: checker.inputSha(inputs[i]),
          answerSha256,
          file,
          files: data.files.length,
          names: data.sites.length,
          declarations: data.declarations.length,
          unknown: data.sites.filter((site) => site.unknown).length,
          outside: data.sites.filter((site) => !site.unknown && !site.targets.length).length,
          disagreements: data.disagreements.length,
          errors: Object.keys(data.errors).length,
        });
        if (commit) console.log(`${id}: ${JSON.stringify(sets.at(-1))}`);
      }
      console.log(`${judge} answers: ${sets.length}/${selected.length}`);
    }
    if (checker.judgeSha() !== digest) throw new Error(`${judge} judge changed during generation.`);
    const manifest = JSON.stringify({ version: FORMAT_VERSION, tools, judgeSha256: digest }, null, 2).slice(0, -2);
    const setRows = sets
      .sort((a, b) => (a.id < b.id ? -1 : Number(a.id > b.id)))
      .map((set) => `    ${JSON.stringify(set)}`);
    outputs.push(["manifest.json", Buffer.from(`${manifest},\n  "sets": [\n${setRows.join(",\n")}\n  ]\n}\n`)]);
    console.log(writeChanged(path.resolve(output), outputs));
  }

  async function audit() {
    const { positionals, values } = parseArgs({
      allowPositionals: true,
      options: { answers: { type: "string" }, "cache-dir": { type: "string", default: DEFAULT_ANSWER_CACHE } },
    });
    const [pinned] = positionals;
    if (!pinned) throw usage("audit.mjs <pinned-corpora> [--answers DIR] [--cache-dir DIR]");
    const manifest = readManifest(values.answers);
    const selected = await checker.projects(pinned, "real");
    for (const project of selected) {
      const input = checker.projectInput(project);
      const set = manifest.sets.find(({ id }) => id === project.id);
      const data = await loadAnswers(manifest, set, input, values["cache-dir"], values.answers);
      const lines = Object.fromEntries(Object.entries(input.files).map(([file, text]) => [file, text.split("\n")]));
      const show = (at) => {
        const [file, line, column] = describePosition(data.files, at);
        const text = lines[file][line - 1] ?? "";
        return `${file}:${line}:${column} ${text.trim()}`;
      };
      let row = 0;
      for (const site of sample(data.sites, data.files, Math.ceil(100 / selected.length))) {
        console.log(`${project.id} ${++row} ${site.role} ${site.name}: ${show(site.at)}`);
        if (site.targets.length) for (const target of site.targets) console.log(`  => ${show(target)}`);
        if (site.unknown || !site.targets.length) console.log(`  => ${site.reason ?? "outside"}`);
      }
    }
  }

  async function score() {
    const { positionals, values } = parseArgs({
      allowPositionals: true,
      options: {
        answers: { type: "string", default: checker.answers },
        "cache-dir": { type: "string", default: DEFAULT_ANSWER_CACHE },
        released: { type: "string" },
        "no-renames": { type: "boolean" },
        "no-references": { type: "boolean" },
        hidden: { type: "boolean" },
      },
    });
    const { release } = checker;
    const [dist, pinned, output, only, ...rest] = positionals;
    if (!dist || !pinned || !output || rest.length)
      throw usage(
        `score.mjs <dist> <pinned-corpora|-> <report.json[.gz]> [group|id] [--released ${release}] [--hidden] [--answers DIR] [--cache-dir DIR]`,
      );
    const manifest = readManifest(values.answers);
    const sets = new Map(manifest.sets.map((set) => [set.id, set]));
    const selected = await checker.projects(pinned, only);
    if (!selected.length) throw new Error(`No ${checker.language} projects selected.`);
    if (values.released && values.released !== release && selected.some(({ commit }) => commit))
      throw new Error(`The sealed image has the release ${release}.`);
    if (values.released) requireRelease(dist, values.released);
    const build = distDigest(dist);
    const reports = [];
    const pending = [];
    const options = {
      renames: !values["no-renames"],
      references: !values["no-references"],
      hidden: false,
      large: false,
      named: checker.named,
      calls: checker.calls,
    };
    let engine;

    function record(rows, answers) {
      for (const [i, row] of rows.entries()) {
        reports.push({ ...row, ...checker.count?.(answers[i] ?? answers[0], row) });
        console.log(
          `${row.project}: ${JSON.stringify(row.counts)}; ${row.refCounts.falseComplete} false complete; ${row.renameCounts.falseSafe - row.safeApartFromTestLimit.falseSafe}/${row.safe} false safe`,
        );
      }
      writeReport(output, {
        version: 1,
        release: values.released,
        build,
        languageEngine: values.released ? "typescript" : undefined,
        [tool]: manifest.tools[tool],
        judgeSha256: manifest.judgeSha256,
        referencesChecked: options.references,
        renamesChecked: options.renames,
        reports,
      });
    }

    async function flush() {
      if (!pending.length) return;
      const judged = async (requests, before) => (await checker.runJudge("rename", requests, before)).result;
      const views = pending.splice(0);
      record(
        await checker.finishViews(views, judged),
        views.map((view) => view.data),
      );
    }

    for (const project of selected) {
      const set = sets.get(project.id);
      if (!set) throw new Error(`No answer manifest row for ${project.id}`);
      const input = checker.projectInput(project);
      const data = await loadAnswers(manifest, set, input, values["cache-dir"], values.answers);
      if (project.run) {
        const failures = checker.verify(input, data);
        if (failures.length || Object.keys(data.errors).length)
          throw new Error(
            `${judge} could not prove the generated ${project.id} program: ${JSON.stringify(failures.slice(0, 3))} ${JSON.stringify(data.errors)}`,
          );
      }
      if (project.commit && values.released) {
        await flush();
        record(
          await withTempTree(async (root) => {
            const request = {
              input,
              data,
              expectedDist: build,
              released: values.released,
              options: { ...options, hidden: values.hidden, large: true },
            };
            fs.writeFileSync(path.join(root, "request.json"), JSON.stringify(request));
            return checker.scoreRelease(root, { renames: options.renames, signal: AbortSignal.timeout(16 * 60_000) });
          }),
          [data],
        );
        continue;
      }
      engine ??= await openEngine(dist, { released: values.released });
      const isReal = !!project.commit;
      const asked = {
        ...options,
        hidden: isReal && values.hidden,
        large: isReal,
        indexedSupport: project.indexedSupport,
      };
      pending.push(...(await checker.planViews(engine, input, data, asked)));
      if (isReal || pending.length >= 8) await flush();
    }
    await flush();
  }

  return { encode, readManifest, loadAnswers, generate, audit, score };
}
