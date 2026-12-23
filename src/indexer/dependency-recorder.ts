import { AsyncLocalStorage } from "node:async_hooks";
import { supportForFileWithoutHeaderSample } from "../languages.js";
import type { ModuleIndex, ProjectIndex } from "./types.js";

/**
 * Dependency recording for the incremental detailed symbol graph (plan `docs/plans/2026-11-28-incremental-detailed-graph.md`,
 * section 4.2).
 *
 * A {@link DependencyRecorder} collects the keys of what one computation read: one file unit of a detailed graph build,
 * or one memo entry that units share. A key names a value, never an object: the identity of a file's module or syntax
 * (`fileGenerationIdentity`), one entry of a registered table, or a file on disk. A later index generation may
 * reuse what the computation produced only while every key it recorded still has the value it had.
 *
 * Recording runs only for an index whose owner called {@link enableDependencyRecording}. Every chokepoint first reads
 * {@link dependencyRecording}`.enabled`, so a process that never enables recording pays one branch per read and calls
 * nothing; {@link dependencyRecording}`.calls` counts the calls when it does.
 *
 * - `index.byFile` reads record `module` keys, misses included, through {@link RecordingModuleMap}. Iterating it records
 *   the `module-scan` table, which changes with any module.
 * - Parsed-cache entry points record `syntax` keys; scope lookups record `module` keys, since a scope binds its module's
 *   imports.
 * - A registered table records one key per lookup (`name` tables, negative lookups included) or one key for the whole
 *   table (`global` tables). Its builder runs with recording suspended.
 * - A memo shared by units keeps the recorder that computed each entry and links it into the reader on every hit, so a
 *   hit carries the entry's keys. Synchronous memos use {@link beginSyncMemo}; asynchronous ones {@link recordAsyncMemo}.
 * - A read whose answer can depend on what earlier queries cached (a cut `export *` walk, a C# owner chain another query
 *   built) records a doubt, and a doubtful computation is never reused.
 */

/** A table key's category in reports: `name` keys one entry, `global` keys a whole table or language. */
export type DependencyTableCategory = "name" | "global" | "file-edge";

/** Why a recorded computation must not be reused, whatever its keys say. */
export type DependencyDoubt =
  | "export-cycle-cut"
  | "csharp-owner-chain-history"
  | "unrecorded-memo-entry"
  | "unregistered-table"
  | "unkeyed-read"
  | "failed-read";

export type DependencyTable = {
  /** Unique id, the prefix of every key of the table. */
  id: string;
  category: DependencyTableCategory;
  /**
   * The value of the table's entry for `arg` in `index`, or `undefined` when it cannot be computed (always treated as
   * changed). Runs with recording suspended. Absent for the all-modules and family tables, whose values
   * `DependencyValueReader` (`dependency-values.ts`) derives from the family digests.
   */
  value?: (index: ProjectIndex, arg: string) => string | undefined;
};

/** The flattened keys of one recorded computation. */
export type RecordedDependencies = {
  modules: readonly string[];
  syntax: readonly string[];
  /** `tableId + "\0" + arg`. */
  tables: readonly string[];
  files: readonly string[];
  doubts: readonly DependencyDoubt[];
};

/** Process-wide switch and call counter read at every chokepoint. */
export const dependencyRecording = { enabled: false, calls: 0 };

/** The value a key has while its file or entry is missing; a missing file's key changes when the file appears. */
export const ABSENT_DEPENDENCY_VALUE = "\0absent";

/** Separates a table id from its argument in a recorded table key. */
export const TABLE_SEPARATOR = "\0";

/** Separates a file metadata dependency from a file-kind or directory listing probe. */
export const FILE_SIGNATURE_PREFIX = "\0stat:";

let nextRecorderId = 1;
let flattenPass = 0;

