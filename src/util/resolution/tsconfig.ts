import { createHash } from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import {
  createMatchPath,
  createMatchPathAsync,
  type FileExistsAsync,
  type MatchPathAsync,
  type ReadJsonAsync,
} from "tsconfig-paths";
import { logWithLevel, type LogLevel } from "../../logging.js";
import { parseJsonc } from "../comments.js";
import { isMissingPathError } from "../errors.js";
import { currentProbeCache } from "../fs-probe-cache.js";
import { fileIdentityKey, isFilePathWithinRoot, normalizePath, stripBom } from "../paths.js";
import { fileExists } from "../workspace.js";

export type MatchPathFn = ReturnType<typeof createMatchPath>;

/**
 * Each matcher `loadNearestTsconfigFor` makes is paired with an asynchronous twin built from the same
 * `baseUrl` and `paths`, and with a key for those two inputs. The twin runs the same candidate search through
 * the build's probe cache. The key lets files whose configs resolve alike share one resolution.
 */
type MatchPathResolver = { scopeKey: string; matchAsync: MatchPathAsync };
const matchPathResolvers = new WeakMap<MatchPathFn, MatchPathResolver>();
const anonymousMatchPathKeys = new WeakMap<MatchPathFn, string>();
let anonymousMatchPathCount = 0;
const requireJson = createRequire(import.meta.url);

type TsconfigResolutionInputs = {
  configFile: string;
  baseUrl: string;
  paths: Record<string, string[]>;
};

/**
 * The config files one resolution depends on, as absolute paths in `normalizePath` spelling: the files it read (the
 * config and each file it extends) and the `extends` targets it looked for and did not find. An edit to a file it read,
 * or the appearance of one it did not find, changes what the config resolves, wherever the edit is.
 */
export type TsconfigFilesRead = {
  readonly readFiles: readonly string[];
  readonly absentFiles: readonly string[];
  /** The digest of the text read from each of `readFiles`, in the same order. */
  readonly readDigests: readonly string[];
  /**
   * The size and modification time that each of `readFiles` had when it was read, in the same order. Empty unless the
   * load asked for them (see `loadTsconfigResolutionFor`): taking them costs a metadata call for each config read.
   */
  readonly readSignatures: readonly ConfigFileSignature[];
};

/**
 * What a file looked like when a resolution read it: the stat that the handle gave before the read, so that an edit between
 * the two leaves the text newer than its signature, which a later comparison shows as a change and never as a match.
 */
export type ConfigFileSignature = { readonly size: number; readonly mtimeMs: number };

type FilesBeingRead = {
  readFiles: string[];
  absentFiles: string[];
  readDigests: string[];
  readSignatures: ConfigFileSignature[];
};

type CachedTsconfig = {
  result: { matchPath?: MatchPathFn };
  inputs?: TsconfigResolutionInputs;
  /** Recorded even when the config could not be read, so that a repaired config is found. */
  files: TsconfigFilesRead;
  /** Set when the config was found and could not be read. */
  failed?: true;
};

const NO_CONFIG_FILES: TsconfigFilesRead = Object.freeze({
  readFiles: [],
  absentFiles: [],
  readDigests: [],
  readSignatures: [],
});

const tsconfigCache = new Map<string, CachedTsconfig>();
const resolvedTsconfigCache = new Map<string, Promise<CachedTsconfig>>();

async function findNearestTsconfig(startFromFile: string, projectRoot: string): Promise<string | null> {
  const resolvedProjectRoot = path.resolve(projectRoot);
  const projectRootKey = fileIdentityKey(resolvedProjectRoot);
  let dir = path.dirname(startFromFile);
  while (isFilePathWithinRoot(resolvedProjectRoot, dir)) {
    const candidate = path.join(dir, "tsconfig.json");
    if (await fileExists(candidate)) return candidate;
    if (fileIdentityKey(dir) === projectRootKey) break;
    const parent = path.dirname(dir);
    if (!isFilePathWithinRoot(resolvedProjectRoot, parent)) break;
    dir = parent;
  }
  return null;
}

