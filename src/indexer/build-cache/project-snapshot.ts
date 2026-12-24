import fsp from "node:fs/promises";
import { createHash } from "node:crypto";
import { isRubyLoadForm } from "../../util/specifiers.js";
import { isOptionalRubyConstant } from "../../util/ruby-tree.js";
import { isAngularJsFileFacts } from "../../languages/frameworks/angularjs.js";
import { brotliCompressSync, brotliDecompressSync, constants as zlibConstants } from "node:zlib";
import path from "node:path";
import type { Edge, EdgeTo, Graph } from "../../types.js";
import { buildGraphAdjacency } from "../../graphs/adjacency.js";
import { buildReferenceCandidateIndex } from "../reference-candidates.js";
import type { ProjectFileInfo } from "../../util/project-files.js";
import { BloomFilter, BloomFilterCache } from "../../util/bloom-filter.js";
import { summarizeAnalysis } from "../../analysis-summary.js";
import type { AnalysisSummary } from "../../analysis-summary.js";
import {
  assertFilePathWithinRoot,
  fileIdentityKey,
  isFilePathWithinRoot,
  normalizePath,
  sortProjectFiles,
} from "../../util/paths.js";
import { removeStaleTempFiles, writeFileAtomically } from "../../util/atomic-file.js";
import { getNativeRuntimeFingerprint } from "../../native/tree-sitter-native.js";
import { logWithLevel } from "../../logging.js";
import { SymbolKind } from "../types.js";
import { callableIdentityWithFile, isCallableIdentity } from "../callable-identity.js";
import { isCsharpNamespaceFacts } from "../../util/csharp-tree.js";
import { isJvmFileFacts } from "../../util/jvm-tree.js";
import { isOptionalInheritedMethodFacts } from "../inherited-method-facts.js";
import type {
  BackendReport,
  BuildOptions,
  ExportEntry,
  ImportBinding,
  ModuleIndex,
  ProjectIndex,
  SymbolDef,
  BuildReport,
} from "../types.js";
import { getImplementationFingerprint, normalizeGraphOptions } from "./options.js";
import {
  cacheAbsolutePath,
  cacheRelativePath,
  createStoredPathResolver,
  loadAllCachedModules,
  moduleRowHasOwner,
  persistExportFromModule,
  rehydrateExportFromModule,
  type FileSignature,
  isOptionalNativeOutcome,
  isOptionalPythonStarNames,
  isOptionalSyntaxProjectionLimit,
  isOptionalRange,
  isParseErrorRange,
  isRange,
} from "./module-cache.js";
import {
  moduleSignatureEnvironment,
  moduleSignatureEnvironmentDigest,
  type ModuleSignatureEnvironment,
} from "./module-signature.js";
import { isScopeManifest, scopeManifestIdentityOf } from "./scope-manifests.js";
import { cacheRoot } from "./location.js";
import { recordCacheCorruption } from "./reports.js";
import type { IndexManifest, ManifestFileEntry } from "./manifest.js";
import { compareCodeUnits } from "../../util/collections.js";
import { expandStarImports, unexpandedModule } from "../expand-star-imports.js";
import {
  isCsharpProjectUsing,
  isCsharpProjectUsingFacts,
  readCsharpProjectUsingFacts,
  csharpProjectUsingFactsIdentity,
  sameCsharpProjectUsingFacts,
  type CsharpProjectUsingFacts,
} from "../../util/csharp-project-usings.js";

const SNAPSHOT_SYMBOL_KINDS = new Set<SymbolKind>(Object.values(SymbolKind));
// The project snapshot embeds the filters that the bloom sidecar also holds, so a change to how a filter tokenizes
// source bumps both versions and neither copy of a filter built the old way is reused.
// Snapshot v14 and bloom sidecar v5: identifier tokens are also stored split at Unicode whitespace.
export const PROJECT_SNAPSHOT_VERSION = 14;
const LEGACY_EMBEDDED_MODULE_SNAPSHOT_VERSION = 10;
export const BLOOM_FILTER_SNAPSHOT_VERSION = 5;
export const BLOOM_FILTER_SNAPSHOT_FILENAME = "bloom-filters.json";

export type BloomFilterSnapshotPayload = {
  version: number;
  projectRoot: string;
  implementationFingerprint: string;
  projectSnapshotIdentity: string;
  fileSignatures: Record<string, SnapshotFileSignature>;
  bloomFilters: Record<string, SerializedBloomFilter>;
};
const BLOOM_FILTER_MIN_SIZE = 1_000;
const BLOOM_FILTER_MAX_SIZE = 1_000_000;
const BLOOM_FILTER_MIN_HASH_COUNT = 1;
const BLOOM_FILTER_MAX_HASH_COUNT = 10;
const SNAPSHOT_TEMP_SUFFIX = ".tmp";
const MAX_SNAPSHOT_CACHE_ENTRIES = 32;

type SnapshotFileIdentity = {
  size: number;
  mtimeMs: number;
  ctimeMs: number;
};

type ParsedSnapshotCacheEntry = {
  identity: SnapshotFileIdentity;
  compressed: Buffer;
  payload: unknown;
};

type TransformedSnapshotCacheEntry = {
  identity: SnapshotFileIdentity;
  root: string;
  payload: unknown;
};
type TransformedSnapshotModulesCacheEntry = {
  identity: SnapshotFileIdentity;
  root: string;
  payload: unknown;
};

const parsedSnapshotCache = new Map<string, ParsedSnapshotCacheEntry>();
const transformedSnapshotCache = new Map<string, TransformedSnapshotCacheEntry>();
const transformedSnapshotModulesCache = new Map<string, TransformedSnapshotModulesCacheEntry>();
const hydratedSnapshotModulesCache = new Map<string, HydratedSnapshotModulesCacheEntry>();

type HydratedSnapshotModulesCacheEntry = {
  identity: SnapshotFileIdentity;
  root: string;
  publicationId: string | undefined;
  /** The options its rows were checked under (`ModuleSignatureEnvironment.options`). */
  rowEnvironment: string | undefined;
  modules: Map<string, ModuleIndex>;
  /** `modules` in listing order, set by the first index load; the file-signature loader never needs the order. */
  listingOrdered?: Map<string, ModuleIndex>;
};

type SerializedBloomFilter = {
  size: number;
  hashCount: number;
  itemCount?: number;
  bitsBase64: string;
};

type ProjectSnapshotModulesPayload = Pick<
  ProjectIndexSnapshotPayload,
  | "version"
  | "filesSignature"
  | "projectRoot"
  | "publicationId"
  | "nativeRuntimeFingerprint"
  | "implementationFingerprint"
  | "modules"
  | "fileSignatures"
  | "unlistedPythonBindings"
  | "rowKeyEnvironment"
>;

type SnapshotFileSignature = {
  sig: string;
  gitSig?: string;
  cacheSig?: string;
  /**
   * In the project snapshot, the key the file's module row has in the snapshot's generation (`snapshotRowKeyer`); none
   * when the signature records no content signature. The bloom sidecar's signatures record none.
   */
  rowKey?: string;
};

export type PersistedBloomFilters = {
  get: (file: string, signature: Pick<FileSignature, "sig" | "gitSig" | "cacheSig">) => BloomFilter | undefined;
};

type SnapshotAnalysisReport = {
  backend?: BackendReport;
};

export type LoadedProjectIndexSnapshot = {
  index: ProjectIndex;
  analysisReport?: SnapshotAnalysisReport;
};

type ProjectIndexSnapshotPayload = {
  version: number;
  filesSignature: string;
  publicationId?: string;
  graph: {
    nodes: string[];
    edges: Graph["edges"];
  };
  modules: ModuleIndex[];
  projectRoot: string;
  languageExtensions?: ProjectIndex["languageExtensions"];
  nativeRuntimeFingerprint: string;
  implementationFingerprint: string;
  projectFiles?: ProjectFileInfo[];
  csharpProjectUsings?: ProjectIndex["csharpProjectUsings"];
  bloomFilters?: Record<string, SerializedBloomFilter>;
  fileSignatures: Record<string, SnapshotFileSignature>;
  analysis?: AnalysisSummary;
  analysisReport?: SnapshotAnalysisReport;
  /**
   * What the snapshot proved about the Python imports bound to files that no manifest entry names: a digest of those
   * bindings, or null when there were none. A snapshot written before the digest existed has neither, and so proves
   * nothing about them: a reader does not trust it (see `provesUnlistedPythonBindings`).
   */
  unlistedPythonBindings?: string | null;
  /**
   * Digest of the resolver and options environment this snapshot accepted. A load must match it and each file's exact
   * `rowKey`. An update can keep a row proved by the previous snapshot if it did not have to extract the file again.
   */
  rowKeyEnvironment?: string;
};

const refreshedSnapshotUsings = new WeakMap<ProjectIndexSnapshotPayload, CsharpProjectUsingFacts[]>();

const PYTHON_SOURCE_FILE = /\.pyi?$/u;

/** What a files signature reads of a manifest entry. */
type SignedManifestEntry = { sig: string; gitSig?: string; sqlCorpusSig?: string };

/** The files that some manifest entries list. The key set is built once the exact key misses, which most projects never do. */
type ListedFiles = { entries: ReadonlyMap<string, unknown>; keys?: Set<string> };

/** Whether `file` is listed: the exact key spells it the way the listing does, and only a miss compares by file identity. */
function isListedFile(listed: ListedFiles, file: string): boolean {
  if (listed.entries.has(file)) return true;
  listed.keys ??= new Set([...listed.entries.keys()].map((entry) => fileIdentityKey(entry)));
  return listed.keys.has(fileIdentityKey(file));
}

/** The module files that no entry lists and that `mod`, a Python module, binds: each `.py` or `.pyi` of its namespace imports. */
function* unlistedPythonTargets(mod: ModuleIndex, listed: ListedFiles): Generator<string> {
  if (!PYTHON_SOURCE_FILE.test(mod.file)) return;
  for (const binding of mod.imports) {
    if (binding.mechanism !== "python" || binding.kind !== "namespace" || typeof binding.resolved !== "string")
      continue;
    // A directory (a PEP 420 namespace package) is no module file: only an unlisted `.py` or `.pyi` is.
    if (!PYTHON_SOURCE_FILE.test(binding.resolved) || isListedFile(listed, binding.resolved)) continue;
    yield binding.resolved;
  }
}

