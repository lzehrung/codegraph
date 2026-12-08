import crypto from "node:crypto";
import type { Dirent } from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { mapLimit } from "../../util/concurrency.js";
import { isFilePathWithinRoot, isPhysicalPathWithinRoot } from "../../util/paths.js";
import { supportForFileWithoutHeaderSample } from "../../languages.js";
import { graphOnlyLanguageSupportsImportAliases } from "../../document-links.js";
import {
  loadTsconfigResolutionFor,
  type ConfigFileSignature,
  type TsconfigFilesRead,
  type TsconfigResolution,
} from "../../util/resolution/tsconfig.js";
import type { WorkspaceConfig } from "../../util/workspace.js";
import type { BuildOptions, ResolverConfigInputs } from "../types.js";
import { csharpProjectUsingFiles } from "../../util/csharp-project-usings.js";
import type { ProjectDiscoveryContext } from "../../util/project-files.js";
import { compareStrings } from "../../util/strings.js";
import { IMPORT_RESOLUTION_ROWS } from "../import-resolution-tables.js";

const PROJECT_RESOLUTION_INPUTS = [
  "package.json",
  "package-lock.json",
  "npm-shrinkwrap.json",
  "yarn.lock",
  "pnpm-lock.yaml",
  "bun.lock",
  "bun.lockb",
] as const;
const NODE_MODULES_STATE_INPUTS = [".package-lock.json", ".yarn-state.yml", ".modules.yaml"] as const;
const DEFAULT_LIMITS = { nodeModuleRoots: 4_096, packageManifests: 10_000 };
let limits = DEFAULT_LIMITS;

/**
 * Lowers the bounds past which an installed-package tree is too large to fingerprint, so that a test reaches that state
 * with a small project. With no argument the bounds are restored.
 */
export function setResolverEnvironmentLimitsForTests(next?: Partial<typeof DEFAULT_LIMITS>): void {
  limits = { ...DEFAULT_LIMITS, ...next };
}

const RESOLUTION_INPUT_SAMPLE_BYTES = 4 * 1024;
const RESOLUTION_INPUT_CONCURRENCY = 16;

type ResolutionInput = {
  path: string;
  mtimeMs: number;
  size: number;
  contentHash: string;
};

function normalizedRelativePath(projectRoot: string, target: string): string {
  return path.relative(projectRoot, target).replace(/\\/g, "/");
}

async function statInput(projectRoot: string, target: string): Promise<ResolutionInput | null> {
  try {
    const stat = await fsp.stat(target);
    if (!stat.isFile()) return null;
    const sampleBytes = Math.min(stat.size, RESOLUTION_INPUT_SAMPLE_BYTES);
    const hash = crypto.createHash("sha256");
    if (sampleBytes) {
      const first = Buffer.allocUnsafe(sampleBytes);
      const handle = await fsp.open(target, "r");
      try {
        const firstRead = await handle.read(first, 0, sampleBytes, 0);
        hash.update(first.subarray(0, firstRead.bytesRead));
        if (stat.size > sampleBytes) {
          const last = Buffer.allocUnsafe(sampleBytes);
          const lastRead = await handle.read(last, 0, sampleBytes, stat.size - sampleBytes);
          hash.update(last.subarray(0, lastRead.bytesRead));
        }
      } finally {
        await handle.close();
      }
    }
    return {
      path: normalizedRelativePath(projectRoot, target),
      mtimeMs: stat.mtimeMs,
      size: stat.size,
      contentHash: hash.digest("hex"),
    };
  } catch {
    return null;
  }
}

function nodeModulesRootCandidates(projectRoot: string, files: readonly string[]): string[] | null {
  const candidates = new Set<string>();
  candidates.add(path.join(projectRoot, "node_modules"));
  for (const file of files) {
    let directory = path.dirname(file);
    while (isFilePathWithinRoot(projectRoot, directory)) {
      candidates.add(path.join(directory, "node_modules"));
      if (path.resolve(directory) === path.resolve(projectRoot)) break;
      const parent = path.dirname(directory);
      if (parent === directory) break;
      directory = parent;
    }
    if (candidates.size > limits.nodeModuleRoots) return null;
  }
  return [...candidates].sort((left, right) => compareStrings(left, right));
}

