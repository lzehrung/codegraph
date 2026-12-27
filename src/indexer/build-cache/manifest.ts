import { csharpProjectConfigurationWithoutUsings } from "../../util/csharp-project-usings.js";
import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import type { GraphCacheEntry, GraphBuildOptions } from "../../graphs/types.js";
import { logWithLevel, type LogLevel } from "../../logging.js";
import type { Edge } from "../../types.js";
import {
  collectConfigHashInputFiles,
  createProjectDiscoveryContext,
  listProjectFiles,
  readProjectDiscoveryFileText,
  shareConfigHash,
  type ConfigHashResult,
  type DiscoveryWorkCallbacks,
  type ProjectDiscoveryContext,
  type ProjectFileDiscoveryOptions,
  type SymlinkTarget,
} from "../../util/project-files.js";
import {
  assertFilePathWithinRoot,
  createRootPathMapper,
  isCanonicalRelativePath,
  isFilePathWithinRoot,
  type FileKey,
  type PathContext,
} from "../../util/paths.js";
import { assertRealPathCandidatesWithinRoot } from "../../util/confined-file.js";
import { isFileSystemErrorCode } from "../../util/errors.js";
import { getGitBlobHashes } from "../../util/git.js";
import { stringifyUnknown } from "../../util/strings.js";
import { removeStaleTempFiles, writeFileAtomicallyFrom } from "../../util/atomic-file.js";
import { isUntouched, readStamp, type FileStamp } from "../../util/observation.js";

import { cacheAbsolutePath, cacheRelativePath, createStoredPathResolver, fileSignature } from "./module-cache.js";
import { cacheRoot } from "./location.js";
import { recordCacheCorruption } from "./reports.js";
import type { BuildOptions, BuildReport } from "../types.js";
import type { ManifestBuildOptions } from "./options.js";
import type { JsonCandidateRecord } from "./json-candidates.js";

type PackageJsonDependencyInfo = {
  name?: string;
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>;
};

export async function collectWorkspaceManifestDependencyEdges(
  projectRoot: string,
  manifestFiles?: readonly string[],
  discovery?: ProjectFileDiscoveryOptions,
  logLevel?: LogLevel,
): Promise<Edge[]> {
  const manifestPaths = manifestFiles
    ? [...manifestFiles]
    : await listProjectFiles(projectRoot, ["**/package.json"], {
        ...discovery,
        ...(logLevel ? { logLevel } : {}),
      });
  if (!manifestPaths.length) return [];
  manifestPaths.sort();
  const manifestByPackageName = new Map<string, string>();
  const parsedByPath = new Map<string, PackageJsonDependencyInfo>();

  for (const manifestPath of manifestPaths) {
    try {
      const raw = await fsp.readFile(manifestPath, "utf8");
      const parsed = JSON.parse(raw) as PackageJsonDependencyInfo;
      parsedByPath.set(manifestPath, parsed);
      if (typeof parsed.name === "string" && parsed.name.trim()) {
        manifestByPackageName.set(parsed.name, manifestPath);
      }
    } catch {
      continue;
    }
  }

  const edges: Edge[] = [];
  for (const [fromManifest, parsed] of parsedByPath.entries()) {
    const dependencySets = [
      parsed.dependencies,
      parsed.devDependencies,
      parsed.peerDependencies,
      parsed.optionalDependencies,
    ];
    for (const dependencySet of dependencySets) {
      if (!dependencySet) continue;
      for (const dependencyName of Object.keys(dependencySet)) {
        const toManifest = manifestByPackageName.get(dependencyName);
        if (!toManifest) continue;
        edges.push({
          from: fromManifest,
          to: { type: "file", path: toManifest },
          raw: dependencyName,
        });
      }
    }
  }

  return edges;
}

export const MANIFEST_VERSION = 5;
export type ManifestFileEntry = GraphCacheEntry & {
  /** The publication expected to own the module row. A failed write can leave that row absent. */
  rowOwner?: string;
  /** Set for a file that the Rust engine indexed. Its edges are not those the TypeScript engine would store. */
  engine?: "rust";
};

