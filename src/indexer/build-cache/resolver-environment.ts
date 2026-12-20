import crypto from "node:crypto";
import type { Dirent } from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { mapLimit } from "../../util/concurrency.js";
import { directoryListingPath, isFilePathWithinRoot, isPhysicalPathWithinRoot } from "../../util/paths.js";
import { supportForFileWithoutHeaderSample } from "../../languages.js";
import { graphOnlyLanguageSupportsImportAliases } from "../../document-links.js";
import {
  loadTsconfigResolutionFor,
  type ConfigFileSignature,
  type TsconfigFilesRead,
  type TsconfigResolution,
} from "../../util/resolution/tsconfig.js";
import { pythonPackagingInputs } from "../../util/resolution/python.js";
import { PYTHON_MANIFEST } from "../../util/resolution/python-source-layout.js";
import type { CargoManifestRead } from "../../util/resolution/cargo-targets.js";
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

type ResolutionInput = CargoManifestRead & {
  mtimeMs: number;
  size: number;
  contentHash: string;
};

function normalizedRelativePath(projectRoot: string, target: string): string {
  return path.relative(projectRoot, target).replace(/\\/g, "/");
}

/**
 * Stat a resolution input and hash its content. An input that is not a manifest hashes a leading and a trailing
 * sample. A `manifest` is one that a resolver reads: it hashes the whole file, so an edit anywhere
 * in it changes the digest, and keeps the bytes when they fit in one sample.
 */
