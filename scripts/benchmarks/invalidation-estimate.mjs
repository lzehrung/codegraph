// Static proxies for the detailed-graph files a one-file edit invalidates (docs/plans/2026-11-28-incremental-detailed-graph.md).
// Loads an existing disk cache (run profile-operation.mjs --op prepare first) and reads the file import graph:
//   direct      the file, the modules that re-export it (transitively), and every direct import reader or implicit-unit
//               peer of any of them: a lower bound for recorded dependencies, without global-table readers.
//   transitive  the reverse transitive closure over import readers and implicit-unit peers: a conservative static
//               closure before language-wide classes.
// With --file-costs, each set is also priced by the per-file wall time that a graph-detailed run of
// profile-operation.mjs with --detailed-timings recorded. --files adds rows for named files (for example the touch and
// shift files of a plan) next to the evenly spaced sample, outside its percentiles.
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

const USAGE =
  "Usage: node scripts/benchmarks/invalidation-estimate.mjs --checkout <codegraph> --root <project> " +
  "--cache-dir <dir> --out <json> [--samples 50] [--file-costs <profile-operation result json>] " +
  "[--files <comma-separated project-relative paths>]";

const { values } = parseArgs({
  options: {
    checkout: { type: "string" },
    root: { type: "string" },
    "cache-dir": { type: "string" },
    samples: { type: "string", default: "50" },
    "file-costs": { type: "string" },
    files: { type: "string" },
    out: { type: "string" },
  },
});
if (!values.checkout || !values.root || !values["cache-dir"] || !values.out) throw new Error(USAGE);

const dist = (file) => pathToFileURL(path.join(path.resolve(values.checkout), "dist", file)).href;
const api = await import(dist("index.js"));
const { fileIdentityKey } = await import(dist("util/paths.js"));
const root = path.resolve(values.root);
const index = await api.buildProjectIndexIncremental(root, {
  cache: "disk",
  cacheDir: path.resolve(values["cache-dir"]),
  threads: 2,
  nativeThreads: 1,
  logLevel: "silent",
});

/** Languages whose files name same-unit peers without an import (`IMPLICIT_UNIT_LANGUAGES`), by unit group. */
const UNIT_GROUPS = { csharp: "csharp", go: "go", java: "jvm", kotlin: "jvm", swift: "swift" };
const modules = [...index.byFile.values()];
const supportOf = new Map(
  modules.map((module) => [
    fileIdentityKey(module.file),
    api.supportForFileWithoutHeaderSample(module.file, index.languageExtensions),
  ]),
);
const push = (map, key, value) => {
  const set = map.get(key) ?? new Set();
  set.add(value);
  map.set(key, set);
};

const importers = new Map();
for (const edge of index.graph.edges) {
  if (edge.to.type === "file") push(importers, fileIdentityKey(edge.to.path), fileIdentityKey(edge.from));
}
const reexporters = new Map();
for (const module of modules) {
  for (const entry of module.exports) {
    if (entry.type !== "local" && entry.fromModule) {
      push(reexporters, fileIdentityKey(entry.fromModule), fileIdentityKey(module.file));
    }
  }
}
const unitOf = (key) => {
  const group = UNIT_GROUPS[supportOf.get(key)?.id ?? ""];
  return group ? `${group}\0${path.posix.dirname(key)}` : undefined;
};
const peers = new Map();
for (const key of supportOf.keys()) {
  const unit = unitOf(key);
  if (unit) push(peers, unit, key);
}
const neighbors = (key) => {
  const out = new Set(importers.get(key) ?? []);
  const unit = unitOf(key);
  for (const peer of unit ? (peers.get(unit) ?? []) : []) out.add(peer);
  return out;
};

function directReaders(key) {
  const through = new Set([key]);
  const queue = [key];
  while (queue.length) {
    for (const next of reexporters.get(queue.pop()) ?? []) {
      if (through.has(next)) continue;
      through.add(next);
      queue.push(next);
    }
  }
  const readers = new Set(through);
  for (const file of through) for (const reader of neighbors(file)) readers.add(reader);
  return readers;
}

function transitiveReaders(key) {
  const seen = new Set([key]);
  const queue = [key];
  while (queue.length) {
    for (const next of neighbors(queue.pop())) {
      if (seen.has(next)) continue;
      seen.add(next);
      queue.push(next);
    }
  }
  return seen;
}

/** Per-file wall milliseconds of the first detailed-graph build record in a profile-operation result, by identity key. */
function readFileCosts(file) {
  const result = JSON.parse(fs.readFileSync(file, "utf8"));
  for (const phase of result.phases ?? []) {
    for (const record of phase.detailedGraph ?? []) {
      if (record.kind !== "build" || !record.fileWallMs) continue;
      return new Map(
        Object.entries(record.fileWallMs).map(([relative, ms]) => [fileIdentityKey(path.join(root, relative)), ms]),
      );
    }
  }
  throw new Error(
    `${file} has no detailed-graph build record with file times; run graph-detailed with --detailed-timings.`,
  );
}

const costs = values["file-costs"] ? readFileCosts(values["file-costs"]) : undefined;
const priced = (files) => {
  let ms = 0;
  for (const file of files) ms += costs.get(file) ?? 0;
  return Math.round(ms);
};

const total = index.byFile.size;
const rootKey = fileIdentityKey(root);
const candidates = [...supportOf.keys()].filter((key) => supportOf.get(key)?.supportsCrossModuleSymbols).sort();
const count = Math.min(Number(values.samples), candidates.length);
const step = candidates.length / Math.max(1, count);
const row = (key) => {
  const direct = directReaders(key);
  const transitive = transitiveReaders(key);
  return {
    file: path.posix.relative(rootKey, key),
    language: supportOf.get(key)?.id,
    importers: importers.get(key)?.size ?? 0,
    direct: direct.size,
    transitive: transitive.size,
    ...(costs ? { directMs: priced(direct), transitiveMs: priced(transitive) } : {}),
  };
};
const rows = Array.from({ length: count }, (_, position) => candidates[Math.floor(position * step)]).map(row);
const targets = (values.files ? values.files.split(",") : []).map((file) =>
  row(fileIdentityKey(path.join(root, file))),
);

const percentile = (list, fraction) => {
  const sorted = [...list].sort((left, right) => left - right);
  return sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(fraction * sorted.length))] : 0;
};
const summarize = (field, scale) => {
  const sizes = rows.map((row) => row[field]);
  const p50 = percentile(sizes, 0.5);
  const p90 = percentile(sizes, 0.9);
  return { p50, p90, max: Math.max(0, ...sizes), p50Share: p50 / scale, p90Share: p90 / scale };
};
const allFilesMs = costs ? Math.round([...costs.values()].reduce((sum, ms) => sum + ms, 0)) : undefined;
const result = {
  root: values.root,
  modules: total,
  samples: rows.length,
  direct: summarize("direct", total),
  transitive: summarize("transitive", total),
  ...(costs
    ? {
        allFilesMs,
        directMs: summarize("directMs", allFilesMs),
        transitiveMs: summarize("transitiveMs", allFilesMs),
      }
    : {}),
  ...(targets.length ? { targets } : {}),
  rows,
};
fs.writeFileSync(values.out, `${JSON.stringify(result, null, 2)}\n`);
const summary = { ...result };
delete summary.rows;
console.log(JSON.stringify(summary));
