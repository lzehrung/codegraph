import { isCsharpProjectUsing } from "../../util/csharp-project-usings.js";
import { brotliCompressSync, brotliDecompressSync, constants as zlibConstants } from "node:zlib";
import crypto from "node:crypto";
import { isRubyLoadForm } from "../../util/specifiers.js";
import { isOptionalRubyConstant } from "../../util/ruby-tree.js";
import { isAngularJsFileFacts } from "../../languages/frameworks/angularjs.js";
import fs from "node:fs";
import fsp from "node:fs/promises";

import path from "node:path";
import { supportForFileWithoutHeaderSample } from "../../languages.js";
import { getNativeRuntimeFingerprint } from "../../native/tree-sitter-native.js";
import { logWithLevel, type LogLevel } from "../../logging.js";
import { errorMessage } from "../../util/errors.js";
import {
  SqliteDatabase,
  type SqliteStatement,
  clearNodeSqliteUnavailableForTests,
  isNodeSqliteUnavailableError,
  isNodeSqliteUsable,
  isSqliteCorruptionError,
  markNodeSqliteUnavailable,
  nodeSqliteUnavailableError,
} from "../../sqlite-driver.js";
import { BloomFilter, buildBloomFilterFromSource, type BloomFilterCache } from "../../util/bloom-filter.js";
import {
  createSqliteTableIfMissing,
  ensureSqliteVersionedTableSchema,
  recreateSqliteTable,
  sqliteTableColumns,
  type SqliteTableColumn,
} from "../../util/sqlite-schema.js";
import type { BuildOptions, BuildReport, ExportEntry, ModuleIndex, ParseErrorRange, SymbolDef } from "../types.js";
import { callableIdentityWithFile, isCallableIdentity } from "../callable-identity.js";
import { isCsharpNamespaceFacts } from "../../util/csharp-tree.js";
import { isJvmFileFacts } from "../../util/jvm-tree.js";
import { isOptionalInheritedMethodFacts } from "../inherited-method-facts.js";
import { syntaxProjectionLimitDetail } from "../parse-context.js";
import type { Pos, Range } from "../../types.js";
import {
  assertFilePathWithinRoot,
  createRootPathMapper,
  fileIdentityKey,
  isAbsoluteFilePath,
  isFilePathWithinRoot,
  normalizePath,
  relativeAsSpelled,
} from "../../util/paths.js";
import { RootBucketedLru } from "./memory-row-cache.js";
import { initCacheReport } from "./reports.js";
import { cacheRoot } from "./location.js";
import { clearMemoryJsonCandidates } from "./json-candidates.js";
import type { EngineHistory, EngineView } from "../../engine/view.js";
import { lruMapGet } from "../../util/lru-map.js";

import { CORE_ALGORITHM_EPOCH, getImplementationFingerprint } from "./options.js";

// v9: Java static member and owner facts restrict static star imports.
const PARSED_CACHE_VERSION = 9;
/** The row of a file that the Rust engine owns holds what this engine keeps of it, and no module. */
const ENGINE_FACTS_VERSION = -1;
const MODULE_CACHE_SCHEMA_VERSION = 2;
const MODULE_CACHE_TABLE = "module_cache";
const MODULE_CACHE_SCHEMA_VERSION_KEY = "module_cache.schema_version";
const MODULE_CACHE_COLUMNS: readonly SqliteTableColumn[] = [
  { name: "file", definition: "TEXT PRIMARY KEY" },
  { name: "sig", definition: "TEXT NOT NULL" },
  { name: "version", definition: "INTEGER NOT NULL" },
  { name: "payload", definition: "BLOB NOT NULL" },
  { name: "updated_at", definition: "INTEGER NOT NULL" },
];

type ModuleCacheEntry = {
  version: number;
  sig: string;
  mod: ModuleIndex;
  bloom?: { bits: Buffer; size: number; hashCount: number; itemCount: number };
  /** Normalized project root the entry belongs to. */
  root: string;
  /** The file, as the caller spelled it, that the entry caches. */
  file: string;
};

const MAX_MEMORY_CACHE_ENTRIES = 5000;
const memoryCache = new RootBucketedLru<ModuleCacheEntry>(MAX_MEMORY_CACHE_ENTRIES);

/**
 * Projects that lost a module payload to LRU eviction, with the count of the latest eviction.
 * A build without a manifest finds deleted or rewritten files through the cached rows.
 * An evicted row hides them, so the build re-resolves the project's declaration-language importers.
 * Each project has one entry. A complete build removes it.
 */
const rootsWithEvictedPayloads = new Map<string, number>();
/** Counts payload evictions. A build compares it to detect an eviction during the build. */
let memoryEvictionSerial = 0;

/** True when the memory cache evicted a payload of the project. */
export function memoryCacheLostPayloads(projectRoot: string): boolean {
  return rootsWithEvictedPayloads.has(normalizePath(projectRoot));
}

/** The current eviction count. Pass it to `settleMemoryCacheEvictions` when a build ends. */
export function memoryCacheEvictionSerial(): number {
  return memoryEvictionSerial;
}

/**
 * Clear the eviction state of the project after a complete build restored its rows.
 * Keep the state if the project lost another payload after `sinceSerial`.
 */
export function settleMemoryCacheEvictions(projectRoot: string, sinceSerial: number): void {
  const root = normalizePath(projectRoot);
  const lastEviction = rootsWithEvictedPayloads.get(root);
  if (lastEviction !== undefined && lastEviction <= sinceSerial) rootsWithEvictedPayloads.delete(root);
}

/** What the Rust engine made last of a project, by the key of its root. */
const memoryEngineStates = new Map<string, EngineView>();

function leavesOutLiveFile(state: EngineView, last: EngineView): boolean {
  for (const [key, number] of last.numbers) {
    if (!state.numbers.has(key) && fs.existsSync(last.files.get(number)!.module.file)) return true;
  }
  return false;
}

/**
 * What a session or a build with the memory cache updates from: its own last state, and at first the one that another
 * left in the process. A state counts for as many entries as it has files, which is what the TypeScript engine keeps of
 * them, and has the same limit. The least recently used one goes first, and the newest always stays. A build of a file
 * list does not take the place of a state with more files that are still there: another build will ask for those.
 */
export function memoryEngineHistory(projectRoot: string, isFileList = false): EngineHistory {
  const root = fileIdentityKey(path.resolve(projectRoot));
  let own: EngineView | undefined;
  return {
    get newest() {
      return (own ??= lruMapGet(memoryEngineStates, root));
    },
    set newest(state) {
      own = state;
      const last = memoryEngineStates.get(root);
      if (isFileList && last && state && leavesOutLiveFile(state, last)) return;
      memoryEngineStates.delete(root);
      if (!state) return;
      let entries = state.files.size;
      for (const { files } of memoryEngineStates.values()) entries += files.size;
      for (const [oldest, { files }] of memoryEngineStates) {
        if (entries <= MAX_MEMORY_CACHE_ENTRIES) break;
        memoryEngineStates.delete(oldest);
        entries -= files.size;
      }
      memoryEngineStates.set(root, state);
    },
  };
}