interface TsconfigCompilerOptions {
  baseUrl?: unknown;
  paths?: unknown;
}

interface TsconfigJson {
  compilerOptions?: TsconfigCompilerOptions;
  extends?: unknown;
}

function sanitizeTsconfigPaths(value: unknown): Record<string, string[]> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const paths: Record<string, string[]> = {};
  for (const [key, patterns] of Object.entries(value)) {
    if (!Array.isArray(patterns) || !patterns.every((pattern) => typeof pattern === "string")) continue;
    paths[key] = patterns;
  }
  return paths;
}

function isPathLikeExtendsSpecifier(spec: string): boolean {
  return (
    spec.startsWith(".") || path.posix.isAbsolute(spec) || path.win32.isAbsolute(spec) || /^[A-Za-z]:[\\/]/.test(spec)
  );
}

function localExtendsCandidates(cfgDir: string, spec: string): string[] {
  const basePath = path.resolve(cfgDir, spec);
  if (basePath.endsWith(".json")) {
    return [basePath];
  }
  return [basePath, `${basePath}.json`, path.join(basePath, "tsconfig.json")];
}

async function resolveTsconfigExtendsPath(
  cfgDir: string,
  spec: string,
  projectRoot: string,
  absentFiles: string[],
): Promise<string | null> {
  if (isPathLikeExtendsSpecifier(spec)) {
    for (const candidate of localExtendsCandidates(cfgDir, spec)) {
      if (!isFilePathWithinRoot(projectRoot, candidate)) continue;
      if (await fileExists(candidate)) return candidate;
      absentFiles.push(normalizePath(candidate));
    }
    return null;
  }

  const requireFromConfig = createRequire(path.join(cfgDir, "tsconfig.json"));
  const resolved = resolvePackageFile(requireFromConfig, spec);
  if (resolved && isFilePathWithinRoot(projectRoot, resolved)) return resolved;
  absentFiles.push(...packageExtendsCandidates(requireFromConfig, spec, projectRoot));
  return null;
}

/** The file that `spec` names in the `node_modules` directories above the config, or null where it is installed nowhere. */
function resolvePackageFile(requireFromConfig: NodeJS.Require, spec: string): string | null {
  try {
    return requireFromConfig.resolve(spec);
  } catch {
    return null;
  }
}

/**
 * Where a package-style `extends` request would be found: its file in each `node_modules` directory that the request
 * searches inside the project root, as the request spells it and, for a request that names no `.json` file, as the
 * `.json` file of that name. A request that finds nothing keeps these in the read set, so that a package installed
 * later is noticed like a relative target that appears. They are only watched: a request that `require.resolve` does
 * not resolve stays unresolved, as it always did, and a package that a `main` or `exports` entry resolves, rather than
 * a file of that name, is not followed.
 */
function packageExtendsCandidates(requireFromConfig: NodeJS.Require, spec: string, projectRoot: string): string[] {
  const names = spec.endsWith(".json") ? [spec] : [spec, `${spec}.json`];
  const candidates: string[] = [];
  for (const directory of requireFromConfig.resolve.paths(spec) ?? []) {
    if (!isFilePathWithinRoot(projectRoot, directory)) continue;
    for (const name of names) {
      const candidate = path.join(directory, name);
      if (isFilePathWithinRoot(projectRoot, candidate)) candidates.push(normalizePath(candidate));
    }
  }
  return candidates;
}

type LoadedTsconfig = { baseUrl: string; paths: Record<string, string[]> };

/**
 * The text of the config at `file`. A read that takes the signature of the file goes through one handle, the stat first;
 * any other read is the whole-file read that the resolution always made.
 */
async function readConfigFile(
  file: string,
  withSignature: boolean,
): Promise<{ raw: string; signature?: ConfigFileSignature }> {
  if (!withSignature) return { raw: stripBom(await fsp.readFile(file, "utf8")) };
  const handle = await fsp.open(file, "r");
  try {
    const { size, mtimeMs } = await handle.stat();
    return { raw: stripBom(await handle.readFile("utf8")), signature: { size, mtimeMs } };
  } finally {
    await handle.close();
  }
}

