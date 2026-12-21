import { createHash } from "node:crypto";
import {
  encodeDetailedSymbolGraphPayload,
  UnpersistableGraphError,
} from "../indexer/build-cache/detailed-graph-snapshot.js";
import type { RecordedDependencies } from "../indexer/dependency-recorder.js";
import type { ProjectIndex } from "../indexer/types.js";
import { logWithLevel, type LogLevel } from "../logging.js";
import type { DetailedGraphChangedKeys, DetailedGraphShadowRecord } from "./detailed-graph-shadow-record.js";
import type { DetailedSymbolGraph } from "./symbol-graph-detailed.js";
import type { FileUnit } from "./symbol-graph-detailed/file-units.js";

/**
 * Shadow comparison of the incremental detailed symbol graph (plan `docs/plans/2026-11-28-incremental-detailed-graph.md`,
 * section 5a). A debug option for tests and diagnosis: a session that sets {@link DETAILED_GRAPH_SHADOW_COMPARE_FLAG}
 * records what every file unit reads in every language, builds the detailed graph incrementally from the previous
 * generation's units and their recorded keys, builds it again in full, and compares the two byte for byte and unit by
 * unit (`detailed-graph-reuse.ts` runs both builds). The session serves the incremental graph only when it matched and
 * every file's language is served incrementally; otherwise it serves the full one, and after a mismatch it builds every
 * graph in full for the rest of its life. Any doubt (a unit that read a history-sensitive answer, an unregistered
 * table, a changed base identity, a fact a reused unit lacks) makes the incremental build fall back to a full one,
 * which counts as a fallback, never as a mismatch.
 */
export const DETAILED_GRAPH_SHADOW_COMPARE_FLAG = "CODEGRAPH_DEBUG_DETAILED_GRAPH_SHADOW_COMPARE";

/** Whether sessions created now compare each incremental detailed graph with a full build. */
export function detailedGraphShadowCompareEnabled(): boolean {
  return process.env[DETAILED_GRAPH_SHADOW_COMPARE_FLAG] === "1";
}

/** One build's graph and the units it replayed. */
export type ShadowBuild = { graph: DetailedSymbolGraph; units: readonly FileUnit[] };

/**
 * Compares the incremental build with the full build: the graphs record by record and by sidecar payload, each reused
 * unit with the full build's unit of its file, and each rebuilt unit's keys with the full build's. Fills the outcome
 * into `record`; any difference clears `record.match`.
 */
export function compareShadowBuilds(
  index: ProjectIndex,
  full: ShadowBuild,
  incremental: ShadowBuild,
  reusable: ReadonlyMap<string, FileUnit>,
  changed: DetailedGraphChangedKeys,
  record: DetailedGraphShadowRecord,
): void {
  compareGraphs(index, full.graph, incremental.graph, record);
  compareUnits(full.units, incremental.units, reusable, changed, record);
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
  for (const call of graph.callerContextCalls ?? []) records.push(`context call ${JSON.stringify(call)}`);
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

/** The sidecar payload and graph metadata, by digest; the format's refusal is a value too. */
function payloadDigest(index: ProjectIndex, graph: DetailedSymbolGraph): string {
  try {
    const { body, nodeKeyOrders, callablePairs } = encodeDetailedSymbolGraphPayload({
      projectRoot: index.projectRoot ?? ".",
      projectSnapshotIdentity: "",
      graph,
    });
    const digest = createHash("sha256").update(body).update(JSON.stringify(nodeKeyOrders));
    if (callablePairs) digest.update(JSON.stringify(callablePairs));
    return digest.digest("base64");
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

/** The changed keys a unit read, each prefixed with its kind. */
function changedKeysRead(dependencies: RecordedDependencies, changed: DetailedGraphChangedKeys): string[] {
  const read: string[] = [];
  for (const key of dependencies.modules) if (changed.modules.has(key)) read.push(`module:${key}`);
  for (const key of dependencies.syntax) if (changed.syntax.has(key)) read.push(`syntax:${key}`);
  for (const key of dependencies.tables) if (changed.tables.has(key)) read.push(`table:${key.replace("\0", ":")}`);
  for (const key of dependencies.files) if (changed.files.has(key)) read.push(`fs:${key}`);
  return read;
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
  changed: DetailedGraphChangedKeys,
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
    // The graphs may agree, but the next generation would decide reuse from keys a full build does not record.
    record.match = false;
    record.keySetMismatches += 1;
    record.firstKeySetMismatch ??= {
      file: unit.file,
      onlyFull: onlyFull.slice(0, 20),
      onlyIncremental: onlyIncremental.slice(0, 20),
    };
  }
}

export function logShadowRecord(record: DetailedGraphShadowRecord, logLevel: LogLevel | undefined): void {
  const summary =
    record.mode === "fallback"
      ? `fallback (${record.fallbackReason}${record.fallbackDetail ? `: ${record.fallbackDetail}` : ""})`
      : `${record.unitsReused}/${record.filesTotal} units reused, ${record.unitsRebuilt} rebuilt`;
  const served = `served ${record.served}${record.servedReason ? ` (${record.servedReason})` : ""}`;
  if (record.match) {
    logWithLevel(logLevel, "debug", `Detailed graph shadow compare: match, ${summary}, ${served}.`);
    return;
  }
  const unit = record.firstUnitMismatch;
  const keySet = record.firstKeySetMismatch;
  logWithLevel(
    logLevel,
    "warn",
    `Warning: detailed graph shadow compare: mismatch, ${summary}, ${served}. ${record.firstDifference ?? ""}` +
      (unit
        ? ` First differing unit: ${unit.file} (${unit.field}); changed keys it read: ${unit.changedKeysRead.join(", ") || "none"}.`
        : "") +
      (keySet
        ? ` First rebuilt unit with other keys: ${keySet.file}; only full: ${keySet.onlyFull.join(", ") || "none"}; only incremental: ${keySet.onlyIncremental.join(", ") || "none"}.`
        : ""),
  );
}