let cachedExecutionFingerprint: string | undefined;
let cachedExecutionHash: string | undefined;

type DiskModuleCache = {
  db: SqliteDatabase;
  load: SqliteStatement;
  loadAll: SqliteStatement;
  listFiles: SqliteStatement;
  write: SqliteStatement;
  remove: SqliteStatement;
  clearLiveFiles: SqliteStatement;
  insertLiveFile: SqliteStatement;
  pruneStaleFiles: SqliteStatement;
};

export function clearMemoryCache(): void {
  memoryCache.clear();
  memoryEngineStates.clear();
  rootsWithEvictedPayloads.clear();
  clearMemoryJsonCandidates();
}

function clearMemoryCacheForProject(projectRoot: string): void {
  rootsWithEvictedPayloads.delete(normalizePath(projectRoot));
  memoryCache.clearRoot(normalizePath(projectRoot));
}
const diskModuleCaches = new Map<string, DiskModuleCache>();
let warnedMissingNodeSqlite = false;

export function reportMissingNodeSqlite(logLevel: LogLevel | undefined, error: unknown): void {
  markNodeSqliteUnavailable(error);
  if (warnedMissingNodeSqlite) return;
  warnedMissingNodeSqlite = true;
  const missingStatementApi = /setReturnArrays is not a function|columns is not a function/i.test(errorMessage(error));
  let detail = "The built-in node:sqlite module is unavailable (requires Node.js >= 22.16).";
  if (missingStatementApi) {
    detail = "The built-in node:sqlite module is missing statement APIs Codegraph needs (requires Node.js >= 22.16).";
  }
  logWithLevel(
    logLevel,
    "warn",
    `Warning: Disk cache disabled for this run. ${detail} Pass --cache memory or --cache off to skip this check.`,
  );
}

/** Test seam: forget the one-shot disk-cache warning and sqlite latch. */
export function resetDiskModuleCacheSqliteStateForTests(): void {
  warnedMissingNodeSqlite = false;
  clearNodeSqliteUnavailableForTests();
}

export function cacheRelativePath(projectRoot: string, file: string): string {
  const spelled = relativeAsSpelled(projectRoot, file);
  if (spelled !== undefined) return spelled;
  const root = path.resolve(projectRoot);
  const absolute = path.isAbsolute(file) ? file : path.resolve(root, file);
  return path.relative(root, absolute).replace(/\\/g, "/") || ".";
}

export function cacheAbsolutePath(projectRoot: string, file: string): string {
  return path.isAbsolute(file) ? normalizePath(file) : normalizePath(path.resolve(projectRoot, file));
}

/** Maps a stored project path to its confined absolute path; see {@link createStoredPathResolver}. */
export type StoredPathResolver = (stored: string) => string;

/**
 * `assertFilePathWithinRoot(projectRoot, cacheAbsolutePath(projectRoot, stored), label)` for the stored paths of one
 * cache artifact: the manifest, the project snapshot, or the module rows. An artifact repeats each path many times
 * (every symbol names its module's file, every importer its target), so each distinct path is resolved and confined
 * once. A result holds only while the artifact's synchronous transform runs, since the next one may see another current
 * directory or filesystem: create one resolver per transform and keep none past it.
 *
 * @param label Names the stored field in the error for a path outside the root, and changes nothing else.
 * @param resolved Results shared with the other resolvers of the same transform, which must all have this
 *   `projectRoot`: a result resolved under another root would be wrong here. The manifest shares them so that its file
 *   keys and edge ends resolve once across their three labels.
 */
export function createStoredPathResolver(
  projectRoot: string,
  label = "Persisted cache path",
  resolved = new Map<string, string>(),
): StoredPathResolver {
  return (stored) => {
    let file = resolved.get(stored);
    if (file === undefined) {
      file = assertFilePathWithinRoot(projectRoot, cacheAbsolutePath(projectRoot, stored), label);
      resolved.set(stored, file);
    }
    return file;
  };
}

export function cacheDatabasePath(projectRoot: string, opts: BuildOptions | undefined, filename: string): string {
  return path.join(cacheRoot(projectRoot, opts), filename).replace(/\\/g, "/");
}

function diskCacheDatabasePath(projectRoot: string, opts?: BuildOptions): string {
  return cacheDatabasePath(projectRoot, opts, "index-cache.sqlite");
}

export function diskModuleCacheExists(projectRoot: string, opts?: BuildOptions): boolean {
  if ((opts?.cache ?? "off") !== "disk") return false;
  if (!isNodeSqliteUsable()) {
    const error = nodeSqliteUnavailableError() ?? new Error("node:sqlite is unavailable");
    reportMissingNodeSqlite(opts?.logLevel, error);
    return false;
  }
  return fs.existsSync(diskCacheDatabasePath(projectRoot, opts));
}

function createModuleCacheTable(db: SqliteDatabase): void {
  createSqliteTableIfMissing(db, MODULE_CACHE_TABLE, MODULE_CACHE_COLUMNS);
}

function recreateModuleCacheTable(db: SqliteDatabase): void {
  recreateSqliteTable(db, MODULE_CACHE_TABLE, createModuleCacheTable);
}

function migrateModuleCacheTable(db: SqliteDatabase, projectRoot: string): void {
  const columns = sqliteTableColumns(db, MODULE_CACHE_TABLE);
  if (!columns.size) {
    createModuleCacheTable(db);
    return;
  }
  if (!columns.has("file")) {
    recreateModuleCacheTable(db);
    return;
  }
  if (!columns.has("sig")) db.exec("ALTER TABLE module_cache ADD COLUMN sig TEXT NOT NULL DEFAULT '';");
  if (!columns.has("version")) db.exec("ALTER TABLE module_cache ADD COLUMN version INTEGER NOT NULL DEFAULT 0;");
  if (!columns.has("payload")) db.exec("ALTER TABLE module_cache ADD COLUMN payload TEXT NOT NULL DEFAULT '{}';");
  if (!columns.has("updated_at")) db.exec("ALTER TABLE module_cache ADD COLUMN updated_at INTEGER NOT NULL DEFAULT 0;");
  const rows = db.prepare("SELECT file FROM module_cache").all() as Array<{ file: string }>;
  const update = db.prepare("UPDATE module_cache SET file = ? WHERE file = ?");
  for (const row of rows) {
    const relative = cacheRelativePath(projectRoot, row.file);
    if (relative !== row.file) update.run(relative, row.file);
  }
}

function ensureModuleCacheSchema(db: SqliteDatabase, projectRoot: string): void {
  ensureSqliteVersionedTableSchema({
    db,
    tableName: MODULE_CACHE_TABLE,
    schemaVersionKey: MODULE_CACHE_SCHEMA_VERSION_KEY,
    schemaVersion: MODULE_CACHE_SCHEMA_VERSION,
    createTable: createModuleCacheTable,
    migrateTable: (database) => migrateModuleCacheTable(database, projectRoot),
  });
  db.exec("CREATE INDEX IF NOT EXISTS idx_module_cache_sig ON module_cache(sig);");
}

