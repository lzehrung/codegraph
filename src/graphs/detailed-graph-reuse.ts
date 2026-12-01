import { createHash } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import path from "node:path";
import { performance } from "node:perf_hooks";
import {
  dependencyTableOf,
  unrecordedModules,
  type DependencyDoubt,
  type RecordedDependencies,
} from "../indexer/dependency-recorder.js";
import { DependencyValueReader } from "../indexer/dependency-values.js";
import { rethrowStaleQuerySource } from "../indexer/parsed-cache.js";
import type { ProjectIndex } from "../indexer/types.js";
import { logWithLevel, type LogLevel } from "../logging.js";
import { isNativeRequiredUnavailableError } from "../native/tree-sitter-native.js";
import { fileIdentityKey } from "../util/paths.js";
import { pushDetailedGraphReuseRecord, pushDetailedGraphShadowRecord } from "./detailed-graph-debug.js";
import { compareShadowBuilds, logShadowRecord, type ShadowBuild } from "./detailed-graph-shadow.js";
import type {
  DetailedGraphChangedKeys,
  DetailedGraphFallbackReason,
  DetailedGraphKeyCounts,
  DetailedGraphReuseRecord,
  DetailedGraphShadowRecord,
} from "./detailed-graph-shadow-record.js";
import {
  buildSymbolGraphDetailedUnits,
  DetailedGraphReuseFallback,
  fileUnitServesIncrementally,
  type DetailedSymbolGraph,
} from "./symbol-graph-detailed.js";
import type { FileUnit } from "./symbol-graph-detailed/file-units.js";

/**
 * The incremental detailed symbol graph of a session (plan `docs/plans/2026-11-28-incremental-detailed-graph.md`,
 * sections 4.3 to 4.5). A session with a cache records what each file unit of a detailed graph build reads
 * (`dependency-recorder.ts`) and keeps the units with the values of their keys. The next build reuses every unit whose
 * keys all kept their values, builds the others again, and serves the graph assembled from both: the units replay in
 * file order and the global phase runs again, so the graph equals a full build's, and its strings and objects are the
 * kept units'. The build serves a full graph instead when there is no previous state, a fact every unit assumes
 * changed (the base identity), a unit recorded a doubt, a reused unit lacks a fact, the incremental build failed, or a
 * file's language is not served incrementally yet (`fileUnitServesIncrementally`).
 */

/** Recorded key values of one generation, by key kind. `undefined` is a value that cannot be compared: always changed. */
type DependencyKeyValues = {
  modules: Map<string, string | undefined>;
  syntax: Map<string, string | undefined>;
  tables: Map<string, string | undefined>;
  files: Map<string, string | undefined>;
};

/** A project manifest's content digest and the stat signature (mtime, size, inode) it was read under. */
type ManifestDigest = { signature: string; digest: string };

/** What one session keeps between index generations: the last build's units and the values of their keys. */
export type DetailedGraphState = {
  baseIdentity: string;
  units: ReadonlyMap<string, FileUnit>;
  values: DependencyKeyValues;
  /** Each project manifest's digest by path, so that the next base identity reads only manifests whose stat changed. */
  manifestDigests: ReadonlyMap<string, ManifestDigest>;
  /**
   * A build fell back because a reused Python unit lacked its receiver resolver. The condition lasts as long as the
   * callable proof that causes it, so later builds skip the incremental attempt until the base identity changes.
   */
  pythonReceiverFallback: boolean;
};

export type DetailedGraphReuseOptions = {
  logLevel?: LogLevel | undefined;
  /** The shadow-compare debug option: also build the full graph, compare, and serve the incremental one on a match. */
  shadow?: boolean;
  /**
   * The cold oracle of the shadow compare: the full graph is built on this second recording index of the same files, so
   * the incremental build on `index` shares no per-index cache with it (plan section 5a).
   */
  fullIndex?: ProjectIndex;
};

export type DetailedGraphReuseResult = {
  graph: DetailedSymbolGraph;
  /** The state the next generation starts from. */
  state: DetailedGraphState;
  record: DetailedGraphReuseRecord;
  /** The shadow comparison, when the option ran one. */
  shadow?: DetailedGraphShadowRecord;
};