export class DependencyRecorder {
  readonly id = nextRecorderId++;
  modules: Set<string> | undefined;
  syntax: Set<string> | undefined;
  tables: Set<string> | undefined;
  files: Set<string> | undefined;
  doubts: Set<DependencyDoubt> | undefined;
  children: DependencyRecorder[] | undefined;
  /** The recorder this one was last linked into, so a repeated hit does not grow `children`. */
  linkedInto = 0;
  /** The flatten pass that last visited this recorder. */
  visited = 0;
  /** Entries of history-sensitive caches that this unit asked for itself, by cache. */
  requests: Map<string, Set<string>> | undefined;

  /** The file unit this recorder runs under: itself for a unit's recorder, `undefined` outside any unit. */
  readonly unit: DependencyRecorder | undefined;

  constructor(
    readonly index: ProjectIndex,
    unit: DependencyRecorder | "self" | undefined,
  ) {
    this.unit = unit === "self" ? this : unit;
  }

  link(child: DependencyRecorder): void {
    if (child === this || child.linkedInto === this.id) return;
    child.linkedInto = this.id;
    (this.children ??= []).push(child);
  }

  doubt(reason: DependencyDoubt): void {
    (this.doubts ??= new Set()).add(reason);
  }
}

/**
 * The asynchronous context holds a slot, not the recorder: the slot is cleared when its computation ends, so an async
 * resource that outlives it (a file handle's close request, say) keeps neither the recorder nor its index alive.
 */
type AsyncRecorderSlot = { recorder: DependencyRecorder | undefined };
const recorderStorage = new AsyncLocalStorage<AsyncRecorderSlot | undefined>();
const recordingIndexes = new WeakSet<ProjectIndex>();
const tables = new Map<string, DependencyTable>();

/**
 * The recorder of the synchronous memo frame that is running: `undefined` defers to the asynchronous context, `null`
 * suspends recording. A synchronous frame cannot interleave with other work, so one slot serves every frame.
 */
export type SyncRecorderSlot = DependencyRecorder | null | undefined;

/** One open synchronous memo frame: its recorder and the slot it replaced. */
export type SyncMemoFrame = { recorder: DependencyRecorder; outer: SyncRecorderSlot };

let syncRecorder: SyncRecorderSlot;
/**
 * Asynchronous frames (units, asynchronous memo entries) whose slot still holds a recorder. A slot is cleared when its
 * frame ends, so while none is open no asynchronous context holds a recorder and a read skips the context lookup.
 */
let openAsyncFrames = 0;

function currentRecorder(): DependencyRecorder | undefined {
  if (syncRecorder === undefined) return openAsyncFrames ? recorderStorage.getStore()?.recorder : undefined;
  return syncRecorder ?? undefined;
}

/** The recorder collecting reads of `index` right now, if any. */
export function activeDependencyRecorder(index: ProjectIndex): DependencyRecorder | undefined {
  const recorder = currentRecorder();
  return recorder?.index === index ? recorder : undefined;
}

/** Whether lookups against `index` record what they read. */
export function isRecordingIndex(index: ProjectIndex): boolean {
  return dependencyRecording.enabled && recordingIndexes.has(index);
}

/**
 * The module table of a recording index: a lookup records the file's `module` key, a miss included, and iterating
 * records the `module-scan` table. `size` records nothing: caches read it only to notice a replaced table.
 */
export class RecordingModuleMap extends Map<string, ModuleIndex> {
  override get(key: string): ModuleIndex | undefined {
    if (dependencyRecording.enabled) recordModuleTableRead(this, key);
    return super.get(key);
  }

  override has(key: string): boolean {
    if (dependencyRecording.enabled) recordModuleTableRead(this, key);
    return super.has(key);
  }

  override values(): MapIterator<ModuleIndex> {
    if (dependencyRecording.enabled) recordModuleTableScan(this);
    return super.values();
  }

  override keys(): MapIterator<string> {
    if (dependencyRecording.enabled) recordModuleTableScan(this);
    return super.keys();
  }