export function getDiskModuleCache(projectRoot: string, opts?: BuildOptions): DiskModuleCache {
  const dbPath = diskCacheDatabasePath(projectRoot, opts);
  const existing = diskModuleCaches.get(dbPath);
  if (existing) return existing;
  if (!isNodeSqliteUsable()) {
    const error = nodeSqliteUnavailableError() ?? new Error("node:sqlite is unavailable");
    reportMissingNodeSqlite(opts?.logLevel, error);
    throw error;
  }
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  let db: SqliteDatabase;
  try {
    db = new SqliteDatabase(dbPath);
  } catch (error) {
    if (isNodeSqliteUnavailableError(error)) {
      reportMissingNodeSqlite(opts?.logLevel, error);
    }
    throw error;
  }
  try {
    db.pragma("journal_mode = WAL");
    db.pragma("synchronous = NORMAL");
    ensureModuleCacheSchema(db, projectRoot);
    db.exec("CREATE TEMP TABLE IF NOT EXISTS live_module_cache_files(file TEXT PRIMARY KEY) WITHOUT ROWID;");
    const cache: DiskModuleCache = {
      db,
      load: db.prepare("SELECT sig, version, payload FROM module_cache WHERE file = ?"),
      loadAll: db.prepare("SELECT file, sig, version, payload FROM module_cache WHERE version = ?"),
      listFiles: db.prepare("SELECT file FROM module_cache WHERE version = ?"),
      write: db.prepare(
        `INSERT INTO module_cache (file, sig, version, payload, updated_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(file) DO UPDATE SET
         sig = excluded.sig,
         version = excluded.version,
         payload = excluded.payload,
         updated_at = excluded.updated_at`,
      ),
      remove: db.prepare("DELETE FROM module_cache WHERE file = ?"),
      clearLiveFiles: db.prepare("DELETE FROM live_module_cache_files"),
      insertLiveFile: db.prepare("INSERT OR IGNORE INTO live_module_cache_files(file) VALUES (?)"),
      pruneStaleFiles: db.prepare(
        "DELETE FROM module_cache WHERE NOT EXISTS (SELECT 1 FROM live_module_cache_files WHERE file = module_cache.file)",
      ),
    };
    diskModuleCaches.set(dbPath, cache);
    return cache;
  } catch (error) {
    try {
      db.close();
    } catch {
      // close best-effort
    }
    if (isNodeSqliteUnavailableError(error)) {
      reportMissingNodeSqlite(opts?.logLevel, error);
    }
    throw error;
  }
}

export function closeDiskCacheDatabase(projectRoot: string, opts?: BuildOptions): void {
  clearMemoryCacheForProject(projectRoot);
  const dbPath = diskCacheDatabasePath(projectRoot, opts);
  const cache = diskModuleCaches.get(dbPath);
  if (!cache) return;
  try {
    cache.db.pragma("wal_checkpoint(TRUNCATE)");
  } catch {
    // checkpoint best-effort
  }
  try {
    cache.db.close();
    diskModuleCaches.delete(dbPath);
  } catch {
    // Keep handle for later retry if close fails.
  }
}

export function pruneDiskModuleCache(projectRoot: string, liveFiles: Iterable<string>, opts?: BuildOptions): number {
  if ((opts?.cache ?? "off") !== "disk") return 0;
  if (!isNodeSqliteUsable()) {
    const error = nodeSqliteUnavailableError() ?? new Error("node:sqlite is unavailable");
    reportMissingNodeSqlite(opts?.logLevel, error);
    return 0;
  }
  if (!diskModuleCacheExists(projectRoot, opts)) return 0;
  try {
    const cache = getDiskModuleCache(projectRoot, opts);
    const deleted = cache.db.transaction(() => {
      cache.clearLiveFiles.run();
      for (const file of liveFiles) cache.insertLiveFile.run(cacheRelativePath(projectRoot, file));
      const result = cache.pruneStaleFiles.run();
      cache.clearLiveFiles.run();
      return Number(result.changes);
    })();
    if (deleted >= 100) {
      cache.db.exec("VACUUM;");
    }
    return deleted;
  } catch (error) {
    if (isNodeSqliteUnavailableError(error)) {
      reportMissingNodeSqlite(opts?.logLevel, error);
      return 0;
    }
    logWithLevel(opts?.logLevel, "warn", "Warning: Failed to prune module cache:", error);
    return 0;
  }
}

async function fileContentHash(file: string): Promise<string> {
  const buffer = await fsp.readFile(file);
  const hash = crypto.createHash("sha1");
  hash.update(buffer);
  return hash.digest("hex");
}

async function fileStatSignature(
  file: string,
  strict: boolean,
  shouldHash: boolean,
  observed: string | undefined,
): Promise<{ sig: string; size: number; contentHash?: string }> {
  try {
    let statSig = observed;
    let size: number;
    if (statSig === undefined) {
      const stat = await fsp.stat(file);
      size = stat.size;
      statSig = `${stat.mtimeMs}:${size}`;
    } else {
      // Discovery already recorded `${mtimeMs}:${size}` for this exact spelling.
      size = Number(statSig.slice(statSig.indexOf(":") + 1));
    }
    const contentHash = shouldHash ? await fileContentHash(file) : undefined;
    const sig = strict && contentHash ? `${statSig}:${contentHash}` : statSig;
    return { sig, size, ...(contentHash ? { contentHash } : {}) };
  } catch {
    return { sig: "0:0", size: 0 };
  }
}

export type FileSignature = {
  sig: string;
  /** Raw bytes observed with this signature; used only for in-memory worker sizing. */
  size: number;
  gitSig?: string;
  cacheSig: string;
  contentHash?: string;
};

/**
 * A Git blob id names a file's bytes after Git's clean conversions, so one id can stand for worktree files whose raw
 * bytes differ: a CRLF and an LF checkout of one blob, or an eol-only rewrite that Git reports clean. Every consumer of
 * a Git signature (the manifest, module and graph caches, snapshots) compares it for equality, so the raw size
 * qualifies the id: an eol rewrite changes the size, and a touch or a reverted edit does not.
 */
function qualifyGitSignature(blobId: string, size: number): string {
  return `${blobId}:${size}`;
}

/** The Git blob id of a signature built by {@link fileSignature} or {@link fileSignatureFromSource}. */
export function gitSignatureBlobId(gitSig: string): string {
  const separator = gitSig.indexOf(":");
  return separator < 0 ? gitSig : gitSig.slice(0, separator);
}

export async function fileSignature(
  file: string,
  strict?: boolean,
  blobId?: string,
  opts?: { forceContentHash?: boolean; observedStat?: string | undefined },
): Promise<FileSignature> {
  const signatureStrict = strict ?? !blobId;
  const shouldHash = signatureStrict || (!blobId && !!opts?.forceContentHash);
  const { sig, size, contentHash } = await fileStatSignature(file, signatureStrict, shouldHash, opts?.observedStat);
  if (blobId) {
    const gitSig = qualifyGitSignature(blobId, size);
    return { sig, size, gitSig, cacheSig: gitSig, ...(contentHash ? { contentHash } : {}) };
  }
  return { sig, size, cacheSig: contentHash ?? sig, ...(contentHash ? { contentHash } : {}) };
}