/** What the config at `cfgPath` and the configs it extends resolve to, or undefined where `cfgPath` is no longer a file. */
async function loadTsconfigConfig(
  cfgPath: string,
  projectRoot: string,
  files: FilesBeingRead,
  withSignatures: boolean,
  seen: Set<string> = new Set(),
): Promise<LoadedTsconfig | undefined> {
  const normalizedCfgPath = path.resolve(cfgPath);
  if (!isFilePathWithinRoot(projectRoot, normalizedCfgPath)) {
    return { baseUrl: path.resolve(projectRoot).replace(/\\/g, "/"), paths: {} };
  }
  const cfgKey = fileIdentityKey(normalizedCfgPath);
  if (seen.has(cfgKey)) {
    return { baseUrl: path.dirname(normalizedCfgPath).replace(/\\/g, "/"), paths: {} };
  }
  seen.add(cfgKey);

  let read: { raw: string; signature?: ConfigFileSignature };
  try {
    read = await readConfigFile(cfgPath, withSignatures);
  } catch (error) {
    // The file was found and is gone now (`require.resolve` remembers a package file for the life of the process, also
    // after it is deleted). It is looked for again, like a target that was never there, so that its return is noticed.
    if (!isMissingPathError(error)) throw error;
    files.absentFiles.push(normalizePath(normalizedCfgPath));
    return undefined;
  }
  const { raw, signature } = read;
  files.readFiles.push(normalizePath(normalizedCfgPath));
  files.readDigests.push(createHash("sha256").update(raw).digest("hex"));
  if (signature) files.readSignatures.push(signature);
  const json = parseJsonc<TsconfigJson>(raw);
  const cfgDir = path.dirname(cfgPath);
  const compilerOptions = json.compilerOptions;
  const baseUrlRaw = compilerOptions?.baseUrl;
  let ownBaseUrl: string | null = null;
  if (typeof baseUrlRaw === "string") {
    ownBaseUrl = path.isAbsolute(baseUrlRaw) ? baseUrlRaw : path.resolve(cfgDir, baseUrlRaw);
  }
  const paths = sanitizeTsconfigPaths(compilerOptions?.paths);

  if (typeof json.extends === "string") {
    const extendsPath = await resolveTsconfigExtendsPath(cfgDir, json.extends, projectRoot, files.absentFiles);
    const parent = extendsPath
      ? await loadTsconfigConfig(extendsPath, projectRoot, files, withSignatures, seen)
      : undefined;
    if (parent) {
      const baseUrl = ownBaseUrl ?? parent.baseUrl;
      const mergedPaths: Record<string, string[]> = { ...parent.paths };

      if (ownBaseUrl) {
        for (const [key, patterns] of Object.entries(parent.paths)) {
          mergedPaths[key] = patterns.map((pattern) =>
            path.relative(baseUrl, path.resolve(parent.baseUrl, pattern)).replace(/\\/g, "/"),
          );
        }
      }
      for (const [key, patterns] of Object.entries(paths)) {
        mergedPaths[key] = patterns.map((pattern) => pattern.replace(/\\/g, "/"));
      }
      return { baseUrl: baseUrl.replace(/\\/g, "/"), paths: mergedPaths };
    }
  }

  const baseUrl = ownBaseUrl ?? cfgDir;

  const normalizedPaths: Record<string, string[]> = {};
  for (const [key, patterns] of Object.entries(paths)) {
    normalizedPaths[key] = patterns.map((p) => p.replace(/\\/g, "/"));
  }

  return { baseUrl: baseUrl.replace(/\\/g, "/"), paths: normalizedPaths };
}

/**
 * Whether `files` holds the signature of every file it read: true of a load that took them, and of one that read
 * nothing. A cached load that does not hold them cannot answer one that asks for them.
 */
