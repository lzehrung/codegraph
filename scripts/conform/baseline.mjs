import fs from "node:fs";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { checkFiles, manifestDigest, readManifest } from "./archive.mjs";
import { version } from "./format.mjs";
import { repo } from "./inventory.mjs";

/**
 * A recording is too large for Git. Git keeps this file, which names the one reviewed recording and says how much it
 * asks. It changes only with a new recording, never because a test was added.
 * @typedef {{ cases: number, questions: number, projects: number, sites: number, excluded: Record<string, number> }} Count
 * @typedef {object} Baseline
 * @property {number} version of the format
 * @property {string} engine the commit whose engine gave the answers
 * @property {string} manifest SHA-256 of the manifest, which holds the digest of every other file
 * @property {Count} total
 * @property {Record<string, Count>} families
 */
const name = "tests/conform/baseline.json";
const file = path.join(repo, name);

function sum(rows) {
  const total = { cases: 0, questions: 0, projects: 0, sites: 0 };
  const excluded = {};
  for (const row of rows) {
    for (const key of Object.keys(total)) total[key] += row[key];
    for (const [reason, tests] of Object.entries(row.excluded)) excluded[reason] = (excluded[reason] ?? 0) + tests;
  }
  return { ...total, excluded };
}

/** A mixed project counts for every family in it, and an excluded test for every family in its test file. */
export function totals({ suites }) {
  const names = [...new Set(suites.flatMap((suite) => Object.keys(suite.families)))].sort();
  const rows = (family) =>
    suites.flatMap(({ families, excluded }) => (families[family] ? [{ ...families[family], excluded }] : []));
  return { total: sum(suites), families: Object.fromEntries(names.map((family) => [family, sum(rows(family))])) };
}

/** @returns {Baseline} */
export const readBaseline = () => JSON.parse(fs.readFileSync(file, "utf8"));
export const writeBaseline = (baseline) => fs.writeFileSync(file, JSON.stringify(baseline, null, 2) + "\n");

/** @returns {Baseline} */
export function describeRecording(directory) {
  const manifest = readManifest(directory);
  const { revision } = manifest.engine;
  if (!revision) throw new Error("This recording comes from an engine with uncommitted changes");
  const left = manifest.skipped.find((row) => row.fate === "captured");
  if (left) throw new Error(`This recording is not whole: it leaves out ${left.file}`);
  checkFiles(directory, manifest);
  return { version, engine: revision, manifest: manifestDigest(directory), ...totals(manifest) };
}

export function checkBaseline({ version: format, engine, manifest }) {
  if (format !== version) throw new Error(`${name} has format ${format}, not ${version}: make a new recording`);
  if (!/^[0-9a-f]{40}$/u.test(engine) || !/^[0-9a-f]{64}$/u.test(manifest))
    throw new Error(`${name} names no recording`);
}

/** Only the reviewed recording is evidence: another may ask less, or hold the answers of a worse engine. */
export function checkPinned(directory, baseline = readBaseline()) {
  checkBaseline(baseline);
  if (manifestDigest(directory) !== baseline.manifest)
    throw new Error(`${directory} is not the recording that ${name} names. Pass --new to use it anyway.`);
}

/** Read every file of the reviewed recording, without an engine. */
export function checkRecording(directory, baseline = readBaseline()) {
  checkPinned(directory, baseline);
  if (!isDeepStrictEqual(describeRecording(directory), baseline)) throw new Error(`${name} has other counts`);
}