/**
 * The signature of a file whose text was read as `source`. `rawSize` is the byte length of the file as read, which
 * differs from the length of `source` encoded again when the file holds bytes that are not UTF-8: it must agree with
 * the size `fileSignature` takes from `stat`, or one cache would hold the same file under two Git signatures.
 */
export function fileSignatureFromSource(source: string, rawSize: number, blobId?: string): FileSignature {
  const contentHash = crypto.createHash("sha256").update(source, "utf8").digest("hex");
  const sig = `${rawSize}:${contentHash}`;
  if (!blobId) return { sig, size: rawSize, cacheSig: contentHash, contentHash };
  const gitSig = qualifyGitSignature(blobId, rawSize);
  return { sig, size: rawSize, cacheSig: gitSig, contentHash, gitSig };
}

/**
 * The content part of a module row's key: the Git signature when the file has one, else its content hash. Without
 * either on `sigInfo`, this reads the hash from the file and records it there.
 */
export async function contentSignatureForFile(file: string, sigInfo: FileSignature): Promise<string> {
  let contentSignature = sigInfo.gitSig ?? sigInfo.contentHash;
  if (!contentSignature) {
    contentSignature = await fileContentHash(file);
    sigInfo.contentHash = contentSignature;
  }
  return contentSignature;
}

/** The part of a module row's key that names the native runtime and the implementation that extracted the module. */
export function moduleExecutionHash(): string {
  const runtimeFingerprint = getNativeRuntimeFingerprint();
  const implementationFingerprint = getImplementationFingerprint();
  const executionFingerprint = `${runtimeFingerprint}\0${implementationFingerprint}`;
  if (executionFingerprint !== cachedExecutionFingerprint || !cachedExecutionHash) {
    cachedExecutionFingerprint = executionFingerprint;
    cachedExecutionHash = crypto.createHash("sha256").update(executionFingerprint).digest("hex");
  }
  return cachedExecutionHash;
}

export async function buildBloomFilterForFile(
  file: string,
  opts?: Pick<BuildOptions, "languageExtensions">,
): Promise<import("../../util/bloom-filter.js").BloomFilter | null> {
  try {
    const source = await fsp.readFile(file, "utf8");
    const support = supportForFileWithoutHeaderSample(file, opts?.languageExtensions);
    if (!support) return null;
    return buildBloomFilterFromSource(source, support);
  } catch {
    return null;
  }
}

function isModuleIndex(value: unknown): value is ModuleIndex {
  if (!value || typeof value !== "object") return false;
  const mod = value as {
    file?: unknown;
    angularJsFacts?: unknown;
    cppNamespaceUsingDirectiveAbsent?: unknown;
    csharpNamespaceFacts?: unknown;
    jvmFacts?: unknown;
    goBuildTag?: unknown;
    moduleResolutionSignature?: unknown;
    inheritedMethodOwners?: unknown;
    phpDeclarationNames?: unknown;
    pythonStarNames?: unknown;
    importLookupIncomplete?: unknown;
    docstringsChecked?: unknown;
    exports?: unknown;
    imports?: unknown;
    locals?: unknown;
    nativeOutcome?: unknown;
    parseErrorRanges?: unknown;
    parserDegraded?: unknown;
    syntaxTreeUnavailableReason?: unknown;
    syntaxTreeUnavailableFingerprint?: unknown;
  };
  return (
    typeof mod.file === "string" &&
    (mod.angularJsFacts === undefined || isAngularJsFileFacts(mod.angularJsFacts)) &&
    (mod.docstringsChecked === undefined || typeof mod.docstringsChecked === "boolean") &&
    isOptionalNativeOutcome(mod.nativeOutcome) &&
    (mod.parserDegraded === undefined || typeof mod.parserDegraded === "boolean") &&
    isOptionalSyntaxProjectionLimit(mod.syntaxTreeUnavailableReason, mod.syntaxTreeUnavailableFingerprint) &&
    (mod.importLookupIncomplete === undefined || typeof mod.importLookupIncomplete === "boolean") &&
    Array.isArray(mod.exports) &&
    Array.isArray(mod.imports) &&
    mod.imports.every(hasValidImportBindingRanges) &&
    Array.isArray(mod.locals) &&
    mod.locals.every(hasValidCallableSymbol) &&
    (mod.cppNamespaceUsingDirectiveAbsent === undefined || typeof mod.cppNamespaceUsingDirectiveAbsent === "boolean") &&
    (mod.csharpNamespaceFacts === undefined || isCsharpNamespaceFacts(mod.csharpNamespaceFacts)) &&
    (mod.jvmFacts === undefined || isJvmFileFacts(mod.jvmFacts)) &&
    (mod.goBuildTag === undefined || typeof mod.goBuildTag === "string") &&
    (mod.moduleResolutionSignature === undefined || typeof mod.moduleResolutionSignature === "string") &&
    isOptionalInheritedMethodFacts(mod.inheritedMethodOwners) &&
    isOptionalPythonStarNames(mod.pythonStarNames) &&
    (mod.phpDeclarationNames === undefined ||
      (Array.isArray(mod.phpDeclarationNames) &&
        mod.phpDeclarationNames.every((name: unknown) => typeof name === "string"))) &&
    (mod.parseErrorRanges === undefined ||
      (Array.isArray(mod.parseErrorRanges) && mod.parseErrorRanges.every(isParseErrorRange))) &&
    mod.exports.every((entry: unknown) => {
      if (!entry || typeof entry !== "object") return false;
      const local = entry as { type?: unknown; target?: unknown; rubyConstant?: unknown };
      return (
        local.type !== "local" || (hasValidCallableSymbol(local.target) && isOptionalRubyConstant(local.rubyConstant))
      );
    })
  );
}

export function isOptionalNativeOutcome(value: unknown): value is ModuleIndex["nativeOutcome"] {
  return value === undefined || value === "used" || value === "skipped";
}

export function isOptionalPythonStarNames(value: unknown): value is ModuleIndex["pythonStarNames"] {
  if (value === undefined || value === "dynamic") return true;
  return Array.isArray(value) && value.every((name) => typeof name === "string");
}

export function isOptionalSyntaxProjectionLimit(reason: unknown, fingerprint: unknown): boolean {
  if (reason === undefined && fingerprint === undefined) return true;
  if (typeof reason !== "string" || typeof fingerprint !== "string") return false;
  if (!/^[0-9a-f]{64}$/.test(fingerprint)) return false;
  // Only the native limit message is stored. A corrupted row must not be shown to a caller.
  return syntaxProjectionLimitDetail(reason) === reason;
}

export function isParseErrorRange(value: unknown): value is ParseErrorRange {
  if (!value || typeof value !== "object") return false;
  const range = value as { startIndex?: unknown; endIndex?: unknown };
  const startIndex = range.startIndex;
  const endIndex = range.endIndex;
  if (typeof startIndex !== "number" || typeof endIndex !== "number") return false;
  return (
    Number.isSafeInteger(startIndex) && Number.isSafeInteger(endIndex) && startIndex >= 0 && endIndex >= startIndex
  );
}