  override entries(): MapIterator<[string, ModuleIndex]> {
    if (dependencyRecording.enabled) recordModuleTableScan(this);
    return super.entries();
  }

  override forEach(
    callback: (value: ModuleIndex, key: string, map: Map<string, ModuleIndex>) => void,
    thisArg?: unknown,
  ): void {
    if (dependencyRecording.enabled) recordModuleTableScan(this);
    super.forEach(callback, thisArg);
  }

  override [Symbol.iterator](): MapIterator<[string, ModuleIndex]> {
    if (dependencyRecording.enabled) recordModuleTableScan(this);
    return super.entries();
  }
}

/** The key a `byFile` scan records: every module of the index. */
export const MODULE_SCAN_TABLE = "module-scan";

function recordModuleTableRead(table: Map<string, ModuleIndex>, key: string): void {
  dependencyRecording.calls += 1;
  const recorder = currentRecorder();
  if (recorder?.index.byFile === table) (recorder.modules ??= new Set()).add(key);
}

function recordModuleTableScan(table: Map<string, ModuleIndex>): void {
  dependencyRecording.calls += 1;
  const recorder = currentRecorder();
  if (recorder?.index.byFile === table) (recorder.tables ??= new Set()).add(MODULE_SCAN_TABLE);
}

/** The module of `fileKey` without recording the read, for a chokepoint that records a finer key itself. */
export function peekIndexedModule(index: ProjectIndex, fileKey: string): ModuleIndex | undefined {
  return Map.prototype.get.call(index.byFile, fileKey) as ModuleIndex | undefined;
}

/** Every module of `index` without recording the scan, for a table builder whose lookups record their own keys. */
export function unrecordedModules(index: ProjectIndex): MapIterator<ModuleIndex> {
  return Map.prototype.values.call(index.byFile) as MapIterator<ModuleIndex>;
}

/**
 * Turns recording on for every later lookup against `index`. Call it before anything queries the index, so that no memo
 * entry predates recording; an entry without a recorder is a doubt when a unit reads it.
 */
export function enableDependencyRecording(index: ProjectIndex): void {
  if (recordingIndexes.has(index)) return;
  recordingIndexes.add(index);
  dependencyRecording.enabled = true;
  Object.setPrototypeOf(index.byFile, RecordingModuleMap.prototype);
  if (index.modules !== index.byFile) Object.setPrototypeOf(index.modules, RecordingModuleMap.prototype);
}

/** Records that the current computation read the module facts of `fileKey`. */
export function recordModuleRead(index: ProjectIndex, fileKey: string): void {
  dependencyRecording.calls += 1;
  const recorder = activeDependencyRecorder(index);
  if (recorder) (recorder.modules ??= new Set()).add(fileKey);
}

/** Records that the current computation read the syntax (source, tree, or a view of it) of `fileKey`. */
export function recordSyntaxRead(index: ProjectIndex, fileKey: string): void {
  dependencyRecording.calls += 1;
  const recorder = activeDependencyRecorder(index);
  if (recorder) (recorder.syntax ??= new Set()).add(fileKey);
}

/** Records a lookup of `arg` in the registered table `tableId`; `arg` is empty for a whole-table key. */
export function recordTableRead(index: ProjectIndex, tableId: string, arg = ""): void {
  dependencyRecording.calls += 1;
  const recorder = activeDependencyRecorder(index);
  if (!recorder) return;
  if (!tables.has(tableId)) {
    recorder.doubt("unregistered-table");
    return;
  }
  (recorder.tables ??= new Set()).add(arg ? `${tableId}${TABLE_SEPARATOR}${arg}` : tableId);
}

/**
 * Records that the current computation probed `path` on disk (its kind, or a directory's entries). Disk probes take
 * no index, so this records into whichever recorder is collecting.
 */