function holdsSignatures(files: TsconfigFilesRead): boolean {
  return files.readSignatures.length === files.readFiles.length;
}

async function loadTsconfigFor(
  file: string,
  projectRoot: string,
  logLevel?: LogLevel,
  withSignatures = false,
): Promise<CachedTsconfig> {
  const dir = path.dirname(file);
  const cacheKey = `${fileIdentityKey(path.resolve(projectRoot))}::${fileIdentityKey(path.resolve(dir))}`;
  const cached = tsconfigCache.get(cacheKey);
  if (cached && (!withSignatures || holdsSignatures(cached.files))) return cached;

  const cfgPath = await findNearestTsconfig(file, projectRoot);
  if (!cfgPath) {
    const val: CachedTsconfig = { result: {}, files: NO_CONFIG_FILES };
    tsconfigCache.set(cacheKey, val);
    return val;
  }

  const configKey = `${fileIdentityKey(path.resolve(projectRoot))}::${fileIdentityKey(cfgPath)}`;
  let pending = resolvedTsconfigCache.get(configKey);
  if (pending && withSignatures && !holdsSignatures((await pending).files)) pending = undefined;
  if (!pending) {
    pending = createTsconfigResolution(cfgPath, projectRoot, logLevel, withSignatures);
    resolvedTsconfigCache.set(configKey, pending);
  }
  const val = await pending;
  tsconfigCache.set(cacheKey, val);
  return val;
}

/**
 * The key of a matcher's inputs: a digest of its `baseUrl` and `paths`. Matchers with equal inputs share a key and
 * different inputs never do, whichever configs were read before, so no table of keys grows in a long-lived process.
 */
function matchPathInputsKey(baseUrl: string, paths: Record<string, string[]>): string {
  const digest = createHash("sha256")
    .update(JSON.stringify([baseUrl, Object.entries(paths)]))
    .digest("hex");
  return `config${digest.slice(0, 32)}`;
}

async function createTsconfigResolution(
  cfgPath: string,
  projectRoot: string,
  logLevel: LogLevel | undefined,
  withSignatures: boolean,
): Promise<CachedTsconfig> {
  const files: FilesBeingRead = { readFiles: [], absentFiles: [], readDigests: [], readSignatures: [] };
  try {
    const loaded = await loadTsconfigConfig(cfgPath, projectRoot, files, withSignatures);
    if (!loaded) return { result: {}, files };
    const { baseUrl, paths } = loaded;
    const matchPath = createMatchPath(baseUrl, paths);
    matchPathResolvers.set(matchPath, {
      scopeKey: matchPathInputsKey(baseUrl, paths),
      matchAsync: createMatchPathAsync(baseUrl, paths),
    });
    return { result: { matchPath }, inputs: { configFile: cfgPath, baseUrl, paths }, files };
  } catch (error) {
    logWithLevel(logLevel, "warn", `Warning: Failed to load tsconfig at ${cfgPath}:`, error);
    return { result: {}, files, failed: true };
  }
}

export async function loadNearestTsconfigFor(
  file: string,
  projectRoot: string,
  logLevel?: LogLevel,
): Promise<{ matchPath?: MatchPathFn }> {
  return (await loadTsconfigFor(file, projectRoot, logLevel)).result;
}

export async function loadTsconfigResolutionInputsFor(
  file: string,
  projectRoot: string,
  logLevel?: LogLevel,
): Promise<TsconfigResolutionInputs | undefined> {
  return (await loadTsconfigFor(file, projectRoot, logLevel)).inputs;
}

/** What the nearest config of a file resolves to, and every config file that resolution read or looked for. */
export type TsconfigResolution = {
  inputs: TsconfigResolutionInputs | undefined;
  files: TsconfigFilesRead;
  /** Set when there is a config that could not be read, so that nobody knows what it resolves to. */
  failed?: true;
};