async function activeNodeModulesRoots(projectRoot: string, files: readonly string[]): Promise<string[] | null> {
  const candidates = nodeModulesRootCandidates(projectRoot, files);
  if (!candidates) return null;
  const roots = await Promise.all(
    candidates.map(async (candidate) => {
      try {
        return (await fsp.stat(candidate)).isDirectory() ? candidate : null;
      } catch {
        return null;
      }
    }),
  );
  return roots.filter((root): root is string => root !== null);
}

async function installedPackageManifests(projectRoot: string, root: string): Promise<ResolutionInput[] | null> {
  let entries: Dirent[];
  try {
    entries = await fsp.readdir(root, { withFileTypes: true });
  } catch {
    return [];
  }
  const packageDirectories: string[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const entryPath = path.join(root, entry.name);
    if (entry.name.startsWith("@")) {
      try {
        const scopedEntries = await fsp.readdir(entryPath, { withFileTypes: true });
        for (const scopedEntry of scopedEntries) {
          if (scopedEntry.isDirectory()) packageDirectories.push(path.join(entryPath, scopedEntry.name));
        }
      } catch {
        continue;
      }
    } else {
      packageDirectories.push(entryPath);
    }
    if (packageDirectories.length > limits.packageManifests) return null;
  }
  const manifests = await mapLimit(
    packageDirectories,
    RESOLUTION_INPUT_CONCURRENCY,
    async (directory) => await statInput(projectRoot, path.join(directory, "package.json")),
  );
  const inputs = manifests.filter((input): input is ResolutionInput => input !== null);
  return inputs.length > limits.packageManifests ? null : inputs;
}

/** Cargo.toml files inside the project root, from each Rust source's directory up to the root. */
async function cargoManifestInputs(
  projectRoot: string,
  files: readonly string[],
  opts: Pick<BuildOptions, "languageExtensions">,
): Promise<ResolutionInput[]> {
  const manifests = new Set<string>();
  const visited = new Set<string>();
  for (const file of files) {
    const languageId = supportForFileWithoutHeaderSample(file, opts.languageExtensions)?.id;
    const manifestNames = languageId ? IMPORT_RESOLUTION_ROWS[languageId]?.resolverManifests : undefined;
    if (!manifestNames) continue;
    let directory = path.dirname(file);
    while (isFilePathWithinRoot(projectRoot, directory) && !visited.has(directory)) {
      visited.add(directory);
      for (const manifestName of manifestNames) manifests.add(path.join(directory, manifestName));
      if (path.resolve(directory) === path.resolve(projectRoot)) break;
      const parent = path.dirname(directory);
      if (parent === directory) break;
      directory = parent;
    }
  }
  const inputs = await mapLimit([...manifests], RESOLUTION_INPUT_CONCURRENCY, async (manifest) =>
    (await isPhysicalPathWithinRoot(projectRoot, manifest)) ? await statInput(projectRoot, manifest) : null,
  );
  return inputs
    .filter((input): input is ResolutionInput => input !== null)
    .sort((left, right) => compareStrings(left.path, right.path));
}

/** The inputs of a build that has not read a config yet. */
export function emptyResolverConfigInputs(): ResolverConfigInputs {
  return { readFiles: [], absentFiles: [], readDigests: [], signature: "" };
}

/** The signature of every read, in order, or undefined when any of them was made without one. */
function completeSignatures(
  signatures: readonly (ConfigFileSignature | undefined)[],
): ConfigFileSignature[] | undefined {
  const complete: ConfigFileSignature[] = [];
  for (const signature of signatures) {
    if (!signature) return undefined;
    complete.push(signature);
  }
  return complete;
}

/**
 * Folds the config files of every loaded config into `into`: read and absent files, each once, in a fixed order, and
 * the signature of that read set (each read file's path and content digest, each absent file's path, all relative to
 * the project root), which stays the same until a config file is edited, added or removed. What `into` holds already
 * is one of the loads to fold (`recordedFiles`), so more configs join the set without a look at the files behind it.
 */
