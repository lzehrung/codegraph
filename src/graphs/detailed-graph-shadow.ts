import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { performance } from "node:perf_hooks";
import {
  encodeDetailedSymbolGraphPayload,
  UnpersistableGraphError,
} from "../indexer/build-cache/detailed-graph-snapshot.js";
import {
  dependencyTableOf,
  unrecordedModules,
  type DependencyDoubt,
  type RecordedDependencies,
} from "../indexer/dependency-recorder.js";
import { DependencyValueReader } from "../indexer/dependency-values.js";
import type { ProjectIndex } from "../indexer/types.js";
import { logWithLevel, type LogLevel } from "../logging.js";
import { fileIdentityKey } from "../util/paths.js";
import { pushDetailedGraphShadowRecord } from "./detailed-graph-debug.js";
import type {
  DetailedGraphFallbackReason,
  DetailedGraphKeyCounts,
  DetailedGraphShadowRecord,
} from "./detailed-graph-shadow-record.js";
import {
  buildSymbolGraphDetailedUnits,
  DetailedGraphReuseFallback,
  type DetailedSymbolGraph,
} from "./symbol-graph-detailed.js";
import type { FileUnit } from "./symbol-graph-detailed/file-units.js";

/**
 * Shadow comparison of the incremental detailed symbol graph (plan `docs/plans/2026-11-28-incremental-detailed-graph.md`,
 * section 5a). A debug option for tests and diagnosis: a session that sets {@link DETAILED_GRAPH_SHADOW_COMPARE_FLAG}
 * records what every file unit reads, builds the full graph it serves, and then builds the same graph incrementally from
 * the previous generation's units and their recorded keys, and compares the two byte for byte. The incremental graph is
 * never served. Any doubt (a unit that read a history-sensitive answer, an unregistered table, a changed base identity,
 * a fact a reused unit lacks) makes the incremental build fall back to a full one, which counts as a fallback, never as
 * a mismatch.
 */
export const DETAILED_GRAPH_SHADOW_COMPARE_FLAG = "CODEGRAPH_DEBUG_DETAILED_GRAPH_SHADOW_COMPARE";

/** Whether sessions created now compare an incremental detailed graph with the full one they build. */
export function detailedGraphShadowCompareEnabled(): boolean {
  return process.env[DETAILED_GRAPH_SHADOW_COMPARE_FLAG] === "1";
}

/** Recorded key values of one generation, by key kind. `undefined` is a value that cannot be compared: always changed. */
type DependencyKeyValues = {
  modules: Map<string, string | undefined>;
  syntax: Map<string, string | undefined>;
  tables: Map<string, string | undefined>;
  files: Map<string, string | undefined>;
};

/** What one session keeps between index generations: the last build's units and the values of their keys. */
export type DetailedGraphState = {
  baseIdentity: string;
  units: ReadonlyMap<string, FileUnit>;
  values: DependencyKeyValues;
};

export type DetailedGraphShadowResult = {
  graph: DetailedSymbolGraph;
  state: DetailedGraphState;
  record?: DetailedGraphShadowRecord;
};

/**
 * Builds the full detailed graph of a recording index, and, given the previous generation's state, compares it with
 * the incremental graph built from that state. Returns the full graph and the state the next generation starts from:
 * the incremental build's units after a match, else the full build's.
 *
 * The incremental graph is built on `incrementalIndex`, which defaults to `index` (the warm shadow a session runs). The
 * cold oracle passes another recording index of the same files, loaded fresh from the cache, so the incremental build
 * starts with empty per-index caches and no earlier build's answers (plan section 5a).
 */
export async function buildDetailedGraphWithShadow(
  index: ProjectIndex,
  previous: DetailedGraphState | undefined,
  logLevel?: LogLevel,
  incrementalIndex: ProjectIndex = index,
): Promise<DetailedGraphShadowResult> {
  const fullUnits: FileUnit[] = [];
  const graph = await buildSymbolGraphDetailedUnits(index, { replayed: fullUnits });
  const baseIdentity = detailedGraphBaseIdentity(index);
  if (!previous) return { graph, state: captureState(index, baseIdentity, fullUnits) };
  const incrementalBase = incrementalIndex === index ? baseIdentity : detailedGraphBaseIdentity(incrementalIndex);
  const { record, units } = await compareOrFallback(incrementalIndex, incrementalBase, graph, fullUnits, previous);
  pushDetailedGraphShadowRecord(record);
  logShadowRecord(record, logLevel);
  const keptUnits = record.mode === "incremental" && record.match && units ? units : fullUnits;
  return { graph, state: captureState(index, baseIdentity, keptUnits), record };
}

