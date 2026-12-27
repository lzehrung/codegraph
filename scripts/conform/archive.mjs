import fs from "node:fs";
import path from "node:path";
import { gzipSync, gunzipSync } from "node:zlib";
import { execFileSync } from "node:child_process";
import { getBlob } from "./fixture.mjs";
import { engineMode } from "./engine-evidence.mjs";
import { checkContract, coordinates, digest, version } from "./format.mjs";
import { labelKnownGaps } from "./gaps.mjs";
import { disposition, repo, testFiles } from "./inventory.mjs";
import { siteCount } from "./states.mjs";

const MANIFEST = "manifest.json";
const SOURCES = "sources.json.gz";
const readJson = (name) => JSON.parse(fs.readFileSync(name, "utf8"));
const shard = (file) => digest(file) + ".json.gz";
const shardOfSites = (file) => digest(file) + ".sites.json.gz";

const write = (directory, name, text) => fs.writeFileSync(path.join(directory, name), gzipSync(text));
const read = (directory, name) => gunzipSync(fs.readFileSync(path.join(directory, name)));

// Digests are of the text, because another zlib may compress the same text to other bytes.
function pack(directory, name, value) {
  const text = JSON.stringify(value);
  write(directory, name, text);
  return digest(text);
}

function unpack(directory, name, sha256) {
  const text = read(directory, name);
  if (digest(text) !== sha256) throw new Error(`${name}: missing or changed data`);
  return JSON.parse(text.toString());
}

function saveManifest(directory, manifest) {
  fs.writeFileSync(path.join(directory, MANIFEST), JSON.stringify(manifest, null, 2) + "\n");
  return manifest;
}

function tally(names) {
  const counts = {};
  for (const name of names) counts[name] = (counts[name] ?? 0) + 1;
  return counts;
}

const asks = (cases) => cases.flatMap((entry) => entry.steps.filter((step) => step.op === "ask"));

function summarize(suite) {
  const questions = asks(suite.cases);
  return {
    file: suite.file,
    tests: suite.tests.length,
    excluded: tally(suite.excluded.map((row) => row.reason)),
    cases: suite.cases.length,
    questions: questions.length,
    asserted: questions.filter((step) => step.asserted).length,
    kinds: tally(questions.map((step) => step.kind)),
  };
}

/**
 * Write the recorded questions. `writeSites` adds the second layer.
 * @param {object} engine the source of the engine that gave the answers
 * @param {Iterable<object>} recorded each suite with its sources, read one at a time: together they fill the memory
 * @param {object[]} [skipped] the other test files, and why they are not recorded
 */
export function writeRecording(directory, engine, recorded, skipped = []) {
  fs.mkdirSync(directory, { recursive: true });
  const sources = Object.create(null);
  const suites = Array.from(recorded, ({ blobs, ...suite }) => {
    Object.assign(sources, blobs);
    return { ...summarize(suite), sha256: pack(directory, shard(suite.file), suite) };
  });
  // The steps name these bytes by their digests, so the file needs none of its own.
  write(directory, SOURCES, JSON.stringify(sources));
  return saveManifest(directory, {
    version,
    coordinates,
    platform: process.platform,
    paths: "fixture-relative, slash-separated; unlisted files absent",
    engine,
    limits: { sourceBytes: 8388608, nodes: 250000, depth: 512 },
    sources: Object.keys(sources).length,
    suites,
    skipped,
  });
}

function statuses(report) {
  return Object.fromEntries(
    report.testResults.map((r) => [
      path.relative(repo, r.name).split(path.sep).join("/"),
      r.assertionResults.map(({ fullName, status }) => ({ fullName, status })),
    ]),
  );
}

/** The last commit that changed the engine. There is none for an engine with uncommitted changes. */
function engineSource() {
  const git = (...args) => execFileSync("git", args, { cwd: repo, encoding: "utf8", windowsHide: true }).trim();
  const sources = ["--", "src", "packages/codegraph-native"];
  if (git("status", "--porcelain", ...sources)) return { name: engineMode(), revision: null };
  const tree = (name) => git("rev-parse", `HEAD:${name}`);
  return {
    name: engineMode(),
    revision: git("log", "-1", "--format=%H", ...sources),
    src: tree("src"),
    native: tree("packages/codegraph-native"),
  };
}