export type IndexManifest = {
  version: number;
  projectRoot: string;
  updatedAt: number;
  /** Identifies the snapshot published for this manifest, not the graph's semantic identity. */
  publicationId?: string;
  /** Commit or tree used as the diff base; an unborn repository records Git's empty tree. */
  lastCommit?: string;
  /**
   * Tracked paths whose indexed worktree differed from `lastCommit`, stored project-relative.
   * Empty proves no earlier dirty tracked state needs reconciliation; absent or invalid requires a blob scan.
   */
  gitDirtyFiles?: string[];
  /**
   * Submodule directories (gitlinks) that differed from `lastCommit` when the manifest was written, stored
   * project-relative. Git reports one path per submodule, so the next update lists a recorded submodule's own files
   * again even after it was restored. Absent or invalid requires reconciling every submodule.
   */
  gitDirtySubmodules?: string[];
  /**
   * Tracked files flagged assume-unchanged or skip-worktree when the manifest was written, stored project-relative.
   * Git omits them from every diff, so an edit or a deletion that a flag hid stays unseen once the flag is cleared
   * (`git sparse-checkout add` does that) unless the next update verifies the files that were flagged. Absent or
   * invalid means that record is unknown, so `gitDirtyFiles` cannot be trusted either and the update compares blob ids.
   */
  gitFlaggedFiles?: string[];
  configHash?: string;
  graphOptions?: GraphBuildOptions;
  buildOptions?: ManifestBuildOptions;
  files: Record<string, ManifestFileEntry>;
  /** Versioned topology contributed by project-wide passes, beyond the ordinary file rows. Absent is unknown. */
  projectEdgesDigest?: string;
  /**
   * Effective TypeScript/workspace inputs and enabled node-module resolver inputs.
   * Missing when no inputs apply; older configured manifests rebuild before reuse.
   */
  resolverEnvironmentFingerprint?: string;
  /**
   * Declared-container index (container name to project-relative declaring files) as of the last
   * build. An incremental build compares it to the index rebuilt from modules to invalidate the
   * consumers whose imports name a container declaration that changed. Values are relative so a
   * relocated project root does not spuriously invalidate.
   */
  declaredContainers?: Record<string, string[]>;
  /** Relative JSON resolution candidates, including higher-priority source files, and their importers. */
  jsonCandidates?: JsonCandidateRecord[];
  /**
   * Files added only for a caller-scoped build. Missing on older manifests and treated
   * as empty; incremental builds prune entries once callers stop supplying them.
   */
  transientFiles?: string[];
  /**
   * Symlinks screened under the project root by the last listing, stored project-relative, with the screened paths
   * where nothing existed (a symlink that returns there is found again). An update keeps every path recorded before,
   * because Git reports no change when a tracked link returns to what the last commit holds. Git lists neither the
   * files below a symlinked directory nor a link whose target changes, so an update screens these paths again and lists
   * what they reach as full discovery does. An empty array proves the project had none; absent (a build that did not
   * list the project) is unknown, which an update settles by listing the project again.
   */
  symlinks?: string[];
  /**
   * Targets of the recorded symlinks that discovery did not list or crawl. Both spellings are project-relative.
   * An empty record proves none. Older manifests have no target observations and recheck their links once.
   */
  unlistedSymlinkTargets?: Record<string, SymlinkTarget>;
};

export function transformManifestEntries(
  projectRoot: string,
  files: Record<string, ManifestFileEntry>,
  toRelative: boolean,
): Record<string, ManifestFileEntry> {
  const { fileKey, edgeSource, edgeTarget } = manifestPathMaps(projectRoot, toRelative);
  const transformed: Record<string, ManifestFileEntry> = {};
  for (const [file, entry] of Object.entries(files)) {
    const key = fileKey(file);
    transformed[key] = {
      ...entry,
      edges: entry.edges.map((edge) => ({
        ...edge,
        from: edgeSource(edge.from),
        to: edge.to.type === "file" ? { ...edge.to, path: edgeTarget(edge.to.path) } : edge.to,
      })),
    };
  }
  return transformed;
}

/**
 * The path maps of one manifest transform. Restoring resolves each distinct stored path once: the three maps share
 * their results, and only an error names the field.
 */
function manifestPathMaps(
  projectRoot: string,
  toRelative: boolean,
): Record<"fileKey" | "edgeSource" | "edgeTarget", (file: string) => string> {
  if (toRelative) {
    const relative = (file: string): string => cacheRelativePath(projectRoot, file);
    return { fileKey: relative, edgeSource: relative, edgeTarget: relative };
  }
  const resolved = new Map<string, string>();
  return {
    fileKey: createStoredPathResolver(projectRoot, "Persisted manifest file key", resolved),
    edgeSource: createStoredPathResolver(projectRoot, "Persisted manifest edge source", resolved),
    edgeTarget: createStoredPathResolver(projectRoot, "Persisted manifest edge target", resolved),
  };
}