/** The comparison, or an `incremental-error` fallback when it throws: the session still serves the full graph. */
async function compareOrFallback(
  index: ProjectIndex,
  baseIdentity: string,
  fullGraph: DetailedSymbolGraph,
  fullUnits: readonly FileUnit[],
  previous: DetailedGraphState,
): Promise<{ record: DetailedGraphShadowRecord; units?: FileUnit[] }> {
  try {
    return await compareWithIncremental(index, baseIdentity, fullGraph, fullUnits, previous);
  } catch (error) {
    const record: DetailedGraphShadowRecord = {
      kind: "shadow-compare",
      mode: "fallback",
      fallbackReason: "incremental-error",
      fallbackDetail: `shadow compare failed: ${error instanceof Error ? error.message : String(error)}`,
      filesTotal: fullUnits.length,
      unitsReused: 0,
      unitsRebuilt: fullUnits.length,
      thresholdExceeded: false,
      keysChanged: { module: 0, syntax: 0, name: 0, global: 0, fileEdge: 0, fs: 0 },
      changedKeysSample: [],
      match: true,
      unitMismatches: 0,
      keySetMismatches: 0,
      ms: { keys: 0, incremental: 0, compare: 0 },
    };
    return { record };
  }
}

/**
 * What every unit's keys assume and none records: the language extension map, the project root, and the project
 * manifests the index found (their paths, names, and contents) with the C# project usings read from them. A change
 * of any of these rebuilds every unit (plan 4.4).
 */
export function detailedGraphBaseIdentity(index: ProjectIndex): string {
  const hash = createHash("sha256");
  hash.update(JSON.stringify(index.languageExtensions ?? null)).update("\0");
  hash.update(index.projectRoot ?? "").update("\0");
  hash.update(JSON.stringify(index.csharpProjectUsings ?? null)).update("\0");
  for (const file of index.projectFiles ?? []) {
    hash.update(JSON.stringify(file)).update("\0");
    if (file.kind !== "file") continue;
    const absolute = index.projectRoot ? path.resolve(index.projectRoot, file.path) : file.path;
    try {
      hash.update(createHash("sha256").update(readFileSync(absolute)).digest("base64"));
    } catch {
      hash.update("\0absent");
    }
    hash.update("\n");
  }
  return hash.digest("base64");
}

function captureState(index: ProjectIndex, baseIdentity: string, units: readonly FileUnit[]): DetailedGraphState {
  const reader = new DependencyValueReader(index);
  const values: DependencyKeyValues = { modules: new Map(), syntax: new Map(), tables: new Map(), files: new Map() };
  const byFile = new Map<string, FileUnit>();
  for (const unit of units) {
    byFile.set(unit.fileKey, unit);
    const dependencies = unit.dependencies;
    if (!dependencies) continue;
    for (const key of dependencies.modules) if (!values.modules.has(key)) values.modules.set(key, reader.module(key));
    for (const key of dependencies.syntax) if (!values.syntax.has(key)) values.syntax.set(key, reader.syntax(key));
    for (const key of dependencies.tables) if (!values.tables.has(key)) values.tables.set(key, reader.table(key));
    for (const key of dependencies.files) if (!values.files.has(key)) values.files.set(key, reader.file(key));
  }
  return { baseIdentity, units: byFile, values };
}

type ChangedKeys = {
  modules: Set<string>;
  syntax: Set<string>;
  tables: Set<string>;
  files: Set<string>;
};

function valueChanged(before: string | undefined, after: string | undefined): boolean {
  return before === undefined || after === undefined || before !== after;
}

/** Every key of `previous` whose value in `index` differs from the recorded one, or cannot be compared. */
function changedKeys(index: ProjectIndex, previous: DetailedGraphState): ChangedKeys {
  const reader = new DependencyValueReader(index);
  const changed: ChangedKeys = { modules: new Set(), syntax: new Set(), tables: new Set(), files: new Set() };
  for (const [key, before] of previous.values.modules) {
    if (valueChanged(before, reader.module(key))) changed.modules.add(key);
  }
  for (const [key, before] of previous.values.syntax) {
    if (valueChanged(before, reader.syntax(key))) changed.syntax.add(key);
  }
  for (const [key, before] of previous.values.tables) {
    if (valueChanged(before, reader.table(key))) changed.tables.add(key);
  }
  for (const [key, before] of previous.values.files) {
    if (valueChanged(before, reader.file(key))) changed.files.add(key);
  }
  return changed;
}