/** How a build starts: in full, for a reason, or from the previous generation's units whose keys kept their values. */
type ReusePlan =
  | { kind: "full"; reason: DetailedGraphFallbackReason }
  | {
      kind: "reuse";
      modules: number;
      changed: DetailedGraphChangedKeys;
      /** The current value of every key the previous generation recorded. */
      current: DependencyKeyValues;
      reusable: ReadonlyMap<string, FileUnit>;
      /** A module's language is not served incrementally yet, so the full graph is served. */
      disabledLanguage: boolean;
    };

type IncrementalAttempt =
  | (ShadowBuild & { kind: "built"; reused: number })
  | { kind: "fallback"; reason: DetailedGraphFallbackReason; detail?: string };

/** The graph a build serves, and the units the session keeps, which `unitsIndex` built. */
type BuildOutcome = {
  graph: DetailedSymbolGraph;
  units: readonly FileUnit[];
  unitsIndex: ProjectIndex;
  shadow?: DetailedGraphShadowRecord;
};

/**
 * Builds the detailed graph of a recording index, reusing the units of `previous` whose recorded keys all kept their
 * values, and returns it with the state the next generation starts from. The incremental graph is served when every
 * other unit was rebuilt and every module's language is served incrementally; otherwise the full one. With the shadow
 * option the full graph is also built (on `options.fullIndex` when given) and compared with the incremental one.
 */
export async function buildDetailedGraphWithReuse(
  index: ProjectIndex,
  previous: DetailedGraphState | undefined,
  options: DetailedGraphReuseOptions = {},
): Promise<DetailedGraphReuseResult> {
  const keysStart = performance.now();
  const manifestDigests = new Map<string, ManifestDigest>();
  const baseIdentity = detailedGraphBaseIdentity(index, previous?.manifestDigests, manifestDigests);
  const reader = new DependencyValueReader(index);
  const plan = planReuse(index, reader, previous, baseIdentity, !!options.shadow);
  const record = newReuseRecord(plan);
  record.ms.keys = elapsedMs(keysStart);
  const buildStart = performance.now();
  const outcome = options.shadow
    ? await buildWithShadow(index, plan, record, options)
    : await buildServed(index, plan, record);
  record.ms.build = elapsedMs(buildStart);
  const captureStart = performance.now();
  const sameIndex = outcome.unitsIndex === index;
  const state = captureState(
    sameIndex ? reader : new DependencyValueReader(outcome.unitsIndex),
    baseIdentity,
    outcome.units,
    sameIndex && plan.kind === "reuse" ? plan.current : undefined,
    manifestDigests,
  );
  record.ms.capture = elapsedMs(captureStart);
  pushDetailedGraphReuseRecord(record);
  logReuseRecord(record, options.logLevel);
  if (record.fallbackReason === "python-receiver-unresolved") state.pythonReceiverFallback = true;
  return { graph: outcome.graph, state, record, ...(outcome.shadow ? { shadow: outcome.shadow } : {}) };
}

/** Whether a session should record what the detailed graph units of `index` read: every module's language is served. */
export function indexServesIncrementalDetailedGraph(index: ProjectIndex): boolean {
  for (const indexed of unrecordedModules(index)) {
    if (!fileUnitServesIncrementally(index, indexed.file)) return false;
  }
  return true;
}

/**
 * What every unit's keys assume and none records: the project root, the C# project usings, and the project manifests
 * the index found (their paths, names, and contents) with `codegraph.config.json`. A change of any of these rebuilds
 * every unit (plan 4.4). The language extension map is not hashed: a session reads it from `codegraph.config.json`,
 * and each file's syntax identity, which its readers record, names the language it selects. A manifest is read again
 * only when its stat signature differs from the one `known` holds; `kept` receives the digest of every manifest read or
 * reused.
 */
