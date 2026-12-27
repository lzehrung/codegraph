import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";
import { bundle, readBlobs, readManifest, readSuite, size, writeSites } from "./archive.mjs";
import { engineMode } from "./engine-evidence.mjs";
import {
  checkBaseline,
  checkPinned,
  checkRecording,
  describeRecording,
  readBaseline,
  totals,
  writeBaseline,
} from "./baseline.mjs";
import { getBlob } from "./fixture.mjs";
import { disposition, repo, testFiles } from "./inventory.mjs";
import { reportMutants } from "./panel.mjs";
import { eachGroup, node } from "./pool.mjs";
import { labelStale } from "./sites.mjs";

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    "check-tests": { type: "boolean" },
    new: { type: "boolean" },
    reverse: { type: "boolean" },
    jobs: { type: "string", default: "4" },
    root: { type: "string" },
    family: { type: "string", multiple: true },
    mutant: { type: "string", multiple: true },
    layer: { type: "string", multiple: true },
    contract: { type: "boolean" },
  },
});
const [action, destination, ...files] = positionals;
if (!destination && action !== "check") throw new Error("Supply a recording directory");
const directory = destination && path.resolve(destination);
const jobs = Number(values.jobs);
if (!Number.isSafeInteger(jobs) || jobs < 1) throw new Error("--jobs requires a positive integer");
const pool = { directory, base: path.resolve(values.root ?? os.tmpdir()), jobs };
const start = performance.now();

/** Each layer, and the counts that a clean replay of it must reach. */
const layers = { recorded: ["cases", "questions"], everything: ["projects", "sites"] };

/** Record the questions that the tests ask, then ask about every other name. */
async function record() {
  const eligible = testFiles().filter((file) => disposition(file).fate === "captured");
  const subjects = files.length ? files.toSorted() : eligible;
  for (const file of subjects) if (!eligible.includes(file)) throw new Error(`Not a recorded test file: ${file}`);
  const run = fs.mkdtempSync(path.join(os.tmpdir(), "conform-run-"));
  const results = (name) => path.join(run, `${name}.json`);
  const vitest = (name) =>
    node(
      [
        path.join(repo, "node_modules/vitest/vitest.mjs"),
        "run",
        "--config",
        "scripts/conform/vitest.config.mjs",
        `--maxWorkers=${jobs}`,
        "--reporter=default",
        "--reporter=json",
        `--outputFile.json=${results(name)}`,
      ],
      { cwd: repo, env: { ...process.env, CONFORM_RUN: run, CONFORM_PLAIN: name === "plain" ? "1" : "" } },
    );
  try {
    fs.writeFileSync(results("subjects"), JSON.stringify(subjects));
    if (values["check-tests"]) await vitest("plain");
    await vitest("results");
    bundle(run, directory, values["check-tests"] && results("plain"));
  } finally {
    fs.rmSync(run, { recursive: true, force: true });
  }
  await sites();
}

/** Ask the built engine about every name, and note where its own updates give another answer than a fresh build. */
async function sites() {
  const manifest = readManifest(directory);
  const found = new Map();
  for (const { file, families, states } of await eachGroup(manifest.suites, { ...pool, action: "sites" })) {
    if (!found.has(file)) found.set(file, { families, states: {} });
    Object.assign(found.get(file).states, states);
  }
  const written = writeSites(directory, manifest, found);
  for (const { file, failures } of await eachGroup(written.suites, { ...pool, action: "stale" })) {
    labelStale(found.get(file).states, failures);
    for (const { visit, at, name, question, expected, actual } of failures)
      console.log(`STALE ${file} ${visit} ${at} ${name} ${question}: ${actual}, not ${expected}`);
  }
  console.log(JSON.stringify({ ...totals(writeSites(directory, written, found)), bytes: size(directory) }));
}