export function normalizeIndexedFileInputs(
  projectRoot: string,
  paths: PathContext,
  files: readonly string[],
  label: string,
  realProjectRoot?: string,
): string[] {
  const filesByIdentity = new Map<FileKey, string>();
  const { toAbsolute } = createRootPathMapper(projectRoot);
  for (const input of files) {
    if (!input) continue;
    let inputRoot = projectRoot;
    if (!isFilePathWithinRoot(projectRoot, input) && realProjectRoot && isFilePathWithinRoot(realProjectRoot, input)) {
      inputRoot = realProjectRoot;
    }
    const file = assertFilePathWithinRoot(inputRoot, input, label);
    const relativeFile =
      paths.relative(file, projectRoot) ?? (realProjectRoot ? paths.relative(file, realProjectRoot) : null);
    let canonicalFile = file;
    if (relativeFile !== null) {
      canonicalFile = toAbsolute(relativeFile);
    }
    filesByIdentity.set(paths.fileKey(canonicalFile), canonicalFile);
  }
  return [...filesByIdentity.values()];
}
export async function normalizeIndexedFileInputsWithinRoot(
  projectRoot: string,
  paths: PathContext,
  files: readonly string[],
  label: string,
): Promise<string[]> {
  const realRoot = await paths.physical(projectRoot);
  const normalized = normalizeIndexedFileInputs(projectRoot, paths, files, label, realRoot);
  await assertRealPathCandidatesWithinRoot(realRoot, normalized, label);
  return normalized;
}

export function sanitizeManifestEntriesForRoot(
  projectRoot: string,
  files: Record<string, ManifestFileEntry> | undefined,
): Record<string, ManifestFileEntry> {
  const sanitizedEntries: Record<string, ManifestFileEntry> = {};
  for (const [file, entry] of Object.entries(files ?? {})) {
    if (!isFilePathWithinRoot(projectRoot, file)) continue;
    sanitizedEntries[file] = entry;
  }
  return sanitizedEntries;
}

export function sanitizeManifestTransientFilesForRoot(
  projectRoot: string,
  storedProjectRoot: string,
  files: unknown,
): string[] {
  if (!Array.isArray(files)) return [];
  const sanitizedFiles = new Set<string>();
  for (const value of files) {
    if (typeof value !== "string") continue;
    const storedFile = cacheAbsolutePath(storedProjectRoot, value);
    if (!isFilePathWithinRoot(storedProjectRoot, storedFile)) continue;
    const relativeFile = cacheRelativePath(storedProjectRoot, storedFile);
    const file = cacheAbsolutePath(projectRoot, relativeFile);
    if (isFilePathWithinRoot(projectRoot, file)) sanitizedFiles.add(file);
  }
  return [...sanitizedFiles];
}

/**
 * A recorded list of project-relative paths as absolute paths under `projectRoot`. Every entry must be a canonical
 * relative path (see `isCanonicalRelativePath`), which stays inside the root by construction and resolves without
 * `path.resolve`; one other entry makes the whole list unknown, as `gitDirtyFiles` does. The list can hold every
 * file of a sparse checkout, so its cost per entry is kept to a pattern test and a concatenation.
 */
function resolveRecordedRelativePaths(projectRoot: string, stored: unknown): string[] | undefined {
  if (!Array.isArray(stored)) return undefined;
  const toAbsolute = createRootPathMapper(projectRoot).toAbsolute;
  const resolved: string[] = [];
  for (const value of stored) {
    if (typeof value !== "string" || !isCanonicalRelativePath(value)) return undefined;
    resolved.push(toAbsolute(value));
  }
  return resolved;
}

function validateUnlistedSymlinkTargets(stored: IndexManifest["unlistedSymlinkTargets"]) {
  if (!stored || typeof stored !== "object" || Array.isArray(stored)) return undefined;
  for (const [link, target] of Object.entries(stored)) {
    if (!isCanonicalRelativePath(link)) return undefined;
    if (target === null) continue;
    if (!target || typeof target !== "object" || (target.kind !== "directory" && target.kind !== "file")) {
      return undefined;
    }
    if (typeof target.path !== "string" || (target.path !== "." && !isCanonicalRelativePath(target.path))) {
      return undefined;
    }
  }
  return stored;
}