export function detailedGraphBaseIdentity(
  index: ProjectIndex,
  known?: ReadonlyMap<string, ManifestDigest>,
  kept: Map<string, ManifestDigest> = new Map(),
): string {
  const hash = createHash("sha256");
  hash.update(index.projectRoot ?? "").update("\0");
  hash.update(JSON.stringify(index.csharpProjectUsings ?? null)).update("\0");
  if (index.projectRoot) {
    hash.update(manifestDigest(path.join(index.projectRoot, "codegraph.config.json"), known, kept)).update("\n");
  }
  for (const file of index.projectFiles ?? []) {
    hash.update(JSON.stringify(file)).update("\0");
    if (file.kind === "file") {
      const absolute = index.projectRoot ? path.resolve(index.projectRoot, file.path) : file.path;
      hash.update(manifestDigest(absolute, known, kept));
    }
    hash.update("\n");
  }
  return hash.digest("base64");
}

const ABSENT_MANIFEST = "\0absent";

function manifestDigest(
  file: string,
  known: ReadonlyMap<string, ManifestDigest> | undefined,
  kept: Map<string, ManifestDigest>,
): string {
  let signature: string;
  try {
    const stat = statSync(file, { bigint: true });
    if (!stat.isFile()) return "\0not-a-file";
    signature = `${stat.mtimeNs}:${stat.size}:${stat.ino}`;
  } catch {
    return ABSENT_MANIFEST;
  }
  const cached = known?.get(file);
  if (cached?.signature === signature) {
    kept.set(file, cached);
    return cached.digest;
  }
  let digest: string;
  try {
    digest = createHash("sha256").update(readFileSync(file)).digest("base64");
  } catch {
    return ABSENT_MANIFEST;
  }
  kept.set(file, { signature, digest });
  return digest;
}

function emptyKeyValues(): DependencyKeyValues {
  return { modules: new Map(), syntax: new Map(), tables: new Map(), files: new Map() };
}

function planReuse(
  index: ProjectIndex,
  reader: DependencyValueReader,
  previous: DetailedGraphState | undefined,
  baseIdentity: string,
  shadow: boolean,
): ReusePlan {
  if (!previous) return { kind: "full", reason: "no-previous-state" };
  if (previous.baseIdentity !== baseIdentity) return { kind: "full", reason: "base-identity-changed" };
  const previousDoubt = firstDoubt(previous.units.values());
  if (previousDoubt) return { kind: "full", reason: `doubt:${previousDoubt}` };
  // The attempt would replay every unit only to fall back again in the global phase.
  if (previous.pythonReceiverFallback) return { kind: "full", reason: "python-receiver-unresolved" };
  const disabledLanguage = !indexServesIncrementalDetailedGraph(index);
  // Only the shadow compare builds an incremental graph that will not be served.
  if (disabledLanguage && !shadow) return { kind: "full", reason: "disabled-language" };
  const { changed, current } = evaluateKeys(reader, previous);
  const reusable = new Map<string, FileUnit>();
  let modules = 0;
  for (const indexed of unrecordedModules(index)) {
    modules += 1;
    const unit = previous.units.get(fileIdentityKey(indexed.file));
    // A unit whose passes failed or found no syntax tree may have met a transient error (a locked file): never reused.
    if (!unit?.dependencies || unit.failure || unit.skippedSyntaxTree) continue;
    if (!readsChangedKey(unit.dependencies, changed)) reusable.set(unit.fileKey, unit);
  }
  return { kind: "reuse", modules, changed, current, reusable, disabledLanguage };
}

/** Every key of `previous` whose value in `reader`'s index differs from the recorded one, and every current value. */
function evaluateKeys(
  reader: DependencyValueReader,
  previous: DetailedGraphState,
): { changed: DetailedGraphChangedKeys; current: DependencyKeyValues } {
  const changed: DetailedGraphChangedKeys = {
    modules: new Set(),
    syntax: new Set(),
    tables: new Set(),
    files: new Set(),
  };
  const current = emptyKeyValues();
  evaluateKeyKind(previous.values.modules, current.modules, changed.modules, (key) => reader.module(key));
  evaluateKeyKind(previous.values.syntax, current.syntax, changed.syntax, (key) => reader.syntax(key));
  evaluateKeyKind(previous.values.tables, current.tables, changed.tables, (key) => reader.table(key));
  evaluateKeyKind(previous.values.files, current.files, changed.files, (key) => reader.file(key));
  return { changed, current };
}