function hasValidCallableSymbol(value: unknown): boolean {
  if (!value || typeof value !== "object") return false;
  const symbol = value as {
    kind?: unknown;
    callable?: unknown;
    javaPackagePrivate?: unknown;
    javaProtectedMember?: unknown;
    jvmTypeOwnerStartIndex?: unknown;
    jvmStaticMember?: unknown;
    swiftExtensionOwner?: unknown;
    typeParameter?: unknown;
    functionScoped?: unknown;
    csharpGenericArity?: unknown;
  };
  const callableValid =
    symbol.kind === "function"
      ? isCallableIdentity(symbol.callable)
      : symbol.callable === undefined || isCallableIdentity(symbol.callable);
  return (
    callableValid &&
    (symbol.javaPackagePrivate === undefined || typeof symbol.javaPackagePrivate === "boolean") &&
    (symbol.javaProtectedMember === undefined || typeof symbol.javaProtectedMember === "boolean") &&
    (symbol.jvmTypeOwnerStartIndex === undefined || typeof symbol.jvmTypeOwnerStartIndex === "number") &&
    (symbol.jvmStaticMember === undefined || typeof symbol.jvmStaticMember === "boolean") &&
    (symbol.swiftExtensionOwner === undefined || typeof symbol.swiftExtensionOwner === "boolean") &&
    (symbol.csharpGenericArity === undefined ||
      (typeof symbol.csharpGenericArity === "number" &&
        Number.isSafeInteger(symbol.csharpGenericArity) &&
        symbol.csharpGenericArity > 0)) &&
    (symbol.typeParameter === undefined || typeof symbol.typeParameter === "boolean") &&
    (symbol.functionScoped === undefined || typeof symbol.functionScoped === "boolean")
  );
}

/**
 * Rejects cached bindings whose optional token ranges are structurally invalid. Mirrors the
 * snapshot guard in `project-snapshot.ts` so both cache paths accept the same payloads.
 */
function hasValidImportBindingRanges(value: unknown): boolean {
  if (!value || typeof value !== "object") return false;
  const binding = value as {
    explicitAlias?: unknown;
    importedRange?: unknown;
    localRange?: unknown;
    jvmTypeOwnerStartIndex?: unknown;
    jvmTypeWildcardName?: unknown;
    jvmStaticWildcardName?: unknown;
    csharpDirectiveStartIndex?: unknown;
    csharpGlobal?: unknown;
    pythonStatementStartIndex?: unknown;
    jvmPackageFiles?: unknown;
    jvmPackageLanguageId?: unknown;
    jvmPackageIncomplete?: unknown;
    jvmSamePackage?: unknown;
    rubyLoadForm?: unknown;
  };
  return (
    (binding.explicitAlias === undefined || typeof binding.explicitAlias === "boolean") &&
    isOptionalRange(binding.importedRange) &&
    isOptionalRange(binding.localRange) &&
    (binding.jvmTypeOwnerStartIndex === undefined || typeof binding.jvmTypeOwnerStartIndex === "number") &&
    (binding.csharpDirectiveStartIndex === undefined || typeof binding.csharpDirectiveStartIndex === "number") &&
    (binding.csharpGlobal === undefined || isCsharpProjectUsing(binding.csharpGlobal)) &&
    (binding.pythonStatementStartIndex === undefined || typeof binding.pythonStatementStartIndex === "number") &&
    (binding.jvmTypeWildcardName === undefined || typeof binding.jvmTypeWildcardName === "string") &&
    (binding.jvmStaticWildcardName === undefined || typeof binding.jvmStaticWildcardName === "string") &&
    (binding.jvmPackageFiles === undefined ||
      (Array.isArray(binding.jvmPackageFiles) && binding.jvmPackageFiles.every((file) => typeof file === "string"))) &&
    (binding.jvmPackageLanguageId === undefined ||
      binding.jvmPackageLanguageId === "java" ||
      binding.jvmPackageLanguageId === "kotlin") &&
    (binding.jvmPackageIncomplete === undefined || typeof binding.jvmPackageIncomplete === "boolean") &&
    (binding.jvmSamePackage === undefined || typeof binding.jvmSamePackage === "boolean") &&
    (binding.rubyLoadForm === undefined || isRubyLoadForm(binding.rubyLoadForm))
  );
}

export function isOptionalRange(value: unknown): boolean {
  return value === undefined || isRange(value);
}

export function isRange(value: unknown): value is Range {
  if (!value || typeof value !== "object") return false;
  const range = value as Partial<Range>;
  return isPos(range.start) && isPos(range.end);
}

function isPos(value: unknown): value is Pos {
  if (!value || typeof value !== "object") return false;
  const pos = value as Partial<Pos>;
  return (
    typeof pos.line === "number" &&
    typeof pos.column === "number" &&
    (pos.index === undefined || typeof pos.index === "number")
  );
}

/** Stores a re-export's resolved project file relative to the root, and any other target as its module specifier. */
export function persistExportFromModule(projectRoot: string, entry: Exclude<ExportEntry, { type: "local" }>): void {
  const isResolvedProjectFile =
    isAbsoluteFilePath(entry.fromModule) && isFilePathWithinRoot(projectRoot, entry.fromModule);
  if (!isResolvedProjectFile) {
    entry.moduleSpecifier ??= entry.fromModule;
    entry.fromModule = entry.moduleSpecifier;
    return;
  }
  entry.fromModule = cacheRelativePath(projectRoot, entry.fromModule);
}

/** Restores a stored re-export target; a stored module specifier stays as it is. */
function rehydrateExportFromModule(
  entry: Exclude<ExportEntry, { type: "local" }>,
  resolveStoredPath: StoredPathResolver,
): void {
  if (entry.moduleSpecifier === entry.fromModule) return;
  entry.fromModule = resolveStoredPath(entry.fromModule);
}

/** A copy of a module with every project path mapped, to the stored form or back. */
export function transformModule(
  root: string,
  module: ModuleIndex,
  toRelative: boolean,
  mapPath: (value: string) => string,
): ModuleIndex {
  const symbol = (local: SymbolDef): SymbolDef => {
    const nextFile = mapPath(local.file);
    return {
      ...local,
      file: nextFile,
      ...(local.callable ? { callable: callableIdentityWithFile(local.callable, local.file, nextFile) } : {}),
    };
  };
  return {
    ...module,
    file: mapPath(module.file),
    locals: module.locals.map(symbol),
    exports: module.exports.map((entry) => {
      if (entry.type === "local") {
        return { ...entry, target: symbol(entry.target) };
      }
      const copy = { ...entry };
      if (toRelative) persistExportFromModule(root, copy);
      else rehydrateExportFromModule(copy, mapPath);
      return copy;
    }),
    imports: module.imports.map((binding) => ({
      ...binding,
      ...(typeof binding.resolved === "string" ? { resolved: mapPath(binding.resolved) } : {}),
      ...(binding.kind === "namespace" && binding.loadedModule ? { loadedModule: mapPath(binding.loadedModule) } : {}),
      ...(binding.pythonAmbiguousFiles ? { pythonAmbiguousFiles: binding.pythonAmbiguousFiles.map(mapPath) } : {}),
      ...(binding.kind === "star" && binding.jvmPackageFiles
        ? { jvmPackageFiles: binding.jvmPackageFiles.map(mapPath) }
        : {}),
    })),
  };
}