/** An ordinary fallback row has no snapshot evidence for its bindings to unlisted Python files. */
export function unlistedPythonBindingCheck(entries: ReadonlyMap<string, unknown>): (mod: ModuleIndex) => boolean {
  const listed: ListedFiles = { entries };
  return (mod) => !unlistedPythonTargets(mod, listed).next().done;
}

/**
 * The Python imports bound to a module no manifest entry names, as sorted `importer\0target` lines. Extraction reads
 * such a module (an ignored submodule) from the file system, so it decides a binding while no file signature changes.
 */
function unlistedPythonBindings(
  modules: Iterable<ModuleIndex>,
  entries: ReadonlyMap<string, SignedManifestEntry>,
  projectRoot: string | undefined,
): string[] {
  const lines: string[] = [];
  const listed: ListedFiles = { entries };
  const display = (file: string): string => (projectRoot ? cacheRelativePath(projectRoot, file) : file);
  for (const mod of modules) {
    for (const target of unlistedPythonTargets(mod, listed)) lines.push(`${display(mod.file)}\0${display(target)}`);
  }
  return lines.sort(compareCodeUnits);
}

/** A digest of the Python imports bound to a file no manifest entry names, or undefined when the modules bind none. */
export function unlistedPythonBindingsDigest(
  modules: Iterable<ModuleIndex>,
  entries: ReadonlyMap<string, SignedManifestEntry>,
  projectRoot: string | undefined,
): string | undefined {
  const lines = unlistedPythonBindings(modules, entries, projectRoot);
  if (!lines.length) return undefined;
  const hash = createHash("sha256");
  for (const line of lines) hash.update(`${line}\0`);
  return hash.digest("hex");
}

/**
 * What a snapshot of `index` is written under: the files signature (`projectSnapshotFilesSignature`) with the digest of
 * the unlisted Python files the index's imports bound, and that digest, which the snapshot stores so a reader signs the
 * same way without hydrating the modules. `configSignature` is the signature of the config read set the build recorded
 * (`ResolverConfigInputs.signature`), when it read any.
 */
export function signProjectIndexSnapshot(
  index: Pick<ProjectIndex, "byFile">,
  manifestEntries: ReadonlyMap<string, SignedManifestEntry>,
  projectRoot: string,
  configSignature: string | undefined,
): { filesSignature: string; unlistedPythonBindings: string | null } {
  const unlistedPythonBindings =
    unlistedPythonBindingsDigest(index.byFile.values(), manifestEntries, projectRoot) ?? null;
  return {
    filesSignature: projectSnapshotFilesSignature(
      manifestEntries,
      projectRoot,
      configSignature,
      unlistedPythonBindings,
    ),
    unlistedPythonBindings,
  };
}

/**
 * The signature of the files a snapshot was derived from, and of the TypeScript configs it was resolved with
 * (`configSignature`, the signature of the config read set: each config file, every file it extends, and the `extends`
 * targets that did not exist). Files that are not indexed, such as an extended `tsconfig.base.json`, decide what every
 * alias binding resolved to, so a snapshot or a graph built from the same file signatures belongs to one set of
 * configs. A project that read no config signs its files alone, as before. The signature does not depend on the
 * installed-package tree, so a project whose resolver environment is too large to fingerprint signs the same way.
 * `unlistedPythonBindings` (`unlistedPythonBindingsDigest`) names the Python files no entry lists that the snapshot's
 * imports bound: extraction reads them from the file system, so a graph built before such a file appeared or went does
 * not match one built after. Null signs that there were none; undefined is a legacy unsigned snapshot.
 */
export function projectSnapshotFilesSignature(
  entries: ReadonlyMap<string, SignedManifestEntry>,
  projectRoot?: string,
  configSignature?: string,
  unlistedPythonBindings?: string | null,
): string {
  const hash = createHash("sha256");
  for (const [file, entry] of [...entries.entries()].sort(([left], [right]) => compareCodeUnits(left, right))) {
    hash.update(projectRoot ? cacheRelativePath(projectRoot, file) : file);
    hash.update("\0");
    hash.update(entry.sig);
    hash.update("\0");
    hash.update(entry.gitSig ?? "");
    hash.update("\0");
    hash.update(entry.sqlCorpusSig ?? "");
    hash.update("\0");
  }
  if (configSignature) hash.update(`resolverConfig\0${configSignature}\0`);
  if (unlistedPythonBindings !== undefined) hash.update(`unlistedPython\0${unlistedPythonBindings ?? ""}\0`);
  return hash.digest("hex");
}
/**
 * A digest of the scope-manifest identities recorded on the snapshot's file rows (`rowKey`). Under `cacheStrict: false`
 * without Git, a manifest rewrite that keeps its size and mtime leaves `filesSignature` unchanged even after the
 * manifest's content hash forces governed modules to re-extract under a new scope digest. Including those scope digests
 * in the snapshot identity keeps a saved detailed graph from matching the old bindings, while presence-only manifests
 * and ungoverned manifest edits leave every file's scope digest unchanged.
 */
function snapshotScopeManifestsIdentity(
  fileSignatures: Readonly<Record<string, SnapshotFileSignature>>,
  projectRoot: string,
): string {
  const scoped: Array<readonly [file: string, scope: string]> = [];
  for (const [file, signature] of Object.entries(fileSignatures)) {
    if (signature.rowKey === undefined) continue;
    const scope = scopeManifestIdentityOf(signature.rowKey);
    if (scope === undefined) continue;
    const relative = path.isAbsolute(file) ? cacheRelativePath(projectRoot, file) : file;
    scoped.push([relative, scope]);
  }
  if (!scoped.length) return "";
  scoped.sort(([left], [right]) => compareCodeUnits(left, right));
  const hash = createHash("sha256");
  for (const [file, scope] of scoped) {
    hash.update(file);
    hash.update("\0");
    hash.update(scope);
    hash.update("\0");
  }
  return hash.digest("hex");
}

export function createProjectSnapshotIdentity(
  filesSignature: string,
  opts: BuildOptions | undefined,
  csharpProjectUsings?: ProjectIndex["csharpProjectUsings"],
  scopeManifestsIdentity = "",
  resolverEnvironmentFingerprint?: string | null,
): string {
  const hash = createHash("sha256");
  hash.update("project-index-snapshot-identity-v3");
  hash.update("\0");
  hash.update(filesSignature);
  hash.update("\0");
  hash.update(csharpProjectUsingFactsIdentity(csharpProjectUsings));
  hash.update("\0");
  if (scopeManifestsIdentity) {
    hash.update(scopeManifestsIdentity);
    hash.update("\0");
  }
  // A manifest edit that keeps every file's signature (same size, restored mtime) still changes how files resolve, and
  // the fingerprint covers each such input. Without it, a detailed graph saved under the edited resolution would match
  // the restored bytes.
  if (resolverEnvironmentFingerprint) {
    hash.update("resolver");
    hash.update("\0");
    hash.update(resolverEnvironmentFingerprint);
    hash.update("\0");
  }
  hash.update(JSON.stringify(normalizeGraphOptions(opts?.graph)));
  hash.update("\0");
  hash.update(getNativeRuntimeFingerprint());
  hash.update("\0");
  hash.update(getImplementationFingerprint());
  return hash.digest("hex");
}

function serializedProjectRoot(projectRoot: string): string {
  return normalizePath(path.resolve(projectRoot));
}

/**
 * The path map of one snapshot transform. Restoring resolves each distinct stored path once, so a map serves one
 * transform only (see `createStoredPathResolver`).
 */
function snapshotPathMap(root: string, toRelative: boolean): (value: string) => string {
  if (!toRelative) return createStoredPathResolver(root);
  return (value) => (path.isAbsolute(value) ? cacheRelativePath(root, value) : value);
}

function transformModule(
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
      ...(binding.pythonAmbiguousFiles ? { pythonAmbiguousFiles: binding.pythonAmbiguousFiles.map(mapPath) } : {}),
      ...(binding.kind === "star" && binding.jvmPackageFiles
        ? { jvmPackageFiles: binding.jvmPackageFiles.map(mapPath) }
        : {}),
    })),
  };
}

function transformSnapshotAnalysisReport(
  root: string,
  persistedProjectRoot: string,
  report: SnapshotAnalysisReport,
  toRelative: boolean,
  mapPath: (value: string) => string,
): SnapshotAnalysisReport {
  const reportFile = (file: string): string => {
    if (file === "unknown") return file;
    if (
      !toRelative &&
      path.isAbsolute(file) &&
      !isFilePathWithinRoot(root, file) &&
      isFilePathWithinRoot(persistedProjectRoot, file)
    ) {
      return mapPath(cacheRelativePath(persistedProjectRoot, file));
    }
    return mapPath(file);
  };
  const transformed: SnapshotAnalysisReport = {};
  if (report.backend) {
    const backend: BackendReport = {
      ...report.backend,
      native: {
        ...report.backend.native,
        errors: report.backend.native.errors.map((error) => ({ ...error, file: reportFile(error.file) })),
      },
    };
    if (report.backend.parser) {
      backend.parser = {
        ...report.backend.parser,
        files: report.backend.parser.files.map((entry) => ({
          ...entry,
          file: reportFile(entry.file),
        })),
      };
    }
    transformed.backend = backend;
  }
  return transformed;
}

