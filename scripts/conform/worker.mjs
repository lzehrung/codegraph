import path from "node:path";
import { pathToFileURL } from "node:url";
import { readBlobs, readManifest, readSites, readSuite } from "./archive.mjs";
import { judged } from "./contract.mjs";
import { repo } from "./inventory.mjs";
import { breakEngine, withCursors } from "./mutants.mjs";
import { panel } from "./panel.mjs";
import { loadEngine, replayRecorded } from "./replay.mjs";
import { recordSites, replaySites } from "./sites.mjs";
import { caseFamilies, plannedCases } from "./states.mjs";

const PRINTED = 20;
const { action, directory, file, base, reverse, families, part, parts, mutants, contract } = JSON.parse(
  process.argv[2],
);
const manifest = readManifest(directory);
const suite = readSuite(directory, manifest, file);
const blobs = readBlobs(directory);
const tests = new Map(suite.tests.map((test) => [test.id, test]));
const title = (test) => tests.get(test)?.title ?? "(shared setup)";

function mine(cases) {
  const chosen = cases.filter((_, i) => i % parts === part);
  return reverse ? chosen.reverse() : chosen;
}

/** The second layer, and the cases and projects of the wanted families. The recording says which these are. */
function stored() {
  const { families: names, states } = readSites(directory, manifest, file);
  const selects = (found) => !families || families.some((name) => found.includes(name));
  return {
    names,
    states,
    cases: suite.cases.filter((entry) => selects(names[entry.id])),
    wanted: (state) => selects(states[state].families),
  };
}

/**
 * A known gap may be a better answer, so it is counted apart, but it still needs a reviewed judgment. By the contract,
 * a difference that the list of judged ones names is only counted.
 */
function report({ failures, reports = [], ...counts }) {
  const lines = { FAIL: [], JUDGE: [], NOTE: [] };
  const accepted = contract ? judged(path.join(repo, "tests/conform/judged.json")) : new Set();
  let listed = 0;
  const isListed = (key) => {
    const found = key !== undefined && accepted.has(`${file} ${key}`);
    listed += Number(found);
    return found;
  };
  for (const { visit, test, at, name, question, expected, actual, error, gap, key } of failures) {
    if (isListed(key)) continue;
    const what = error ?? `${visit} ${at} ${name} ${question}: expected ${expected}, got ${actual}`;
    const line = key ? `${what} [${key}]` : what;
    const known = gap ?? (error && tests.get(test)?.fails && "it.fails");
    if (known) lines.JUDGE.push(`${title(test)}: ${line} (known gap: ${known})`);
    else lines.FAIL.push(`${title(test)}: ${line}`);
  }
  for (const { gap, test, ...row } of reports) {
    if (row.differs) {
      if (!isListed(row.key)) lines.FAIL.push(`${title(test)}: ${row.differs} [${row.key}]`);
      continue;
    }
    lines[gap ? "JUDGE" : "NOTE"].push(`${title(test)}: ${JSON.stringify(gap ? { gap, ...row } : row)}`);
  }
  for (const [label, found] of Object.entries(lines)) {
    for (const line of found.slice(0, PRINTED)) console.error(`${label} ${file} ${line}`);
    if (found.length > PRINTED) console.error(`${label} ${file}: ${found.length - PRINTED} more`);
  }
  const summary = { ...counts, failures: lines.FAIL.length, gaps: lines.JUDGE.length, notes: lines.NOTE.length };
  return contract ? { ...summary, judged: listed } : summary;
}

async function engine() {
  const api = await loadEngine();
  return mutants ? breakEngine(withCursors(api, suite), mutants[0]) : api;
}

const actions = {
  async sites() {
    const languages = await import(pathToFileURL(path.join(repo, "dist/languages.js")).href);
    const familiesOf = (entry) => caseFamilies(entry, languages.supportForFileWithoutHeaderSample);
    const names = Object.fromEntries(suite.cases.map((entry) => [entry.id, familiesOf(entry)]));
    return { families: names, states: await recordSites(suite, blobs, base, mine) };
  },

  async stale() {
    const { states } = stored();
    return { failures: (await replaySites(suite, states, blobs, base, await loadEngine(), { mine })).failures };
  },

  async recorded() {
    return report(await replayRecorded(mine(stored().cases), blobs, base, await engine(), contract));
  },

  async everything() {
    const { states, wanted } = stored();
    const options = { mine, wanted, byContract: contract };
    return report(await replaySites(suite, states, blobs, base, await engine(), options));
  },

  async mutants() {
    const { names, states, cases, wanted } = stored();
    const engines = panel(withCursors(await loadEngine(), suite), suite, states, mutants);
    for (const entry of mine(cases)) await engines.recorded(entry, blobs, base, names[entry.id]);
    for (const entry of mine(plannedCases(suite, states, wanted))) await engines.everything(entry, blobs, base);
    const results = engines.results();
    for (const { layers } of results)
      for (const { first } of Object.values(layers)) if (first) first.test = title(first.test);
    return { results };
  },
};

const message = await actions[action]();
process.send(message, () => process.disconnect());