export function recordFileSystemProbe(path: string): void {
  dependencyRecording.calls += 1;
  const recorder = currentRecorder();
  if (recorder) (recorder.files ??= new Set()).add(path);
}

/** Records that source or configuration content, not just its existence, informed a disk lookup. */
export function recordFileSystemSignature(path: string): void {
  if (dependencyRecording.enabled) recordFileSystemProbe(FILE_SIGNATURE_PREFIX + path);
}

/** The registered table whose key `family` changes with any module of that language family (plan 3, option (c)). */
export const LANGUAGE_FAMILY_TABLE = "family";

/**
 * Records a read of a language subsystem whose tables are not keyed by entry yet: the key changes whenever any module
 * of `family` changes (`*` for every module), so a reader is rebuilt after any edit in that language.
 */
export function recordLanguageFamilyRead(index: ProjectIndex, family: string): void {
  recordTableRead(index, LANGUAGE_FAMILY_TABLE, family);
}

/** Marks the current computation as one that must not be reused. */
export function recordDependencyDoubt(index: ProjectIndex, reason: DependencyDoubt): void {
  dependencyRecording.calls += 1;
  activeDependencyRecorder(index)?.doubt(reason);
}

/** Notes that the current unit asked for entry `key` of the history-sensitive cache `cache` itself. */
export function noteUnitCacheRequest(index: ProjectIndex, cache: string, key: string): void {
  dependencyRecording.calls += 1;
  const unit = activeDependencyRecorder(index)?.unit;
  if (!unit) return;
  unit.requests ??= new Map();
  let keys = unit.requests.get(cache);
  if (!keys) {
    keys = new Set();
    unit.requests.set(cache, keys);
  }
  keys.add(key);
}

/**
 * A peek at a history-sensitive cache found entry `key` built. Unless the current unit asked for it itself, the answer
 * depends on which queries ran before, which makes the computation doubtful (hazard 8).
 */
export function recordHistorySensitivePeek(
  index: ProjectIndex,
  cache: string,
  key: string,
  doubt: DependencyDoubt,
): void {
  dependencyRecording.calls += 1;
  const recorder = activeDependencyRecorder(index);
  if (recorder && !recorder.unit?.requests?.get(cache)?.has(key)) recorder.doubt(doubt);
}

/**
 * Starts a synchronous memo frame: until {@link endSyncMemo}, reads record into the returned recorder. The caller stores
 * it with the entry and must end every frame it begins, innermost first.
 */
export function beginSyncMemo(index: ProjectIndex): SyncMemoFrame {
  dependencyRecording.calls += 1;
  const outer = syncRecorder;
  const parent = currentRecorder();
  const recorder = new DependencyRecorder(index, parent?.index === index ? parent.unit : undefined);
  syncRecorder = recorder;
  return { recorder, outer };
}

/** Ends a frame {@link beginSyncMemo} started and links its recorder into the enclosing one. */
export function endSyncMemo(frame: SyncMemoFrame): void {
  syncRecorder = frame.outer;
  linkMemoDependencies(frame.recorder.index, frame.recorder);
}

/** Restores the synchronous slot after an exception left frames open; `outer` is the slot when the walk began. */
export function restoreSyncMemo(outer: SyncRecorderSlot): void {
  syncRecorder = outer;
}

/** The synchronous slot, for a walk that may need {@link restoreSyncMemo}. */
export function syncMemoSlot(): SyncRecorderSlot {
  return syncRecorder;
}

/**
 * Runs the asynchronous `compute` under a new memo recorder, linked into the current recorder at once: a reader that
 * waits for the entry has its keys once the entry settles.
 */