function transformSnapshotPaths(
  payload: ProjectIndexSnapshotPayload,
  root: string,
  toRelative: boolean,
): ProjectIndexSnapshotPayload {
  const mapPath = snapshotPathMap(root, toRelative);
  const bloomFilters = payload.bloomFilters
    ? Object.fromEntries(Object.entries(payload.bloomFilters).map(([file, filter]) => [mapPath(file), filter]))
    : undefined;
  const fileSignatures = Object.fromEntries(
    Object.entries(payload.fileSignatures ?? {}).map(([file, signature]) => [mapPath(file), signature]),
  );
  const transformed: ProjectIndexSnapshotPayload = {
    ...payload,
    graph: {
      nodes: payload.graph.nodes.map((node) => mapPath(node)),
      edges: payload.graph.edges.map((edge) => ({
        ...edge,
        from: mapPath(edge.from),
        to: edge.to.type === "file" ? { ...edge.to, path: mapPath(edge.to.path) } : edge.to,
      })),
    },
    modules: payload.modules.map((module) => transformModule(root, module, toRelative, mapPath)),
    ...(payload.projectFiles
      ? {
          projectFiles: payload.projectFiles.map((file) => ({
            ...file,
            path: mapPath(file.path),
            projectRoot: mapPath(file.projectRoot),
          })),
        }
      : {}),
    ...(bloomFilters ? { bloomFilters } : {}),
    fileSignatures,
  };
  if (payload.analysisReport) {
    transformed.analysisReport = transformSnapshotAnalysisReport(
      root,
      payload.projectRoot,
      payload.analysisReport,
      toRelative,
      mapPath,
    );
  }
  return transformed;
}
function migrateProjectSnapshotPayload(value: unknown, currentRoot: string): unknown {
  if (!value || typeof value !== "object" || Array.isArray(value)) return value;
  const payload = value as Partial<ProjectIndexSnapshotPayload>;
  if ((payload.version !== 4 && payload.version !== 5) || typeof payload.projectRoot !== "string") return value;
  const relative = transformSnapshotPaths(value as ProjectIndexSnapshotPayload, payload.projectRoot, true);
  const migrated = transformSnapshotPaths(relative, currentRoot, false);
  migrated.version = PROJECT_SNAPSHOT_VERSION;
  migrated.projectRoot = serializedProjectRoot(currentRoot);
  // Git-aware metadata discovery changed after v5. Keep reusable graph data, but rebuild this
  // derived field under current ignore rules before the migrated snapshot is reused.
  delete migrated.projectFiles;
  return migrated;
}

function sameSnapshotFileIdentity(left: SnapshotFileIdentity, right: SnapshotFileIdentity): boolean {
  return left.size === right.size && left.mtimeMs === right.mtimeMs && left.ctimeMs === right.ctimeMs;
}

async function snapshotFileIdentity(snapshotPath: string): Promise<SnapshotFileIdentity> {
  const stat = await fsp.stat(snapshotPath);
  return {
    size: stat.size,
    mtimeMs: stat.mtimeMs,
    ctimeMs: stat.ctimeMs,
  };
}