/** Make a recording from the files that a recorded Vitest run left. */
export function bundle(run, directory, plain) {
  const subjects = readJson(path.join(run, "subjects.json"));
  const results = statuses(readJson(path.join(run, "results.json")));
  const prior = plain && statuses(readJson(plain));
  function* recorded() {
    for (const file of subjects) {
      if (!results[file]?.length) throw new Error(`Missing Vitest results for ${file}`);
      if (prior && JSON.stringify(prior[file]) !== JSON.stringify(results[file]))
        throw new Error(`Changed Vitest results for ${file}`);
      const suite = readJson(path.join(run, digest(file) + ".json"));
      if (suite.file !== file) throw new Error(`Mislabeled recording for ${file}`);
      labelKnownGaps(suite);
      const skipped = results[file].filter((row) => row.status !== "passed");
      for (const { fullName, status } of skipped) suite.excluded.push({ test: fullName, reason: `Vitest ${status}` });
      yield suite;
    }
  }
  const others = testFiles().filter((file) => !subjects.includes(file));
  const skipped = others.map((file) => ({ file, ...disposition(file) }));
  return writeRecording(directory, engineSource(), recorded(), skipped);
}

export function readManifest(directory) {
  const manifest = readJson(path.join(directory, MANIFEST));
  if (manifest.version !== version || manifest.coordinates !== coordinates)
    throw new Error("Unsupported conformance format");
  if (!manifest.suites.length || new Set(manifest.suites.map((s) => s.file)).size !== manifest.suites.length)
    throw new Error("Missing or repeated suite");
  return manifest;
}

export const manifestDigest = (directory) => digest(fs.readFileSync(path.join(directory, MANIFEST)));

const rowOf = (manifest, file) => manifest.suites.find((row) => row.file === file);

export function readSuite(directory, manifest, file) {
  const row = rowOf(manifest, file);
  const suite = unpack(directory, shard(file), row.sha256);
  if (suite.file !== file || suite.cases.length !== row.cases) throw new Error(`Missing cases for ${file}`);
  return suite;
}

export const readBlobs = (directory) => JSON.parse(read(directory, SOURCES).toString());

/**
 * The second layer of one suite: the language families of each case, and the questions about each project.
 * @typedef {{ families: Record<string, string[]>, states: Record<string, import("./sites.mjs").ProjectState> }} Sites
 * @returns {Sites}
 */
export function readSites(directory, manifest, file) {
  const { sitesSha256 } = rowOf(manifest, file);
  if (!sitesSha256) throw new Error("This recording has no second layer: run npm run conform:sites first");
  return unpack(directory, shardOfSites(file), sitesSha256);
}

/**
 * Add the second layer, and count both layers for each family. A mixed project counts for every family in it.
 * @param {Map<string, Sites>} layers by test file. A file without cases has none.
 */
export function writeSites(directory, manifest, layers) {
  const suites = manifest.suites.map(({ file, ...row }) => {
    const { cases } = readSuite(directory, manifest, file);
    const layer = layers.get(file) ?? { families: {}, states: {} };
    const states = Object.values(layer.states);
    const second = (chosen) => ({
      projects: chosen.length,
      sites: chosen.reduce((sum, state) => sum + siteCount(state), 0),
    });
    const names = [...Object.values(layer.families), ...states.map((state) => state.families)].flat();
    const families = {};
    for (const name of [...new Set(names)].sort()) {
      const chosen = cases.filter((entry) => layer.families[entry.id].includes(name));
      const projects = states.filter((state) => state.families.includes(name));
      families[name] = { cases: chosen.length, questions: asks(chosen).length, ...second(projects) };
    }
    const sitesSha256 = pack(directory, shardOfSites(file), layer);
    return { file, ...row, ...second(states), sitesSha256, families };
  });
  return saveManifest(directory, { ...manifest, suites });
}

/** Read a whole recording without an engine: each file must be the one that the manifest names. */
export function checkFiles(directory, manifest) {
  const blobs = readBlobs(directory);
  const hashes = Object.keys(blobs);
  if (hashes.length !== manifest.sources) throw new Error(`${hashes.length} of ${manifest.sources} sources`);
  for (const hash of hashes) getBlob(blobs, hash, hash);
  for (const { file } of manifest.suites) {
    for (const entry of readSuite(directory, manifest, file).cases) checkContract(entry);
    readSites(directory, manifest, file);
  }
}

/** The bytes that a recording takes on disk. */
export const size = (directory) =>
  fs.readdirSync(directory).reduce((sum, name) => sum + fs.statSync(path.join(directory, name)).size, 0);