/**
 * Restores the paths of a persisted module in place. A symbol that stores its module's file reuses that file's
 * resolution; every other path goes through the load's resolver.
 */
function rehydrateModulePaths(module: ModuleIndex, resolveStoredPath: StoredPathResolver): ModuleIndex {
  const storedFile = module.file;
  const file = resolveStoredPath(storedFile);
  module.file = file;
  const rehydrateSymbol = (symbol: ModuleIndex["locals"][number]): void => {
    const previousFile = symbol.file;
    const symbolFile = previousFile === storedFile ? file : resolveStoredPath(previousFile);
    if (symbol.callable) symbol.callable = callableIdentityWithFile(symbol.callable, previousFile, symbolFile);
    symbol.file = symbolFile;
  };
  for (const local of module.locals) rehydrateSymbol(local);
  for (const entry of module.exports) {
    if (entry.type === "local") rehydrateSymbol(entry.target);
    else rehydrateExportFromModule(entry, resolveStoredPath);
  }
  for (const binding of module.imports) {
    if (typeof binding.resolved === "string") binding.resolved = resolveStoredPath(binding.resolved);
    if (binding.kind === "namespace" && binding.loadedModule)
      binding.loadedModule = resolveStoredPath(binding.loadedModule);
    if (binding.pythonAmbiguousFiles)
      binding.pythonAmbiguousFiles = binding.pythonAmbiguousFiles.map(resolveStoredPath);
    if (binding.kind === "star" && binding.jvmPackageFiles)
      binding.jvmPackageFiles = binding.jvmPackageFiles.map(resolveStoredPath);
  }
  return module;
}

export type CachedModuleRecord = {
  sig: string;
  mod: ModuleIndex;
};

/**
 * Relative paths currently stored in the disk module cache at the parsed-cache
 * version. `null` means the cache could not be opened; an empty set means it
 * opened and has no current-version rows.
 */
export function listDiskCachedModuleFiles(projectRoot: string, opts: BuildOptions | undefined): Set<string> | null {
  if ((opts?.cache ?? "off") !== "disk") return null;
  if (!isNodeSqliteUsable()) return null;
  if (!diskModuleCacheExists(projectRoot, opts)) return new Set();
  try {
    const cache = getDiskModuleCache(projectRoot, opts);
    const rows = cache.listFiles.all(PARSED_CACHE_VERSION) as Array<{ file: string }>;
    return new Set(rows.map((row) => row.file));
  } catch (error) {
    if (isNodeSqliteUnavailableError(error)) {
      reportMissingNodeSqlite(opts?.logLevel, error);
      return null;
    }
    return null;
  }
}

/**
 * Hydrate every current-version module row in one transaction. Keys are
 * fileIdentityKey of the rehydrated absolute path.
 */
export function loadAllCachedModules(
  projectRoot: string,
  opts: BuildOptions | undefined,
): Map<string, CachedModuleRecord> | null {
  if ((opts?.cache ?? "off") !== "disk") return null;
  if (!isNodeSqliteUsable()) return null;
  if (!diskModuleCacheExists(projectRoot, opts)) return new Map();
  try {
    const cache = getDiskModuleCache(projectRoot, opts);
    return cache.db.transaction(() => {
      const rows = cache.loadAll.all(PARSED_CACHE_VERSION) as Array<{
        file: string;
        sig: string;
        version: number;
        payload: Uint8Array;
      }>;
      const modules = new Map<string, CachedModuleRecord>();
      const resolveStoredPath = createStoredPathResolver(projectRoot);
      for (const row of rows) {
        const parsed: unknown = JSON.parse(brotliDecompressSync(row.payload).toString("utf8"));
        if (!isModuleIndex(parsed)) continue;
        const rehydrated = rehydrateModulePaths(parsed, resolveStoredPath);
        modules.set(fileIdentityKey(rehydrated.file), { sig: row.sig, mod: rehydrated });
      }
      return modules;
    })();
  } catch (error) {
    if (isNodeSqliteUnavailableError(error)) {
      reportMissingNodeSqlite(opts?.logLevel, error);
      return null;
    }
    return null;
  }
}

/** Best-effort decode of a superseded disk row; null when the payload cannot be read. */
function rehydrateStaleModuleRow(
  projectRoot: string,
  row: { sig: string; version: number; payload: Uint8Array },
): ModuleIndex | null {
  try {
    const parsed: unknown = JSON.parse(brotliDecompressSync(row.payload).toString("utf8"));
    if (!isModuleIndex(parsed)) return null;
    return rehydrateModulePaths(parsed, createStoredPathResolver(projectRoot));
  } catch {
    return null;
  }
}

/**
 * A module cache lookup. A miss can return `staleMod` for declaration history only if the caller's authority covers
 * that row. `rowSig` still reports an occupied current-format slot, so a scoped build can protect a project row.
 */
export type ModuleCacheLookup = {
  mod: ModuleIndex | null;
  previouslyCached: boolean;
  staleMod: ModuleIndex | null;
  rowSig: string | null;
};

const MODULE_CACHE_MISS: ModuleCacheLookup = { mod: null, previouslyCached: false, staleMod: null, rowSig: null };

/** A row written by an explicit file list, never by a project publication. */
export const FILE_LIST_MODULE_KEY_PREFIX = "file-list-v2:";

// 128 random bits in base64url, followed by a separator not in that alphabet.
const ROW_OWNER_LENGTH = 22;
const ROW_OWNER_SEPARATOR = "|";

export function newModulePublicationId(): string {
  return crypto.randomBytes(16).toString("base64url");
}

export function publishedModuleRowKey(owner: string, signature: string): string {
  return `${owner}${ROW_OWNER_SEPARATOR}${signature}`;
}

export function moduleRowOwner(key: string): string | undefined {
  if (key[ROW_OWNER_LENGTH] !== ROW_OWNER_SEPARATOR) return undefined;
  return key.slice(0, ROW_OWNER_LENGTH);
}

export function moduleRowHasOwner(key: string, owner: string | null | undefined): boolean {
  return owner?.length === ROW_OWNER_LENGTH && key[ROW_OWNER_LENGTH] === ROW_OWNER_SEPARATOR && key.startsWith(owner);
}

/** Strips storage provenance when comparing the content, options, and scope parts of a key. */
export function unownedModuleRowKey(key: string): string {
  if (key.startsWith(FILE_LIST_MODULE_KEY_PREFIX)) return key.slice(FILE_LIST_MODULE_KEY_PREFIX.length);
  if (key[ROW_OWNER_LENGTH] === ROW_OWNER_SEPARATOR) return key.slice(ROW_OWNER_LENGTH + 1);
  return key;
}

function diskRowMatchesAuthority(
  sig: string,
  rowOwner: string | null | undefined,
  acceptFileListRows: boolean,
): boolean {
  return (
    rowOwner === undefined ||
    moduleRowHasOwner(sig, rowOwner) ||
    (acceptFileListRows && sig.startsWith(FILE_LIST_MODULE_KEY_PREFIX))
  );
}