function isSnapshotTempName(name: string, snapshotName: string): boolean {
  const prefix = `.${snapshotName}.`;
  if (!name.startsWith(prefix) || !name.endsWith(SNAPSHOT_TEMP_SUFFIX)) return false;
  const marker = name.slice(prefix.length, -SNAPSHOT_TEMP_SUFFIX.length);
  return /^\d+\.[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u.test(marker);
}

export async function writeSnapshotAtomically(snapshotPath: string, data: Buffer): Promise<void> {
  const snapshotDirectory = path.dirname(snapshotPath);
  await fsp.mkdir(snapshotDirectory, { recursive: true });
  const snapshotName = path.basename(snapshotPath);
  await removeStaleTempFiles(
    snapshotDirectory,
    (entry) => entry.isFile() && isSnapshotTempName(entry.name, snapshotName),
  );
  await writeFileAtomically(snapshotPath, data);
}

function setBoundedSnapshotCache<K, V>(cache: Map<K, V>, key: K, value: V): void {
  cache.delete(key);
  cache.set(key, value);
  while (cache.size > MAX_SNAPSHOT_CACHE_ENTRIES) {
    const oldestKey = cache.keys().next().value as K | undefined;
    if (oldestKey === undefined) break;
    cache.delete(oldestKey);
  }
}

function freezeSnapshotPayload<T>(value: T): T {
  if (!value || typeof value !== "object") return value;
  Object.freeze(value);
  for (const child of Object.values(value)) freezeSnapshotPayload(child);
  return value;
}

function decodeSnapshotPayload(compressed: Buffer): unknown {
  return JSON.parse(brotliDecompressSync(compressed).toString("utf8")) as unknown;
}

export function recordSnapshotInvalidation(artifact: string, reason: string, logLevel: BuildOptions["logLevel"]): void {
  logWithLevel(logLevel, "debug", `Cache artifact invalidated ${artifact}: ${reason}`);
}
export function isMissingArtifactError(error: unknown): boolean {
  return !!error && typeof error === "object" && "code" in error && error.code === "ENOENT";
}

async function readParsedSnapshot(snapshotPath: string): Promise<{ identity: SnapshotFileIdentity; payload: unknown }> {
  const before = await snapshotFileIdentity(snapshotPath);
  const cached = parsedSnapshotCache.get(snapshotPath);
  if (cached && sameSnapshotFileIdentity(cached.identity, before)) {
    setBoundedSnapshotCache(parsedSnapshotCache, snapshotPath, cached);
    return { identity: cached.identity, payload: cached.payload };
  }
  const compressed = Buffer.from(await fsp.readFile(snapshotPath));
  const payload = decodeSnapshotPayload(compressed);
  const after = await snapshotFileIdentity(snapshotPath);
  const entry = { identity: before, compressed, payload };
  if (sameSnapshotFileIdentity(before, after)) {
    setBoundedSnapshotCache(parsedSnapshotCache, snapshotPath, entry);
  } else {
    parsedSnapshotCache.delete(snapshotPath);
  }
  return { identity: before, payload };
}

function transformCachedProjectSnapshot(
  snapshotPath: string,
  identity: SnapshotFileIdentity,
  rawPayload: unknown,
  projectRoot: string,
): unknown {
  const cached = transformedSnapshotCache.get(snapshotPath);
  if (cached && cached.root === projectRoot && sameSnapshotFileIdentity(cached.identity, identity)) {
    setBoundedSnapshotCache(transformedSnapshotCache, snapshotPath, cached);
    return cached.payload;
  }
  const migratedPayload = migrateProjectSnapshotPayload(rawPayload, projectRoot);
  const payload =
    migratedPayload && typeof migratedPayload === "object" && !Array.isArray(migratedPayload)
      ? transformSnapshotPaths(migratedPayload as ProjectIndexSnapshotPayload, projectRoot, false)
      : migratedPayload;
  const immutablePayload = freezeSnapshotPayload(payload);
  setBoundedSnapshotCache(transformedSnapshotCache, snapshotPath, {
    identity,
    root: projectRoot,
    payload: immutablePayload,
  });
  return immutablePayload;
}

function transformCachedProjectSnapshotModules(
  snapshotPath: string,
  identity: SnapshotFileIdentity,
  rawPayload: unknown,
  projectRoot: string,
): unknown {
  const cached = transformedSnapshotModulesCache.get(snapshotPath);
  if (cached && cached.root === projectRoot && sameSnapshotFileIdentity(cached.identity, identity)) {
    setBoundedSnapshotCache(transformedSnapshotModulesCache, snapshotPath, cached);
    return cached.payload;
  }
  const migratedPayload = migrateProjectSnapshotPayload(rawPayload, projectRoot);
  if (!migratedPayload || typeof migratedPayload !== "object" || Array.isArray(migratedPayload)) {
    return migratedPayload;
  }
  const payload = migratedPayload as Partial<ProjectIndexSnapshotPayload>;
  if (!Array.isArray(payload.modules) || !payload.fileSignatures || typeof payload.fileSignatures !== "object") {
    return migratedPayload;
  }
  const mapPath = createStoredPathResolver(projectRoot);
  const modules = payload.modules.map((module) => transformModule(projectRoot, module, false, mapPath));
  const fileSignatures: Record<string, SnapshotFileSignature> = {};
  for (const [file, signature] of Object.entries(payload.fileSignatures)) {
    fileSignatures[mapPath(file)] = signature;
  }
  const transformed: ProjectSnapshotModulesPayload = {
    version: payload.version ?? PROJECT_SNAPSHOT_VERSION,
    filesSignature: payload.filesSignature ?? "",
    projectRoot: serializedProjectRoot(projectRoot),
    ...(payload.publicationId !== undefined ? { publicationId: payload.publicationId } : {}),
    nativeRuntimeFingerprint: payload.nativeRuntimeFingerprint ?? "",
    implementationFingerprint: payload.implementationFingerprint ?? "",
    modules,
    fileSignatures,
    ...(payload.unlistedPythonBindings !== undefined ? { unlistedPythonBindings: payload.unlistedPythonBindings } : {}),
    ...(payload.rowKeyEnvironment !== undefined ? { rowKeyEnvironment: payload.rowKeyEnvironment } : {}),
  };
  const immutablePayload = freezeSnapshotPayload(transformed);
  setBoundedSnapshotCache(transformedSnapshotModulesCache, snapshotPath, {
    identity,
    root: projectRoot,
    payload: immutablePayload,
  });
  return immutablePayload;
}

function projectIndexManifestEntries(
  entries: ReadonlyMap<string, ManifestFileEntry>,
): Map<string, { sig: string; gitSig?: string }> {
  return new Map(
    Array.from(entries, ([file, entry]) => [
      file,
      {
        sig: entry.sig,
        ...(entry.gitSig ? { gitSig: entry.gitSig } : {}),
      },
    ]),
  );
}

function snapshotIdentityMatches(payload: Partial<ProjectIndexSnapshotPayload>, filesSignature: string): boolean {
  return (
    payload.filesSignature === filesSignature &&
    payload.nativeRuntimeFingerprint === getNativeRuntimeFingerprint() &&
    payload.implementationFingerprint === getImplementationFingerprint()
  );
}

type SnapshotManifest = Readonly<Pick<IndexManifest, "publicationId" | "files">>;

/** An earlier or later snapshot is not part of this manifest, even when the files have the same signatures. */
function snapshotMatchesPublication(
  payload: Partial<ProjectSnapshotModulesPayload>,
  manifest: SnapshotManifest,
): boolean {
  return !!manifest.publicationId && payload.publicationId === manifest.publicationId;
}

/** Legacy snapshots proved nothing about imports bound to unlisted Python files. */
function provesUnlistedPythonBindings(payload: Partial<ProjectIndexSnapshotPayload>): boolean {
  return payload.unlistedPythonBindings !== undefined;
}

function hasSnapshotGraphStructure(value: unknown): value is { nodes: string[]; edges: unknown[] } {
  if (!value || typeof value !== "object") return false;
  const graph = value as { nodes?: unknown[]; edges?: unknown[] };
  return (
    Array.isArray(graph.nodes) && graph.nodes.every((node) => typeof node === "string") && Array.isArray(graph.edges)
  );
}

/**
 * The index the project snapshot holds for the current manifest. A module row must also match its manifest owner,
 * recorded key and resolver environment. Reading the snapshot does not compute module keys.
 */
export async function tryLoadProjectIndexSnapshot(
  projectRoot: string,
  opts: BuildOptions | undefined,
  manifest: SnapshotManifest,
  report?: BuildReport,
  configSignature?: string,
  resolverEnvironmentFingerprint?: string | null,
): Promise<LoadedProjectIndexSnapshot | null> {
  if ((opts?.cache ?? "off") !== "disk") return null;
  try {
    const snapshotPath = projectSnapshotPath(projectRoot, opts);
    const parsedSnapshot = await readParsedSnapshot(snapshotPath);
    const payload = transformCachedProjectSnapshot(
      snapshotPath,
      parsedSnapshot.identity,
      parsedSnapshot.payload,
      projectRoot,
    );
    if (!isProjectIndexSnapshotPayload(payload)) {
      recordCacheCorruption(
        report,
        projectSnapshotPath(projectRoot, opts),
        "invalid project snapshot payload",
        opts?.logLevel,
      );
      return null;
    }
    if (!snapshotMatchesPublication(payload, manifest)) {
      recordSnapshotInvalidation(snapshotPath, "project snapshot publication mismatch", opts?.logLevel);
      return null;
    }
    if (!provesUnlistedPythonBindings(payload)) {
      recordSnapshotInvalidation(
        snapshotPath,
        "project snapshot did not sign its unlisted Python bindings",
        opts?.logLevel,
      );
      return null;
    }
    const manifestEntries = new Map(Object.entries(manifest.files));
    const filesSignature = projectSnapshotFilesSignature(
      manifestEntries,
      projectRoot,
      configSignature,
      payload.unlistedPythonBindings,
    );
    if (!snapshotIdentityMatches(payload, filesSignature)) {
      recordSnapshotInvalidation(
        projectSnapshotPath(projectRoot, opts),
        "project snapshot identity mismatch",
        opts?.logLevel,
      );
      return null;
    }
    const graph: Graph = {
      nodes: new Set(payload.graph.nodes),
      edges: payload.graph.edges,
    };
    const hydratedModules = collectSnapshotModules(
      projectRoot,
      opts,
      payload,
      manifest,
      snapshotPath,
      parsedSnapshot.identity,
      moduleSignatureEnvironment(opts, resolverEnvironmentFingerprint),
    );
    if (!hydratedModules || !thinSnapshotModulesComplete(payload, hydratedModules)) {
      recordSnapshotInvalidation(snapshotPath, "thin snapshot lacks a module row of its generation", opts?.logLevel);
      return null;
    }
    const modules = orderSnapshotModules(snapshotPath, hydratedModules, payload);
    let csharpProjectUsings = refreshedSnapshotUsings.get(payload) ?? payload.csharpProjectUsings;
    const csharpFiles: string[] = [];
    for (const mod of modules.values()) {
      if (mod.csharpNamespaceFacts) csharpFiles.push(mod.file);
    }
    if (csharpFiles.length) {
      const currentUsings = await readCsharpProjectUsingFacts(
        projectRoot,
        csharpFiles,
        opts?.languageExtensions,
        csharpProjectUsings,
      );
      if (!sameCsharpProjectUsingFacts(currentUsings, csharpProjectUsings ?? [])) {
        recordSnapshotInvalidation(snapshotPath, "C# project Using items changed", opts?.logLevel);
        return null;
      }
      refreshedSnapshotUsings.set(payload, currentUsings);
      csharpProjectUsings = currentUsings;
    }
    const shouldHydrateBloomFilters = opts?.useBloomFilters ?? true;
    const index: ProjectIndex = {
      graph,
      graphAdjacency: buildGraphAdjacency(graph),
      modules,
      byFile: modules,
      projectRoot: serializedProjectRoot(projectRoot),
      ...(payload.languageExtensions ? { languageExtensions: payload.languageExtensions } : {}),
      exportCache: new Map(),
      scopeCache: new Map(),
      ...(shouldHydrateBloomFilters && payload.bloomFilters
        ? { bloomFilters: deserializeBloomFilterCache(payload.bloomFilters, projectRoot) }
        : {}),
      ...(payload.projectFiles ? { projectFiles: payload.projectFiles } : {}),
      ...(csharpProjectUsings ? { csharpProjectUsings } : {}),
      referenceCandidates: buildReferenceCandidateIndex(modules),
      ...(opts?.cache ? { cacheMode: opts.cache, cacheRootDir: cacheRoot(projectRoot, opts) } : {}),
      manifestEntries: projectIndexManifestEntries(manifestEntries),
      projectSnapshotIdentity: createProjectSnapshotIdentity(
        filesSignature,
        opts,
        csharpProjectUsings,
        snapshotScopeManifestsIdentity(payload.fileSignatures, projectRoot),
        resolverEnvironmentFingerprint,
      ),
    };
    return {
      index: {
        ...index,
        ...(payload.analysis ? { analysis: payload.analysis } : {}),
      },
      ...(payload.analysisReport ? { analysisReport: payload.analysisReport } : {}),
    };
  } catch (error) {
    if (!isMissingArtifactError(error)) {
      recordCacheCorruption(report, projectSnapshotPath(projectRoot, opts), String(error), opts?.logLevel);
    }
    return null;
  }
}

/** Reuse project-level package-manifest edges without hydrating the whole previous graph. */
export async function tryLoadWorkspaceManifestEdgesFromSnapshot(
  projectRoot: string,
  opts: BuildOptions | undefined,
  manifest: SnapshotManifest,
  report?: BuildReport,
  configSignature?: string,
): Promise<Edge[] | null> {
  if ((opts?.cache ?? "off") !== "disk") return null;
  const snapshotPath = projectSnapshotPath(projectRoot, opts);
  try {
    const parsed = await readParsedSnapshot(snapshotPath);
    const migrated = migrateProjectSnapshotPayload(parsed.payload, projectRoot);
    if (!migrated || typeof migrated !== "object" || Array.isArray(migrated)) return null;
    const payload = migrated as Partial<ProjectIndexSnapshotPayload>;
    if (
      !isSupportedProjectSnapshotVersion(payload.version) ||
      !snapshotMatchesPublication(payload, manifest) ||
      !provesUnlistedPythonBindings(payload) ||
      !snapshotIdentityMatches(
        payload,
        projectSnapshotFilesSignature(
          new Map(Object.entries(manifest.files)),
          projectRoot,
          configSignature,
          payload.unlistedPythonBindings,
        ),
      ) ||
      !hasSnapshotGraphStructure(payload.graph)
    ) {
      return null;
    }
    const result: Edge[] = [];
    const mapPath = createStoredPathResolver(projectRoot);
    for (const edge of payload.graph.edges) {
      if (!isGraphEdge(edge)) return null;
      if (path.basename(edge.from) !== "package.json" || edge.to.type !== "file") continue;
      if (path.basename(edge.to.path) !== "package.json") continue;
      result.push({
        ...edge,
        from: mapPath(edge.from),
        to: { ...edge.to, path: mapPath(edge.to.path) },
      });
    }
    return result;
  } catch (error) {
    if (!isMissingArtifactError(error)) recordCacheCorruption(report, snapshotPath, String(error), opts?.logLevel);
    return null;
  }
}
/**
 * The signature fields a snapshot comparison reads. `cacheSig` is optional here even
 * though `FileSignature` requires it: manifest entries can predate it, and
 * `snapshotSignatureMatches` already branches on its absence.
 */
export type SnapshotComparableSignature = Pick<FileSignature, "sig" | "gitSig"> & { cacheSig?: string | undefined };

type LoadedProjectSnapshotModules = {
  modules: Map<string, ModuleIndex>;
  /** The exact key of a reused SQLite row, never a key for an embedded module. */
  rowKeyOf: ((key: string) => string | undefined) | undefined;
  sameStatScopeChange: boolean;
};

function hasSameStatScopeChange(
  file: string,
  previous: SnapshotFileSignature | undefined,
  current: SnapshotComparableSignature,
): boolean {
  if (!previous || previous.gitSig || current.gitSig || previous.sig !== current.sig) return false;
  const before = previous.cacheSig;
  const after = current.cacheSig;
  if (!before || before === previous.sig || !after || after === current.sig) return false;
  return before !== after && isScopeManifest(file);
}

/**
 * Load only modules and signatures from the manifest's snapshot. Path transforms avoid cloning the graph and project
 * metadata. An unsigned or superseded snapshot cannot lend its bindings to a new publication.
 */
export async function tryLoadProjectSnapshotModules(
  projectRoot: string,
  opts: BuildOptions | undefined,
  manifest: SnapshotManifest,
  fileSignatures: ReadonlyMap<string, SnapshotComparableSignature>,
  report?: BuildReport,
  resolverEnvironmentFingerprint?: string | null,
): Promise<LoadedProjectSnapshotModules | null> {
  if ((opts?.cache ?? "off") !== "disk") return null;
  try {
    const parsedSnapshot = await readParsedSnapshot(projectSnapshotPath(projectRoot, opts));
    const payload = transformCachedProjectSnapshotModules(
      projectSnapshotPath(projectRoot, opts),
      parsedSnapshot.identity,
      parsedSnapshot.payload,
      projectRoot,
    );
    const nativeRuntimeFingerprint = getNativeRuntimeFingerprint();
    const implementationFingerprint = getImplementationFingerprint();
    if (!isProjectSnapshotModulesPayload(payload)) {
      recordCacheCorruption(
        report,
        projectSnapshotPath(projectRoot, opts),
        "invalid project snapshot payload",
        opts?.logLevel,
      );
      return null;
    }
    if (
      !snapshotMatchesPublication(payload, manifest) ||
      !provesUnlistedPythonBindings(payload) ||
      payload.nativeRuntimeFingerprint !== nativeRuntimeFingerprint ||
      payload.implementationFingerprint !== implementationFingerprint
    ) {
      recordSnapshotInvalidation(
        projectSnapshotPath(projectRoot, opts),
        "project snapshot identity mismatch",
        opts?.logLevel,
      );
      return null;
    }
    const normalizedFileSignatures = new Map(
      Object.entries(payload.fileSignatures).map(([file, signature]) => [fileIdentityKey(file), signature]),
    );
    const checksWeakSignatures = !(opts?.cacheStrict ?? true);
    let sameStatScopeChange = false;
    const normalizedCurrentSignatures = new Map(
      Array.from(fileSignatures, ([file, signature]) => {
        const key = fileIdentityKey(file);
        if (checksWeakSignatures && !sameStatScopeChange) {
          sameStatScopeChange = hasSameStatScopeChange(file, normalizedFileSignatures.get(key), signature);
        }
        return [key, signature];
      }),
    );
    const snapshotPath = projectSnapshotPath(projectRoot, opts);
    const rowEnvironment = moduleSignatureEnvironment(opts, resolverEnvironmentFingerprint);
    const candidates = collectSnapshotModules(
      projectRoot,
      opts,
      payload,
      manifest,
      snapshotPath,
      parsedSnapshot.identity,
      rowEnvironment,
    );
    if (!candidates) return { modules: new Map(), rowKeyOf: undefined, sameStatScopeChange: false };
    const modules = new Map<string, ModuleIndex>();
    for (const [moduleKey, mod] of candidates) {
      const signature = normalizedCurrentSignatures.get(moduleKey);
      const snapshotSignature = normalizedFileSignatures.get(moduleKey);
      if (!signature || !snapshotSignature || !snapshotSignatureMatches(snapshotSignature, signature)) continue;
      modules.set(moduleKey, mod);
    }
    // In a thin snapshot, candidates other than its embedded modules came from verified SQLite rows.
    const provedRows = modules.size && snapshotHydratesModulesFromDisk(payload.version);
    const embedded =
      provedRows && payload.modules.length
        ? new Set(payload.modules.map((mod) => fileIdentityKey(mod.file)))
        : undefined;
    const rowKeyOf = provedRows
      ? (key: string) => {
          if (modules.has(key) && !embedded?.has(key)) return normalizedFileSignatures.get(key)?.rowKey;
          return undefined;
        }
      : undefined;
    return { modules, rowKeyOf, sameStatScopeChange };
  } catch (error) {
    if (!isMissingArtifactError(error)) {
      recordCacheCorruption(report, projectSnapshotPath(projectRoot, opts), String(error), opts?.logLevel);
    }
    return null;
  }
}

export async function tryLoadPersistedBloomFilters(
  projectRoot: string,
  opts: BuildOptions | undefined,
  report?: BuildReport,
): Promise<PersistedBloomFilters | null> {
  if ((opts?.cache ?? "off") !== "disk" || (opts?.useBloomFilters ?? true) === false) return null;
  try {
    const sidecarPath = bloomFilterSnapshotPath(projectRoot, opts);
    const sidecarParsed = (await readParsedSnapshot(sidecarPath)).payload;
    const sidecarBloom = persistedBloomFiltersFromSidecar(sidecarParsed, projectRoot);
    if (sidecarBloom) {
      return createPersistedBloomFilters(sidecarBloom.bloomFilters, sidecarBloom.fileSignatures, projectRoot);
    }
    const sidecar = sidecarParsed as Partial<BloomFilterSnapshotPayload>;
    const identityMismatch =
      isUnknownRecord(sidecarParsed) &&
      (sidecar.version !== BLOOM_FILTER_SNAPSHOT_VERSION ||
        sidecar.implementationFingerprint !== getImplementationFingerprint() ||
        typeof sidecar.projectSnapshotIdentity !== "string");
    if (identityMismatch) {
      recordSnapshotInvalidation(sidecarPath, "bloom filter identity mismatch", opts?.logLevel);
    } else {
      recordCacheCorruption(report, sidecarPath, "invalid bloom filter payload", opts?.logLevel);
    }
  } catch (error) {
    const isMissing = error && typeof error === "object" && "code" in error && error.code === "ENOENT";
    if (!isMissing) {
      recordCacheCorruption(report, bloomFilterSnapshotPath(projectRoot, opts), String(error), opts?.logLevel);
    }
  }
  try {
    const payload = (await readParsedSnapshot(projectSnapshotPath(projectRoot, opts))).payload;
    const bloomFilters = persistedBloomFiltersFromSnapshot(payload, projectRoot);
    if (!bloomFilters) return null;
    return createPersistedBloomFilters(bloomFilters.bloomFilters, bloomFilters.fileSignatures, projectRoot);
  } catch (error) {
    const isMissing = error && typeof error === "object" && "code" in error && error.code === "ENOENT";
    if (!isMissing) {
      recordCacheCorruption(report, projectSnapshotPath(projectRoot, opts), String(error), opts?.logLevel);
    }
    return null;
  }
}

function persistedBloomFiltersFromSidecar(
  value: unknown,
  _projectRoot: string,
): Pick<BloomFilterSnapshotPayload, "bloomFilters" | "fileSignatures"> | null {
  if (!value || typeof value !== "object") return null;
  const payload = value as Partial<BloomFilterSnapshotPayload>;
  if (
    payload.version !== BLOOM_FILTER_SNAPSHOT_VERSION ||
    typeof payload.projectRoot !== "string" ||
    payload.implementationFingerprint !== getImplementationFingerprint() ||
    typeof payload.projectSnapshotIdentity !== "string" ||
    !/^[a-f0-9]{64}$/.test(payload.projectSnapshotIdentity)
  ) {
    return null;
  }
  const bloomFilters = payload.bloomFilters;
  const fileSignatures = payload.fileSignatures;
  if (!isSerializedBloomFilterRecord(bloomFilters) || !isSnapshotFileSignatureRecord(fileSignatures)) {
    return null;
  }
  return { bloomFilters, fileSignatures };
}

/** Light validation for bloom hydration: snapshot version, root identity, and bloom section only. */
function persistedBloomFiltersFromSnapshot(
  value: unknown,
  projectRoot: string,
): {
  bloomFilters: Record<string, SerializedBloomFilter>;
  fileSignatures: Record<string, SnapshotFileSignature>;
} | null {
  const migrated = migrateProjectSnapshotPayload(value, projectRoot);
  if (!migrated || typeof migrated !== "object") return null;
  const payload = migrated as Partial<ProjectIndexSnapshotPayload>;
  if (
    !isSupportedProjectSnapshotVersion(payload.version) ||
    typeof payload.projectRoot !== "string" ||
    payload.implementationFingerprint !== getImplementationFingerprint()
  ) {
    return null;
  }
  const bloomFilters = payload.bloomFilters;
  const fileSignatures = payload.fileSignatures;
  if (!isSerializedBloomFilterRecord(bloomFilters) || !isSnapshotFileSignatureRecord(fileSignatures)) {
    return null;
  }
  return { bloomFilters, fileSignatures };
}

function createPersistedBloomFilters(
  bloomFilters: Record<string, SerializedBloomFilter>,
  fileSignatures: Record<string, SnapshotFileSignature>,
  projectRoot: string,
): PersistedBloomFilters {
  const filters = deserializeBloomFilterCache(bloomFilters, projectRoot);
  const signatures = new Map<string, SnapshotFileSignature>(
    Object.entries(fileSignatures).map(([file, signature]) => [
      fileIdentityKey(cacheAbsolutePath(projectRoot, file)),
      signature,
    ]),
  );
  return {
    get: (file, signature) => {
      const persistedSignature = signatures.get(fileIdentityKey(file));
      if (!persistedSignature || !snapshotSignatureMatches(persistedSignature, signature)) return undefined;
      return filters.get(file);
    },
  };
}

function isSupportedProjectSnapshotVersion(version: unknown): boolean {
  return version === PROJECT_SNAPSHOT_VERSION || version === LEGACY_EMBEDDED_MODULE_SNAPSHOT_VERSION;
}

function snapshotHydratesModulesFromDisk(version: number): boolean {
  return version === PROJECT_SNAPSHOT_VERSION;
}

/**
 * Embed only modules without a recorded row. A missing or overwritten recorded row is a miss at hydration time.
 * In particular, a degraded module may have a reusable row; embedding a second copy would lose its row on reuse.
 */
function modulesForThinSnapshot(index: ProjectIndex, rowKeys: ReadonlyMap<string, string> | undefined): ModuleIndex[] {
  // Star-import names come from other files, so a load expands each embedded module again.
  const modules: ModuleIndex[] = [];
  for (const [key, mod] of index.byFile) {
    if (!rowKeys?.has(key)) modules.push(unexpandedModule(mod));
  }
  return modules;
}

/**
 * The modules of the snapshot's files in listing order (see `sortProjectFiles`), then any module of no listed file,
 * such as a JSON file only an import names, as stored. Embedded modules and cache rows load in different orders, and
 * a row's place follows when it was last written, so the loaded map is not in the order a full build lists them. The
 * order is kept with the hydrated entry, so only the first index load of a snapshot sorts.
 */
function orderSnapshotModules(
  snapshotPath: string,
  modules: Map<string, ModuleIndex>,
  payload: ProjectSnapshotModulesPayload,
): Map<string, ModuleIndex> {
  const entry = hydratedSnapshotModulesCache.get(snapshotPath);
  const hydrated = entry?.modules === modules ? entry : undefined;
  if (hydrated?.listingOrdered) return hydrated.listingOrdered;
  const ordered = new Map<string, ModuleIndex>();
  for (const file of sortProjectFiles(Object.keys(payload.fileSignatures))) {
    const key = fileIdentityKey(file);
    const mod = modules.get(key);
    if (mod) ordered.set(key, mod);
  }
  for (const [key, mod] of modules) {
    if (!ordered.has(key)) ordered.set(key, mod);
  }
  if (hydrated) hydrated.listingOrdered = ordered;
  return ordered;
}

/**
 * Read the row keys recorded by this publication without rebuilding their content, option or scope components.
 * The manifest authorizes each owner, not just the snapshot that names it.
 */
function generationRowKeys(
  payload: ProjectSnapshotModulesPayload,
  manifest: SnapshotManifest,
  environment: ModuleSignatureEnvironment,
): ReadonlyMap<string, string> {
  const keys = new Map<string, string>();
  if (payload.rowKeyEnvironment !== moduleSignatureEnvironmentDigest(environment)) return keys;
  for (const [file, signature] of Object.entries(payload.fileSignatures)) {
    // path-identity: spelling -- A matching publication wrote both files with the same listed spelling.
    if (signature.rowKey !== undefined && moduleRowHasOwner(signature.rowKey, manifest.files[file]?.rowOwner)) {
      keys.set(fileIdentityKey(file), signature.rowKey);
    }
  }
  return keys;
}

function collectSnapshotModules(
  projectRoot: string,
  opts: BuildOptions | undefined,
  payload: ProjectSnapshotModulesPayload,
  manifest: SnapshotManifest,
  snapshotPath: string,
  identity: SnapshotFileIdentity,
  rowEnvironment: ModuleSignatureEnvironment,
): Map<string, ModuleIndex> | null {
  const cached = hydratedSnapshotModulesCache.get(snapshotPath);
  if (
    cached &&
    cached.root === projectRoot &&
    cached.publicationId === payload.publicationId &&
    cached.rowEnvironment === rowEnvironment.options &&
    sameSnapshotFileIdentity(cached.identity, identity)
  ) {
    setBoundedSnapshotCache(hydratedSnapshotModulesCache, snapshotPath, cached);
    return cached.modules;
  }
  const modules = new Map<string, ModuleIndex>();
  for (const mod of payload.modules) {
    modules.set(fileIdentityKey(mod.file), mod);
  }
  if (snapshotHydratesModulesFromDisk(payload.version)) {
    const cachedModules = loadAllCachedModules(projectRoot, opts);
    if (!cachedModules && modules.size === 0) return null;
    if (cachedModules?.size) {
      const generationKeys = generationRowKeys(payload, manifest, rowEnvironment);
      for (const [key, row] of cachedModules) {
        if (modules.has(key)) continue;
        // A row of another generation counts as a missing row: the file extracts again.
        if (row.sig !== generationKeys.get(key)) continue;
        modules.set(key, row.mod);
      }
    }
    // Star expansion replaces each star importer with an expanded copy and writes to no loaded
    // module, so a frozen snapshot-embedded body expands like a SQLite row.
    expandStarImports(modules, opts);
    for (const [key, mod] of modules) {
      if (Object.isFrozen(mod)) continue;
      modules.set(key, freezeSnapshotPayload(mod));
    }
  }
  // path-identity: spelling -- Hydration is memoized for this snapshot path and its file identity.
  setBoundedSnapshotCache(hydratedSnapshotModulesCache, snapshotPath, {
    identity,
    root: projectRoot,
    publicationId: payload.publicationId,
    rowEnvironment: rowEnvironment.options,
    modules,
  });
  return modules;
}

function thinSnapshotModulesComplete(
  payload: ProjectSnapshotModulesPayload,
  modules: Map<string, ModuleIndex>,
): boolean {
  if (!snapshotHydratesModulesFromDisk(payload.version)) return true;
  for (const file of Object.keys(payload.fileSignatures)) {
    if (!modules.has(fileIdentityKey(file))) return false;
  }
  return true;
}

function snapshotSignatureMatches(
  snapshotSignature: SnapshotFileSignature,
  currentSignature: SnapshotComparableSignature,
): boolean {
  const matchingGitSignature =
    !!snapshotSignature.gitSig && !!currentSignature.gitSig && snapshotSignature.gitSig === currentSignature.gitSig;
  if (matchingGitSignature) return true;
  // `cacheSig` is git- or content-hash-derived (forced whenever caching is enabled without a git
  // signature; see `fileSignature()`), so when both sides have it, it is a strictly stronger and
  // authoritative identity check than the cheap `mtime:size` `sig`. Comparing bare `sig` alone
  // would wrongly treat a same-size edit whose mtime got restored as unchanged.
  if (snapshotSignature.cacheSig !== undefined && currentSignature.cacheSig !== undefined) {
    return snapshotSignature.cacheSig === currentSignature.cacheSig;
  }
  return snapshotSignature.sig === currentSignature.sig;
}

/**
 * Writes the snapshot after its manifest commits, using the exact row keys that the build wrote or verified.
 * The signed files signature is independent of the publication ID so it can still identify a detailed graph.
 */
export async function writeProjectIndexSnapshot(
  projectRoot: string,
  opts: BuildOptions | undefined,
  index: ProjectIndex,
  filesSignature: string,
  unlistedPythonBindings: string | null,
  options: {
    publicationId: string;
    resolverEnvironmentFingerprint?: string | null | undefined;
    rowKeys?: ReadonlyMap<string, string>;
  },
): Promise<void> {
  const rowEnvironment = moduleSignatureEnvironment(opts, options.resolverEnvironmentFingerprint);
  const entries: NonNullable<ProjectIndex["manifestEntries"]> = index.manifestEntries ?? new Map();
  const { keyed: fileSignatures, plain: sidecarFileSignatures } = serializeSnapshotFileSignatures(
    entries,
    projectRoot,
    options.rowKeys,
  );
  const projectSnapshotIdentity = createProjectSnapshotIdentity(
    filesSignature,
    opts,
    index.csharpProjectUsings,
    snapshotScopeManifestsIdentity(fileSignatures, projectRoot),
    options.resolverEnvironmentFingerprint,
  );
  const serializedBloomFilters = index.bloomFilters
    ? serializeBloomFilterCache(
        index.bloomFilters,
        Array.from(index.byFile.values(), (module) => module.file),
        projectRoot,
      )
    : undefined;
  const snapshotAnalysisReport = analysisReportFromBuildReport(index.buildReport);
  const snapshotAnalysis = index.buildReport ? summarizeAnalysis({ index, report: index.buildReport }) : index.analysis;
  const payload = transformSnapshotPaths(
    {
      version: PROJECT_SNAPSHOT_VERSION,
      filesSignature,
      publicationId: options.publicationId,
      projectRoot: serializedProjectRoot(projectRoot),
      nativeRuntimeFingerprint: getNativeRuntimeFingerprint(),
      implementationFingerprint: getImplementationFingerprint(),
      graph: {
        nodes: [...index.graph.nodes],
        edges: index.graph.edges,
      },
      modules: modulesForThinSnapshot(index, options.rowKeys),
      fileSignatures,
      ...(index.languageExtensions ? { languageExtensions: index.languageExtensions } : {}),
      ...(index.projectFiles ? { projectFiles: index.projectFiles } : {}),
      ...(index.csharpProjectUsings ? { csharpProjectUsings: index.csharpProjectUsings } : {}),
      ...(serializedBloomFilters ? { bloomFilters: serializedBloomFilters } : {}),
      ...(snapshotAnalysis ? { analysis: snapshotAnalysis } : {}),
      ...(snapshotAnalysisReport ? { analysisReport: snapshotAnalysisReport } : {}),
      unlistedPythonBindings,
      rowKeyEnvironment: moduleSignatureEnvironmentDigest(rowEnvironment),
    },
    projectRoot,
    true,
  );
  try {
    const snapshotPath = projectSnapshotPath(projectRoot, opts);
    const compressed = brotliCompressSync(JSON.stringify(payload), {
      params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 4 },
    });
    await writeSnapshotAtomically(snapshotPath, compressed);
    const identity = await snapshotFileIdentity(snapshotPath);
    transformedSnapshotCache.delete(snapshotPath);
    transformedSnapshotModulesCache.delete(snapshotPath);
    hydratedSnapshotModulesCache.delete(snapshotPath);
    setBoundedSnapshotCache(parsedSnapshotCache, snapshotPath, { identity, compressed, payload });
    index.projectSnapshotIdentity = projectSnapshotIdentity;
    if (serializedBloomFilters) {
      try {
        const bloomPayload: BloomFilterSnapshotPayload = {
          version: BLOOM_FILTER_SNAPSHOT_VERSION,
          projectRoot: serializedProjectRoot(projectRoot),
          implementationFingerprint: getImplementationFingerprint(),
          projectSnapshotIdentity,
          fileSignatures: sidecarFileSignatures,
          bloomFilters: serializedBloomFilters,
        };
        const bloomPath = bloomFilterSnapshotPath(projectRoot, opts);
        const bloomCompressed = brotliCompressSync(JSON.stringify(bloomPayload), {
          params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 4 },
        });
        await writeSnapshotAtomically(bloomPath, bloomCompressed);
        const bloomIdentity = await snapshotFileIdentity(bloomPath);
        setBoundedSnapshotCache(parsedSnapshotCache, bloomPath, {
          identity: bloomIdentity,
          compressed: bloomCompressed,
          payload: bloomPayload,
        });
      } catch {
        // Bloom sidecar write failure must not fail indexing
      }
    }
  } catch {
    delete index.projectSnapshotIdentity;
    // Snapshot writes are an optimization; cache write failures must not fail indexing.
  }
}