function countChangedKeys(changed: ChangedKeys): DetailedGraphKeyCounts {
  const counts: DetailedGraphKeyCounts = {
    module: changed.modules.size,
    syntax: changed.syntax.size,
    name: 0,
    global: 0,
    fileEdge: 0,
    fs: changed.files.size,
  };
  for (const key of changed.tables) {
    const category = dependencyTableOf(key)?.category ?? "global";
    if (category === "name") counts.name += 1;
    else if (category === "file-edge") counts.fileEdge += 1;
    else counts.global += 1;
  }
  return counts;
}

const CHANGED_KEYS_SAMPLE_SIZE = 10;

function sampleChangedKeys(changed: ChangedKeys): string[] {
  const sample: string[] = [];
  const kinds: Array<[string, ReadonlySet<string>]> = [
    ["module", changed.modules],
    ["syntax", changed.syntax],
    ["table", changed.tables],
    ["fs", changed.files],
  ];
  for (const [kind, keys] of kinds) {
    for (const key of keys) {
      if (sample.length === CHANGED_KEYS_SAMPLE_SIZE) return sample;
      sample.push(`${kind}:${key.replace("\0", ":")}`);
    }
  }
  return sample;
}

/** The changed keys a unit read, each prefixed with its kind. */
function changedKeysRead(dependencies: RecordedDependencies, changed: ChangedKeys): string[] {
  const read: string[] = [];
  for (const key of dependencies.modules) if (changed.modules.has(key)) read.push(`module:${key}`);
  for (const key of dependencies.syntax) if (changed.syntax.has(key)) read.push(`syntax:${key}`);
  for (const key of dependencies.tables) if (changed.tables.has(key)) read.push(`table:${key.replace("\0", ":")}`);
  for (const key of dependencies.files) if (changed.files.has(key)) read.push(`fs:${key}`);
  return read;
}

function readsChangedKey(dependencies: RecordedDependencies, changed: ChangedKeys): boolean {
  return (
    dependencies.modules.some((key) => changed.modules.has(key)) ||
    dependencies.syntax.some((key) => changed.syntax.has(key)) ||
    dependencies.tables.some((key) => changed.tables.has(key)) ||
    dependencies.files.some((key) => changed.files.has(key))
  );
}

/** The first doubt among `units`, which forbids reusing any of them. */
function firstDoubt(units: Iterable<FileUnit>): DependencyDoubt | undefined {
  for (const unit of units) {
    const doubt = unit.dependencies?.doubts[0];
    if (doubt) return doubt;
  }
  return undefined;
}

async function compareWithIncremental(
  index: ProjectIndex,
  baseIdentity: string,
  fullGraph: DetailedSymbolGraph,
  fullUnits: readonly FileUnit[],
  previous: DetailedGraphState,
): Promise<{ record: DetailedGraphShadowRecord; units?: FileUnit[] }> {
  const keysStart = performance.now();
  const changed = changedKeys(index, previous);
  const record: DetailedGraphShadowRecord = {
    kind: "shadow-compare",
    mode: "fallback",
    filesTotal: fullUnits.length,
    unitsReused: 0,
    unitsRebuilt: fullUnits.length,
    thresholdExceeded: false,
    keysChanged: countChangedKeys(changed),
    changedKeysSample: sampleChangedKeys(changed),
    match: true,
    unitMismatches: 0,
    keySetMismatches: 0,
    ms: { keys: 0, incremental: 0, compare: 0 },
  };
  const fallback = (reason: DetailedGraphFallbackReason, detail?: string): { record: DetailedGraphShadowRecord } => {
    record.fallbackReason = reason;
    if (detail) record.fallbackDetail = detail;
    record.ms.keys = Math.round(performance.now() - keysStart);
    return { record };
  };
  if (previous.baseIdentity !== baseIdentity) return fallback("base-identity-changed");
  const previousDoubt = firstDoubt(previous.units.values());
  if (previousDoubt) return fallback(`doubt:${previousDoubt}`);

  const reusable = new Map<string, FileUnit>();
  let modules = 0;
  for (const indexed of unrecordedModules(index)) {
    modules += 1;
    const unit = previous.units.get(fileIdentityKey(indexed.file));
    if (unit?.dependencies && !readsChangedKey(unit.dependencies, changed)) reusable.set(unit.fileKey, unit);
  }
  const invalidated = modules - reusable.size;
  record.thresholdExceeded = invalidated > Math.max(64, modules * 0.3);
  record.ms.keys = Math.round(performance.now() - keysStart);

  const incrementalStart = performance.now();
  const units: FileUnit[] = [];
  let incrementalGraph: DetailedSymbolGraph;
  try {
    incrementalGraph = await buildSymbolGraphDetailedUnits(index, {
      replayed: units,
      reuse: (indexed) => reusable.get(fileIdentityKey(indexed.file)),
    });
  } catch (error) {
    if (error instanceof DetailedGraphReuseFallback) return fallback(error.reason);
    return fallback("incremental-error", error instanceof Error ? error.message : String(error));
  }
  record.ms.incremental = Math.round(performance.now() - incrementalStart);
  const rebuiltDoubt = firstDoubt(units.filter((unit) => !reusable.has(unit.fileKey)));
  if (rebuiltDoubt) return fallback(`doubt:${rebuiltDoubt}`);

  const compareStart = performance.now();
  record.mode = "incremental";
  record.unitsReused = reusable.size;
  record.unitsRebuilt = units.length - reusable.size;
  compareGraphs(index, fullGraph, incrementalGraph, record);
  compareUnits(fullUnits, units, reusable, changed, record);
  record.ms.compare = Math.round(performance.now() - compareStart);
  return { record, units };
}