/** Builds pass a published owner (or null for none); direct exact-key reads omit the owner. */
export function loadModuleFromCache(
  projectRoot: string,
  file: string,
  sig: string,
  opts?: BuildOptions,
  report?: BuildReport,
  diskCacheAvailable = true,
  rowOwner?: string | null,
  acceptFileListRows = false,
): ModuleCacheLookup {
  const mode = opts?.cache ?? "off";
  const cacheReport = initCacheReport(report, mode);
  const cacheEnabled = mode !== "off";
  if (mode === "memory") {
    const root = normalizePath(projectRoot);
    const entry = memoryCache.peek(root, file);
    if (entry) {
      if (entry.sig === sig) {
        memoryCache.touch(entry);
        if (cacheEnabled && cacheReport) cacheReport.hits += 1;
        return { mod: entry.mod, previouslyCached: true, staleMod: null, rowSig: entry.sig };
      }
      memoryCache.delete(root, file);
      if (cacheEnabled && cacheReport) cacheReport.misses += 1;
      return { mod: null, previouslyCached: true, staleMod: entry.mod, rowSig: entry.sig };
    }
    if (cacheEnabled && cacheReport) cacheReport.misses += 1;
    return MODULE_CACHE_MISS;
  }
  if (mode === "disk") {
    if (!diskCacheAvailable) {
      if (cacheEnabled && cacheReport) cacheReport.misses += 1;
      return MODULE_CACHE_MISS;
    }
    if (!isNodeSqliteUsable()) {
      const error = nodeSqliteUnavailableError() ?? new Error("node:sqlite is unavailable");
      reportMissingNodeSqlite(opts?.logLevel, error);
      if (cacheEnabled && cacheReport) cacheReport.misses += 1;
      return MODULE_CACHE_MISS;
    }
    let previouslyCached = false;
    let staleMod: ModuleIndex | null = null;
    let rowSig: string | null = null;
    try {
      const cache = getDiskModuleCache(projectRoot, opts);
      const row = cache.load.get(cacheRelativePath(projectRoot, file)) as
        | { sig: string; version: number; payload: Uint8Array }
        | undefined;
      if (row?.version === PARSED_CACHE_VERSION) rowSig = row.sig;
      if (row && diskRowMatchesAuthority(row.sig, rowOwner, acceptFileListRows)) {
        previouslyCached = true;
        const matches = rowOwner === undefined ? rowSig === sig : rowSig !== null && rowSig.endsWith(sig);
        const prefixLength = row.sig.startsWith(FILE_LIST_MODULE_KEY_PREFIX)
          ? FILE_LIST_MODULE_KEY_PREFIX.length
          : ROW_OWNER_LENGTH + 1;
        if (matches && (rowOwner === undefined || row.sig.length === sig.length + prefixLength)) {
          const parsed: unknown = JSON.parse(brotliDecompressSync(row.payload).toString("utf8"));
          if (isModuleIndex(parsed)) {
            const rehydrated = rehydrateModulePaths(parsed, createStoredPathResolver(projectRoot));
            if (cacheEnabled && cacheReport) cacheReport.hits += 1;
            return { mod: rehydrated, previouslyCached: true, staleMod: null, rowSig };
          }
        }
        staleMod = rehydrateStaleModuleRow(projectRoot, row);
      }
    } catch (error) {
      if (isNodeSqliteUnavailableError(error)) {
        reportMissingNodeSqlite(opts?.logLevel, error);
        return { mod: null, previouslyCached, staleMod, rowSig };
      }
    }
    if (cacheEnabled && cacheReport) cacheReport.misses += 1;
    return { mod: null, previouslyCached, staleMod, rowSig };
  }
  return MODULE_CACHE_MISS;
}

/** Files with a row in the memory module cache, including files that the current build omits. */
export function listMemoryCachedModuleFiles(projectRoot: string): string[] {
  return memoryCache.files(normalizePath(projectRoot));
}

/**
 * The cached row for `file` at any content signature. A build restricts disk history to its manifest's owner or to
 * prior file-list rows. Unlike `loadModuleFromCache`, this does not delete a row or count a hit or miss.
 */
export function peekCachedModule(
  projectRoot: string,
  file: string,
  opts?: BuildOptions,
  rowOwner?: string | null,
  acceptFileListRows = false,
): { sig: string; mod: ModuleIndex } | null {
  const mode = opts?.cache ?? "off";
  if (mode === "memory") {
    const entry = memoryCache.peek(normalizePath(projectRoot), file);
    return entry ? { sig: entry.sig, mod: entry.mod } : null;
  }
  if (mode !== "disk" || !isNodeSqliteUsable() || !diskModuleCacheExists(projectRoot, opts)) return null;
  try {
    const cache = getDiskModuleCache(projectRoot, opts);
    const row = cache.load.get(cacheRelativePath(projectRoot, file)) as
      | { sig: string; version: number; payload: Uint8Array }
      | undefined;
    if (row?.version !== PARSED_CACHE_VERSION || !diskRowMatchesAuthority(row.sig, rowOwner, acceptFileListRows)) {
      return null;
    }
    const mod = rehydrateStaleModuleRow(projectRoot, row);
    return mod ? { sig: row.sig, mod } : null;
  } catch {
    return null;
  }
}

export type PendingModuleCacheWrite = {
  file: string;
  sig: string;
  mod: ModuleIndex;
};

function snapshotBloom(filter: BloomFilter): NonNullable<ModuleCacheEntry["bloom"]> {
  const { size, hashCount } = filter.getMetadata();
  return { bits: filter.toBuffer(), size, hashCount, itemCount: filter.getItemCount() };
}

/** The caller already proved this is the row at the current module signature. */
export function memoryCachedBloomFilter(projectRoot: string, file: string, mod: ModuleIndex): BloomFilter | undefined {
  const entry = memoryCache.peek(normalizePath(projectRoot), file);
  if (entry?.mod !== mod || !entry.bloom) return undefined;
  const { bits, size, hashCount, itemCount } = entry.bloom;
  return BloomFilter.fromBuffer(bits, size, hashCount, itemCount);
}

export function rememberMemoryBloomFilter(
  projectRoot: string,
  file: string,
  mod: ModuleIndex,
  filter: BloomFilter,
): void {
  const entry = memoryCache.peek(normalizePath(projectRoot), file);
  if (entry?.mod === mod) entry.bloom = snapshotBloom(filter);
}