function projectSnapshotPath(projectRoot: string, opts: BuildOptions | undefined): string {
  return path.join(cacheRoot(projectRoot, opts), "project-index-snapshot.json");
}

function bloomFilterSnapshotPath(projectRoot: string, opts: BuildOptions | undefined): string {
  const root = path.resolve(cacheRoot(projectRoot, opts));
  const snapshotPath = path.resolve(root, BLOOM_FILTER_SNAPSHOT_FILENAME);
  if (!isFilePathWithinRoot(root, snapshotPath)) {
    throw new Error(`Bloom filter snapshot escaped cache root: ${snapshotPath}`);
  }
  return snapshotPath;
}

function isProjectFileInfo(value: unknown): value is ProjectFileInfo {
  if (!value || typeof value !== "object") return false;
  const projectFile = value as Partial<ProjectFileInfo>;
  return (
    typeof projectFile.path === "string" &&
    (projectFile.kind === "file" || projectFile.kind === "dir") &&
    isProjectFileType(projectFile.type) &&
    isProjectFileRole(projectFile.role) &&
    typeof projectFile.projectRoot === "string" &&
    (projectFile.name === undefined || typeof projectFile.name === "string")
  );
}

function isProjectFileType(value: unknown): boolean {
  return (
    value === "node" ||
    value === "typescript" ||
    value === "python" ||
    value === "rust" ||
    value === "go" ||
    value === "maven" ||
    value === "gradle" ||
    value === "dotnet" ||
    value === "ruby" ||
    value === "php" ||
    value === "swift" ||
    value === "native" ||
    value === "ide"
  );
}