export function recordAsyncMemo<T>(
  index: ProjectIndex,
  compute: () => Promise<T>,
): { value: Promise<T>; recorder: DependencyRecorder } {
  dependencyRecording.calls += 1;
  const parent = currentRecorder();
  const recorder = new DependencyRecorder(index, parent?.index === index ? parent.unit : undefined);
  if (parent?.index === index) parent.link(recorder);
  const outer = syncRecorder;
  syncRecorder = undefined;
  try {
    const slot: AsyncRecorderSlot = { recorder };
    openAsyncFrames += 1;
    let value: Promise<T>;
    try {
      value = recorderStorage.run(slot, compute);
    } catch (error) {
      slot.recorder = undefined;
      openAsyncFrames -= 1;
      throw error;
    }
    const release = (): void => {
      slot.recorder = undefined;
      openAsyncFrames -= 1;
    };
    void value.then(release, release);
    return { value, recorder };
  } finally {
    syncRecorder = outer;
  }
}

/** Links a memo entry's recorder into the current one; an entry with none is a doubt. */
export function linkMemoDependencies(index: ProjectIndex, recorder: DependencyRecorder | undefined): void {
  dependencyRecording.calls += 1;
  const current = activeDependencyRecorder(index);
  if (!current) return;
  if (recorder) current.link(recorder);
  else current.doubt("unrecorded-memo-entry");
}

/** Runs the synchronous `build` with recording suspended: a table builder whose lookups record their own keys. */
export function withoutDependencyRecording<T>(build: () => T): T {
  const outer = syncRecorder;
  syncRecorder = null;
  try {
    return build();
  } finally {
    syncRecorder = outer;
  }
}

/**
 * The recorder of each recorded memo entry, by memo object and entry key. A per-index table that one builder fills
 * whole is a memo with one entry, under {@link WHOLE_TABLE}.
 */
const memoRecorders = new WeakMap<object, Map<unknown, DependencyRecorder>>();

/** The entry key of a per-index table that one builder fills whole. */
export const WHOLE_TABLE = "";

function storeMemoRecorder(memo: object, key: unknown, recorder: DependencyRecorder): void {
  let entries = memoRecorders.get(memo);
  if (!entries) {
    entries = new Map();
    memoRecorders.set(memo, entries);
  }
  entries.set(key, recorder);
}

/** Keeps `recorder` as the one that computed `memo`'s entry `key`, for a memo that runs its own frames. */
export function keepMemoRecorder(memo: object, key: unknown, recorder: DependencyRecorder): void {
  storeMemoRecorder(memo, key, recorder);
}

/** Forgets the recorders of `memo`'s entries, when the memo itself is emptied. */
export function forgetMemoRecorders(memo: object): void {
  memoRecorders.get(memo)?.clear();
}

/**
 * A hit on `memo`'s entry `key`: links the recorder that computed it into the current recorder. An entry that no
 * recorder computed (it predates recording, or another index filled a shared memo) is a doubt.
 */
export function linkMemoEntry(index: ProjectIndex, memo: object, key: unknown): void {
  dependencyRecording.calls += 1;
  const current = activeDependencyRecorder(index);
  if (!current) return;
  const recorder = memoRecorders.get(memo)?.get(key);
  if (recorder) current.link(recorder);
  else current.doubt("unrecorded-memo-entry");
}

/** Computes `memo`'s entry `key` synchronously under its own recorder, linked into the current one. */
export function computeMemoEntry<T>(index: ProjectIndex, memo: object, key: unknown, compute: () => T): T {
  if (!isRecordingIndex(index)) return compute();
  const frame = beginSyncMemo(index);
  try {
    return compute();
  } finally {
    endSyncMemo(frame);
    storeMemoRecorder(memo, key, frame.recorder);
  }
}

/** {@link computeMemoEntry} for an asynchronous entry: the recorder is complete once the entry settles. */
export function computeMemoEntryAsync<T>(
  index: ProjectIndex,
  memo: object,
  key: unknown,
  compute: () => Promise<T>,
): Promise<T> {
  if (!isRecordingIndex(index)) return compute();
  const { value, recorder } = recordAsyncMemo(index, compute);
  storeMemoRecorder(memo, key, recorder);
  return value;
}