/** Returns false when the disk write did not commit. */
export function writeModulesToCache(
  projectRoot: string,
  writes: readonly PendingModuleCacheWrite[],
  opts?: BuildOptions,
  bloomFilters?: BloomFilterCache,
): boolean {
  if (!writes.length) return true;
  const mode = opts?.cache ?? "off";
  if (mode === "memory") {
    const root = normalizePath(projectRoot);
    for (const write of writes) {
      const filter = bloomFilters?.get(write.file);
      const evicted = memoryCache.set({
        version: PARSED_CACHE_VERSION,
        sig: write.sig,
        mod: write.mod,
        root,
        file: write.file,
        ...(filter ? { bloom: snapshotBloom(filter) } : {}),
      });
      if (evicted) rootsWithEvictedPayloads.set(evicted.root, ++memoryEvictionSerial);
    }
  } else if (mode === "disk") {
    if (!isNodeSqliteUsable()) {
      const error = nodeSqliteUnavailableError() ?? new Error("node:sqlite is unavailable");
      reportMissingNodeSqlite(opts?.logLevel, error);
      return false;
    }
    try {
      const cache = getDiskModuleCache(projectRoot, opts);
      const now = Date.now();
      const preparedWrites: Array<{ file: string; sig: string; payload: Buffer }> = [];
      for (const write of writes) {
        const stored = transformModule(projectRoot, write.mod, true, (file) => cacheRelativePath(projectRoot, file));
        const payload = brotliCompressSync(JSON.stringify(stored), {
          params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 4 },
        });
        preparedWrites.push({
          file: cacheRelativePath(projectRoot, write.file),
          sig: write.sig,
          payload,
        });
      }
      cache.db.transaction(() => {
        for (const item of preparedWrites) {
          cache.write.run(item.file, item.sig, PARSED_CACHE_VERSION, item.payload, now);
        }
      })();
    } catch (error) {
      if (isNodeSqliteUnavailableError(error)) {
        reportMissingNodeSqlite(opts?.logLevel, error);
        return false;
      }
      logWithLevel(opts?.logLevel, "warn", "Warning: Failed to write to cache:", error);
      return false;
    }
  }
  return true;
}

/** A file of the Rust engine, with what names its content if anything does. */
type EngineFactsFile = { file: string; language: string; signature: string | undefined };
type RawEngineFacts = { contentHash: string; facts: Uint8Array };

export type EngineFactsStore = {
  /** Facts for current signatures, and old raw facts that a newly tracked file can still prove. */
  find(files: readonly EngineFactsFile[]): {
    exact: (Uint8Array | undefined)[];
    unsigned?: ReadonlyMap<string, RawEngineFacts>;
  };
  /** Keeps the facts of files in place of what was kept of them before. Each is written before it asks for the next. */
  keep(files: Iterable<EngineFactsFile & { facts: Uint8Array }>): void;
};

/**
 * What the Rust engine keeps of its files for the next process: one row per file, beside the modules of the other
 * engine. A row counts only for the content, the language and the build of the engine that its key names. All of it only
 * saves time, so no failure of the store is one of the build.
 */
export function engineFactsStore(
  projectRoot: string,
  opts: BuildOptions | undefined,
  engineBuild: string,
): EngineFactsStore | undefined {
  if (opts?.cache !== "disk") return undefined;
  const { toRelative } = createRootPathMapper(projectRoot);
  // TypeScript takes a component apart before the engine reads its script, so the facts follow this code as well.
  const keyOf = ({ language, signature }: EngineFactsFile): string =>
    `${signature}:${language}:${engineBuild}:${CORE_ALGORITHM_EPOCH}`;
  const attempt = (use: () => void): void => {
    try {
      use();
    } catch (error) {
      if (isNodeSqliteUnavailableError(error)) return reportMissingNodeSqlite(opts.logLevel, error);
      logWithLevel(opts.logLevel, "warn", "Warning: Failed to use the cache:", error);
      if (isSqliteCorruptionError(error)) removeDiskCacheDatabase(projectRoot, opts);
    }
  };
  return {
    find: (files) => {
      const rows = new Map<string, { sig: string; payload: Uint8Array }>();
      attempt(() => {
        if (!diskModuleCacheExists(projectRoot, opts)) return;
        const found = getDiskModuleCache(projectRoot, opts).loadAll.all(ENGINE_FACTS_VERSION);
        // path-identity: spelling -- A row belongs to the spelling that the listing had when it was written.
        for (const row of found as Array<{ file: string; sig: string; payload: Uint8Array }>) rows.set(row.file, row);
      });
      let unsigned: Map<string, RawEngineFacts> | undefined;
      const exact = files.map((each) => {
        const row = rows.get(toRelative(each.file));
        if (!(row?.payload instanceof Uint8Array) || !each.signature) return undefined;
        if (row.sig === keyOf(each)) return row.payload;
        if (!each.signature.includes(":")) return undefined;
        const contentHash = row.sig.slice(0, row.sig.indexOf(":"));
        if (
          /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(contentHash) &&
          row.sig === keyOf({ ...each, signature: contentHash })
        ) {
          // path-identity: spelling -- The build checks these facts under the same listing spelling.
          (unsigned ??= new Map()).set(each.file, { contentHash, facts: row.payload });
        }
        return undefined;
      });
      return { exact, ...(unsigned ? { unsigned } : {}) };
    },
    keep: (files) => {
      attempt(() => {
        const cache = getDiskModuleCache(projectRoot, opts);
        const now = Date.now();
        cache.db.transaction(() => {
          for (const each of files) {
            cache.write.run(toRelative(each.file), keyOf(each), ENGINE_FACTS_VERSION, each.facts, now);
          }
        })();
      });
    },
  };
}

/** Makes room for a new database where the old one is none any more. */
function removeDiskCacheDatabase(projectRoot: string, opts: BuildOptions): void {
  closeDiskCacheDatabase(projectRoot, opts);
  const file = diskCacheDatabasePath(projectRoot, opts);
  try {
    for (const suffix of ["", "-wal", "-shm"]) fs.rmSync(file + suffix, { force: true });
  } catch {
    // Another process has it open. The next one tries again.
  }
}

/**
 * Delete cache rows. A build uses this in two cases:
 * - Stale importers: delete the rows before the rebuild. A failed rebuild or cache write then cannot leave a row that a later build reuses.
 * - Deleted files: delete the rows after a successful full build. The next unchanged build is then fully warm.
 *
 * Returns false when a disk row could not be deleted. The caller must then keep its previous state.
 */
export function removeModulesFromCache(projectRoot: string, files: readonly string[], opts?: BuildOptions): boolean {
  if (!files.length) return true;
  const mode = opts?.cache ?? "off";
  if (mode === "memory") {
    const root = normalizePath(projectRoot);
    for (const file of files) memoryCache.delete(root, file);
  } else if (mode === "disk") {
    if (!isNodeSqliteUsable()) {
      const error = nodeSqliteUnavailableError() ?? new Error("node:sqlite is unavailable");
      reportMissingNodeSqlite(opts?.logLevel, error);
      return false;
    }
    if (!diskModuleCacheExists(projectRoot, opts)) return true;
    try {
      const cache = getDiskModuleCache(projectRoot, opts);
      cache.db.transaction(() => {
        for (const file of files) cache.remove.run(cacheRelativePath(projectRoot, file));
      })();
    } catch (error) {
      if (isNodeSqliteUnavailableError(error)) {
        reportMissingNodeSqlite(opts?.logLevel, error);
        return false;
      }
      logWithLevel(opts?.logLevel, "warn", "Warning: Failed to remove modules from cache:", error);
      return false;
    }
  }
  return true;
}