/**
 * Re-anchor a stored declared-container index against the current project root. Entries whose
 * declaring files no longer fall under either root are dropped, which makes the next build treat
 * those containers as removed and re-resolve their consumers.
 */
function resolveManifestDeclaredContainers(
  projectRoot: string,
  storedProjectRoot: string,
  containers: unknown,
): Record<string, string[]> | undefined {
  if (containers === undefined) return undefined;
  if (!containers || typeof containers !== "object" || Array.isArray(containers)) return undefined;
  const resolved: Record<string, string[]> = {};
  for (const [name, files] of Object.entries(containers as Record<string, unknown>)) {
    if (!Array.isArray(files)) continue;
    const absoluteFiles: string[] = [];
    for (const file of files) {
      if (typeof file !== "string") continue;
      const storedFile = cacheAbsolutePath(storedProjectRoot, file);
      if (!isFilePathWithinRoot(storedProjectRoot, storedFile)) continue;
      absoluteFiles.push(cacheAbsolutePath(projectRoot, cacheRelativePath(storedProjectRoot, storedFile)));
    }
    if (absoluteFiles.length) resolved[name] = absoluteFiles;
  }
  return resolved;
}

/**
 * Whether the configuration that discovery reads differs from the manifest's: an ignore file, a Git exclude file, or a
 * root manifest changed. The manifest cannot say which files discovery lists now, so a build discovers the project again
 * and an incremental plan lists it again. A configuration that cannot be read counts as changed.
 */
export function configHashChanged(
  manifest: Pick<IndexManifest, "configHash"> | null | undefined,
  current: Pick<ConfigHashResult, "hash" | "error">,
): boolean {
  return !!current.error || !manifest?.configHash || current.hash !== manifest.configHash;
}

/**
 * The hash of the files that configure discovery. An operation that shares its discovery context hashes once: the
 * first caller computes it, and a later caller of the same operation and scope gets the same result.
 */
export async function computeConfigHash(
  projectRoot: string,
  logLevel?: LogLevel,
  discoveryContext?: ProjectDiscoveryContext,
  callbacks?: DiscoveryWorkCallbacks,
  includeCodegraphConfig = true,
): Promise<ConfigHashResult> {
  if (!discoveryContext) {
    return await hashConfigInputs(
      projectRoot,
      createProjectDiscoveryContext(projectRoot),
      logLevel,
      callbacks,
      includeCodegraphConfig,
    );
  }
  return await shareConfigHash(discoveryContext, projectRoot, includeCodegraphConfig, () =>
    hashConfigInputs(projectRoot, discoveryContext, logLevel, callbacks, includeCodegraphConfig),
  );
}

async function hashConfigInputs(
  projectRoot: string,
  context: ProjectDiscoveryContext,
  logLevel: LogLevel | undefined,
  callbacks: DiscoveryWorkCallbacks | undefined,
  includeCodegraphConfig: boolean,
): Promise<ConfigHashResult> {
  try {
    const collected = await collectConfigHashInputFiles(
      projectRoot,
      context,
      logLevel,
      callbacks,
      includeCodegraphConfig,
    );
    const hash = crypto.createHash("sha1");
    let firstError = collected.error;
    for (const file of collected.files) {
      try {
        const content = await readProjectDiscoveryFileText(context, file);
        const csharpProject = file.toLowerCase().endsWith(".csproj") || path.basename(file) === "Directory.Build.props";
        const configuration = csharpProject ? csharpProjectConfigurationWithoutUsings(content) : content;
        if (configuration === undefined) continue;
        const relative = path.relative(projectRoot, file).replace(/\\/g, "/");
        hash.update(relative);
        hash.update(configuration);
      } catch (error) {
        const message = `Failed to read config file "${file}": ${stringifyUnknown(error)}`;
        if (!firstError) firstError = message;
        logWithLevel(logLevel, "debug", "computeConfigHash:", message);
      }
    }
    return {
      hash: hash.digest("hex"),
      ...(firstError ? { error: firstError } : {}),
      files: collected.files,
    };
  } catch (error) {
    return {
      hash: "",
      error: `Failed to enumerate config files: ${stringifyUnknown(error)}`,
      files: [],
    };
  }
}

function manifestFilePath(projectRoot: string, opts?: BuildOptions): string {
  return path.join(cacheRoot(projectRoot, opts), "manifest.json");
}

function isManifestTempName(name: string, manifestName: string): boolean {
  const prefix = `.${manifestName}.`;
  if (!name.startsWith(prefix) || !name.endsWith(".tmp")) return false;
  const marker = name.slice(prefix.length, -4);
  return /^\d+\.[0-9a-f-]{36}$/u.test(marker);
}