function isProjectFileRole(value: unknown): boolean {
  return value === "manifest" || value === "lockfile" || value === "config" || value === "solution" || value === "ide";
}

function isProjectSnapshotModulesPayload(value: unknown): value is ProjectSnapshotModulesPayload {
  if (!value || typeof value !== "object") return false;
  const payload = value as Partial<ProjectSnapshotModulesPayload>;
  return (
    isSupportedProjectSnapshotVersion(payload.version) &&
    typeof payload.filesSignature === "string" &&
    typeof payload.projectRoot === "string" &&
    typeof payload.nativeRuntimeFingerprint === "string" &&
    (payload.publicationId === undefined || typeof payload.publicationId === "string") &&
    typeof payload.implementationFingerprint === "string" &&
    /^[a-f0-9]{64}$/.test(payload.implementationFingerprint) &&
    Array.isArray(payload.modules) &&
    payload.modules.every(isModuleIndex) &&
    isSnapshotFileSignatureRecord(payload.fileSignatures) &&
    (payload.unlistedPythonBindings == null || typeof payload.unlistedPythonBindings === "string") &&
    (payload.rowKeyEnvironment === undefined || typeof payload.rowKeyEnvironment === "string")
  );
}

function isProjectIndexSnapshotPayload(value: unknown): value is ProjectIndexSnapshotPayload {
  if (!value || typeof value !== "object") return false;
  const payload = value as Partial<ProjectIndexSnapshotPayload>;
  return (
    isSupportedProjectSnapshotVersion(payload.version) &&
    typeof payload.filesSignature === "string" &&
    typeof payload.projectRoot === "string" &&
    typeof payload.nativeRuntimeFingerprint === "string" &&
    (payload.publicationId === undefined || typeof payload.publicationId === "string") &&
    typeof payload.implementationFingerprint === "string" &&
    /^[a-f0-9]{64}$/.test(payload.implementationFingerprint) &&
    hasSnapshotGraphStructure(payload.graph) &&
    payload.graph.edges.every(isGraphEdge) &&
    Array.isArray(payload.modules) &&
    payload.modules.every(isModuleIndex) &&
    isSnapshotFileSignatureRecord(payload.fileSignatures) &&
    (payload.languageExtensions === undefined || isLanguageExtensionMap(payload.languageExtensions)) &&
    (payload.bloomFilters === undefined || isSerializedBloomFilterRecord(payload.bloomFilters)) &&
    (payload.analysis === undefined || isAnalysisSummary(payload.analysis)) &&
    (payload.analysisReport === undefined || isSnapshotAnalysisReport(payload.analysisReport)) &&
    (payload.csharpProjectUsings === undefined ||
      (Array.isArray(payload.csharpProjectUsings) && payload.csharpProjectUsings.every(isCsharpProjectUsingFacts))) &&
    (payload.unlistedPythonBindings === undefined ||
      payload.unlistedPythonBindings === null ||
      typeof payload.unlistedPythonBindings === "string") &&
    (payload.rowKeyEnvironment === undefined || typeof payload.rowKeyEnvironment === "string") &&
    (payload.projectFiles === undefined ||
      (Array.isArray(payload.projectFiles) && payload.projectFiles.every(isProjectFileInfo)))
  );
}