async function statInput(projectRoot: string, target: string, manifest = false): Promise<ResolutionInput | null> {
  try {
    const stat = await fsp.stat(target);
    if (!stat.isFile()) return null;
    const sampleBytes = Math.min(stat.size, RESOLUTION_INPUT_SAMPLE_BYTES);
    const hash = crypto.createHash("sha256");
    let source: Buffer | undefined;
    if (sampleBytes) {
      const first = Buffer.allocUnsafe(sampleBytes);
      const handle = await fsp.open(target, "r");
      try {
        const firstRead = await handle.read(first, 0, sampleBytes, 0);
        hash.update(first.subarray(0, firstRead.bytesRead));
        if (stat.size > sampleBytes) {
          if (manifest) {
            const remainder = Buffer.allocUnsafe(stat.size - firstRead.bytesRead);
            const remainderRead = await handle.read(remainder, 0, remainder.length, firstRead.bytesRead);
            hash.update(remainder.subarray(0, remainderRead.bytesRead));
          } else {
            const last = Buffer.allocUnsafe(sampleBytes);
            const lastRead = await handle.read(last, 0, sampleBytes, stat.size - sampleBytes);
            hash.update(last.subarray(0, lastRead.bytesRead));
          }
        } else if (manifest && firstRead.bytesRead === stat.size) {
          source = first;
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
      ...(source ? { source } : {}),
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
    entries = await fsp.readdir(directoryListingPath(root), { withFileTypes: true });
  } catch {
    return [];
  }
  const packageDirectories: string[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const entryPath = path.join(root, entry.name);
    if (entry.name.startsWith("@")) {
      try {
        const scopedEntries = await fsp.readdir(directoryListingPath(entryPath), { withFileTypes: true });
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
    (await isPhysicalPathWithinRoot(projectRoot, manifest)) ? await statInput(projectRoot, manifest, true) : null,
  );
  return inputs
    .filter((input): input is ResolutionInput => input !== null)
    .sort((left, right) => compareStrings(left.path, right.path));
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

type ConfigDirectory = { file: string; sources: number; reads?: TsconfigFilesRead };
type ActiveConfig = { resolution: TsconfigResolution; directories: number };

type ResolverEnvironmentSummary = {
  fingerprint: string | null | undefined;
  configInputs: ResolverConfigInputs | undefined;
};

type ResolverEnvironment = ResolverEnvironmentSummary & {
  directories: Map<string, ConfigDirectory>;
  configs: Map<TsconfigFilesRead, ActiveConfig>;
  sharedInputs: crypto.Hash | null | undefined;
  cargoManifests: readonly CargoManifestRead[];
  pythonPackagingDigest: string | undefined;
  hasPythonSourceLayout: boolean;
};

/** Records the read and absent files of the active configs, once each and in a fixed order. */
function collectConfigInputs(configs: Iterable<ActiveConfig>, projectRoot: string): ResolverConfigInputs | undefined {
  const reads = new Map<string, { digest: string; signature: ConfigFileSignature | undefined }>();
  const absentFiles = new Set<string>();
  for (const { resolution } of configs) {
    const { files } = resolution;
    files.readFiles.forEach((file, index) => {
      // path-identity: spelling -- The config loader supplies the logical spelling of each read.
      if (reads.has(file)) return;
      // path-identity: spelling -- Keep the logical spelling in the digest and the session's read set.
      reads.set(file, { digest: files.readDigests[index] ?? "", signature: files.readSignatures[index] });
    });
    for (const file of files.absentFiles) {
      // path-identity: spelling -- The config loader supplies the logical spelling of each failed lookup.
      absentFiles.add(file);
    }
  }
  if (!reads.size && !absentFiles.size) return undefined;
  for (const file of reads.keys()) absentFiles.delete(file);
  const read = [...reads].sort(([left], [right]) => compareStrings(left, right));
  const absent = [...absentFiles].sort(compareStrings);
  const hash = crypto.createHash("sha256");
  for (const [file, { digest }] of read) hash.update(`read\0${normalizedRelativePath(projectRoot, file)}\0${digest}\n`);
  for (const file of absent) hash.update(`absent\0${normalizedRelativePath(projectRoot, file)}\n`);
  const signatures = completeSignatures(read.map(([, { signature }]) => signature));
  return {
    readFiles: read.map(([file]) => file),
    absentFiles: absent,
    readDigests: read.map(([, { digest }]) => digest),
    signature: hash.digest("hex"),
    ...(signatures ? { readSignatures: signatures } : {}),
  };
}

/** The nearest TypeScript config depends on the file's directory, not its basename. */
function resolutionConfigDirectory(
  file: string,
  languageExtensions: BuildOptions["languageExtensions"],
): string | undefined {
  const support = supportForFileWithoutHeaderSample(file, languageExtensions);
  if (!support) return undefined;
  if (IMPORT_RESOLUTION_ROWS[support.id]?.resolutionConfig || graphOnlyLanguageSupportsImportAliases(support.id)) {
    return path.dirname(file);
  }
  return undefined;
}

function addConfigSource(
  directories: Map<string, ConfigDirectory>,
  file: string,
  languageExtensions: BuildOptions["languageExtensions"],
): ConfigDirectory | undefined {
  const directory = resolutionConfigDirectory(file, languageExtensions);
  if (directory === undefined) return;
  // path-identity: spelling -- The source listing and its updates supply the logical directory spellings.
  const entry = directories.get(directory);
  if (entry) {
    entry.sources++;
    return;
  }
  const first = { file, sources: 1 };
  // path-identity: spelling -- Resolve configurations from the logical source directory.
  directories.set(directory, first);
  return first;
}

async function loadDirectoryConfigs(
  directories: Iterable<ConfigDirectory>,
  configs: Map<TsconfigFilesRead, ActiveConfig>,
  projectRoot: string,
  opts: Pick<BuildOptions, "logLevel" | "recordConfigSignatures">,
): Promise<boolean> {
  const entries = [...directories];
  const resolutions = await mapLimit(entries, RESOLUTION_INPUT_CONCURRENCY, (entry) =>
    loadTsconfigResolutionFor(entry.file, projectRoot, opts.logLevel, opts.recordConfigSignatures ?? false),
  );
  let added = false;
  for (let i = 0; i < entries.length; i++) {
    const resolution = resolutions[i]!;
    const { files } = resolution;
    if (!files.readFiles.length && !files.absentFiles.length && !resolution.inputs) continue;
    entries[i]!.reads = files;
    // Directory loads of the same config share one memoized read. Count it until its last directory is retired.
    const existing = configs.get(files);
    if (existing) {
      existing.directories++;
    } else {
      configs.set(files, { resolution, directories: 1 });
      added = true;
    }
  }
  return added;
}

function summarizeResolverEnvironment(
  projectRoot: string,
  configs: ReadonlyMap<TsconfigFilesRead, ActiveConfig>,
  sharedInputs: crypto.Hash | null | undefined,
): ResolverEnvironmentSummary {
  const configInputs = collectConfigInputs(configs.values(), projectRoot);
  if (sharedInputs === null) return { configInputs, fingerprint: null };
  const effectiveConfigs = new Map<string, string>();
  for (const { resolution } of configs.values()) {
    const config = resolution.inputs;
    if (!config) continue;
    const configFile = normalizedRelativePath(projectRoot, config.configFile);
    // path-identity: relative -- Deduplicate effective configs by the logical path used in the digest.
    if (effectiveConfigs.has(configFile)) continue;
    // path-identity: relative -- The digest signs the config file and base URL relative to the project root.
    effectiveConfigs.set(
      configFile,
      JSON.stringify([configFile, normalizedRelativePath(projectRoot, config.baseUrl), config.paths]),
    );
  }
  if (!effectiveConfigs.size && !sharedInputs) return { configInputs, fingerprint: undefined };
  const hash = sharedInputs?.copy() ?? crypto.createHash("sha256");
  for (const [, input] of [...effectiveConfigs].sort(([left], [right]) => compareStrings(left, right))) {
    hash.update(`tsconfig\0${input}\n`);
  }
  return { configInputs, fingerprint: hash.digest("hex") };
}

/**
 * Update the TypeScript part of the environment from the accepted source changes. Only a newly reached directory
 * loads its config. Retained directories keep the inputs read during validation, including shared extends targets.
 */
export async function updateResolverConfigScope(
  environment: ResolverEnvironment,
  projectRoot: string,
  addedFiles: readonly string[],
  deletedFiles: ReadonlySet<string>,
  opts: Pick<BuildOptions, "languageExtensions" | "logLevel" | "recordConfigSignatures">,
): Promise<ResolverEnvironment> {
  const { directories, configs, sharedInputs } = environment;
  let added: ConfigDirectory[] | undefined;
  for (const file of addedFiles) {
    const entry = addConfigSource(directories, file, opts.languageExtensions);
    if (entry) (added ??= []).push(entry);
  }
  const reachedNewConfig = added ? await loadDirectoryConfigs(added, configs, projectRoot, opts) : false;
  let retiredConfig = false;
  for (const file of deletedFiles) {
    const directory = resolutionConfigDirectory(file, opts.languageExtensions);
    if (directory === undefined) continue;
    // path-identity: spelling -- Retire the file under the same logical spelling used by the manifest.
    const entry = directories.get(directory);
    if (!entry || --entry.sources) continue;
    // path-identity: spelling -- No remaining file in this logical directory uses its config.
    directories.delete(directory);
    if (!entry.reads) continue;
    const config = configs.get(entry.reads)!;
    if (--config.directories) continue;
    configs.delete(entry.reads);
    retiredConfig = true;
  }
  if (retiredConfig || reachedNewConfig) {
    Object.assign(environment, summarizeResolverEnvironment(projectRoot, configs, sharedInputs));
  }
  return environment;
}

/**
 * Read and fingerprint the inputs of a cached build. Keep its TypeScript directory loads for an incremental update
 * that changes which configs have readers. A package tree beyond either bound has no fingerprint, so callers
 * re-resolve rather than spending unbounded time scanning installations.
 */
export async function readResolverEnvironment(
  projectRoot: string,
  files: readonly string[],
  opts: Pick<BuildOptions, "graph" | "languageExtensions" | "logLevel" | "recordConfigSignatures">,
  workspace: WorkspaceConfig | undefined,
  discoveryContext?: ProjectDiscoveryContext,
): Promise<ResolverEnvironment> {
  const directories = new Map<string, ConfigDirectory>();
  const configs = new Map<TsconfigFilesRead, ActiveConfig>();
  for (const file of files) addConfigSource(directories, file, opts.languageExtensions);
  await loadDirectoryConfigs(directories.values(), configs, projectRoot, opts);
  const inputs = await readSharedResolverInputs(projectRoot, files, opts, workspace, discoveryContext);
  return {
    directories,
    configs,
    ...inputs,
    ...summarizeResolverEnvironment(projectRoot, configs, inputs.sharedInputs),
  };
}

/**
 * Hash the non-TypeScript inputs. Ancestor resolution manifests are hashed in full. A Cargo.toml
 * that fits in a sample also narrows the added-file recheck without being read again. Other inputs
 * (project lockfiles and installed package manifests) hash fixed leading and trailing samples;
 * a same-metadata edit outside both samples can still remain stale.
 */
async function readSharedResolverInputs(
  projectRoot: string,
  files: readonly string[],
  opts: Pick<BuildOptions, "graph" | "languageExtensions">,
  workspace: WorkspaceConfig | undefined,
  discoveryContext: ProjectDiscoveryContext | undefined,
): Promise<
  Pick<ResolverEnvironment, "sharedInputs" | "cargoManifests" | "pythonPackagingDigest" | "hasPythonSourceLayout">
> {
  const { digest: pythonPackagingDigest, layout } = pythonPackagingInputs(projectRoot);
  const hasPythonSourceLayout = !!layout;
  const pythonInputs = { pythonPackagingDigest, hasPythonSourceLayout };
  const nodeModulesRoots = opts.graph?.resolveNodeModules
    ? await activeNodeModulesRoots(projectRoot, files)
    : undefined;
  if (nodeModulesRoots === null) return { ...pythonInputs, sharedInputs: null, cargoManifests: [] };
  const hash = crypto.createHash("sha256");
  const packages = [...(workspace?.packages.values() ?? [])].sort((left, right) =>
    compareStrings(left.name, right.name),
  );
  for (const pkg of packages) {
    hash.update(
      `workspace\0${JSON.stringify([pkg.name, normalizedRelativePath(projectRoot, pkg.path), pkg.main, pkg.exports])}\n`,
    );
  }
  if (pythonPackagingDigest) hash.update(`python-root\0${pythonPackagingDigest}\n`);
  if (layout) {
    // For nested pyprojects, only membership matters. Their contents never select a source root.
    const boundaries = files
      .filter((file) => path.basename(file) === PYTHON_MANIFEST)
      .map((file) => normalizedRelativePath(projectRoot, file))
      .filter((file) => file !== PYTHON_MANIFEST)
      .sort(compareStrings);
    for (const file of boundaries) hash.update(`python-boundary\0${file}\n`);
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
  const csharpProjects = csharpManifests.filter((file) => {
    // path-identity: spelling -- This is a case-insensitive suffix check, not a path identity comparison.
    return file.toLowerCase().endsWith(".csproj");
  });
  for (const file of csharpProjects) hash.update(`csharp-project\0${normalizedRelativePath(projectRoot, file)}\n`);
  if (!nodeModulesRoots) {
    const sharedInputs =
      packages.length || cargoInputs.length || csharpProjects.length || pythonPackagingDigest ? hash : undefined;
    return { ...pythonInputs, sharedInputs, cargoManifests: cargoInputs };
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
    if (!manifests || inputs.length + manifests.length > limits.packageManifests) {
      return { ...pythonInputs, sharedInputs: null, cargoManifests: cargoInputs };
    }
    inputs.push(...manifests);
  }
  inputs.sort((left, right) => compareStrings(left.path, right.path));
  hash.update("node_modules\0");
  for (const input of inputs) {
    hash.update(`${input.path}\0${input.mtimeMs}\0${input.size}\0${input.contentHash}\n`);
  }
  return { ...pythonInputs, sharedInputs: hash, cargoManifests: cargoInputs };
}