/** The stamp of the written file, or undefined if somebody else has replaced it already. */
async function writeManifestAtomically(manifestPath: string, payload: string): Promise<FileStamp | undefined> {
  const manifestName = path.basename(manifestPath);
  await removeStaleTempFiles(
    path.dirname(manifestPath),
    (entry) => entry.isFile() && isManifestTempName(entry.name, manifestName),
  );
  let written: number | undefined;
  await writeFileAtomicallyFrom(manifestPath, async (handle) => {
    await handle.writeFile(payload);
    written = (await handle.stat()).ino;
  });
  const stamp = await readStamp(manifestPath);
  return typeof stamp === "object" && stamp.ino === written ? stamp : undefined;
}

type HeldManifest = { file: string; projectRoot: string; stamp: FileStamp; manifest: IndexManifest };

/**
 * The manifest that this process read or wrote last. Every update and every new session reads it, and parsing the one
 * of a large project takes tens of megabytes. Nobody changes its entries.
 */
let heldManifest: HeldManifest | undefined;

export async function loadManifest(
  projectRoot: string,
  opts?: BuildOptions,
  report?: BuildReport,
  onInvalid?: () => void,
): Promise<IndexManifest | null> {
  const manifestPath = manifestFilePath(projectRoot, opts);
  const stamp = await readStamp(manifestPath);
  if (typeof stamp === "object" && heldManifest?.file === manifestPath && heldManifest.projectRoot === projectRoot) {
    if (isUntouched(heldManifest.stamp, stamp)) return { ...heldManifest.manifest };
  }
  try {
    const raw = await fsp.readFile(manifestPath, "utf8");
    const parsed = JSON.parse(raw) as IndexManifest;
    let invalidReason: string | undefined;
    if (parsed.version !== MANIFEST_VERSION && parsed.version !== 4 && parsed.version !== 3) {
      invalidReason = `unsupported manifest version ${String(parsed.version)}`;
    } else if (typeof parsed.projectRoot !== "string") {
      invalidReason = "missing project root";
    } else if (!parsed.files || typeof parsed.files !== "object" || Array.isArray(parsed.files)) {
      invalidReason = "missing or invalid file entries";
    } else if (!/^[a-f0-9]{64}$/.test(parsed.buildOptions?.implementationFingerprint ?? "")) {
      invalidReason = "missing implementation fingerprint";
    }
    if (invalidReason) {
      recordCacheCorruption(report, manifestPath, invalidReason, opts?.logLevel);
      onInvalid?.();
      return null;
    }
    const { files: oldFiles, ...rest } = parsed;
    const relativeFiles =
      parsed.version === 3 ? transformManifestEntries(parsed.projectRoot, oldFiles, true) : oldFiles;
    const manifest = restoreManifest(projectRoot, rest, transformManifestEntries(projectRoot, relativeFiles, false));
    if (typeof stamp === "object" && isUntouched(stamp, (await readStamp(manifestPath)) ?? "nothing")) {
      heldManifest = { file: manifestPath, projectRoot, stamp, manifest };
    }
    return { ...manifest };
  } catch (error) {
    if (!isFileSystemErrorCode(error, "ENOENT")) {
      recordCacheCorruption(report, manifestPath, stringifyUnknown(error), opts?.logLevel);
      onInvalid?.();
    }
    return null;
  }
}