function analysisReportFromBuildReport(report: ProjectIndex["buildReport"]): SnapshotAnalysisReport | undefined {
  if (!report?.backend) {
    return undefined;
  }
  return {
    ...(report.backend ? { backend: report.backend } : {}),
  };
}

function isSnapshotAnalysisReport(value: unknown): value is SnapshotAnalysisReport {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const report = value as Partial<SnapshotAnalysisReport>;
  return report.backend === undefined || isBackendReport(report.backend);
}

function isBackendReport(value: unknown): value is BackendReport {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const report = value as Partial<BackendReport>;
  return (
    !!report.native &&
    isNativeBackendReport(report.native) &&
    (report.parser === undefined || isParserBackendDegradationReport(report.parser))
  );
}

function isNativeBackendReport(value: unknown): value is BackendReport["native"] {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const report = value as Partial<BackendReport["native"]>;
  return (
    typeof report.available === "boolean" &&
    typeof report.enabled === "boolean" &&
    Array.isArray(report.supportedLanguageIds) &&
    report.supportedLanguageIds.every((languageId) => typeof languageId === "string") &&
    typeof report.filesUsed === "number" &&
    typeof report.filesFellBack === "number" &&
    isUnknownRecord(report.fallbackReasons) &&
    isUnknownRecord(report.byLanguage) &&
    Array.isArray(report.errors)
  );
}

function isParserBackendDegradationReport(value: unknown): value is NonNullable<BackendReport["parser"]> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const report = value as Partial<NonNullable<BackendReport["parser"]>>;
  return typeof report.total === "number" && isNumberRecord(report.byLanguage) && Array.isArray(report.files);
}

function isUnknownRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function isNumberRecord(value: unknown): value is Record<string, number> {
  return isUnknownRecord(value) && Object.values(value).every((entry) => typeof entry === "number");
}

function isAnalysisSummary(value: unknown): value is AnalysisSummary {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const summary = value as Partial<AnalysisSummary>;
  return (
    summary.mode === "semantic" &&
    (summary.backend === "native" || summary.backend === "unknown") &&
    typeof summary.parserDegradedFiles === "number" &&
    typeof summary.nativeFilesUsed === "number" &&
    typeof summary.nativeFilesFellBack === "number" &&
    typeof summary.label === "string"
  );
}

function serializeBloomFilterCache(
  cache: BloomFilterCache,
  files: Iterable<string>,
  projectRoot: string,
): Record<string, SerializedBloomFilter> | undefined {
  const serialized: Record<string, SerializedBloomFilter> = {};
  for (const file of sortProjectFiles(files)) {
    const filter = cache.get(file);
    if (!filter) continue;
    const metadata = filter.getMetadata();
    serialized[cacheRelativePath(projectRoot, file)] = {
      size: metadata.size,
      hashCount: metadata.hashCount,
      itemCount: filter.getItemCount(),
      bitsBase64: filter.toBuffer().toString("base64"),
    };
  }
  return Object.keys(serialized).length ? serialized : undefined;
}

/**
 * Each file's signature as the project snapshot stores it, by project-relative path in listing order, with the
 * actual row key when known. `plain` holds the same signatures without the keys for the Bloom sidecar.
 */
function serializeSnapshotFileSignatures(
  entries: NonNullable<ProjectIndex["manifestEntries"]>,
  projectRoot: string,
  rowKeys: ReadonlyMap<string, string> | undefined,
): { keyed: Record<string, SnapshotFileSignature>; plain: Record<string, SnapshotFileSignature> } {
  const keyed: Record<string, SnapshotFileSignature> = {};
  const plain: Record<string, SnapshotFileSignature> = {};
  for (const [file, entry] of [...entries].sort(([left], [right]) => compareCodeUnits(left, right))) {
    const signature: SnapshotFileSignature = {
      sig: entry.sig,
      ...(entry.gitSig ? { gitSig: entry.gitSig } : {}),
      ...(entry.cacheSig ? { cacheSig: entry.cacheSig } : {}),
    };
    const relativeFile = cacheRelativePath(projectRoot, file);
    const rowKey = rowKeys?.get(fileIdentityKey(file));
    keyed[relativeFile] = rowKey === undefined ? signature : { ...signature, rowKey };
    plain[relativeFile] = signature;
  }
  return { keyed, plain };
}

function isSnapshotFileSignatureRecord(value: unknown): value is Record<string, SnapshotFileSignature> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  return Object.values(value).every(isSnapshotFileSignature);
}

function isSnapshotFileSignature(value: unknown): value is SnapshotFileSignature {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const signature = value as Partial<SnapshotFileSignature>;
  return (
    typeof signature.sig === "string" &&
    (signature.gitSig === undefined || typeof signature.gitSig === "string") &&
    (signature.cacheSig === undefined || typeof signature.cacheSig === "string") &&
    (signature.rowKey === undefined || typeof signature.rowKey === "string")
  );
}

function deserializeBloomFilterCache(
  serialized: Record<string, SerializedBloomFilter>,
  projectRoot: string,
): BloomFilterCache {
  const cache = new BloomFilterCache();
  for (const [file, filter] of Object.entries(serialized)) {
    const absoluteFile = assertFilePathWithinRoot(
      projectRoot,
      cacheAbsolutePath(projectRoot, file),
      "Persisted cache path",
    );
    cache.set(
      absoluteFile,
      BloomFilter.fromBuffer(Buffer.from(filter.bitsBase64, "base64"), filter.size, filter.hashCount, filter.itemCount),
    );
  }
  return cache;
}

function isSerializedBloomFilterRecord(value: unknown): value is Record<string, SerializedBloomFilter> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  return Object.values(value).every(isSerializedBloomFilter);
}

function isLanguageExtensionMap(value: unknown): value is Record<string, string> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  return Object.values(value).every((entry) => typeof entry === "string");
}

function isSerializedBloomFilter(value: unknown): value is SerializedBloomFilter {
  if (!value || typeof value !== "object") return false;
  const filter = value as Partial<SerializedBloomFilter>;
  if (
    typeof filter.size !== "number" ||
    !Number.isInteger(filter.size) ||
    filter.size < BLOOM_FILTER_MIN_SIZE ||
    filter.size > BLOOM_FILTER_MAX_SIZE ||
    typeof filter.hashCount !== "number" ||
    !Number.isInteger(filter.hashCount) ||
    filter.hashCount < BLOOM_FILTER_MIN_HASH_COUNT ||
    filter.hashCount > BLOOM_FILTER_MAX_HASH_COUNT ||
    (filter.itemCount !== undefined &&
      (typeof filter.itemCount !== "number" || !Number.isSafeInteger(filter.itemCount) || filter.itemCount < 0)) ||
    typeof filter.bitsBase64 !== "string"
  ) {
    return false;
  }
  const expectedBytes = Math.ceil(filter.size / 8);
  let decoded: Buffer;
  try {
    decoded = Buffer.from(filter.bitsBase64, "base64");
  } catch {
    return false;
  }
  return decoded.length === expectedBytes && decoded.toString("base64") === filter.bitsBase64;
}