/** The wanted suites. A wrong name must not end in a replay that asks nothing and passes. */
function selection() {
  if (!values.new) checkPinned(directory);
  const { suites } = readManifest(directory);
  const families = values.family?.flatMap((names) => names.split(","));
  for (const file of files)
    if (!suites.some((suite) => suite.file === file)) throw new Error(`Not in this recording: ${file}`);
  const known = new Set(suites.flatMap((suite) => Object.keys(suite.families)));
  for (const name of families ?? [])
    if (!known.has(name)) throw new Error(`Unknown family ${name}: ${[...known].sort().join(", ")}`);
  const isWanted = (suite) =>
    (!files.length || files.includes(suite.file)) && (!families || families.some((name) => suite.families[name]));
  return { families, suites: suites.filter(isWanted) };
}

function checkAsked(layer, sum, { suites, families }) {
  // A failed case stops early, and the counts of two families overlap in their mixed projects.
  if (sum.failures || sum.gaps || families?.length > 1) return;
  const rows = families ? suites.map((suite) => suite.families[families[0]]) : suites;
  for (const key of layers[layer]) {
    const all = rows.reduce((total, row) => total + row[key], 0);
    if (sum[key] !== all) throw new Error(`Asked ${sum[key]} of ${all} ${key}`);
  }
}

async function replay() {
  const chosen = selection();
  const { suites, families } = chosen;
  for (const layer of values.layer ?? Object.keys(layers)) {
    if (!Object.hasOwn(layers, layer)) throw new Error(`Unknown layer ${layer}: ${Object.keys(layers).join(", ")}`);
    const begin = performance.now();
    const sum = {};
    const { mutant: mutants, reverse, contract } = values;
    const job = { ...pool, action: layer, families, mutants, reverse, contract };
    for (const { file: _, ...counts } of await eachGroup(suites, job))
      for (const [key, count] of Object.entries(counts)) sum[key] = (sum[key] ?? 0) + count;
    const seconds = Math.round((performance.now() - begin) / 1000);
    console.log(JSON.stringify({ layer, families, ...sum, seconds }));
    checkAsked(layer, sum, chosen);
    if (sum.gaps) console.log(`${sum.gaps} answers differ at known gaps (JUDGE above). Review each one.`);
    if (sum.failures) process.exitCode = 1;
  }
}

async function mutants() {
  const { suites, families } = selection();
  const groups = await eachGroup(suites, { ...pool, action: "mutants", families, mutants: values.mutant });
  if (reportMutants(groups)) process.exitCode = 1;
}

/** Print a case up to one question or build, with the text of its files, to repeat a failure by hand. */
function show() {
  const [file, id, last] = files;
  const entry = readSuite(directory, readManifest(directory), file).cases.find((row) => row.id === id);
  const end = entry?.steps.findIndex((step) => step.id === last || step.generation === last?.replace("-fresh", ""));
  if (!entry || (last && end < 0)) throw new Error(`No ${last ?? id} in ${file}`);
  const blobs = readBlobs(directory);
  for (const [i, { op, path: name, blob, ...step }] of entry.steps.slice(0, last && end + 1).entries()) {
    if (op === "ask" && last && i < end) continue;
    console.log(`\n# ${op} ${name ?? ""}`);
    if (blob) console.log(getBlob(blobs, blob, name).toString());
    else for (const [key, value] of Object.entries(step)) console.log(`${key}: ${JSON.stringify(value)}`);
  }
}

function check() {
  if (directory) checkRecording(directory);
  else checkBaseline(readBaseline());
}

const pin = () => writeBaseline(describeRecording(directory));

const actions = { record, sites, replay, mutants, show, check, pin };
if (!Object.hasOwn(actions, action)) throw new Error(`Unknown action ${action}`);
// A recording holds what the TypeScript engine answers, and each mutant breaks one answer of that engine.
if (action !== "replay") process.env.CODEGRAPH_ENGINE = "typescript";
await actions[action]();
const seconds = Math.round((performance.now() - start) / 1000);
console.log(`${action} took ${seconds}s${action === "replay" ? ` with the engine ${engineMode()}` : ""}`);