/** What a stored manifest says about the project where it stands now, with its entries, whose paths are absolute. */
function restoreManifest(
  projectRoot: string,
  stored: Omit<IndexManifest, "files">,
  files: Record<string, ManifestFileEntry>,
): IndexManifest {
  // A recorded `symlinkDirectories` hint from an earlier version is not read, and its keys are not carried forward:
  // only a root-level change refreshed it.
  const {
    declaredContainers: storedDeclaredContainers,
    gitDirtyFiles: storedGitDirtyFiles,
    gitDirtySubmodules: storedGitDirtySubmodules,
    gitFlaggedFiles: storedGitFlaggedFiles,
    symlinks: storedSymlinks,
    unlistedSymlinkTargets: storedUnlistedSymlinkTargets,
    ...storedWithoutDerivedPaths
  } = stored;
  // A recorded path list is usable only when every entry stays inside the project root.
  const sanitizeRecordedPaths = (recorded: unknown): string[] | undefined => {
    if (!Array.isArray(recorded)) return undefined;
    const sanitized = sanitizeManifestTransientFilesForRoot(projectRoot, stored.projectRoot, recorded);
    return sanitized.length === recorded.length ? sanitized : undefined;
  };
  const gitDirtyFiles = sanitizeRecordedPaths(storedGitDirtyFiles);
  const gitDirtySubmodules = sanitizeRecordedPaths(storedGitDirtySubmodules);
  const gitFlaggedFiles = resolveRecordedRelativePaths(projectRoot, storedGitFlaggedFiles);
  const symlinks = resolveRecordedRelativePaths(projectRoot, storedSymlinks);
  const unlistedSymlinkTargets = validateUnlistedSymlinkTargets(storedUnlistedSymlinkTargets);
  const declaredContainers = resolveManifestDeclaredContainers(
    projectRoot,
    stored.projectRoot,
    storedDeclaredContainers,
  );
  const migrated: IndexManifest = {
    ...storedWithoutDerivedPaths,
    version: MANIFEST_VERSION,
    projectRoot: path.resolve(projectRoot).replace(/\\/g, "/"),
    files,
    transientFiles: sanitizeManifestTransientFilesForRoot(projectRoot, stored.projectRoot, stored.transientFiles),
    ...(symlinks !== undefined ? { symlinks } : {}),
    ...(unlistedSymlinkTargets !== undefined ? { unlistedSymlinkTargets } : {}),
    ...(declaredContainers !== undefined ? { declaredContainers } : {}),
    ...(gitDirtyFiles !== undefined ? { gitDirtyFiles } : {}),
    ...(gitDirtySubmodules !== undefined ? { gitDirtySubmodules } : {}),
    ...(gitFlaggedFiles !== undefined ? { gitFlaggedFiles } : {}),
  };
  Reflect.deleteProperty(migrated, "symlinkDirectories");
  Reflect.deleteProperty(migrated, "symlinkDirectoriesRootMtimeMs");
  return migrated;
}

/**
 * Index manifests are compact JSON. Pretty-printing added formatting whitespace only.
 * `loadManifest` uses `JSON.parse`, so pretty files from earlier versions still load.
 */
function serializeIndexManifest(manifest: IndexManifest): string {
  return JSON.stringify(manifest);
}

/** Writes `manifest`. With its entries as `loadManifest` gives them, `files`, the next load need not read them. */
export async function writeManifest(
  projectRoot: string,
  opts: BuildOptions | undefined,
  manifest: IndexManifest,
  files?: Record<string, ManifestFileEntry>,
): Promise<boolean> {
  try {
    const manifestPath = manifestFilePath(projectRoot, opts);
    await fsp.mkdir(path.dirname(manifestPath), { recursive: true });
    const stamp = await writeManifestAtomically(manifestPath, serializeIndexManifest(manifest));
    if (stamp && files) {
      const stored = JSON.parse(serializeIndexManifest({ ...manifest, files: {} })) as IndexManifest;
      const held = restoreManifest(projectRoot, stored, files);
      heldManifest = { file: manifestPath, projectRoot, stamp, manifest: held };
    }
    return true;
  } catch (error) {
    logWithLevel(opts?.logLevel, "warn", "Warning: Failed to write manifest:", error);
    return false;
  }
}

export async function verifyManifestEntries(
  projectRoot: string,
  manifest: IndexManifest,
  opts: BuildOptions | undefined,
  gitAvailable: boolean,
): Promise<{ mismatches: number; missing: number; gitBlobs: Map<string, string> }> {
  const entries = manifest.files ?? {};
  const files = Object.keys(entries);
  const existingFiles = files.filter((file) => fs.existsSync(file));
  const missing = files.length - existingFiles.length;
  const gitSigMap = gitAvailable
    ? await getGitBlobHashes(projectRoot, existingFiles, { gitAvailable, strict: true })
    : new Map<string, string>();
  let mismatches = 0;
  for (const file of existingFiles) {
    const entry = entries[file];
    if (!entry) continue;
    const sigInfo = await fileSignature(file, opts?.cacheStrict, gitSigMap.get(file));
    // A restored timestamp does not make a different Git blob match.
    const matches = entry.gitSig && sigInfo.gitSig ? entry.gitSig === sigInfo.gitSig : entry.sig === sigInfo.sig;
    if (!matches) mismatches += 1;
  }
  return { mismatches, missing, gitBlobs: gitSigMap };
}