/** {@link withoutDependencyRecording} for an asynchronous builder. */
export function withoutDependencyRecordingAsync<T>(build: () => Promise<T>): Promise<T> {
  const outer = syncRecorder;
  syncRecorder = undefined;
  try {
    return recorderStorage.run(undefined, build);
  } finally {
    syncRecorder = outer;
  }
}

/** Runs one file unit's passes under a fresh unit recorder. */
export async function recordUnit<T>(
  index: ProjectIndex,
  run: () => Promise<T>,
): Promise<{ value: T; recorder: DependencyRecorder }> {
  const recorder = new DependencyRecorder(index, "self");
  const outer = syncRecorder;
  syncRecorder = undefined;
  const slot: AsyncRecorderSlot = { recorder };
  openAsyncFrames += 1;
  try {
    const value = await recorderStorage.run(slot, run);
    return { value, recorder };
  } finally {
    slot.recorder = undefined;
    openAsyncFrames -= 1;
    syncRecorder = outer;
  }
}

/** Every key `root` and the memo entries it read recorded, each once. */
export function flattenDependencies(root: DependencyRecorder): RecordedDependencies {
  const pass = ++flattenPass;
  const modules = new Set<string>();
  const syntax = new Set<string>();
  const tableKeys = new Set<string>();
  const files = new Set<string>();
  const doubts = new Set<DependencyDoubt>();
  const stack = [root];
  while (stack.length) {
    const recorder = stack.pop()!;
    if (recorder.visited === pass) continue;
    recorder.visited = pass;
    if (recorder.modules) for (const key of recorder.modules) modules.add(key);
    if (recorder.syntax) for (const key of recorder.syntax) syntax.add(key);
    if (recorder.tables) for (const key of recorder.tables) tableKeys.add(key);
    if (recorder.files) for (const key of recorder.files) files.add(key);
    if (recorder.doubts) for (const reason of recorder.doubts) doubts.add(reason);
    if (recorder.children) for (const child of recorder.children) stack.push(child);
  }
  return {
    modules: [...modules],
    syntax: [...syntax],
    tables: [...tableKeys],
    files: [...files],
    doubts: [...doubts],
  };
}

/** Registers a table whose lookups record keys; a later registration of the same id replaces it. */
export function registerDependencyTable(table: DependencyTable): void {
  tables.set(table.id, table);
}

/** The registered table of a recorded table key. */
export function dependencyTableOf(tableKey: string): DependencyTable | undefined {
  const separator = tableKey.indexOf(TABLE_SEPARATOR);
  return tables.get(separator < 0 ? tableKey : tableKey.slice(0, separator));
}

/** Language families that a `global` table can cover; a file's family follows from its language. */
const LANGUAGE_FAMILIES: Record<string, string> = {
  ts: "js",
  tsx: "js",
  js: "js",
  vue: "js",
  svelte: "js",
  astro: "js",
  python: "python",
  java: "jvm",
  kotlin: "jvm",
  csharp: "csharp",
  go: "go",
  rust: "rust",
  c: "cfamily",
  cpp: "cfamily",
  ruby: "ruby",
  php: "php",
  swift: "swift",
  zig: "zig",
};

/** The language family of the language `languageId`, or the id itself when it has no family. */
export function dependencyFamilyOfLanguage(languageId: string): string {
  return LANGUAGE_FAMILIES[languageId] ?? languageId;
}

/** The language family of `file`, or its language id when it has no family. */
export function dependencyFamilyOf(index: ProjectIndex, file: string): string {
  return dependencyFamilyOfLanguage(supportForFileWithoutHeaderSample(file, index.languageExtensions)?.id ?? "");
}

registerDependencyTable({ id: MODULE_SCAN_TABLE, category: "global" });
registerDependencyTable({ id: LANGUAGE_FAMILY_TABLE, category: "global" });
