import { compareQuestion } from "./gaps.mjs";
import { breakEngine, mutants } from "./mutants.mjs";
import { place, replayCase, runCase } from "./replay.mjs";
import { visitSite } from "./sites.mjs";
import { at, family, projectStates, visitOf } from "./states.mjs";

const calls = new Set(Object.values(mutants).flatMap(Object.keys));

/** The families that an answer is about: that of its file, or all of them for an answer about the project. */
function familiesOf(state, site, all) {
  const file = site && state?.files.find(({ path }) => path === site.split(":")[0]);
  if (!file) return all;
  return file.language ? [family(file.language)] : [];
}

/**
 * Ask every broken engine the questions of a replay. They share the builds and each right answer, so that trying all
 * of them costs little more than one replay.
 */
export function panel(engine, suite, states, names = Object.keys(mutants)) {
  const ids = projectStates(suite);
  const answered = new Map();
  const shared = { ...engine };
  for (const call of calls) {
    shared[call] = (...args) => {
      const [source, ...request] = args;
      const index = source.index ?? source;
      if (!answered.has(index)) answered.set(index, new Map());
      const known = answered.get(index);
      const key = call + JSON.stringify(request);
      if (!known.has(key)) known.set(key, engine[call](...args));
      return known.get(key);
    };
  }
  const broken = names.map((name) => ({ name, api: breakEngine(shared, name), layers: {} }));

  async function each(layer, families, state, ask) {
    const used = new Set(
      Array.from(answered.values(), (known) => Array.from(known.keys(), (key) => /^\w+/u.exec(key)[0])).flat(),
    );
    for (const { name, api, layers } of broken) {
      if (!Object.keys(mutants[name]).some((call) => used.has(call))) continue;
      const row = (layers[layer] ??= { changed: 0, caught: 0, families: {} });
      api.wrong = [];
      const failures = await ask(api);
      if (api.crash) throw new Error(`${name} crashed`, { cause: api.crash });
      const count = (column, site) => {
        row[column]++;
        for (const family of familiesOf(state, site, families))
          (row.families[family] ??= { changed: 0, caught: 0 })[column]++;
      };
      for (const file of api.wrong) count("changed", file);
      for (const { site } of failures) count("caught", site);
      row.first ??= failures[0];
    }
    answered.clear();
  }

  return {
    recorded(entry, blobs, base, families) {
      const judge = (step, ask) =>
        each("recorded", families, states[ids.get(at(entry, step.generation))], async (api) => {
          try {
            compareQuestion(step, await ask(api), entry.steps);
            return [];
          } catch (error) {
            const { generation, id, kind, test } = step;
            const site = place(step);
            const detail = `${generation} ${id} ${kind} ${site ?? ""}: ${error.message}`;
            return [{ id: entry.id, test, detail, site }];
          }
        });
      return replayCase(entry, blobs, base, shared, { judge });
    },
    everything(entry, blobs, base) {
      const visit = async (root, index, step) => {
        const stored = states[step.state];
        const ask = async (api) => (await visitSite(api, root, index, stored, entry, step)).filter(({ gap }) => !gap);
        if ((await ask(shared)).length) throw new Error("the unbroken engine differs");
        await each("everything", stored.families, stored, async (api) =>
          (await ask(api)).map(({ at: site, name, question, expected: right, actual }) => {
            const detail = `${visitOf(entry, step)} ${site} ${name} ${question}: expected ${right}, got ${actual}`;
            return { id: entry.id, test: step.test, detail, site };
          }),
        );
      };
      return runCase(entry, blobs, base, shared, { visit });
    },
    results: () => broken.map(({ name, layers }) => ({ name, layers })),
  };
}

const none = () => ({ changed: 0, caught: 0 });

/** Print what caught each mutant, and return how many were not caught. */
export function reportMutants(groups) {
  const table = new Map();
  for (const { file, results } of groups) {
    for (const { name, layers } of results) {
      if (!table.has(name)) table.set(name, { layers: { recorded: none(), everything: none() }, families: {} });
      const row = table.get(name);
      for (const [layer, { changed, caught, first, families }] of Object.entries(layers)) {
        const sum = row.layers[layer];
        sum.changed += changed;
        sum.caught += caught;
        if (first) sum.first ??= `${file} ${first.id} ${first.test}: ${first.detail}`;
        for (const [family, count] of Object.entries(families)) {
          const cell = (row.families[family] ??= none());
          cell.changed += count.changed;
          cell.caught += count.caught;
        }
      }
    }
  }
  let missed = 0;
  for (const [name, { layers, families }] of table) {
    const { recorded, everything } = layers;
    if (!recorded.caught && !everything.caught) missed++;
    let verdict = "caught";
    if (!recorded.changed && !everything.changed) verdict = "UNTRIED";
    else if (!recorded.caught && !everything.caught) verdict = "PASSED";
    console.log(`${verdict} ${name}`);
    for (const [layer, { changed, caught, first = "nowhere" }] of Object.entries(layers))
      console.log(`  ${layer}: ${caught} caught, ${changed} wrong answers, first ${first}`);
    const holes = Object.entries(families).filter(([, { changed, caught }]) => changed && !caught);
    if (holes.length) console.log(`  not caught in ${holes.map(([family]) => family).join(", ")}`);
  }
  return missed;
}