type CanonicalizedGraph = DetailedSymbolGraph & { nodeAliases?: ReadonlyMap<string, string> };

/**
 * Every fact of a graph in order: each node with its map key and its own key order, each edge, then the alias table
 * and flags.
 */
export function detailedGraphRecords(graph: DetailedSymbolGraph): string[] {
  const records: string[] = [];
  for (const [id, node] of graph.nodes) records.push(`node ${JSON.stringify(id)} ${JSON.stringify(node)}`);
  for (const edge of graph.edges) records.push(`edge ${JSON.stringify(edge)}`);
  const aliases = (graph as CanonicalizedGraph).nodeAliases;
  if (aliases) for (const [aliasId, canonicalId] of aliases) records.push(`alias ${aliasId} -> ${canonicalId}`);
  records.push(
    `flags ${JSON.stringify({ truncated: graph.truncated, limits: graph.limits, omittedCounts: graph.omittedCounts })}`,
  );
  return records;
}

function digestOf(records: readonly string[]): string {
  const hash = createHash("sha256");
  for (const line of records) hash.update(line).update("\n");
  return hash.digest("base64");
}

/** The sidecar body a write would store for `graph`, by digest; the format's refusal is a value too. */
function payloadDigest(index: ProjectIndex, graph: DetailedSymbolGraph): string {
  try {
    const { body, nodeKeyOrders } = encodeDetailedSymbolGraphPayload({
      projectRoot: index.projectRoot ?? ".",
      projectSnapshotIdentity: "",
      graph,
    });
    return createHash("sha256").update(body).update(JSON.stringify(nodeKeyOrders)).digest("base64");
  } catch (error) {
    if (error instanceof UnpersistableGraphError) return `unpersistable: ${error.message}`;
    throw error;
  }
}

function compareGraphs(
  index: ProjectIndex,
  full: DetailedSymbolGraph,
  incremental: DetailedSymbolGraph,
  record: DetailedGraphShadowRecord,
): void {
  const fullRecords = detailedGraphRecords(full);
  const incrementalRecords = detailedGraphRecords(incremental);
  record.graphDigest = { full: digestOf(fullRecords), incremental: digestOf(incrementalRecords) };
  record.payloadDigest = { full: payloadDigest(index, full), incremental: payloadDigest(index, incremental) };
  const sameGraph = record.graphDigest.full === record.graphDigest.incremental;
  const samePayload = record.payloadDigest.full === record.payloadDigest.incremental;
  if (sameGraph && samePayload) return;
  record.match = false;
  const length = Math.max(fullRecords.length, incrementalRecords.length);
  for (let position = 0; position < length; position += 1) {
    if (fullRecords[position] === incrementalRecords[position]) continue;
    record.firstDifference =
      `record ${position}: full ${fullRecords[position] ?? "(none)"} | ` +
      `incremental ${incrementalRecords[position] ?? "(none)"}`;
    return;
  }
  record.firstDifference = "payload bytes differ";
}