/**
 * What the nearest config of `file` resolves, and every config file that resolution read or looked for. A config with
 * no `extends` reads only itself: recording adds no file system call. `withSignatures` also takes the size and
 * modification time of each config as it is read, from the handle that reads it, for a caller that keeps them as the
 * baseline of a later freshness check; any other load reads each config as a whole file, with no metadata call.
 */
export async function loadTsconfigResolutionFor(
  file: string,
  projectRoot: string,
  logLevel?: LogLevel,
  withSignatures = false,
): Promise<TsconfigResolution> {
  const { inputs, files, failed } = await loadTsconfigFor(file, projectRoot, logLevel, withSignatures);
  return { inputs, files, ...(failed ? { failed } : {}) };
}

/**
 * The inputs that decide what `matchPath` resolves: the `baseUrl` and `paths` it was made from. Matchers made
 * from equal inputs share a key. A matcher made elsewhere has a key of its own, so it never shares a result
 * with one made from a config.
 */
export function matchPathScopeKey(matchPath: MatchPathFn | undefined): string {
  if (!matchPath) return "none";
  const registered = matchPathResolvers.get(matchPath);
  if (registered) return registered.scopeKey;
  let key = anonymousMatchPathKeys.get(matchPath);
  if (key === undefined) {
    anonymousMatchPathCount += 1;
    key = `custom${anonymousMatchPathCount}`;
    anonymousMatchPathKeys.set(matchPath, key);
  }
  return key;
}

function statIsFileSync(candidate: string): boolean {
  try {
    return fs.statSync(candidate).isFile();
  } catch {
    return false;
  }
}

function toError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}

/**
 * The path `matchPath` returns for `spec`: the first candidate under the config's `baseUrl` and `paths` that
 * is a file inside the project root.
 *
 * Inside a build the candidates are answered by the build's probe cache. Outside a build, for a matcher not
 * made by `loadNearestTsconfigFor`, and for an empty extension list (the library's asynchronous search then
 * ends on a `package.json` probe and reads past its candidate list), `matchPath` runs as it is.
 */
export async function matchMappedSpecifier(
  matchPath: MatchPathFn,
  spec: string,
  projectRoot: string,
  resolutionExtensions: readonly string[],
): Promise<string | undefined> {
  const probes = currentProbeCache();
  const resolver = matchPathResolvers.get(matchPath);
  if (!probes || !resolver || !resolutionExtensions.length) {
    return matchPath(
      spec,
      undefined,
      (candidate: string) => isFilePathWithinRoot(projectRoot, candidate) && statIsFileSync(candidate),
      resolutionExtensions,
    );
  }
  const { promise, resolve, reject } = Promise.withResolvers<string | undefined>();
  // A throw inside the library's continuation would otherwise escape as an unhandled rejection.
  const guard = (continuation: () => void): void => {
    try {
      continuation();
    } catch (error) {
      reject(toError(error));
    }
  };
  // A candidate outside the project root is rejected without a probe, as the standalone search does.
  const fileExistsAsync: FileExistsAsync = (candidate, callback) => {
    const kind = isFilePathWithinRoot(projectRoot, candidate) ? probes.kind(candidate) : Promise.resolve(null);
    void kind.then((found) => {
      guard(() => callback(undefined, found === "file"));
    }, reject);
  };
  // `matchPath` reads a package.json with `require` when it exists, and so does this.
  const readJsonAsync: ReadJsonAsync = (jsonPath, callback) => {
    void probes.kind(jsonPath).then((kind) => {
      guard(() => {
        if (kind === null) {
          callback();
          return;
        }
        let content: unknown;
        try {
          content = requireJson(jsonPath);
        } catch (error) {
          callback(toError(error));
          return;
        }
        callback(undefined, content);
      });
    }, reject);
  };
  guard(() => {
    resolver.matchAsync(spec, readJsonAsync, fileExistsAsync, resolutionExtensions, (error, found) => {
      if (error) reject(error);
      else resolve(found);
    });
  });
  return await promise;
}

export function clearTsconfigCache(): void {
  tsconfigCache.clear();
  resolvedTsconfigCache.clear();
}