function recordConfigInputs(
  into: ResolverConfigInputs,
  found: readonly TsconfigFilesRead[],
  projectRoot: string,
): void {
  const reads = new Map<string, { digest: string; signature: ConfigFileSignature | undefined }>();
  const absentFiles = new Set<string>();
  for (const files of found) {
    files.readFiles.forEach((file, index) => {
      if (reads.has(file)) return;
      reads.set(file, { digest: files.readDigests[index] ?? "", signature: files.readSignatures[index] });
    });
    for (const file of files.absentFiles) absentFiles.add(file);
  }
  for (const file of reads.keys()) absentFiles.delete(file);
  const read = [...reads].sort(([left], [right]) => compareStrings(left, right));
  const absent = [...absentFiles].sort(compareStrings);
  const hash = crypto.createHash("sha256");
  for (const [file, { digest }] of read) hash.update(`read\0${normalizedRelativePath(projectRoot, file)}\0${digest}\n`);
  for (const file of absent) hash.update(`absent\0${normalizedRelativePath(projectRoot, file)}\n`);
  into.readFiles = read.map(([file]) => file);
  into.absentFiles = absent;
  into.readDigests = read.map(([, { digest }]) => digest);
  const signatures = completeSignatures(read.map(([, { signature }]) => signature));
  if (signatures) into.readSignatures = signatures;
  else delete into.readSignatures;
  into.signature = hash.digest("hex");
}

/** What `inputs` recorded, as the files of one load, so that it folds with the loads of more directories. */
function recordedFiles(inputs: ResolverConfigInputs): TsconfigFilesRead {
  return {
    readFiles: inputs.readFiles,
    absentFiles: inputs.absentFiles,
    readDigests: inputs.readDigests,
    readSignatures: inputs.readSignatures ?? [],
  };
}

/** `inputs` once a build has read a config file, so that an index of a project with no config carries nothing. */
export function resolverConfigInputsOf(inputs: ResolverConfigInputs): ResolverConfigInputs | undefined {
  return inputs.readFiles.length || inputs.absentFiles.length ? inputs : undefined;
}

/**
 * The directories of the `files` whose resolution reads a TypeScript config, each with one file in it: the nearest config
 * of a file depends on its directory alone.
 */
function resolutionConfigDirectories(
  files: Iterable<string>,
  languageExtensions: BuildOptions["languageExtensions"],
): Map<string, string> {
  const directories = new Map<string, string>();
  for (const file of files) {
    const support = supportForFileWithoutHeaderSample(file, languageExtensions);
    if (
      support &&
      (IMPORT_RESOLUTION_ROWS[support.id]?.resolutionConfig || graphOnlyLanguageSupportsImportAliases(support.id))
    ) {
      directories.set(path.dirname(file), file);
    }
  }
  return directories;
}

/** What the resolution of each directory's representative file loaded; a config that an earlier load read is not read again. */
async function loadDirectoryConfigs(
  directories: ReadonlyMap<string, string>,
  projectRoot: string,
  opts: Pick<BuildOptions, "logLevel" | "recordConfigSignatures">,
): Promise<TsconfigResolution[]> {
  return await mapLimit(
    [...directories.values()],
    RESOLUTION_INPUT_CONCURRENCY,
    async (file) =>
      await loadTsconfigResolutionFor(file, projectRoot, opts.logLevel, opts.recordConfigSignatures === true),
  );
}

/**
 * Brings `into` up to date for the files a build added after it recorded the config inputs of the files it started from.
 * A file in a directory that none of those reached resolves through its own nearest config, and through every config
 * that one extends. When the added files reach a config that `into` does not name, the configs they reached join what
 * `into` holds, so that the read set, and the signature that a snapshot is signed by, are the ones a cold build, or the
 * next update, derives from the same files. The work is that of the added files and of the configs: no other file of
 * the project is visited again. An update that adds files below directories it already reached changes nothing.
 */
export async function recordAddedFileConfigInputs(
  into: ResolverConfigInputs,
  projectRoot: string,
  addedFiles: readonly string[],
  opts: Pick<BuildOptions, "languageExtensions" | "logLevel" | "recordConfigSignatures">,
): Promise<void> {
  const added = await loadDirectoryConfigs(
    resolutionConfigDirectories(addedFiles, opts.languageExtensions),
    projectRoot,
    opts,
  );
  const recorded = new Set([...into.readFiles, ...into.absentFiles]);
  const reachesUnrecordedConfig = added.some(({ files }) =>
    [...files.readFiles, ...files.absentFiles].some((file) => !recorded.has(file)),
  );
  if (!reachesUnrecordedConfig) return;
  recordConfigInputs(into, [recordedFiles(into), ...added.map((config) => config.files)], projectRoot);
}