/** One unit's writes, each collection as text, without its recorded keys or its resolver. */
function unitFields(unit: FileUnit): Array<[string, string]> {
  const fields: Array<[string, string]> = [];
  for (const [field, value] of Object.entries(unit)) {
    if (field === "dependencies" || field === "pythonMemberAccessResolver") continue;
    fields.push([field, JSON.stringify(value, unitFieldReplacer)]);
  }
  return fields;
}

function unitFieldReplacer(key: string, value: unknown): unknown {
  if (value instanceof Map) return { map: [...value] };
  if (value instanceof Set) return { set: [...value] };
  if (typeof value === "function") return "[function]";
  if (key === "error") return value instanceof Error ? value.message : String(value);
  return value;
}

function firstUnitDifference(left: FileUnit, right: FileUnit): string | undefined {
  const leftFields = new Map(unitFields(left));
  const rightFields = new Map(unitFields(right));
  for (const field of new Set([...leftFields.keys(), ...rightFields.keys()])) {
    if (leftFields.get(field) !== rightFields.get(field)) return field;
  }
  return undefined;
}

function dependencyKeys(dependencies: RecordedDependencies | undefined): Set<string> {
  const keys = new Set<string>();
  if (!dependencies) return keys;
  for (const key of dependencies.modules) keys.add(`module:${key}`);
  for (const key of dependencies.syntax) keys.add(`syntax:${key}`);
  for (const key of dependencies.tables) keys.add(`table:${key.replace("\0", ":")}`);
  for (const key of dependencies.files) keys.add(`fs:${key}`);
  for (const doubt of dependencies.doubts) keys.add(`doubt:${doubt}`);
  return keys;
}

/**
 * Compares each reused unit with the full build's unit of its file (a difference is a missed dependency, even when the
 * graphs agree), and each rebuilt unit's keys with the full build's (a difference is a memo that lost an entry's keys).
 */
function compareUnits(
  fullUnits: readonly FileUnit[],
  units: readonly FileUnit[],
  reusable: ReadonlyMap<string, FileUnit>,
  changed: ChangedKeys,
  record: DetailedGraphShadowRecord,
): void {
  const fullByFile = new Map(fullUnits.map((unit) => [unit.fileKey, unit]));
  for (const unit of units) {
    const full = fullByFile.get(unit.fileKey);
    if (!full) continue;
    if (reusable.has(unit.fileKey)) {
      const field = firstUnitDifference(full, unit);
      if (field === undefined) continue;
      record.match = false;
      record.unitMismatches += 1;
      record.firstUnitMismatch ??= {
        file: unit.file,
        field,
        keys: dependencyKeys(unit.dependencies).size,
        changedKeysRead: unit.dependencies ? changedKeysRead(unit.dependencies, changed) : [],
      };
      continue;
    }
    const fullKeys = dependencyKeys(full.dependencies);
    const keys = dependencyKeys(unit.dependencies);
    const onlyFull = [...fullKeys].filter((key) => !keys.has(key));
    const onlyIncremental = [...keys].filter((key) => !fullKeys.has(key));
    if (!onlyFull.length && !onlyIncremental.length) continue;
    record.keySetMismatches += 1;
    record.firstKeySetMismatch ??= {
      file: unit.file,
      onlyFull: onlyFull.slice(0, 20),
      onlyIncremental: onlyIncremental.slice(0, 20),
    };
  }
}

function logShadowRecord(record: DetailedGraphShadowRecord, logLevel: LogLevel | undefined): void {
  const summary =
    record.mode === "fallback"
      ? `fallback (${record.fallbackReason}${record.fallbackDetail ? `: ${record.fallbackDetail}` : ""})`
      : `${record.unitsReused}/${record.filesTotal} units reused, ${record.unitsRebuilt} rebuilt`;
  if (record.match) {
    logWithLevel(logLevel, "debug", `Detailed graph shadow compare: match, ${summary}.`);
    return;
  }
  const unit = record.firstUnitMismatch;
  logWithLevel(
    logLevel,
    "warn",
    `Warning: detailed graph shadow compare: mismatch, ${summary}. ${record.firstDifference ?? ""}` +
      (unit
        ? ` First differing unit: ${unit.file} (${unit.field}); changed keys it read: ${unit.changedKeysRead.join(", ") || "none"}.`
        : ""),
  );
}