function evaluateKeyKind(
  recorded: ReadonlyMap<string, string | undefined>,
  current: Map<string, string | undefined>,
  changed: Set<string>,
  read: (key: string) => string | undefined,
): void {
  for (const [key, before] of recorded) {
    const after = read(key);
    current.set(key, after);
    if (before === undefined || after === undefined || before !== after) changed.add(key);
  }
}

function readsChangedKey(dependencies: RecordedDependencies, changed: DetailedGraphChangedKeys): boolean {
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

/**
 * The state after a build: its units by file and the value of each key they recorded. A value the planning already
 * read against the same index (every key of a reused unit, many of a rebuilt one) is taken from `current`.
 */
function captureState(
  reader: DependencyValueReader,
  baseIdentity: string,
  units: readonly FileUnit[],
  current: DependencyKeyValues | undefined,
  manifestDigests: ReadonlyMap<string, ManifestDigest>,
): DetailedGraphState {
  const values = emptyKeyValues();
  const byFile = new Map<string, FileUnit>();
  for (const unit of units) {
    byFile.set(unit.fileKey, unit);
    const dependencies = unit.dependencies;
    if (!dependencies) continue;
    captureKeyKind(values.modules, dependencies.modules, current?.modules, (key) => reader.module(key));
    captureKeyKind(values.syntax, dependencies.syntax, current?.syntax, (key) => reader.syntax(key));
    captureKeyKind(values.tables, dependencies.tables, current?.tables, (key) => reader.table(key));
    captureKeyKind(values.files, dependencies.files, current?.files, (key) => reader.file(key));
  }
  return { baseIdentity, units: byFile, values, manifestDigests, pythonReceiverFallback: false };
}

function captureKeyKind(
  values: Map<string, string | undefined>,
  keys: readonly string[],
  current: ReadonlyMap<string, string | undefined> | undefined,
  read: (key: string) => string | undefined,
): void {
  for (const key of keys) {
    if (values.has(key)) continue;
    values.set(key, current?.has(key) ? current.get(key) : read(key));
  }
}

async function buildFully(index: ProjectIndex): Promise<ShadowBuild> {
  const units: FileUnit[] = [];
  const graph = await buildSymbolGraphDetailedUnits(index, { replayed: units });
  return { graph, units };
}

/**
 * The incremental build, or why it gave way: a rebuilt unit that recorded a doubt (its answer may depend on what the
 * full build would have cached first), a fact a reused unit lacks, or an exception. A file that changed since the
 * index was built fails the full build the same way, so that error propagates.
 */
async function buildIncrementally(
  index: ProjectIndex,
  reusable: ReadonlyMap<string, FileUnit>,
): Promise<IncrementalAttempt> {
  const units: FileUnit[] = [];
  let graph: DetailedSymbolGraph;
  try {
    graph = await buildSymbolGraphDetailedUnits(index, {
      replayed: units,
      reuse: (indexed) => reusable.get(fileIdentityKey(indexed.file)),
    });
  } catch (error) {
    rethrowStaleQuerySource(error);
    if (isNativeRequiredUnavailableError(error)) throw error;
    if (error instanceof DetailedGraphReuseFallback) return { kind: "fallback", reason: error.reason };
    const detail = error instanceof Error ? error.message : String(error);
    return { kind: "fallback", reason: "incremental-error", detail };
  }
  let reused = 0;
  const rebuilt: FileUnit[] = [];
  for (const unit of units) {
    if (reusable.get(unit.fileKey) === unit) reused += 1;
    else rebuilt.push(unit);
  }
  const doubt = firstDoubt(rebuilt);
  if (doubt) return { kind: "fallback", reason: `doubt:${doubt}` };
  return { kind: "built", graph, units, reused };
}

async function buildServed(
  index: ProjectIndex,
  plan: ReusePlan,
  record: DetailedGraphReuseRecord,
): Promise<BuildOutcome> {
  if (plan.kind === "reuse" && !plan.disabledLanguage) {
    const attempt = await buildIncrementally(index, plan.reusable);
    if (attempt.kind === "built") {
      markServedIncremental(record, attempt);
      return { graph: attempt.graph, units: attempt.units, unitsIndex: index };
    }
    markServedFull(record, attempt.reason, attempt.detail);
  } else {
    markServedFull(record, plan.kind === "full" ? plan.reason : "disabled-language");
  }
  const full = await buildFully(index);
  countFullBuild(record, full);
  return { graph: full.graph, units: full.units, unitsIndex: index };
}

/**
 * The shadow compare: the incremental build first, as a session without the option runs it, then the full build on the
 * same index (warm) or on `options.fullIndex` (cold), compared graph by graph and unit by unit. The incremental graph
 * is served after a match when every module's language is served; the units of the incremental build are kept after
 * any match, so that a disabled language still chains reused units across generations.
 */
async function buildWithShadow(
  index: ProjectIndex,
  plan: ReusePlan,
  record: DetailedGraphReuseRecord,
  options: DetailedGraphReuseOptions,
): Promise<BuildOutcome> {
  if (plan.kind === "full") {
    markServedFull(record, plan.reason);
    const full = await buildFully(index);
    countFullBuild(record, full);
    // Without a previous state there is nothing to compare.
    if (plan.reason === "no-previous-state") return { graph: full.graph, units: full.units, unitsIndex: index };
    const shadow = newShadowRecord(record, "fallback");
    shadow.fallbackReason = plan.reason;
    shadow.servedReason = plan.reason;
    reportShadow(shadow, options.logLevel);
    return { graph: full.graph, units: full.units, unitsIndex: index, shadow };
  }
  const shadow = newShadowRecord(record, "incremental");
  const incrementalStart = performance.now();
  const attempt = await buildIncrementally(index, plan.reusable);
  shadow.ms.incremental = elapsedMs(incrementalStart);
  if (attempt.kind === "fallback") {
    markServedFull(record, attempt.reason, attempt.detail);
    const full = await buildFully(index);
    countFullBuild(record, full);
    shadow.mode = "fallback";
    shadow.fallbackReason = attempt.reason;
    if (attempt.detail) shadow.fallbackDetail = attempt.detail;
    shadow.servedReason = attempt.reason;
    copyCounts(record, shadow);
    reportShadow(shadow, options.logLevel);
    return { graph: full.graph, units: full.units, unitsIndex: index, shadow };
  }
  const fullIndex = options.fullIndex ?? index;
  const full = await buildFully(fullIndex);
  const compareStart = performance.now();
  shadow.filesTotal = attempt.units.length;
  shadow.unitsReused = attempt.reused;
  shadow.unitsRebuilt = attempt.units.length - attempt.reused;
  try {
    compareShadowBuilds(index, full, attempt, plan.reusable, plan.changed, shadow);
  } catch (error) {
    // A compare that throws compares nothing: the full graph is served, as after a fallback.
    const detail = `shadow compare failed: ${error instanceof Error ? error.message : String(error)}`;
    markServedFull(record, "incremental-error", detail);
    countFullBuild(record, full);
    const failed = newShadowRecord(record, "fallback");
    failed.fallbackReason = "incremental-error";
    failed.fallbackDetail = detail;
    failed.servedReason = "incremental-error";
    failed.ms.incremental = shadow.ms.incremental;
    reportShadow(failed, options.logLevel);
    return { graph: full.graph, units: full.units, unitsIndex: fullIndex, shadow: failed };
  }
  shadow.ms.compare = elapsedMs(compareStart);
  let servedReason: DetailedGraphFallbackReason | undefined;
  if (!shadow.match) servedReason = "shadow-mismatch";
  else if (plan.disabledLanguage) servedReason = "disabled-language";
  if (!servedReason) {
    markServedIncremental(record, attempt);
    shadow.served = "incremental";
    reportShadow(shadow, options.logLevel);
    return { graph: attempt.graph, units: attempt.units, unitsIndex: index, shadow };
  }
  markServedFull(record, servedReason);
  countFullBuild(record, full);
  shadow.servedReason = servedReason;
  reportShadow(shadow, options.logLevel);
  if (shadow.match) return { graph: full.graph, units: attempt.units, unitsIndex: index, shadow };
  return { graph: full.graph, units: full.units, unitsIndex: fullIndex, shadow };
}

function newReuseRecord(plan: ReusePlan): DetailedGraphReuseRecord {
  const record: DetailedGraphReuseRecord = {
    kind: "incremental-build",
    served: "full",
    filesTotal: 0,
    unitsReused: 0,
    unitsRebuilt: 0,
    thresholdExceeded: false,
    keysChanged: { module: 0, syntax: 0, name: 0, global: 0, fileEdge: 0, fs: 0 },
    changedKeysSample: [],
    ms: { keys: 0, build: 0, capture: 0 },
  };
  if (plan.kind === "reuse") {
    const invalidated = plan.modules - plan.reusable.size;
    record.thresholdExceeded = invalidated > Math.max(64, plan.modules * 0.3);
    record.keysChanged = countChangedKeys(plan.changed);
    record.changedKeysSample = sampleChangedKeys(plan.changed);
  }
  return record;
}

function markServedIncremental(record: DetailedGraphReuseRecord, attempt: ShadowBuild & { reused: number }): void {
  record.served = "incremental";
  record.filesTotal = attempt.units.length;
  record.unitsReused = attempt.reused;
  record.unitsRebuilt = attempt.units.length - attempt.reused;
}

function markServedFull(record: DetailedGraphReuseRecord, reason: DetailedGraphFallbackReason, detail?: string): void {
  record.served = "full";
  record.fallbackReason = reason;
  if (detail) record.fallbackDetail = detail;
}

function countFullBuild(record: DetailedGraphReuseRecord, full: ShadowBuild): void {
  record.filesTotal = full.units.length;
  record.unitsReused = 0;
  record.unitsRebuilt = full.units.length;
}

function newShadowRecord(
  record: DetailedGraphReuseRecord,
  mode: DetailedGraphShadowRecord["mode"],
): DetailedGraphShadowRecord {
  return {
    kind: "shadow-compare",
    mode,
    served: "full",
    filesTotal: record.filesTotal,
    unitsReused: 0,
    unitsRebuilt: record.unitsRebuilt,
    thresholdExceeded: record.thresholdExceeded,
    keysChanged: record.keysChanged,
    changedKeysSample: record.changedKeysSample,
    match: true,
    unitMismatches: 0,
    keySetMismatches: 0,
    ms: { keys: record.ms.keys, incremental: 0, compare: 0 },
  };
}

function copyCounts(record: DetailedGraphReuseRecord, shadow: DetailedGraphShadowRecord): void {
  shadow.filesTotal = record.filesTotal;
  shadow.unitsReused = record.unitsReused;
  shadow.unitsRebuilt = record.unitsRebuilt;
}

function reportShadow(shadow: DetailedGraphShadowRecord, logLevel: LogLevel | undefined): void {
  pushDetailedGraphShadowRecord(shadow);
  logShadowRecord(shadow, logLevel);
}

function countChangedKeys(changed: DetailedGraphChangedKeys): DetailedGraphKeyCounts {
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

function sampleChangedKeys(changed: DetailedGraphChangedKeys): string[] {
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

function logReuseRecord(record: DetailedGraphReuseRecord, logLevel: LogLevel | undefined): void {
  const detail = record.fallbackDetail ? `: ${record.fallbackDetail}` : "";
  const outcome =
    record.served === "incremental"
      ? `incremental, ${record.unitsReused}/${record.filesTotal} file units reused, ${record.unitsRebuilt} rebuilt`
      : `full (${record.fallbackReason ?? "unknown"}${detail})`;
  logWithLevel(
    logLevel,
    "debug",
    `Detailed symbol graph: ${outcome}; keys ${record.ms.keys} ms, build ${record.ms.build} ms, ` +
      `state ${record.ms.capture} ms.`,
  );
}

function elapsedMs(start: number): number {
  return Math.round(performance.now() - start);
}