/**
 * Fingerprints effective TypeScript and workspace resolution inputs once per cached build.
 * Installed-package inputs are included only when node_modules resolution is enabled.
 * A package tree beyond either bound returns null,
 * making callers re-resolve rather than spending unbounded time scanning installations.
 *
 * Fixed leading and trailing samples detect common in-place edits without retaining whole files;
 * a same-metadata edit outside both samples can still remain stale.
 *
 * `configInputs`, when given, receives the config files the TypeScript resolution read or looked for: each config
 * and every file it extends, found by loads the fingerprint makes anyway, and the signature of that read set. They are
 * recorded before the installed-package walk, so a tree too large to fingerprint (null) still leaves them. A caller
 * that cannot recompute the fingerprint (a session checking freshness, a snapshot signature) uses them instead.
 */
export async function computeResolverEnvironmentFingerprint(
  projectRoot: string,
  files: readonly string[],
  opts: Pick<BuildOptions, "graph" | "languageExtensions" | "logLevel" | "recordConfigSignatures">,
  workspace: WorkspaceConfig | undefined,
  discoveryContext?: ProjectDiscoveryContext,
  configInputs?: ResolverConfigInputs,
): Promise<string | null | undefined> {
  const configs = await loadDirectoryConfigs(
    resolutionConfigDirectories(files, opts.languageExtensions),
    projectRoot,
    opts,
  );
  if (configInputs)
    recordConfigInputs(
      configInputs,
      configs.map((config) => config.files),
      projectRoot,
    );
  const nodeModulesRoots = opts.graph?.resolveNodeModules
    ? await activeNodeModulesRoots(projectRoot, files)
    : undefined;
  if (nodeModulesRoots === null) return null;
  const effectiveConfigs = new Map<string, string>();
  for (const { inputs: config } of configs) {
    if (!config) continue;
    const configFile = normalizedRelativePath(projectRoot, config.configFile);
    if (effectiveConfigs.has(configFile)) continue;
    effectiveConfigs.set(
      configFile,
      JSON.stringify([configFile, normalizedRelativePath(projectRoot, config.baseUrl), config.paths]),
    );
  }
  const hash = crypto.createHash("sha256");
  for (const [, input] of [...effectiveConfigs].sort(([left], [right]) => compareStrings(left, right))) {
    hash.update(`tsconfig\0${input}\n`);
  }
  const packages = [...(workspace?.packages.values() ?? [])].sort((left, right) =>
    compareStrings(left.name, right.name),
  );
  for (const pkg of packages) {
    hash.update(
      `workspace\0${JSON.stringify([pkg.name, normalizedRelativePath(projectRoot, pkg.path), pkg.main, pkg.exports])}\n`,
    );
  }
  // Rust `use` resolution reads each crate's Cargo.toml and the ancestor workspace manifest for
  // path and `workspace = true` dependencies, so those files are resolution inputs too.
  const cargoInputs = await cargoManifestInputs(projectRoot, files, opts);
  for (const input of cargoInputs) {
    hash.update(`cargo\0${input.path}\0${input.size}\0${input.contentHash}\n`);
  }
  // Project boundaries affect cached ordinary using resolution; Using items themselves are project-level facts.
  const csharpManifests = await csharpProjectUsingFiles(
    projectRoot,
    files,
    opts.languageExtensions,
    discoveryContext?.readdirCache,
  );
  const csharpProjects = csharpManifests.filter((file) => file.toLowerCase().endsWith(".csproj"));
  for (const file of csharpProjects) hash.update(`csharp-project\0${normalizedRelativePath(projectRoot, file)}\n`);
  if (!nodeModulesRoots) {
    return effectiveConfigs.size || packages.length || cargoInputs.length || csharpProjects.length
      ? hash.digest("hex")
      : undefined;
  }
  const inputs: ResolutionInput[] = [];
  for (const name of PROJECT_RESOLUTION_INPUTS) {
    const input = await statInput(projectRoot, path.join(projectRoot, name));
    if (input) inputs.push(input);
  }
  for (const root of nodeModulesRoots) {
    for (const name of NODE_MODULES_STATE_INPUTS) {
      const input = await statInput(projectRoot, path.join(root, name));
      if (input) inputs.push(input);
    }
    const manifests = await installedPackageManifests(projectRoot, root);
    if (!manifests || inputs.length + manifests.length > limits.packageManifests) return null;
    inputs.push(...manifests);
  }
  inputs.sort((left, right) => compareStrings(left.path, right.path));
  hash.update("node_modules\0");
  for (const input of inputs) {
    hash.update(`${input.path}\0${input.mtimeMs}\0${input.size}\0${input.contentHash}\n`);
  }
  return hash.digest("hex");
}