function isModuleIndex(value: unknown): value is ModuleIndex {
  if (!value || typeof value !== "object") return false;
  const moduleIndex = value as Partial<ModuleIndex>;
  return (
    typeof moduleIndex.file === "string" &&
    (moduleIndex.angularJsFacts === undefined || isAngularJsFileFacts(moduleIndex.angularJsFacts)) &&
    isOptionalBoolean(moduleIndex.docstringsChecked) &&
    isOptionalNativeOutcome(moduleIndex.nativeOutcome) &&
    isOptionalBoolean(moduleIndex.parserDegraded) &&
    isOptionalBoolean(moduleIndex.importLookupIncomplete) &&
    isOptionalSyntaxProjectionLimit(
      moduleIndex.syntaxTreeUnavailableReason,
      moduleIndex.syntaxTreeUnavailableFingerprint,
    ) &&
    Array.isArray(moduleIndex.locals) &&
    moduleIndex.locals.every(isSymbolDef) &&
    Array.isArray(moduleIndex.imports) &&
    moduleIndex.imports.every(isImportBinding) &&
    Array.isArray(moduleIndex.exports) &&
    moduleIndex.exports.every(isExportEntry) &&
    isOptionalBoolean(moduleIndex.cppNamespaceUsingDirectiveAbsent) &&
    (moduleIndex.csharpNamespaceFacts === undefined || isCsharpNamespaceFacts(moduleIndex.csharpNamespaceFacts)) &&
    (moduleIndex.jvmFacts === undefined || isJvmFileFacts(moduleIndex.jvmFacts)) &&
    (moduleIndex.goBuildTag === undefined || typeof moduleIndex.goBuildTag === "string") &&
    (moduleIndex.moduleResolutionSignature === undefined ||
      typeof moduleIndex.moduleResolutionSignature === "string") &&
    isOptionalInheritedMethodFacts(moduleIndex.inheritedMethodOwners) &&
    isOptionalPythonStarNames(moduleIndex.pythonStarNames) &&
    (moduleIndex.phpDeclarationNames === undefined ||
      (Array.isArray(moduleIndex.phpDeclarationNames) &&
        moduleIndex.phpDeclarationNames.every((name) => typeof name === "string"))) &&
    (moduleIndex.parseErrorRanges === undefined ||
      (Array.isArray(moduleIndex.parseErrorRanges) && moduleIndex.parseErrorRanges.every(isParseErrorRange)))
  );
}

function isSymbolDef(value: unknown): value is SymbolDef {
  if (!value || typeof value !== "object") return false;
  const symbol = value as Partial<SymbolDef>;
  return (
    typeof symbol.file === "string" &&
    typeof symbol.localName === "string" &&
    isSymbolKind(symbol.kind) &&
    isRange(symbol.range) &&
    (symbol.kind === SymbolKind.Function
      ? isCallableIdentity(symbol.callable)
      : symbol.callable === undefined || isCallableIdentity(symbol.callable)) &&
    (symbol.cTag === undefined ||
      symbol.cTag === "declaration" ||
      symbol.cTag === "forward" ||
      symbol.cTag === "reference") &&
    isOptionalBoolean(symbol.javaPackagePrivate) &&
    isOptionalBoolean(symbol.javaProtectedMember) &&
    (symbol.jvmTypeOwnerStartIndex === undefined || typeof symbol.jvmTypeOwnerStartIndex === "number") &&
    isOptionalBoolean(symbol.jvmStaticMember) &&
    isOptionalBoolean(symbol.swiftExtensionOwner) &&
    (symbol.csharpGenericArity === undefined ||
      (Number.isSafeInteger(symbol.csharpGenericArity) && symbol.csharpGenericArity > 0)) &&
    isOptionalBoolean(symbol.typeParameter) &&
    isOptionalBoolean(symbol.functionScoped) &&
    (symbol.docstring === undefined || typeof symbol.docstring === "string") &&
    (symbol.lineSpan === undefined || typeof symbol.lineSpan === "number") &&
    (symbol.complexity === undefined || typeof symbol.complexity === "number")
  );
}

function isImportBinding(value: unknown): value is ImportBinding {
  if (!value || typeof value !== "object") return false;
  const binding = value as Partial<ImportBinding>;
  if (
    typeof binding.from !== "string" ||
    !isResolvedImportTarget(binding.resolved) ||
    (binding.pythonAmbiguousFiles !== undefined &&
      (!Array.isArray(binding.pythonAmbiguousFiles) ||
        !binding.pythonAmbiguousFiles.every((file) => typeof file === "string"))) ||
    !isOptionalBoolean(binding.typeOnly) ||
    !isOptionalNumber(binding.pythonStatementStartIndex) ||
    (binding.csharpGlobal !== undefined && !isCsharpProjectUsing(binding.csharpGlobal)) ||
    !isImportMechanism(binding.mechanism) ||
    !isResolvedType(binding.resolvedType) ||
    !isOptionalNumber(binding.confidence)
  ) {
    return false;
  }
  if (binding.kind === "star" || binding.kind === "named") {
    if (
      (binding.jvmPackageLanguageId !== undefined &&
        binding.jvmPackageLanguageId !== "java" &&
        binding.jvmPackageLanguageId !== "kotlin") ||
      !isOptionalBoolean(binding.jvmPackageIncomplete)
    )
      return false;
  }
  if (binding.kind === "default") {
    return typeof binding.local === "string" && isOptionalRange(binding.localRange);
  }
  if (binding.kind === "named") {
    return (
      typeof binding.local === "string" &&
      typeof binding.imported === "string" &&
      isOptionalBoolean(binding.explicitAlias) &&
      isOptionalRange(binding.importedRange) &&
      isOptionalRange(binding.localRange) &&
      (binding.pythonPackaged === undefined || binding.pythonPackaged === true) &&
      (binding.jvmTypeOwnerStartIndex === undefined || typeof binding.jvmTypeOwnerStartIndex === "number") &&
      (binding.jvmStaticWildcardName === undefined || typeof binding.jvmStaticWildcardName === "string") &&
      isOptionalBoolean(binding.jvmSamePackage) &&
      (binding.cNamespace === undefined || binding.cNamespace === "tag" || binding.cNamespace === "ordinary") &&
      (binding.phpImportType === undefined ||
        binding.phpImportType === "class" ||
        binding.phpImportType === "function" ||
        binding.phpImportType === "const")
    );
  }
  if (binding.kind === "namespace") {
    return typeof binding.localNS === "string" && isOptionalRange(binding.localRange);
  }
  return (
    binding.kind === "star" &&
    (binding.staticMembersOf === undefined || typeof binding.staticMembersOf === "string") &&
    (binding.csharpDirectiveStartIndex === undefined || typeof binding.csharpDirectiveStartIndex === "number") &&
    (binding.jvmTypeWildcardName === undefined || typeof binding.jvmTypeWildcardName === "string") &&
    (binding.jvmStaticWildcardName === undefined || typeof binding.jvmStaticWildcardName === "string") &&
    (binding.jvmPackageFiles === undefined ||
      (Array.isArray(binding.jvmPackageFiles) && binding.jvmPackageFiles.every((file) => typeof file === "string"))) &&
    isOptionalBoolean(binding.jvmSamePackage) &&
    (binding.rubyLoadForm === undefined || isRubyLoadForm(binding.rubyLoadForm))
  );
}

function isExportEntry(value: unknown): value is ExportEntry {
  if (!value || typeof value !== "object") return false;
  const entry = value as Partial<ExportEntry>;
  if (entry.type === "local") {
    return (
      typeof entry.exportedAs === "string" && isSymbolDef(entry.target) && isOptionalRubyConstant(entry.rubyConstant)
    );
  }
  if (entry.type === "reexport") {
    return (
      typeof entry.exportedAs === "string" &&
      typeof entry.fromModule === "string" &&
      typeof entry.sourceSpecifier === "string" &&
      (entry.moduleSpecifier === undefined || typeof entry.moduleSpecifier === "string") &&
      isOptionalBoolean(entry.typeOnly) &&
      isOptionalBoolean(entry.forwardsImportBinding)
    );
  }
  if (entry.type === "namespaceReexport") {
    return (
      typeof entry.exportedAs === "string" &&
      typeof entry.fromModule === "string" &&
      (entry.moduleSpecifier === undefined || typeof entry.moduleSpecifier === "string") &&
      isOptionalBoolean(entry.typeOnly) &&
      isOptionalBoolean(entry.forwardsImportBinding)
    );
  }
  if (entry.type === "exportStar") {
    return (
      typeof entry.fromModule === "string" &&
      typeof entry.sourceSpecifier === "string" &&
      (entry.moduleSpecifier === undefined || typeof entry.moduleSpecifier === "string") &&
      isOptionalBoolean(entry.typeOnly)
    );
  }
  return false;
}

function isResolvedImportTarget(value: ImportBinding["resolved"] | undefined): boolean {
  if (value === undefined || typeof value === "string") return true;
  return Boolean(value && typeof value === "object" && typeof value.external === "string");
}

function isImportMechanism(value: unknown): boolean {
  return value === undefined || value === "es" || value === "cjs" || value === "python" || value === "php";
}

function isResolvedType(value: unknown): boolean {
  return value === undefined || value === "heuristic" || value === "precise";
}

function isOptionalBoolean(value: unknown): boolean {
  return value === undefined || typeof value === "boolean";
}

function isOptionalNumber(value: unknown): boolean {
  return value === undefined || typeof value === "number";
}

function isSymbolKind(value: unknown): value is SymbolKind {
  return SNAPSHOT_SYMBOL_KINDS.has(value as SymbolKind);
}

function isGraphEdge(value: unknown): value is Edge {
  if (!value || typeof value !== "object") return false;
  const edge = value as Partial<Edge>;
  const resolved = edge.resolved;
  return (
    typeof edge.from === "string" &&
    isEdgeTo(edge.to) &&
    typeof edge.raw === "string" &&
    (edge.typeOnly === undefined || typeof edge.typeOnly === "boolean") &&
    (resolved === undefined || resolved === "heuristic" || resolved === "precise") &&
    (edge.confidence === undefined || typeof edge.confidence === "number")
  );
}

function isEdgeTo(value: unknown): value is EdgeTo {
  if (!value || typeof value !== "object") return false;
  const edgeTo = value as Partial<EdgeTo>;
  if (edgeTo.type === "file") return typeof edgeTo.path === "string";
  if (edgeTo.type === "external") return typeof edgeTo.name === "string";
  return false;
}
