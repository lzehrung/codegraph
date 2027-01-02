import fs from "node:fs";
import { mayBePhpScript, phpScriptPatterns, readPhpScript, showsPhp } from "../languages/php-scripts.js";
import { isIgnoredTerraformFile } from "../languages/terraform/files.js";
import fsp from "node:fs/promises";
import path from "node:path";
import { findSymbolicLinks, globPaths, type DirentReaddir } from "./glob.js";
import picomatch from "picomatch";
import { performance } from "node:perf_hooks";
import { logWithLevel, type LogLevel } from "../logging.js";
import { compareStrings, stringifyUnknown } from "./strings.js";
import { isMissingPathError } from "./errors.js";
import {
  createPathContext,
  createRootPathMapper,
  createRootPathRebaser,
  directoriesAround,
  directoryListingPath,
  fileIdentityKey,
  isCanonicalRelativePath,
  isFilePathWithinRoot,
  normalizePath,
  resolvePhysicalPath,
  sortProjectFiles,
  type PathContext,
  type PhysicalPath,
} from "./paths.js";
import { isRelativePathInside, matchesDiscoveryGlob } from "./discovery-path.js";
import { DEFAULT_PROJECT_MANIFESTS, findGitLocation } from "./repository-anchor.js";

export { isRelativePathInside, matchesDiscoveryGlob } from "./discovery-path.js";
export { DEFAULT_PROJECT_MANIFESTS } from "./repository-anchor.js";
import {
  PROJECT_FILE_DEFINITIONS,
  type ProjectFileDefinition,
  type ProjectFileInfo,
  type ProjectFileDiscoveryOptions,
  type SymlinkProbeMode,
} from "./project-files/definitions.js";
import { trimToNull } from "./project-files/parsers.js";
import { mapLimitSemaphore } from "./concurrency.js";
import { CODEGRAPH_CONFIG_FILE } from "../config.js";
import { engineChoice } from "../engine/choice.js";
import {
  createGitDiscoveryCache,
  getGitRepositoryRoot,
  isGitProjectRootIgnored,
  isGitRepo,
  isGitTimeoutError,
  listGitExcludeFiles,
  listGitIgnoredPaths,
  listGitSubmoduleDirectories,
  listGitWorktreeCandidates,
  listUntrackedFiles,
  rememberGitProjectRootIgnored,
  rememberGitWorktreeRoot,
  type GitDiscoveryCache,
} from "./git.js";

export type {
  ProjectFileDefinition,
  ProjectFileInfo,
  ProjectFileKind,
  ProjectFileRole,
  ProjectFileType,
  ProjectFileDiscoveryOptions,
  SymlinkProbeMode,
} from "./project-files/definitions.js";

export const DEFAULT_PROJECT_FILE_IGNORES = [
  "**/node_modules/**",
  "**/.git/**",
  // Never treat Codegraph's own on-disk state as project input. `.codegraph/` contains
  // lifecycle metadata and the indexer disk cache. Keep the legacy cache ignore so
  // pre-migration checkouts stay excluded from discovery.
  "**/.codegraph/**",
  "**/.codegraph-cache/**",
  "**/dist/**",
  "**/build/**",
  "**/target/**",
  "**/.venv/**",
  "**/venv/**",
  "**/site-packages/**",
  "**/__pycache__/**",
  "**/vendor/bundle/**",
  "**/.build/**",
  "**/Pods/**",
  // `terraform init` copies remote modules and provider plugins here; they are not project source.
  "**/.terraform/**",
];

export const DEFAULT_PROJECT_PATTERNS = [
  "**/*.{ts,tsx,js,jsx,mts,cts,mjs,cjs,py,pyi,pyw,php,phtml,php4,php8,vue,svelte,astro,hbs,handlebars,md,mdx,rst,adoc,asciidoc,go,java,cs,csx,razor,cshtml,xaml,axaml,rb,rbw,rake,gemspec,erb,haml,slim,jbuilder,builder,rs,html,htm,xhtml,css,scss,less,kt,kts,ktm,swift,zig,c,h,i,cc,cpp,cxx,c++,hpp,hh,hxx,ipp,tpp,inl,cppm,ixx,mxx,sql,ddl,pgsql,mysql,tf,tfvars,tfvars.json}",
  "**/{terragrunt.hcl,Rakefile,Guardfile,Capfile}",
  ...DEFAULT_PROJECT_MANIFESTS.map((name) => `**/${name}`),
];

/** Whether somebody asks for every source, and not only for files with certain names. */
function listsAllSources(patterns: readonly string[]): boolean {
  return DEFAULT_PROJECT_PATTERNS.every((pattern) => patterns.includes(pattern));
}

const REALPATH_FILTER_CONCURRENCY = 64;

/**
 * Working-tree candidate listing shared by `listProjectFiles` and `discoverProjectFiles`.
 *
 * `files` are tracked plus untracked-but-not-ignored paths (including initialized submodule
 * contents). `symlinkCandidatePaths` are the subset worth `lstat`-screening as directory
 * links: Git mode 120000 plus extensionless or bundle-directory names. `gitignoreFiles` are
 * the ignore sources that still apply to those paths, so a caller can reuse the set without
 * re-probing Git.
 */
export type GitCandidateSet = {
  files: string[];
  symlinkCandidatePaths: string[];
  gitignoreFiles: GitignoreSource[];
  gitignoreRoots: string[];
  gitignoreAliases: GitIgnoreSourceRoot[];
  /** Scope paths in Git's physical spelling, used only for ignore matching through a root alias. */
  toGitPath?: (file: string) => string;
};

/** The hash of the files that configure discovery (`computeConfigHash`), and the files it covers. */
export type ConfigHashResult = {
  hash: string;
  error?: string;
  /** The files whose content the hash covers; empty when they could not be listed. */
  files: readonly string[];
};

/**
 * Per-operation discovery cache. Creating it does not start filesystem or Git work.
 * Source, metadata, and child listings share its path context and discovery results.
 */
export type ProjectDiscoveryContext = DiscoveryContext;

export function createProjectDiscoveryContext(projectRoot: string): ProjectDiscoveryContext {
  return new DiscoveryContext(projectRoot);
}

type DiscoveryWorkProgress = {
  activity: string;
  current: number;
  total: number;
};

type DiscoveryTimingStep = {
  name: string;
  ms: number;
};

export type DiscoveryWorkCallbacks = {
  onDiscoveryProgress?: (progress: DiscoveryWorkProgress) => void;
  onDiscoveryTiming?: (step: DiscoveryTimingStep) => void;
};

function emitDiscoveryActivity(
  report: ((progress: DiscoveryWorkProgress) => void) | undefined,
  activity: string,
  current = 0,
  total = 0,
): void {
  report?.({ activity, current, total });
}

function emitDiscoveryTiming(
  record: ((step: DiscoveryTimingStep) => void) | undefined,
  name: string,
  startedAt: number,
): void {
  record?.({ name, ms: Math.round(performance.now() - startedAt) });
}

/** A link's resolved path relative to the physical project root, or null if it has no usable target there. */
export type SymlinkTarget = { kind: "file" | "directory"; path: string } | null;

type SymlinkDiscoveryCallback = (
  links: ReadonlyMap<string, SymlinkTarget>,
  missing: readonly string[],
  watched: readonly string[],
) => void;

type InternalProjectFileDiscoveryOptions = ProjectFileDiscoveryOptions &
  DiscoveryWorkCallbacks & {
    onGitCandidatesDiscovered?: (candidates: GitCandidateSet | null) => void;
    /**
     * Receives observed symlinks and their resolved targets, then the screened paths where a symlink may return:
     * those with nothing at them (`missing`) and those that hold a directory or could not be read (`watched`).
     */
    onSymlinksDiscovered?: SymlinkDiscoveryCallback;
    /**
     * List only what a full listing reaches through symlinks: the files below each safe symlinked directory and the
     * symlinks that are files themselves. `candidates` names the paths to screen; without it, the paths a full listing
     * screens. `screenOnly` paths may retire a link path but do not supply source files. `gitListedFiles` are Git's
     * extra source entries below those candidates, not additional crawl roots.
     */
    linkedOnly?: {
      candidates?: readonly string[];
      screenOnly?: ReadonlySet<string>;
      gitListedFiles?: readonly string[];
    };
    discoveryContext?: ProjectDiscoveryContext;
    /** File links the caller already identified with lstat. */
    knownFileLinks?: ReadonlySet<string>;
    /** Whether the project has PHP, for a caller that hands over only some of its files. */
    holdsPhp?: () => boolean;
  };

type ProjectMetadataPublicOptions = Pick<
  ProjectFileDiscoveryOptions,
  "logLevel" | "knownSymlinkDirectories" | "onSymlinkDirectoriesDiscovered"
>;

type ProjectMetadataDiscoveryOptions = ProjectMetadataPublicOptions &
  DiscoveryWorkCallbacks & {
    knownGitCandidates?: GitCandidateSet | null;
    onGitCandidatesDiscovered?: (candidates: GitCandidateSet | null) => void;
    discoveryContext?: ProjectDiscoveryContext;
  };

type GitignoreRule = {
  baseDir: string;
  negated: boolean;
  dirOnly: boolean;
  matches: (relativePath: string) => boolean;
};

type SafeSymlinkDirectoryCrawlOptions = {
  globRoot?: string;
  filterIgnoreGlobs?: string[];
  onlyFiles?: boolean;
  markDirectories?: boolean;
  knownSymlinkDirectories?: readonly string[];
  candidatePaths?: readonly string[];
  candidateKinds?: ReadonlyMap<string, SymlinkCandidateKind>;
  gitDirectoryCandidates?: readonly string[];
  resolvedSafeSymlinkDirectories?: readonly string[];
  onSymlinkDirectoriesDiscovered?: (directories: readonly string[], mode: SymlinkProbeMode) => void;
  onSymlinksDiscovered?: SymlinkDiscoveryCallback;
  onPathCheckProgress?: (current: number, total: number) => void;
  globReaddir?: DirentReaddir;
};

type RootSafePath = {
  path: string;
  realPath: PhysicalPath;
};

function createPathCheckProgressReporter(
  total: number,
  onProgress: ((current: number, total: number) => void) | undefined,
): () => void {
  onProgress?.(0, total);
  let completed = 0;
  return () => {
    completed += 1;
    if (completed === total || completed % 100 === 0) onProgress?.(completed, total);
  };
}

function isPresent(value: string | undefined): value is string {
  return value !== undefined;
}

function normalizeGlobPattern(globPattern: string): string {
  return globPattern.trim().replace(/\\/g, "/");
}

const ROOT_CONFIG_NAME_MATCHERS = [...DEFAULT_PROJECT_MANIFESTS, CODEGRAPH_CONFIG_FILE].map((pattern) =>
  picomatch(normalizeGlobPattern(pattern), { dot: true }),
);

function isRootConfigFileName(fileName: string): boolean {
  return ROOT_CONFIG_NAME_MATCHERS.some((matcher) => matcher(fileName));
}

async function listRootConfigFiles(
  root: string,
  state: DiscoveryContext | undefined,
  includeCodegraphConfig: boolean,
): Promise<string[]> {
  const entries = await readDirectoryWithFileTypes(root, state);
  const files: string[] = [];
  for (const entry of entries) {
    if (!isRootConfigFileName(entry.name)) continue;
    if (!includeCodegraphConfig && entry.name === CODEGRAPH_CONFIG_FILE) continue;
    const file = normalizePath(path.join(root, entry.name));
    if (!entry.isFile()) {
      if (!entry.isSymbolicLink()) continue;
      try {
        if (!(await fsp.stat(file)).isFile()) continue;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === "ENOENT" || code === "ENOTDIR") continue;
        throw error;
      }
    }
    files.push(file);
  }
  return files;
}

const DIRECTORY_METADATA_EXTENSIONS = new Set<string>();
const DIRECTORY_METADATA_BASENAMES = new Set<string>();
for (const definition of PROJECT_FILE_DEFINITIONS) {
  if (definition.kind !== "dir") continue;
  for (const pattern of definition.patterns) {
    if (!pattern.includes("*") && !pattern.includes("?")) {
      DIRECTORY_METADATA_BASENAMES.add(pattern.toLowerCase());
      continue;
    }
    const trimmed = pattern.replaceAll("*", "").replaceAll("?", "");
    const lastDot = trimmed.lastIndexOf(".");
    if (lastDot < 0) continue;
    DIRECTORY_METADATA_EXTENSIONS.add(trimmed.slice(lastDot).toLowerCase());
  }
}

/**
 * Git lists files, not directories. A directory symlink still appears as one path.
 * Ordinary data files (`row.json`) are not directory links, so probing every Git
 * candidate spent one lstat per JSON/CSV. Tracked symlinks are identified by Git
 * mode 120000 regardless of extension. Untracked paths and Windows checkouts that
 * do not record 120000 still need this name heuristic: no extension, a bundle
 * directory marker such as `App.xcodeproj`, or a literal directory name such as `.idea`.
 */
export function couldBeDirectorySymlink(filePath: string): boolean {
  const basename = path.posix.basename(normalizePath(filePath));
  if (DIRECTORY_METADATA_BASENAMES.has(basename.toLowerCase())) return true;
  const extension = path.posix.extname(basename);
  if (!extension) return true;
  return DIRECTORY_METADATA_EXTENSIONS.has(extension.toLowerCase());
}

function isProjectMetadataDirectoryName(dirPath: string): boolean {
  const basename = path.posix.basename(normalizePath(dirPath));
  if (DIRECTORY_METADATA_BASENAMES.has(basename.toLowerCase())) return true;
  const extension = path.posix.extname(basename);
  return Boolean(extension) && DIRECTORY_METADATA_EXTENSIONS.has(extension.toLowerCase());
}

function globLiteralPrefix(globPattern: string): string[] {
  const prefix: string[] = [];
  let seenLiteral = false;
  for (const segment of globPattern.split("/")) {
    if (!segment) continue;
    if (!seenLiteral && segment === "**") continue;
    if (segment.includes("*") || segment.includes("?")) break;
    seenLiteral = true;
    prefix.push(segment);
  }
  return prefix;
}

function isSegmentPrefix(prefix: readonly string[], pathSegments: readonly string[]): boolean {
  if (!prefix.length || prefix.length > pathSegments.length) return false;
  return prefix.every((segment, index) => pathSegments[index] === segment);
}

/**
 * Whether an include glob explicitly re-opens a default-ignored root, so a default ignore
 * should stay active for every OTHER root the includes never mention. A parent include
 * such as vendor/ re-opens a nested ignore such as vendor/bundle. Compares
 * literal path segments rather than attempting general glob-vs-glob intersection.
 */
function isIgnoreGlobReopenedByIncludes(ignoreGlob: string, includeGlobs: readonly string[]): boolean {
  const ignoreLiterals = ignoreGlob.split("/").filter((segment) => segment && !segment.includes("*"));
  if (!ignoreLiterals.length) return false;
  return includeGlobs.some((includeGlob) => {
    const includeSegments = includeGlob.split("/");
    if (ignoreLiterals.every((segment) => includeSegments.includes(segment))) return true;
    const includePrefix = globLiteralPrefix(includeGlob);
    return isSegmentPrefix(includePrefix, ignoreLiterals) || isSegmentPrefix(ignoreLiterals, includePrefix);
  });
}

function isLocationIndependentGlob(globPattern: string): boolean {
  return globPattern.startsWith("**/");
}

export function translateGlobRootIgnoreGlobsForScanRoot(
  scanRoot: string,
  globRoot: string,
  ignoreGlobs: readonly string[],
): string[] {
  const relativeScanRoot = normalizePath(path.relative(globRoot, scanRoot));
  if (!relativeScanRoot || !isRelativePathInside(relativeScanRoot)) {
    return ignoreGlobs.map(normalizeGlobPattern).filter(Boolean);
  }

  const rootPrefix = `${relativeScanRoot}/`;
  return ignoreGlobs
    .map(normalizeGlobPattern)
    .filter(Boolean)
    .map((globPattern): string | undefined => {
      const rootRelativePattern = globPattern.startsWith("/") ? globPattern.slice(1) : globPattern;
      if (isLocationIndependentGlob(rootRelativePattern)) return rootRelativePattern;
      if (rootRelativePattern === relativeScanRoot || rootRelativePattern === `${relativeScanRoot}/**`) return "**";
      if (rootRelativePattern.startsWith(rootPrefix)) return rootRelativePattern.slice(rootPrefix.length) || "**";
      return undefined;
    })
    .filter(isPresent);
}

function stripGitignoreTrailingSpaces(line: string): string {
  let end = line.length;
  while (end > 0 && line[end - 1] === " ") {
    let slashCount = 0;
    for (let i = end - 2; i >= 0 && line[i] === "\\"; i -= 1) {
      slashCount += 1;
    }
    if (slashCount % 2 === 1) {
      break;
    }
    end -= 1;
  }
  return line.slice(0, end);
}

function parseGitignoreRule(baseDir: string, rawLine: string): GitignoreRule | null {
  const trimmedLine = stripGitignoreTrailingSpaces(rawLine);
  if (!trimmedLine) return null;
  if (trimmedLine.startsWith("#")) return null;

  const negated = trimmedLine.startsWith("!");
  let pattern = negated ? trimmedLine.slice(1) : trimmedLine;
  if (!pattern || pattern === "/") return null;

  const dirOnly = pattern.endsWith("/");
  if (dirOnly) {
    pattern = pattern.slice(0, -1);
  }
  if (pattern.startsWith("/")) {
    pattern = pattern.slice(1);
  }
  pattern = pattern.replace(/^\\([#!])/, "$1").replace(/\\/g, "/");
  if (!pattern) return null;

  const anchored = trimmedLine.startsWith("/") || (negated && trimmedLine.startsWith("!/"));
  const baseMatcherPattern = anchored || pattern.includes("/") ? pattern : `**/${pattern}`;
  const matcherPattern = dirOnly ? `${baseMatcherPattern}/**` : [baseMatcherPattern, `${baseMatcherPattern}/**`];
  return {
    baseDir: normalizePath(baseDir),
    negated,
    dirOnly,
    matches: picomatch(matcherPattern, { dot: true }),
  };
}

/**
 * The rules one `.gitignore` directory declares, kept with that directory.
 *
 * Storing the base alongside the rules lets the matcher resolve one relative path per
 * group instead of one per rule.
 */
type GitignoreRuleGroup = {
  baseDir: string;
  repositoryRoot: string | undefined;
  rules: GitignoreRule[];
};

type GitignoreIndex = {
  hasRules: boolean;
  repositoryRoots: string[];
  repositoryAliases: GitIgnoreSourceRoot[];
  /**
   * Rule groups keyed by {@link fileIdentityKey} of the declaring directory, so one base
   * directory can never be keyed two ways.
   */
  byBaseDir: Map<string, GitignoreRuleGroup>;
};

const EMPTY_GITIGNORE_INDEX: GitignoreIndex = {
  hasRules: false,
  repositoryRoots: [],
  repositoryAliases: [],
  byBaseDir: new Map(),
};

type FileTextResult = { ok: true; text: string } | { ok: false; error: unknown };

class DiscoveryContext {
  readonly projectRoot: string;
  readonly paths: PathContext;
  readonly git: GitDiscoveryCache;
  readonly gitCandidatesByRoot = new Map<string, Promise<GitCandidateSet | null>>();
  readonly ignoreIndexByKey = new Map<string, Promise<GitignoreIndex>>();
  readonly fileTextByPath = new Map<string, Promise<FileTextResult>>();
  readonly readdirCache = new Map<string, Promise<fs.Dirent[]>>();
  readonly globReaddir: DirentReaddir;
  /** The listed directories below the project root that Git ignores; `undefined` when Git could not answer. */
  ignoredListedDirectories: Promise<ReadonlySet<string> | undefined> | undefined;
  /**
   * The configuration hash of this operation by `configHashKey`. The first caller computes it, and the rest of the
   * operation shares the result.
   */
  readonly configHashes = new Map<string, Promise<ConfigHashResult>>();

  constructor(projectRoot: string) {
    this.projectRoot = projectRoot;
    this.paths = createPathContext(projectRoot);
    this.git = createGitDiscoveryCache(this.paths);
    this.globReaddir = (directory, _options, callback) => {
      readDirectoryWithFileTypes(directory, this).then(
        (entries) => callback(null, entries),
        (error: NodeJS.ErrnoException) => callback(error, []),
      );
    };
  }
}

function globReaddirOption(state: DiscoveryContext | undefined): { readdir?: DirentReaddir } {
  if (!state) return {};
  return { readdir: state.globReaddir };
}

function globReaddirField(state: DiscoveryContext | undefined): { globReaddir?: DirentReaddir } {
  if (!state) return {};
  return { globReaddir: state.globReaddir };
}

async function readDirectoryWithFileTypes(
  directory: string,
  state: DiscoveryContext | undefined,
): Promise<fs.Dirent[]> {
  if (!state) return fsp.readdir(directoryListingPath(directory), { withFileTypes: true });
  // A crawl names a directory with a trailing separator and a walk without one: both read the same listing.
  const key = fileIdentityKey(directory.replace(/[\\/]+$/, ""));
  const cached = state.readdirCache.get(key);
  if (cached) return cached;
  const pending = fsp.readdir(directoryListingPath(directory), { withFileTypes: true });
  state.readdirCache.set(key, pending);
  return pending;
}

async function readDiscoveryFileResult(state: DiscoveryContext | undefined, filePath: string): Promise<FileTextResult> {
  if (!state) {
    try {
      return { ok: true, text: await fsp.readFile(filePath, "utf8") };
    } catch (error) {
      return { ok: false, error };
    }
  }
  const key = fileIdentityKey(filePath);
  const cached = state.fileTextByPath.get(key);
  if (cached) return await cached;
  const pending = (async (): Promise<FileTextResult> => {
    try {
      return { ok: true, text: await fsp.readFile(filePath, "utf8") };
    } catch (error) {
      return { ok: false, error };
    }
  })();
  state.fileTextByPath.set(key, pending);
  return await pending;
}

export async function readProjectDiscoveryFileText(
  discoveryContext: ProjectDiscoveryContext | undefined,
  filePath: string,
): Promise<string> {
  const result = await readDiscoveryFileResult(discoveryContext, filePath);
  if (result.ok) return result.text;
  if (result.error instanceof Error) throw result.error;
  throw new Error(`Failed to read ${filePath}: ${stringifyUnknown(result.error)}`);
}

/**
 * The key of a configuration hash: the root as the caller spells it. An operation hashes the one root it was given, and a
 * second spelling of it only computes the same hash again, so no identity lookup is spent on the key.
 */
function configHashKey(projectRoot: string, includeCodegraphConfig: boolean): string {
  return `${normalizePath(path.resolve(projectRoot))}\0${includeCodegraphConfig ? 1 : 0}`;
}

/**
 * The configuration hash that this operation computed, or is computing, for `projectRoot`; undefined when it has not.
 * Computing one costs a full Git candidate listing, so a caller that only compares it looks here first and compares
 * only what the operation already pays for.
 */
export function findSharedConfigHash(
  context: ProjectDiscoveryContext,
  projectRoot: string,
  includeCodegraphConfig = true,
): Promise<ConfigHashResult> | undefined {
  return context.configHashes.get(configHashKey(projectRoot, includeCodegraphConfig));
}

/**
 * Computes the configuration hash once per operation: a later caller shares the first caller's result, so one operation
 * (a session load, a file plan, an index build) reads the project root and hashes its configuration once.
 */
export function shareConfigHash(
  context: ProjectDiscoveryContext,
  projectRoot: string,
  includeCodegraphConfig: boolean,
  compute: () => Promise<ConfigHashResult>,
): Promise<ConfigHashResult> {
  const key = configHashKey(projectRoot, includeCodegraphConfig);
  let pending = context.configHashes.get(key);
  if (!pending) {
    pending = compute();
    context.configHashes.set(key, pending);
  }
  return pending;
}

function sharedGitignoreIndex(
  state: DiscoveryContext | undefined,
  cacheKey: string,
  load: () => Promise<GitignoreIndex>,
): Promise<GitignoreIndex> {
  if (!state) return load();
  let pending = state.ignoreIndexByKey.get(cacheKey);
  if (!pending) {
    pending = load();
    state.ignoreIndexByKey.set(cacheKey, pending);
  }
  return pending;
}

/**
 * The key of `root`'s entries in `context`. The project root keeps its identity key, so source discovery, metadata
 * discovery, and config hashing share its listing. Any other root is keyed by its exact spelling: its listing spells
 * every path with it, and one build can name the same directory two ways (after a directory is renamed in case outside
 * Git, tracked files keep the old spelling and untracked files take the new one).
 */
function rootEntryKey(context: DiscoveryContext, root: string): string {
  const spelling = normalizePath(path.resolve(root));
  const identity = context.paths.fileKey(spelling);
  return identity === context.paths.fileKey(path.resolve(context.projectRoot)) ? identity : spelling;
}

function rememberGitCandidates(
  state: DiscoveryContext | undefined,
  root: string,
  candidates: GitCandidateSet | null,
): void {
  if (!state) return;
  const key = rootEntryKey(state, root);
  if (state.gitCandidatesByRoot.has(key)) return;
  state.gitCandidatesByRoot.set(key, Promise.resolve(candidates));
}

export async function getSharedGitCandidates(
  context: ProjectDiscoveryContext | undefined,
  root: string,
  logLevel: LogLevel | undefined,
  callbacks?: DiscoveryWorkCallbacks,
  physicalRoot?: string,
): Promise<GitCandidateSet | null> {
  const state = context;
  if (!state) return await listGitCandidateFiles(root, logLevel, callbacks, undefined, physicalRoot);
  const key = rootEntryKey(state, root);
  const cached = state.gitCandidatesByRoot.get(key);
  if (cached) return await cached;
  const pending = deriveOrListGitCandidates(state, root, logLevel, callbacks, physicalRoot);
  state.gitCandidatesByRoot.set(key, pending);
  return await pending;
}

async function deriveOrListGitCandidates(
  context: DiscoveryContext,
  root: string,
  logLevel: LogLevel | undefined,
  callbacks: DiscoveryWorkCallbacks | undefined,
  physicalRoot: string | undefined,
): Promise<GitCandidateSet | null> {
  const derived = await deriveNestedGitCandidates(context, root).catch(() => undefined);
  if (derived !== undefined) return derived;
  return await listGitCandidateFiles(root, logLevel, callbacks, context, physicalRoot);
}

/**
 * Environment variables that fix the repository or work tree of every Git process, or end Git's search for a
 * repository early. With one set, Git started below the project root need not find the repository Git started at the
 * root finds.
 */
const GIT_REPOSITORY_ENVIRONMENT = ["GIT_DIR", "GIT_WORK_TREE", "GIT_CEILING_DIRECTORIES"] as const;

function gitEnvironmentFixesRepository(): boolean {
  return GIT_REPOSITORY_ENVIRONMENT.some((name) => process.env[name] !== undefined);
}

/**
 * Whether `root` or a directory between it and `projectRoot` holds a `.git` entry: a submodule, nested repository, or
 * linked worktree that Git started in `root` would use instead of the project root's repository.
 */
async function hasGitEntryBelowProjectRoot(projectRoot: string, root: string): Promise<boolean> {
  let directory = root;
  for (;;) {
    try {
      await fsp.lstat(path.join(directory, ".git"));
      return true;
    } catch (error) {
      if (!isMissingPathError(error)) return true;
    }
    const parent = path.dirname(directory);
    if (parent === directory) return true;
    if (!isRelativePathInside(path.relative(projectRoot, parent))) return false;
    directory = parent;
  }
}

/** `directory` normalized with one trailing slash: the prefix of every path below it. */
function directoryPrefix(directory: string): string {
  const normalized = normalizePath(directory);
  return normalized.endsWith("/") ? normalized : `${normalized}/`;
}

/** Every directory that holds a listed file below the directory spelled `prefix`, relative to it and spelled as listed. */
function listedDirectories(prefix: string, files: readonly string[]): string[] {
  const directories = new Set<string>();
  for (const file of files) {
    if (!file.startsWith(prefix)) continue;
    let directory = file.slice(prefix.length);
    for (let end = directory.lastIndexOf("/"); end > 0; end = directory.lastIndexOf("/")) {
      directory = directory.slice(0, end);
      if (directories.has(directory)) break;
      directories.add(directory);
    }
  }
  return Array.from(directories);
}

/**
 * The listed directories below the project root that Git ignores, from one `git check-ignore` of all of them, asked
 * only once a root below the project root could be derived; `undefined` when Git could not answer. It is the question
 * the listing of each such root asks Git for that root alone.
 */
function ignoredListedDirectories(
  context: DiscoveryContext,
  projectRoot: string,
  project: GitCandidateSet,
): Promise<ReadonlySet<string> | undefined> {
  if (!context.ignoredListedDirectories) {
    const directories = listedDirectories(directoryPrefix(projectRoot), project.files);
    context.ignoredListedDirectories = listGitIgnoredPaths(projectRoot, directories).catch(() => undefined);
  }
  return context.ignoredListedDirectories;
}

/** The run of sorted `paths` that start with `prefix`, as `[start, end)` indexes. */
function sortedPrefixRange(paths: readonly string[], prefix: string): [number, number] {
  let start = 0;
  let end = paths.length;
  while (start < end) {
    const middle = (start + end) >>> 1;
    if (paths[middle]! < prefix) start = middle + 1;
    else end = middle;
  }
  end = start;
  while (end < paths.length && paths[end]!.startsWith(prefix)) end += 1;
  return [start, end];
}

const sortedListedFileKeys = new WeakMap<GitCandidateSet, readonly string[]>();

function listedFileKeys(candidates: GitCandidateSet): readonly string[] {
  let keys = sortedListedFileKeys.get(candidates);
  if (!keys) {
    keys = candidates.files.map(fileIdentityKey).sort();
    sortedListedFileKeys.set(candidates, keys);
  }
  return keys;
}

/**
 * Git's candidates for `root`, a directory below the context's project root, from the project root's listing in this
 * context. Git started in `root` lists exactly those of the project root's files below it when it finds the same
 * repository (no `.git` entry, file system boundary, Git environment variable, or submodule), `root` is spelled as the
 * listing and the file system spell it with no other spelling listed, and Git does not ignore `root`; a root Git
 * ignores is scanned instead.
 *
 * The derived set keeps the project root's ignore sources and index, which answer every path below `root` as `root`'s
 * own would: only the rules on a path's own ancestor chain decide it. Its symlink candidates are the project root's;
 * the listing screens only those below `root`. `undefined` when this is not proven or the project root is not listed
 * yet, and the caller asks Git for `root` itself; `null` when neither directory is in a Git work tree.
 */
async function deriveNestedGitCandidates(
  context: DiscoveryContext,
  root: string,
): Promise<GitCandidateSet | null | undefined> {
  if (gitEnvironmentFixesRepository()) return undefined;
  const projectRoot = path.resolve(context.projectRoot);
  const projectPrefix = directoryPrefix(projectRoot);
  const nestedRoot = path.resolve(root);
  const listedNestedRoot = normalizePath(nestedRoot);
  // Spelled below the project root exactly as the project root is: the ignored-directory check names directories so.
  if (!listedNestedRoot.startsWith(projectPrefix)) return undefined;
  const listedSpelling = listedNestedRoot.slice(projectPrefix.length);
  const listing = context.gitCandidatesByRoot.get(rootEntryKey(context, projectRoot));
  if (!listing) return undefined;
  if (await hasGitEntryBelowProjectRoot(projectRoot, nestedRoot)) return undefined;
  const project = await listing;
  if (!project) return (await isGitRepo(projectRoot, context.git)) ? undefined : null;
  // The first ignore root is the repository; each other one is a submodule, listed by its own repository.
  if (project.gitignoreRoots.length > 1) return undefined;
  const [nestedStat, projectStat, realNestedRoot, realProjectRoot] = await Promise.all([
    fsp.stat(nestedRoot),
    fsp.stat(projectRoot),
    context.paths.physical(nestedRoot),
    context.paths.physical(projectRoot),
  ]);
  // Git's search for a repository stops at a file system boundary.
  if (nestedStat.dev !== projectStat.dev) return undefined;
  // Git checks whether it ignores `root` as the file system spells it, and the files below it as Git lists them.
  if (normalizePath(realNestedRoot) !== `${directoryPrefix(realProjectRoot)}${listedSpelling}`) return undefined;
  const [start, end] = sortedPrefixRange(project.files, `${listedNestedRoot}/`);
  const [keyStart, keyEnd] = sortedPrefixRange(listedFileKeys(project), `${fileIdentityKey(nestedRoot)}/`);
  // Another spelling of `root` names more listed files: Git started in `root` lists them with its spelling, or not.
  if (keyEnd - keyStart !== end - start) return undefined;
  // With nothing listed below it, Git's answer for whether it ignores `root` is not known.
  if (end === start) return undefined;
  const ignoredDirectories = await ignoredListedDirectories(context, projectRoot, project);
  if (!ignoredDirectories) return undefined;
  if (ignoredDirectories.has(listedSpelling)) {
    rememberGitProjectRootIgnored(context.git, realNestedRoot);
    return undefined;
  }
  context.ignoreIndexByKey.set(
    `git:${rootEntryKey(context, nestedRoot)}`,
    sharedGitignoreIndex(context, `git:${rootEntryKey(context, projectRoot)}`, () =>
      buildGitignoreIndex(project.gitignoreFiles, project.gitignoreRoots, project.gitignoreAliases, context),
    ),
  );
  return {
    files: project.files.slice(start, end),
    symlinkCandidatePaths: project.symlinkCandidatePaths,
    gitignoreFiles: project.gitignoreFiles,
    gitignoreRoots: project.gitignoreRoots,
    gitignoreAliases: project.gitignoreAliases,
    ...(project.toGitPath ? { toGitPath: project.toGitPath } : {}),
  };
}

function gitUntrackedListOptions(gitCache: GitDiscoveryCache | undefined): {
  respectGitignore: true;
  discoveryCache?: GitDiscoveryCache;
} {
  if (!gitCache) return { respectGitignore: true };
  return { respectGitignore: true, discoveryCache: gitCache };
}

/**
 * A file of ignore patterns plus the directory its patterns resolve against.
 *
 * For `.gitignore` the base is its own directory; for Git's exclude files the base is
 * the repository root, which is how Git matches them.
 */
export type GitignoreSource = { file: string; baseDir: string; repositoryRoot?: string; priority?: number };

/**
 * Parse `.gitignore` rules from an already-discovered set of `.gitignore` files.
 *
 * Ordered by path depth, not lexically: a directory segment collating before `.` (for
 * example `-vendor` or `!keep`) would otherwise place a child's rule file ahead of its
 * parent's, so a parent could no longer suppress a child whose rules it ignores, and a
 * child negation could re-include files. Depth-first ordering also keeps the "last match
 * wins" order deeper files depend on, and drops the locale sensitivity of `localeCompare`.
 */
async function buildGitignoreIndex(
  sources: readonly GitignoreSource[],
  repositoryRoots: readonly string[] = [],
  repositoryAliases: readonly GitIgnoreSourceRoot[] = [],
  state?: DiscoveryContext,
): Promise<GitignoreIndex> {
  const sorted = [...sources]
    .map(({ file, baseDir, repositoryRoot, priority }) => ({
      file: normalizePath(file),
      baseDir: normalizePath(baseDir),
      priority: priority ?? 2,
      ...(repositoryRoot === undefined ? {} : { repositoryRoot: normalizePath(repositoryRoot) }),
    }))
    .sort((left, right) => {
      const baseDepthDelta = left.baseDir.split("/").length - right.baseDir.split("/").length;
      if (baseDepthDelta !== 0) return baseDepthDelta;
      const priorityDelta = left.priority - right.priority;
      if (priorityDelta !== 0) return priorityDelta;
      if (left.file < right.file) return -1;
      return left.file > right.file ? 1 : 0;
    });
  const gitignoreIndex: GitignoreIndex = {
    hasRules: false,
    repositoryRoots: Array.from(new Set(repositoryRoots.map(normalizePath))).sort(
      (left, right) => right.length - left.length,
    ),
    repositoryAliases: Array.from(
      new Map(
        repositoryAliases.map(({ path: aliasPath, repositoryRoot }) => [
          fileIdentityKey(aliasPath),
          { path: normalizePath(aliasPath), repositoryRoot: normalizePath(repositoryRoot) },
        ]),
      ).values(),
    ).sort((left, right) => right.path.length - left.path.length),
    byBaseDir: new Map(),
  };
  for (const { file, baseDir, repositoryRoot } of sorted) {
    if (isIgnoredByGitignore(path.dirname(file), gitignoreIndex, true)) {
      continue;
    }
    const fileText = await readDiscoveryFileResult(state, file);
    if (!fileText.ok) continue;
    const raw = fileText.text;
    const baseKey = fileIdentityKey(baseDir);
    for (const line of raw.split(/\r?\n/)) {
      const rule = parseGitignoreRule(baseDir, line);
      if (!rule) continue;
      const existing = gitignoreIndex.byBaseDir.get(baseKey);
      if (existing) existing.rules.push(rule);
      else gitignoreIndex.byBaseDir.set(baseKey, { baseDir, repositoryRoot, rules: [rule] });
      gitignoreIndex.hasRules = true;
    }
  }
  return gitignoreIndex;
}

async function findGitignoreFiles(projectRoot: string, state?: DiscoveryContext): Promise<string[]> {
  return await globPaths(["**/.gitignore"], {
    cwd: projectRoot,
    dot: true,
    followSymbolicLinks: false,
    ignore: DEFAULT_PROJECT_FILE_IGNORES,
    ...globReaddirOption(state),
  });
}

async function loadGitignoreIndexForRootAliases(
  projectRoot: string,
  state?: DiscoveryContext,
): Promise<GitignoreIndex> {
  const roots = [projectRoot];
  const realRoot = await resolvePhysicalPath(projectRoot);
  if (normalizePath(realRoot) !== normalizePath(projectRoot)) {
    roots.push(realRoot);
  }
  const sources: GitignoreSource[] = [];
  for (const root of roots) {
    for (const file of await findGitignoreFiles(root, state)) {
      sources.push({ file, baseDir: path.dirname(file) });
    }
  }
  return await buildGitignoreIndex(sources, [], [], state);
}

/**
 * Whether `.gitignore` rules ignore `absolutePath`.
 *
 * Only a `.gitignore` on the path's own ancestor chain can match it, so this walks that
 * chain rather than testing every rule in the project. The skipped rules are exactly the
 * ones whose relative-path check would have rejected them, and applying the chain
 * shallowest-first reproduces the flat list's ordering, so the answer is unchanged.
 * Testing every rule cost O(files x rules): on an Unreal project that meant 55,983
 * candidates against 2,266 rules from 173 `.gitignore` files, or 253.7M evaluations and
 * roughly 21.7s of a 26.1s discovery.
 *
 * The relative path is computed once per declaring directory rather than once per rule.
 * Every rule in a group shares that directory, so the per-rule form repeated identical
 * `path.relative` and normalization work; on the same project that repetition was the
 * dominant remaining cost, at 2.6s of a 3.8s discovery.
 */
function isIgnoredByGitignore(absolutePath: string, gitignoreIndex: GitignoreIndex, isDirectory = false): boolean {
  if (!gitignoreIndex.hasRules) return false;
  const owningRepositoryRoot =
    gitignoreIndex.repositoryRoots.find((root) => isFilePathWithinRoot(root, absolutePath)) ??
    gitignoreIndex.repositoryAliases.find(({ path: aliasPath }) => isFilePathWithinRoot(aliasPath, absolutePath))
      ?.repositoryRoot;
  const chain: GitignoreRuleGroup[] = [];
  let current = normalizePath(path.dirname(absolutePath));
  for (;;) {
    const group = gitignoreIndex.byBaseDir.get(fileIdentityKey(current));
    if (group) chain.push(group);
    const parent = normalizePath(path.dirname(current));
    if (parent === current) break;
    current = parent;
  }
  let ignored = false;
  for (let depth = chain.length - 1; depth >= 0; depth -= 1) {
    const group = chain[depth]!;
    if (
      group.repositoryRoot !== undefined &&
      owningRepositoryRoot !== undefined &&
      fileIdentityKey(group.repositoryRoot) !== fileIdentityKey(owningRepositoryRoot)
    ) {
      continue;
    }
    const relativePath = path.relative(group.baseDir, absolutePath);
    if (!isRelativePathInside(relativePath)) {
      continue;
    }
    const normalizedRelativePath = normalizePath(relativePath);
    const hasSeparator = normalizedRelativePath.includes("/");
    for (const rule of group.rules) {
      if (rule.dirOnly && !hasSeparator && !isDirectory) {
        continue;
      }
      const matchesDirectory = isDirectory && rule.dirOnly && rule.matches(`${normalizedRelativePath}/.directory`);
      if (rule.matches(normalizedRelativePath) || matchesDirectory) {
        ignored = !rule.negated;
      }
    }
  }
  return ignored;
}

async function ensureDirectoryReadable(directoryPath: string, label: string): Promise<string> {
  const resolvedPath = path.resolve(directoryPath);
  let stats: fs.Stats;
  try {
    stats = await fsp.stat(resolvedPath);
  } catch (error) {
    throw new Error(`${label} does not exist or is not readable: ${resolvedPath} (${stringifyUnknown(error)})`);
  }
  if (!stats.isDirectory()) {
    throw new Error(`${label} is not a directory: ${resolvedPath}`);
  }
  return resolvedPath;
}

/**
 * Every directory on the ancestor chain of `files`, up to and including `root`.
 *
 * The ignore matcher only consults rules declared at a path's own ancestors, so this is
 * exactly the set of directories whose `.gitignore` can affect a candidate.
 */
function collectCandidateAncestorDirectories(root: string, files: readonly string[]): string[] {
  const rootKey = fileIdentityKey(root);
  const seen = new Set<string>([rootKey]);
  const directories = [normalizePath(root)];
  for (const file of files) {
    let current = normalizePath(path.dirname(file));
    while (fileIdentityKey(current) !== rootKey) {
      if (seen.has(fileIdentityKey(current))) break;
      seen.add(fileIdentityKey(current));
      directories.push(current);
      const parent = normalizePath(path.dirname(current));
      if (parent === current) break;
      current = parent;
    }
  }
  return directories;
}

export type GitIgnoreSourceRoot = { path: string; repositoryRoot: string };

export function owningGitIgnoreSourceRoot(
  file: string,
  roots: readonly GitIgnoreSourceRoot[],
  realpathMemo?: Map<string, string>,
): GitIgnoreSourceRoot | undefined {
  const normalized = normalizePath(file);
  let owning: GitIgnoreSourceRoot | undefined;
  for (const root of roots) {
    if (
      !isFilePathWithinRoot(root.path, normalized, realpathMemo) &&
      !isFilePathWithinRoot(root.repositoryRoot, normalized, realpathMemo)
    ) {
      continue;
    }
    if (!owning || root.repositoryRoot.length > owning.repositoryRoot.length) {
      owning = root;
    }
  }
  return owning;
}

/**
 * Ownership is pure path containment, so every candidate in the same parent directory
 * shares one answer. The lookup and its realpath memo live only for this discovery pass,
 * so a long-lived process cannot serve a stale owner after the tree changes.
 */
export function createGitIgnoreSourceOwnershipLookup(
  roots: readonly GitIgnoreSourceRoot[],
  realpathMemo: Map<string, string>,
): (file: string) => GitIgnoreSourceRoot | undefined {
  const ownershipByDirectory = new Map<string, GitIgnoreSourceRoot | undefined>();
  return (file: string): GitIgnoreSourceRoot | undefined => {
    const directory = normalizePath(path.dirname(file));
    const key = fileIdentityKey(directory);
    if (ownershipByDirectory.has(key)) {
      return ownershipByDirectory.get(key);
    }
    const owning = owningGitIgnoreSourceRoot(directory, roots, realpathMemo);
    ownershipByDirectory.set(key, owning);
    return owning;
  };
}

async function gitignoreFileIfPresent(directory: string): Promise<string | undefined> {
  const file = normalizePath(path.join(directory, ".gitignore"));
  try {
    const stat = await fsp.stat(file);
    return stat.isFile() ? file : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Locate the `.gitignore` files that can affect the Git candidates, plus Git's
 * other ignore sources.
 *
 * A `.gitignore` only applies beneath its directory. After Git has listed tracked
 * and untracked candidates, the ignore files that can affect those paths live on
 * their ancestor chains up to the owning repository root, including parents of a
 * nested scan root, and at each source root. Stopping at the scan root would miss
 * `packages/.gitignore` when listing `packages/app`. Asking Git for ignored
 * `.gitignore` files walks every gitignored tree looking for them, which times
 * out on a large ignored data directory even after file listing already finished.
 */
async function findGitIgnoreSources(
  sourceRoots: readonly GitIgnoreSourceRoot[],
  candidateFiles: readonly string[],
  gitCache?: GitDiscoveryCache,
): Promise<GitignoreSource[]> {
  const roots = Array.from(
    new Map(
      sourceRoots.map(({ path: sourceRoot, repositoryRoot }) => [
        fileIdentityKey(sourceRoot),
        { path: normalizePath(sourceRoot), repositoryRoot: normalizePath(repositoryRoot) },
      ]),
    ).values(),
  );
  const directories = new Map<string, { dir: string; repositoryRoot: string }>();
  const walkedDirectoryKeys = new Set<string>();
  const addDirectory = (directory: string, repositoryRoot: string): void => {
    const dir = normalizePath(directory);
    const key = fileIdentityKey(dir);
    if (!directories.has(key)) directories.set(key, { dir, repositoryRoot: normalizePath(repositoryRoot) });
  };
  for (const { path: sourceRoot, repositoryRoot } of roots) {
    addDirectory(sourceRoot, repositoryRoot);
  }
  const realpathMemo = new Map<string, string>();
  const owningOf = createGitIgnoreSourceOwnershipLookup(roots, realpathMemo);
  for (const file of candidateFiles) {
    const owning = owningOf(file);
    if (!owning) continue;
    let dir = normalizePath(path.dirname(file));
    const stopKey = fileIdentityKey(owning.repositoryRoot);
    while (true) {
      const dirKey = fileIdentityKey(dir);
      const walkKey = `${dirKey}\0${stopKey}`;
      if (walkedDirectoryKeys.has(walkKey)) break;
      addDirectory(dir, owning.repositoryRoot);
      walkedDirectoryKeys.add(walkKey);
      if (dirKey === stopKey) break;
      const parent = normalizePath(path.dirname(dir));
      if (
        parent === dir ||
        (!isFilePathWithinRoot(owning.path, parent, realpathMemo) &&
          !isFilePathWithinRoot(owning.repositoryRoot, parent, realpathMemo))
      ) {
        break;
      }
      dir = parent;
    }
  }
  const uniqueRepositoryRoots = Array.from(new Set(roots.map((root) => root.repositoryRoot)));
  const [gitignoreHits, excludeLists] = await Promise.all([
    mapLimitSemaphore(
      Array.from(directories.values()),
      REALPATH_FILTER_CONCURRENCY,
      async ({ dir, repositoryRoot }) => {
        const file = await gitignoreFileIfPresent(dir);
        return file ? [{ file, baseDir: dir, repositoryRoot, priority: 2 }] : [];
      },
    ),
    Promise.all(
      uniqueRepositoryRoots.map((root) => listGitExcludeFiles(root, { discoveryCache: gitCache, knownWorktree: true })),
    ),
  ]);
  return [
    ...gitignoreHits.flat(),
    ...excludeLists.flat().map((source) => ({
      ...source,
      repositoryRoot: source.baseDir,
    })),
  ];
}

/**
 * Enumerate candidate project files through Git, or `null` when Git cannot answer.
 *
 * Tracked plus untracked-but-not-ignored files are Git candidates. Submodule files retain
 * their own repository boundary, and source roots cover logical and physical aliases. A caller that already
 * resolved the real path of `root` passes it as `physicalRoot`, so the root is resolved once.
 */
async function listGitCandidateFiles(
  root: string,
  logLevel: LogLevel | undefined,
  opts?: DiscoveryWorkCallbacks,
  state?: ProjectDiscoveryContext,
  physicalRoot?: string,
): Promise<GitCandidateSet | null> {
  const gitCache = state?.git;
  let gitListStart: number | undefined;
  let gitIgnoreStart: number | undefined;
  try {
    const realRoot = normalizePath(physicalRoot ?? (await (state?.paths.physical(root) ?? resolvePhysicalPath(root))));
    const aliased = fileIdentityKey(realRoot) !== fileIdentityKey(root);
    const toGitPath = aliased ? createRootPathRebaser(root, realRoot) : undefined;
    const toLogicalPath = aliased ? createRootPathRebaser(realRoot, root) : undefined;
    const untrackedOptions = gitUntrackedListOptions(gitCache);
    // Config can be read alongside the repository facts, but membership must not precede the sampled HEAD.
    const location = findGitLocation(realRoot);
    const gitEntry = location && !location.bare ? location.root : undefined;
    if (gitCache && !aliased && gitEntry === path.resolve(realRoot)) {
      void listGitExcludeFiles(realRoot, { discoveryCache: gitCache, knownWorktree: true });
    }
    const rootIgnore = gitEntry && isGitProjectRootIgnored(realRoot, gitCache);
    if (rootIgnore) void rootIgnore.catch(() => undefined);
    const gitRoot = (await isGitRepo(root, gitCache)) ? root : realRoot;
    if (!(await isGitRepo(gitRoot, gitCache))) return null;
    const reportedRepositoryRoot = await getGitRepositoryRoot(gitRoot, gitCache);
    if (!reportedRepositoryRoot) return null;
    let gitRepositoryRoot = reportedRepositoryRoot;
    if (toGitPath) {
      gitRepositoryRoot = toGitPath(reportedRepositoryRoot);
      const scopeInRepository = createRootPathMapper(gitRepositoryRoot).toRelative(realRoot);
      if (scopeInRepository !== "." && !isCanonicalRelativePath(scopeInRepository)) {
        gitRepositoryRoot = normalizePath(await resolvePhysicalPath(gitRepositoryRoot));
        const resolvedScope = createRootPathMapper(gitRepositoryRoot).toRelative(realRoot);
        if (resolvedScope !== "." && !isCanonicalRelativePath(resolvedScope)) return null;
      }
      if (gitCache && fileIdentityKey(gitRepositoryRoot) === fileIdentityKey(realRoot)) {
        rememberGitWorktreeRoot(gitCache, gitRepositoryRoot, gitRoot);
      }
    }
    const atWorktreeRoot = fileIdentityKey(gitRepositoryRoot) === fileIdentityKey(realRoot);
    const ignored = rootIgnore || isGitProjectRootIgnored(realRoot, gitCache);
    if (!atWorktreeRoot && (await ignored)) return null;
    emitDiscoveryActivity(opts?.onDiscoveryProgress, "Listing Git files");
    const listStartedAt = performance.now();
    gitListStart = listStartedAt;
    const [{ tracked, untracked, stageSpecial }, isIgnored] = await Promise.all([
      listGitWorktreeCandidates(gitRoot, untrackedOptions),
      ignored,
    ]);
    if (isIgnored) return null;
    const listedThroughAlias = toGitPath && gitRoot === root;
    const submoduleRoots = await Promise.all(
      stageSpecial.gitlinks.map(async (directory) => ({
        gitPath: listedThroughAlias ? toGitPath(directory) : directory,
        physicalPath: normalizePath(await resolvePhysicalPath(directory).catch(() => directory)),
      })),
    );
    const submoduleUntracked = await Promise.all(
      submoduleRoots.map(async ({ physicalPath }) => await listUntrackedFiles(physicalPath, untrackedOptions)),
    );
    const rootFiles = [...tracked, ...untracked];
    const physicalFiles = sortProjectFiles(
      new Set([...(listedThroughAlias ? rootFiles.map(toGitPath) : rootFiles), ...submoduleUntracked.flat()]),
    );
    const files = toLogicalPath ? physicalFiles.map(toLogicalPath) : physicalFiles;
    const symlinks =
      toLogicalPath && gitRoot !== root ? stageSpecial.symlinks.map(toLogicalPath) : stageSpecial.symlinks;
    const symlinkCandidatePaths = sortProjectFiles(
      new Set([...symlinks, ...files.filter((file) => couldBeDirectorySymlink(file))]),
    );
    const gitignoreRoots = [gitRepositoryRoot, ...submoduleRoots.map(({ physicalPath }) => physicalPath)];
    const sourceRoots = [
      { path: toGitPath ? realRoot : normalizePath(root), repositoryRoot: gitRepositoryRoot },
      { path: realRoot, repositoryRoot: gitRepositoryRoot },
      { path: gitRepositoryRoot, repositoryRoot: gitRepositoryRoot },
      ...submoduleRoots.flatMap(({ gitPath, physicalPath }) => [
        { path: gitPath, repositoryRoot: physicalPath },
        { path: physicalPath, repositoryRoot: physicalPath },
      ]),
    ];
    emitDiscoveryTiming(opts?.onDiscoveryTiming, "git-list", listStartedAt);
    gitListStart = undefined;
    emitDiscoveryActivity(opts?.onDiscoveryProgress, "Listing Git files", files.length, files.length);
    emitDiscoveryActivity(opts?.onDiscoveryProgress, "Listing Git ignore files");
    const ignoreStartedAt = performance.now();
    gitIgnoreStart = ignoreStartedAt;
    const gitignoreFiles = await findGitIgnoreSources(sourceRoots, physicalFiles, gitCache);
    emitDiscoveryTiming(opts?.onDiscoveryTiming, "git-ignore", ignoreStartedAt);
    gitIgnoreStart = undefined;
    emitDiscoveryActivity(
      opts?.onDiscoveryProgress,
      "Listing Git ignore files",
      gitignoreFiles.length,
      gitignoreFiles.length,
    );
    return {
      files,
      symlinkCandidatePaths,
      gitignoreFiles,
      gitignoreRoots,
      gitignoreAliases: sourceRoots,
      ...(toGitPath ? { toGitPath } : {}),
    };
  } catch (error) {
    const listingTimedOut = isGitTimeoutError(error) && (gitIgnoreStart !== undefined || gitListStart !== undefined);
    if (gitIgnoreStart !== undefined) {
      emitDiscoveryTiming(opts?.onDiscoveryTiming, "git-ignore", gitIgnoreStart);
    } else if (gitListStart !== undefined) {
      emitDiscoveryTiming(opts?.onDiscoveryTiming, "git-list", gitListStart);
    }
    if (listingTimedOut) {
      logWithLevel(
        logLevel,
        "warn",
        "Warning: Git listing timed out; scanning the filesystem instead. Ignore large untracked trees in .gitignore to keep discovery fast.",
      );
    } else {
      logWithLevel(logLevel, "debug", `Git discovery unavailable for ${root}: ${stringifyUnknown(error)}`);
    }
    return null;
  }
}

export async function listProjectFiles(
  projectRoot: string,
  patterns = DEFAULT_PROJECT_PATTERNS,
  options?: ProjectFileDiscoveryOptions,
): Promise<string[]> {
  return await listProjectFilesInternal(projectRoot, patterns, options);
}

export async function listProjectFilesWithGitCandidates(
  projectRoot: string,
  patterns = DEFAULT_PROJECT_PATTERNS,
  options?: InternalProjectFileDiscoveryOptions,
): Promise<string[]> {
  const linkedOnly = options?.linkedOnly;
  const candidates = linkedOnly?.candidates;
  const onlyRemovedCandidates = candidates?.length && linkedOnly?.screenOnly?.size === candidates.length;
  if (!onlyRemovedCandidates || linkedOnly?.gitListedFiles?.length) {
    return await listProjectFilesInternal(projectRoot, patterns, options);
  }

  // A Win32 tracked-file deletion can be a junction replacement. Use the same lstat for that check and
  // for absence; an ordinary deletion has no linked sources to list and needs no root stat or realpath.
  const root = path.resolve(projectRoot);
  const kinds = await mapLimitSemaphore([...candidates], REALPATH_FILTER_CONCURRENCY, (file) =>
    probeSymlinkCandidate(root, file),
  );
  if (kinds.includes("link")) {
    const candidateKinds = new Map(candidates.map((file, index) => [file, kinds[index]!]));
    return await listProjectFilesInternal(projectRoot, patterns, options, candidateKinds);
  }
  const missing = candidates.filter((_, index) => kinds[index] === "missing");
  const watched = candidates.filter((_, index) => kinds[index] === "directory" || kinds[index] === "unreadable");
  options?.onSymlinksDiscovered?.(new Map(), missing, watched);
  options?.onSymlinkDirectoriesDiscovered?.([], "git-candidates");
  return [];
}

/**
 * Whether a discovery of `root` wants the Git ignore rules of the repository that holds `root`, which Git applies while
 * it lists: it does not turn them off, and any ignore root it names is the scan root.
 */
export function wantsGitIgnoreRules(
  root: string,
  discovery: Pick<ProjectFileDiscoveryOptions, "useGitignore" | "gitignoreRoot"> | undefined,
): boolean {
  if (discovery?.useGitignore === false) return false;
  return discovery?.gitignoreRoot === undefined || fileIdentityKey(discovery.gitignoreRoot) === fileIdentityKey(root);
}

/**
 * Whether a discovery of `projectRoot` takes its candidates from Git's listing, as `loadDiscoveryIgnoreState` decides:
 * it wants the Git ignore rules of the repository that holds the root, and Git answered for the root. Only then is a
 * file that the listing lacks a file the discovery would lack. Any other discovery scans the file system with its own
 * `.gitignore` matcher, and lists the files that Git's exclude files hide or that lie below an ignored scan root.
 *
 * Git's answer for the root is the operation's own. Configuration hashing, file planning, and discovery share it
 * through `context`, so checking coverage after hashing starts no more Git processes.
 */
export async function discoveryListsThroughGit(
  context: ProjectDiscoveryContext,
  projectRoot: string,
  discovery: Pick<ProjectFileDiscoveryOptions, "useGitignore" | "gitignoreRoot"> | undefined,
  logLevel?: LogLevel,
): Promise<boolean> {
  const root = path.resolve(projectRoot);
  if (!wantsGitIgnoreRules(root, discovery)) return false;
  return (await getSharedGitCandidates(context, root, logLevel)) !== null;
}

async function loadDiscoveryIgnoreState(
  root: string,
  realRoot: string,
  options: InternalProjectFileDiscoveryOptions | undefined,
  discovery: ProjectDiscoveryContext,
): Promise<{ gitCandidates: GitCandidateSet | null; gitignoreIndex: GitignoreIndex }> {
  const useGitignore = options?.useGitignore ?? true;
  // Enumerate through Git when Git's ignore rules are the ones this call wants anyway.
  // Git applies them while walking, so ignored trees are never descended into and never
  // reach the realpath and gitignore checks below. Scanning instead costs O(files on
  // disk): on an Unreal project holding 100,168 files (818 tracked) the scan produced
  // 55,983 pattern-matching candidates, nearly all generated sources under a gitignored
  // `Intermediate/` tree, and discovery took 26.1s. Git lists 4,010 in about 111ms.
  // A gitignore-root override that points elsewhere still opts out of Git's listing.
  // A spelling alias does not: Git covers the same physical scope, and its candidates retain the requested paths.
  const attemptedGitCandidates = wantsGitIgnoreRules(root, options);
  const gitDiscoveryCallbacks: DiscoveryWorkCallbacks = {
    ...(options?.onDiscoveryProgress ? { onDiscoveryProgress: options.onDiscoveryProgress } : {}),
    ...(options?.onDiscoveryTiming ? { onDiscoveryTiming: options.onDiscoveryTiming } : {}),
  };
  const gitCandidates = attemptedGitCandidates
    ? await getSharedGitCandidates(discovery, root, options?.logLevel, gitDiscoveryCallbacks, realRoot)
    : null;
  // Report only when this call actually asked Git, including a null result. Callers that
  // already enumerated candidates (build-index) can hand the same set to metadata discovery
  // and skip a second Git spawn; omitting the callback keeps prior caller behavior.
  if (attemptedGitCandidates) {
    options?.onGitCandidatesDiscovered?.(gitCandidates);
  }
  let gitignoreIndex = EMPTY_GITIGNORE_INDEX;
  if (useGitignore && gitCandidates) {
    gitignoreIndex = await sharedGitignoreIndex(discovery, `git:${rootEntryKey(discovery, root)}`, () =>
      buildGitignoreIndex(
        gitCandidates.gitignoreFiles,
        gitCandidates.gitignoreRoots,
        gitCandidates.gitignoreAliases,
        discovery,
      ),
    );
  } else if (useGitignore) {
    const gitignoreRoot = options?.gitignoreRoot
      ? await ensureDirectoryReadable(options.gitignoreRoot, "Gitignore root")
      : root;
    gitignoreIndex = await sharedGitignoreIndex(discovery, `fs:${rootEntryKey(discovery, gitignoreRoot)}`, () =>
      loadGitignoreIndexForRootAliases(gitignoreRoot, discovery),
    );
  }
  return { gitCandidates, gitignoreIndex };
}

async function listProjectFilesInternal(
  projectRoot: string,
  patterns = DEFAULT_PROJECT_PATTERNS,
  options?: InternalProjectFileDiscoveryOptions,
  candidateKinds?: ReadonlyMap<string, SymlinkCandidateKind>,
): Promise<string[]> {
  const root = await ensureDirectoryReadable(projectRoot, "Project root");
  const globRoot = options?.globRoot ? await ensureDirectoryReadable(options.globRoot, "Glob root") : root;
  const includeGlobs = (options?.includeGlobs ?? []).map(normalizeGlobPattern).filter(Boolean);
  const includeMatchers = includeGlobs.map((globPattern) => picomatch(globPattern, { dot: true }));
  const userIgnoreGlobs = (options?.ignoreGlobs ?? []).map(normalizeGlobPattern).filter(Boolean);
  const userIgnoreMatchers = userIgnoreGlobs.map((globPattern) => picomatch(globPattern, { dot: true }));
  const listsSources = listsAllSources(patterns);
  const defaultIgnoreMatchers = DEFAULT_PROJECT_FILE_IGNORES.map((globPattern) =>
    picomatch(globPattern, { dot: true }),
  );
  const patternMatchers = patterns.map((pattern) => picomatch(normalizeGlobPattern(pattern), { dot: true }));
  const translatedUserIgnoreGlobs = translateGlobRootIgnoreGlobsForScanRoot(root, globRoot, userIgnoreGlobs);
  const fastGlobIgnoreGlobs = [...DEFAULT_PROJECT_FILE_IGNORES, ...translatedUserIgnoreGlobs];
  // Include globs are an explicit request to re-open otherwise ignored roots. Probe
  // those roots for safe directory links before the later filter reapplies the default
  // ignores, so an included link is not lost before it can be traversed. Default ignores
  // an include never mentions (e.g. node_modules when only src/** is included) stay
  // active, so the probe does not walk unrelated large ignored trees.
  const symlinkProbeIgnoreGlobs = includeGlobs.length
    ? [
        ...translatedUserIgnoreGlobs,
        ...DEFAULT_PROJECT_FILE_IGNORES.filter(
          (ignoreGlob) => !isIgnoreGlobReopenedByIncludes(ignoreGlob, includeGlobs),
        ),
      ]
    : fastGlobIgnoreGlobs;

  try {
    const discovery = options?.discoveryContext ?? createProjectDiscoveryContext(root);
    const realRoot = await discovery.paths.physical(root);
    const { gitCandidates, gitignoreIndex } = await loadDiscoveryIgnoreState(root, realRoot, options, discovery);
    const toGitPath = gitCandidates?.toGitPath;
    // Git returns a candidate set, not a filtered result: the pattern, include,
    // default-ignore, and gitignore checks below still decide what is indexable.
    const linkedOnly = options?.linkedOnly;
    // The paths whose symlinks are screened: the caller's for a linked-only listing, otherwise Git's candidates.
    const screenedPaths = linkedOnly?.candidates ?? gitCandidates?.symlinkCandidatePaths;
    const onSymlinksDiscovered = options?.onSymlinksDiscovered;
    let screened: Pick<ScreenedSymlinks, "links" | "missing" | "watched"> | undefined;
    let files: string[];
    if (linkedOnly) {
      // A symlink that is a file is an ordinary candidate of a Git listing, so it meets the filters below as in a full
      // listing; a filesystem scan lists no file symlink.
      const { screenOnly, gitListedFiles } = linkedOnly;
      const fileCandidates = screenOnly ? screenedPaths?.filter((file) => !screenOnly.has(file)) : screenedPaths;
      files = gitCandidates ? [...(fileCandidates ?? []), ...(gitListedFiles ?? [])] : [];
    } else if (gitCandidates) {
      files = gitCandidates.files;
    } else {
      emitDiscoveryActivity(options?.onDiscoveryProgress, "Scanning project files");
      const scanStart = performance.now();
      files = await globPaths(listsSources ? [...patterns, ...phpScriptPatterns()] : patterns, {
        cwd: root,
        dot: true,
        followSymbolicLinks: false,
        ignore: fastGlobIgnoreGlobs,
        ...globReaddirOption(discovery),
      });
      emitDiscoveryTiming(options?.onDiscoveryTiming, "filesystem-scan", scanStart);
      emitDiscoveryActivity(options?.onDiscoveryProgress, "Scanning project files", files.length, files.length);
    }
    // Explicit includeGlobs may re-open default-ignored trees (for example vendored
    // dependency dirs). Scan those include patterns without default ignores, then keep
    // only paths that still match the project patterns and include globs below.
    //
    // Only needed on the scan path. Git never applied this project's default ignores, so
    // its listing already contains those files and the include globs below re-open them.
    // Running the scan anyway would also re-add paths Git excluded through its own
    // exclude files, contradicting the rule that Git's ignores still win here.
    const includedOverrideFiles =
      includeGlobs.length && !gitCandidates && !linkedOnly
        ? await globPaths(translateGlobRootIgnoreGlobsForScanRoot(root, globRoot, includeGlobs), {
            cwd: root,
            dot: true,
            followSymbolicLinks: false,
            ignore: translatedUserIgnoreGlobs,
            ...globReaddirOption(discovery),
          })
        : [];
    const reportSourceSymlinkChecks = options?.onDiscoveryProgress
      ? (current: number, total: number) =>
          options.onDiscoveryProgress?.({ activity: "Checking source symlinks", current, total })
      : undefined;
    const reportSourcePathChecks = options?.onDiscoveryProgress
      ? (current: number, total: number) =>
          options.onDiscoveryProgress?.({ activity: "Checking source file paths", current, total })
      : undefined;
    const symlinkOptions: SafeSymlinkDirectoryCrawlOptions = {
      globRoot,
      ...(screenedPaths ? { candidatePaths: screenedPaths } : {}),
      ...(candidateKinds ? { candidateKinds } : {}),
      ...(linkedOnly?.candidates && gitCandidates
        ? { gitDirectoryCandidates: gitCandidates.symlinkCandidatePaths }
        : {}),
      ...(options?.knownSymlinkDirectories !== undefined && !linkedOnly
        ? { knownSymlinkDirectories: options.knownSymlinkDirectories }
        : {}),
      ...(options?.onSymlinkDirectoriesDiscovered
        ? { onSymlinkDirectoriesDiscovered: options.onSymlinkDirectoriesDiscovered }
        : {}),
      ...(onSymlinksDiscovered
        ? {
            onSymlinksDiscovered: (links, missing, watched) => {
              screened = { links, missing, watched };
            },
          }
        : {}),
      ...(reportSourceSymlinkChecks ? { onPathCheckProgress: reportSourceSymlinkChecks } : {}),
      ...globReaddirField(discovery),
    };
    const safeSymlinkDirectories = await resolveSafeSymlinkDirectories(
      root,
      realRoot,
      symlinkProbeIgnoreGlobs,
      symlinkOptions,
    );
    const linkedFiles = await listEntriesFromSafeSymlinkDirectories(root, realRoot, patterns, fastGlobIgnoreGlobs, {
      ...symlinkOptions,
      filterIgnoreGlobs: [...DEFAULT_PROJECT_FILE_IGNORES, ...userIgnoreGlobs],
      resolvedSafeSymlinkDirectories: safeSymlinkDirectories,
    });
    const linkedOverrideFiles =
      includeGlobs.length === 0
        ? []
        : await listEntriesFromSafeSymlinkDirectories(root, realRoot, patterns, translatedUserIgnoreGlobs, {
            globRoot,
            filterIgnoreGlobs: userIgnoreGlobs,
            resolvedSafeSymlinkDirectories: safeSymlinkDirectories,
            ...globReaddirField(discovery),
          });
    // Cheap path predicates run before the realpath confinement probe. Git enumerates
    // every tracked and untracked file it knows about, including trees this project
    // always ignores (virtualenvs, build output, caches), so probing first spent one
    // realpath syscall per ignored candidate: a Python project with a 20k-file untracked
    // virtualenv took 1.0s of syscalls to return 7 files. Only candidates that can still
    // become project files need their physical path resolved.
    const candidatePaths = [...files, ...includedOverrideFiles, ...linkedFiles, ...linkedOverrideFiles];
    const seen = new Set<string>();
    const indexableCandidates: string[] = [];
    // Files that only their first line can make a source. Nothing reads it before the path is known to be safe.
    const scriptCandidates: string[] = [];
    for (const candidatePath of candidatePaths) {
      const filePath = normalizePath(candidatePath);
      if (seen.has(filePath)) continue;
      seen.add(filePath);
      const rootRelative = normalizePath(path.relative(root, filePath));
      if (!isRelativePathInside(rootRelative)) continue;
      const isNamed = patternMatchers.some((matcher) => matcher(rootRelative));
      if (!isNamed && !(listsSources && mayBePhpScript(filePath))) continue;
      if (isIgnoredTerraformFile(rootRelative)) continue;
      if (
        includeMatchers.length &&
        !includeMatchers.some((matcher) => matchesDiscoveryGlob(filePath, globRoot, matcher))
      ) {
        continue;
      }
      if (userIgnoreMatchers.some((matcher) => matchesDiscoveryGlob(filePath, globRoot, matcher))) continue;
      // Explicit include globs are a deliberate request to re-open default-ignored trees.
      if (!includeMatchers.length && defaultIgnoreMatchers.some((matcher) => matcher(rootRelative))) continue;
      if (isIgnoredByGitignore(toGitPath?.(filePath) ?? filePath, gitignoreIndex)) continue;
      (isNamed ? indexableCandidates : scriptCandidates).push(filePath);
    }
    const rootSafeFiles = await filterRealPathsWithinRootEntries(indexableCandidates, realRoot, reportSourcePathChecks);
    const holdsPhp = options?.holdsPhp ?? (() => showsPhp(rootSafeFiles.map((entry) => entry.path)));
    const scripts = scriptCandidates.length && holdsPhp() ? await findPhpScripts(scriptCandidates, realRoot) : [];
    const reachedThroughLinks: RootSafePath[] = [];
    const notIgnored = [...rootSafeFiles, ...scripts].filter((entry) => {
      const { path: filePath, realPath } = entry;
      // The real path only differs when the entry was reached through a symlink, so
      // testing it again for every ordinary file doubled the matcher work for nothing.
      if (normalizePath(realPath) === (toGitPath?.(filePath) ?? filePath)) return true;
      // Only Git names a link to a directory as a file. A scan sees the entry kinds.
      if (gitCandidates && !isBelowRealRoot(root, realRoot, filePath, realPath)) reachedThroughLinks.push(entry);
      return !isIgnoredByGitignore(realPath, gitignoreIndex);
    });
    const directoryLinks = await directoryEntries(reachedThroughLinks);
    if (screened) {
      // A stale regular-file mode can hide a directory link from Git's crawl candidates. It still affects
      // resolution through the filesystem, even though the listing omits what it reaches.
      let links = screened.links;
      // A junction that leads out of the project hides what Git lists below it, until it is gone or leads back.
      const isKeptOut = gitCandidates && rootSafeFiles.length < indexableCandidates.length;
      const admitted = new Set(isKeptOut ? rootSafeFiles.map((entry) => entry.path) : []);
      const junctions = isKeptOut
        ? await findJunctionsAbove(
            root,
            indexableCandidates.filter((file) => !admitted.has(file)),
          )
        : [];
      if (directoryLinks.size || junctions.length) {
        const allLinks = new Map(links);
        for (const junction of junctions) allLinks.set(junction, allLinks.get(junction) ?? null);
        const toRelative = createRootPathMapper(realRoot).toRelative;
        for (const entry of directoryLinks) {
          if (!allLinks.has(entry.path)) {
            allLinks.set(entry.path, symlinkTarget("directory", toRelative(entry.realPath)));
          }
        }
        links = allLinks;
      }
      onSymlinksDiscovered?.(links, screened.missing, screened.watched);
    }
    const discoveredFiles = (
      directoryLinks.size ? notIgnored.filter((entry) => !directoryLinks.has(entry)) : notIgnored
    ).map(({ path: filePath }) => filePath);
    // Git lists files sorted, while a scan lists them in crawl order, which differs from run to run. One order
    // keeps the same files in the same order whichever found them.
    return sortProjectFiles(discoveredFiles);
  } catch (error) {
    logWithLevel(options?.logLevel, "debug", `listProjectFiles failed for ${root}: ${stringifyUnknown(error)}`);
    throw new Error(`Failed to list files in ${root}: ${stringifyUnknown(error)}`);
  }
}

/**
 * Build a predicate that answers "does this absolute path belong in the project file
 * set" without walking the filesystem. Mirrors the pattern/ignore-glob filtering that
 * `listProjectFiles()` applies during its scan, so it can be reused to test candidate
 * paths sourced elsewhere (e.g. `git ls-files --others`) against the same discovery
 * rules. Does not evaluate `.gitignore`; callers sourcing candidates from Git already
 * get gitignore-aware filtering for free and should not reuse this for arbitrary,
 * non-Git-sourced candidate paths without also checking gitignore separately.
 *
 * It reads nothing, so a file without an ending belongs there as far as its path can tell: its first line decides.
 */
export function createDiscoveredFileMatcher(
  root: string,
  globRoot: string,
  patterns: readonly string[],
  options?: ProjectFileDiscoveryOptions,
): (absolutePath: string) => boolean {
  const kindOf = createDiscoveredFileClassifier(root, globRoot, patterns, options);
  return (absolutePath) => kindOf(absolutePath) !== undefined;
}

/** What a path says about a file: a source by its name, or a script if its first line says so. */
function createDiscoveredFileClassifier(
  root: string,
  globRoot: string,
  patterns: readonly string[],
  options: ProjectFileDiscoveryOptions | undefined,
): (absolutePath: string) => "named" | "script" | undefined {
  const patternMatchers = patterns.map((pattern) => picomatch(normalizeGlobPattern(pattern), { dot: true }));
  const defaultIgnoreMatchers = DEFAULT_PROJECT_FILE_IGNORES.map((pattern) =>
    picomatch(normalizeGlobPattern(pattern), { dot: true }),
  );
  const includeMatchers = (options?.includeGlobs ?? [])
    .map(normalizeGlobPattern)
    .filter(Boolean)
    .map((pattern) => picomatch(pattern, { dot: true }));
  const userIgnoreMatchers = (options?.ignoreGlobs ?? [])
    .map(normalizeGlobPattern)
    .filter(Boolean)
    .map((pattern) => picomatch(pattern, { dot: true }));

  const listsSources = listsAllSources(patterns);

  return (absolutePath) => {
    const rootRelative = path.relative(root, absolutePath);
    if (!isRelativePathInside(rootRelative)) return undefined;
    const normalizedRootRelative = normalizePath(rootRelative);
    const isNamed = patternMatchers.some((matcher) => matcher(normalizedRootRelative));
    if (!isNamed && !(listsSources && mayBePhpScript(absolutePath))) return undefined;
    if (isIgnoredTerraformFile(normalizedRootRelative)) return undefined;
    const matchesInclude =
      !includeMatchers.length ||
      includeMatchers.some((matcher) => matchesDiscoveryGlob(absolutePath, globRoot, matcher));
    if (!matchesInclude) return undefined;
    if (defaultIgnoreMatchers.some((matcher) => matcher(normalizedRootRelative))) {
      if (!(includeMatchers.length > 0 && matchesInclude)) return undefined;
    }
    if (userIgnoreMatchers.some((matcher) => matchesDiscoveryGlob(absolutePath, globRoot, matcher))) return undefined;
    return isNamed ? "named" : "script";
  };
}

/** The files without an ending that PHP runs. Only what stands inside of the project is read. */
async function findPhpScripts(candidates: string[], realRoot: string): Promise<RootSafePath[]> {
  const entries = await filterRealPathsWithinRootEntries(candidates, realRoot);
  return entries.filter((entry) => readPhpScript(entry.path));
}

/**
 * Whether only a whole listing can tell which files without an ending a project has after an update. They count as soon
 * as the project has PHP, and no longer once it has none. A script of `before` is none any more if its first line
 * changed.
 */
export function mayListOtherScripts(
  root: string,
  before: readonly string[],
  after: readonly string[],
  changed: readonly string[],
): boolean {
  if (!engineChoice().isRust) return false;
  if (showsPhp(before) !== showsPhp(after)) return true;
  const scripts = changed.filter(mayBePhpScript);
  if (!scripts.length) return false;
  const known = new Set(before.map(fileIdentityKey));
  const kindOf = createDiscoveredFileClassifier(root, root, DEFAULT_PROJECT_PATTERNS, undefined);
  const wasScript = (file: string): boolean => known.has(fileIdentityKey(file)) && kindOf(file) === "script";
  return scripts.some((file) => wasScript(file) && !readPhpScript(file));
}

/** Apply discovery rules to an existing candidate list, including logical and physical Git ignores. */
export async function filterDiscoveredProjectFileCandidates(
  projectRoot: string,
  candidatePaths: readonly string[],
  patterns: readonly string[] = DEFAULT_PROJECT_PATTERNS,
  options?: InternalProjectFileDiscoveryOptions,
): Promise<string[]> {
  if (!candidatePaths.length) return [];
  const root = await ensureDirectoryReadable(projectRoot, "Project root");
  const globRoot = options?.globRoot ? await ensureDirectoryReadable(options.globRoot, "Glob root") : root;
  const kindOf = createDiscoveredFileClassifier(root, globRoot, patterns, options);
  const scripts = new Set<string>();
  const holdsPhp = (): boolean => options?.holdsPhp?.() ?? true;
  let areScriptsListed: boolean | undefined;
  const matchingCandidates = candidatePaths.filter((file) => {
    const kind = kindOf(file);
    if (kind !== "script") return !!kind;
    if (!(areScriptsListed ??= holdsPhp())) return false;
    scripts.add(file);
    return true;
  });
  if (!matchingCandidates.length) return [];
  const discovery = options?.discoveryContext ?? createProjectDiscoveryContext(root);
  const realRoot = await discovery.paths.physical(root);
  const { gitCandidates, gitignoreIndex } = await loadDiscoveryIgnoreState(root, realRoot, options, discovery);
  const toGitPath = gitCandidates?.toGitPath;
  let indexableCandidates = matchingCandidates.filter(
    (file) => !isIgnoredByGitignore(toGitPath?.(file) ?? file, gitignoreIndex),
  );
  if (!gitCandidates) {
    // Filesystem discovery does not follow file symlinks; safe directory links are crawled separately.
    const regularFiles = await mapLimitSemaphore(indexableCandidates, REALPATH_FILTER_CONCURRENCY, async (file) => {
      if (options?.knownFileLinks?.has(file)) return null;
      try {
        return (await fsp.lstat(file)).isFile() ? file : null;
      } catch {
        return null;
      }
    });
    indexableCandidates = regularFiles.filter((file): file is string => file !== null);
  }
  const rootSafeFiles = await filterRealPathsWithinRootEntries(indexableCandidates, realRoot);
  const reachedThroughLinks: RootSafePath[] = [];
  const notIgnored = rootSafeFiles.filter((entry) => {
    const { path: filePath, realPath } = entry;
    if (normalizePath(realPath) === (toGitPath?.(filePath) ?? filePath)) return true;
    // Only Git names a link to a directory as a file. A scan sees the entry kinds.
    if (gitCandidates && !isBelowRealRoot(root, realRoot, filePath, realPath)) reachedThroughLinks.push(entry);
    return !isIgnoredByGitignore(realPath, gitignoreIndex);
  });
  const directoryLinks = await directoryEntries(reachedThroughLinks);
  const admitted = (directoryLinks.size ? notIgnored.filter((entry) => !directoryLinks.has(entry)) : notIgnored).map(
    ({ path: filePath }) => filePath,
  );
  // path-identity: spelling -- Each path is the candidate itself.
  return scripts.size ? admitted.filter((file) => !scripts.has(file) || readPhpScript(file)) : admitted;
}

type SymlinkCandidateKind = "outside" | "missing" | "unreadable" | "not-a-link" | "directory" | "link";
type SymlinkScreening = Exclude<SymlinkCandidateKind, "link"> | { target: SymlinkTarget; safeDirectory: boolean };

const UNRESOLVED_SYMLINK = { target: null, safeDirectory: false };

function symlinkTarget(kind: NonNullable<SymlinkTarget>["kind"], relative: string): SymlinkTarget {
  return relative === "." || isCanonicalRelativePath(relative) ? { kind, path: relative } : null;
}

async function probeSymlinkCandidate(root: string, linkPath: string): Promise<SymlinkCandidateKind> {
  if (!isRelativePathInside(path.relative(root, linkPath))) return "outside";
  try {
    const stats = await fsp.lstat(linkPath);
    if (stats.isSymbolicLink()) return "link";
    return stats.isDirectory() ? "directory" : "not-a-link";
  } catch (error) {
    // A path that cannot be read is neither a link nor gone, so nothing below it is retired.
    return isMissingPathError(error) ? "missing" : "unreadable";
  }
}

/**
 * What stands at each directory between `root` and some files, which a listing spells. One `lstat` per directory. Git
 * for Windows lists the files below a junction as ordinary ones, so only a look at their directories finds it.
 */
export async function probeDirectoriesAbove(
  root: string,
  files: Iterable<string>,
): Promise<ReadonlyMap<string, SymlinkCandidateKind>> {
  const top = normalizePath(path.resolve(root));
  const directories = directoriesAround(top, files);
  directories.delete(top);
  const kinds = await mapLimitSemaphore([...directories], REALPATH_FILTER_CONCURRENCY, async (directory) => {
    return [directory, await probeSymlinkCandidate(root, directory)] as const;
  });
  return new Map(kinds);
}

/** The junctions between `root` and some files that Git listed. One look at a directory tells of all that lie in it. */
export async function findJunctionsAbove(root: string, files: Iterable<string>): Promise<string[]> {
  if (process.platform !== "win32") return [];
  const top = normalizePath(path.resolve(root));
  const directories = directoriesAround(top, files);
  directories.delete(top);
  const inParents = Map.groupBy(directories, (directory) => path.posix.dirname(directory));
  const found = await mapLimitSemaphore([...inParents], REALPATH_FILTER_CONCURRENCY, async ([parent, children]) => {
    let candidates = children;
    if (children.length > 1) {
      const entries = await fsp.readdir(parent, { withFileTypes: true }).catch(() => undefined);
      const links = entries?.filter((entry) => entry.isSymbolicLink());
      const linked = new Set(links?.map(({ name }) => fileIdentityKey(`${parent}/${name}`)));
      if (links) candidates = children.filter((child) => linked.has(fileIdentityKey(child)));
    }
    // Other things than links can look like one in a listing.
    const kinds = await Promise.all(candidates.map((candidate) => probeSymlinkCandidate(root, candidate)));
    return candidates.filter((_, at) => kinds[at] === "link");
  });
  return found.flat();
}

/**
 * What `linkPath` is: a symlink, and when it is, whether it is a directory symlink that is safe to crawl for project
 * files. A link whose target is missing, is not a directory, or resolves outside the root is still observed: it
 * can become safe when its target changes, which no Git listing reports.
 *
 * The initial lstat lets us avoid resolving or following a candidate that is not a symlink.
 */
async function screenSymlinkCandidate(
  root: string,
  linkPath: string,
  realRoot: string,
  targetRelative: (target: string) => string,
  probedKind?: SymlinkCandidateKind,
): Promise<SymlinkScreening> {
  const kind = probedKind ?? (await probeSymlinkCandidate(root, linkPath));
  if (kind !== "link") return kind;
  try {
    const [realPath, targetStats] = await Promise.all([resolvePhysicalPath(linkPath), fsp.stat(linkPath)]);
    const directory = targetStats.isDirectory();
    if (!directory && !targetStats.isFile()) return UNRESOLVED_SYMLINK;
    const relativeTargetPath = targetRelative(realPath);
    const safeDirectory = directory && relativeTargetPath !== "." && isFilePathWithinRoot(realRoot, realPath);
    const target = symlinkTarget(directory ? "directory" : "file", relativeTargetPath);
    return { target, safeDirectory };
  } catch {
    return UNRESOLVED_SYMLINK;
  }
}

type ScreenedSymlinks = {
  /** The directory symlinks that are safe to crawl. */
  safeDirectories: string[];
  /** Every screened path that is a symlink, safe or not. */
  links: ReadonlyMap<string, SymlinkTarget>;
  /** Every screened path where nothing exists: a symlink that returns there is a link again. */
  missing: readonly string[];
  /** Every screened path that holds a directory or could not be read: a symlink may return there. */
  watched: readonly string[];
};

async function screenSymlinkCandidates(
  root: string,
  realRoot: string,
  paths: readonly string[],
  onPathCheckProgress: ((current: number, total: number) => void) | undefined,
  candidateKinds?: ReadonlyMap<string, SymlinkCandidateKind>,
): Promise<ScreenedSymlinks> {
  const reportPathCheck = createPathCheckProgressReporter(paths.length, onPathCheckProgress);
  let toRelative: ((target: string) => string) | undefined;
  const targetRelative = (target: string): string => (toRelative ??= createRootPathMapper(realRoot).toRelative)(target);
  const screened = await mapLimitSemaphore(Array.from(paths), REALPATH_FILTER_CONCURRENCY, async (linkPath) => {
    try {
      const kind = candidateKinds?.get(linkPath);
      return { linkPath, screening: await screenSymlinkCandidate(root, linkPath, realRoot, targetRelative, kind) };
    } finally {
      reportPathCheck();
    }
  });
  const safeDirectories: string[] = [];
  const links = new Map<string, SymlinkTarget>();
  const missing: string[] = [];
  const watched: string[] = [];
  for (const { linkPath, screening } of screened) {
    if (typeof screening === "object") {
      links.set(linkPath, screening.target);
      if (screening.safeDirectory) safeDirectories.push(linkPath);
    } else if (screening === "missing") {
      missing.push(linkPath);
    } else if (screening === "directory" || screening === "unreadable") {
      watched.push(linkPath);
    }
  }
  return { safeDirectories, links, missing, watched };
}

/**
 * Resolve the symlinked directories under `root` that are safe to crawl.
 *
 * When `knownSymlinkDirectories` is provided, this re-verifies each previously
 * discovered path directly. Otherwise a Git-derived `candidatePaths` list avoids a
 * separate full-tree scan: Git already enumerated every tracked and non-ignored
 * untracked entry, including symlinks. Callers pass `symlinkCandidatePaths` so ordinary
 * data files are not lstat'd, while Git mode 120000 still screens extension-bearing
 * directory links. Non-Git discovery walks the tree for symbolic links
 * (`findSymbolicLinks`). Every path still passes the same lstat, target-directory,
 * and realpath-confinement checks before it can be crawled.
 */
async function resolveSafeSymlinkDirectories(
  root: string,
  realRoot: string,
  ignore: string[],
  options: SafeSymlinkDirectoryCrawlOptions,
): Promise<string[]> {
  if (options.knownSymlinkDirectories !== undefined) {
    const resolved = await screenSymlinkCandidates(
      root,
      realRoot,
      Array.from(new Set(options.knownSymlinkDirectories)),
      options.onPathCheckProgress,
    );
    options.onSymlinksDiscovered?.(resolved.links, resolved.missing, resolved.watched);
    options.onSymlinkDirectoriesDiscovered?.(resolved.safeDirectories, "known");
    return resolved.safeDirectories;
  }
  if (options.candidatePaths !== undefined) {
    const ignoreMatchers = ignore
      .map(normalizeGlobPattern)
      .filter(Boolean)
      .map((pattern) => picomatch(pattern, { dot: true }));
    const candidatePaths = Array.from(new Set(options.candidatePaths)).filter((candidatePath) => {
      const relativePath = normalizePath(path.relative(root, candidatePath));
      if (!isRelativePathInside(relativePath)) return false;
      if (ignoreMatchers.some((matcher) => matcher(relativePath))) return false;
      return true;
    });
    const discovered = await screenSymlinkCandidates(
      root,
      realRoot,
      candidatePaths,
      options.onPathCheckProgress,
      options.candidateKinds,
    );
    options.onSymlinksDiscovered?.(discovered.links, discovered.missing, discovered.watched);
    let directories = discovered.safeDirectories;
    if (directories.length && options.gitDirectoryCandidates) {
      // Worktree diffs can report a symlink while Git still lists the path as a regular file. Screen it to retire
      // that file, but crawl only the same directory links that a full listing would.
      const candidates = new Set(options.gitDirectoryCandidates.map(fileIdentityKey));
      directories = directories.filter((directory) => candidates.has(fileIdentityKey(directory)));
    }
    options.onSymlinkDirectoriesDiscovered?.(directories, "git-candidates");
    return directories;
  }
  const discovered = await screenSymlinkCandidates(
    root,
    realRoot,
    await findSymbolicLinks(root, {
      ignore,
      ...(options.globReaddir ? { readdir: options.globReaddir } : {}),
    }),
    options.onPathCheckProgress,
  );
  options.onSymlinksDiscovered?.(discovered.links, discovered.missing, discovered.watched);
  options.onSymlinkDirectoriesDiscovered?.(discovered.safeDirectories, "filesystem");
  return discovered.safeDirectories;
}

async function listEntriesFromSafeSymlinkDirectories(
  root: string,
  realRoot: string,
  patterns: string[],
  ignore: string[],
  options: SafeSymlinkDirectoryCrawlOptions = {},
): Promise<string[]> {
  const globRoot = options.globRoot ?? root;
  const filterIgnoreGlobs = options.filterIgnoreGlobs ?? ignore;
  const rootRelativeIgnoreMatchers = filterIgnoreGlobs
    .map(normalizeGlobPattern)
    .filter(Boolean)
    .map((globPattern) => picomatch(globPattern, { dot: true }));
  const locationIndependentIgnores = ignore.map(normalizeGlobPattern).filter(isLocationIndependentGlob);
  const safeSymlinkDirectories =
    options.resolvedSafeSymlinkDirectories ?? (await resolveSafeSymlinkDirectories(root, realRoot, ignore, options));
  if (!safeSymlinkDirectories.length) return [];
  const filesByPath = new Map<string, string>();
  const filesByDirectory = await mapLimitSemaphore<string, string[]>(
    Array.from(safeSymlinkDirectories),
    REALPATH_FILTER_CONCURRENCY,
    async (directory) =>
      (
        await globPaths(patterns, {
          cwd: directory,
          dot: true,
          followSymbolicLinks: false,
          ignore: locationIndependentIgnores,
          ...(options.onlyFiles !== undefined ? { onlyFiles: options.onlyFiles } : {}),
          ...(options.markDirectories !== undefined ? { markDirectories: options.markDirectories } : {}),
          ...(options.globReaddir ? { readdir: options.globReaddir } : {}),
        })
      ).filter((filePath) => {
        const cleanPath = filePath.endsWith("/") ? filePath.slice(0, -1) : filePath;
        return !rootRelativeIgnoreMatchers.some((matcher) => matchesDiscoveryGlob(cleanPath, globRoot, matcher));
      }),
  );
  for (const files of filesByDirectory) {
    for (const file of files) {
      filesByPath.set(normalizePath(file), file);
    }
  }
  return [...filesByPath.values()];
}

/**
 * Whether `realPath` is where `filePath` sits below the physical root. A root reached through an alias (a junction, a
 * substituted drive) makes every real path differ from the listed one, so only a path that leaves the root's own
 * layout was reached through a link inside it.
 */
function isBelowRealRoot(root: string, realRoot: string, filePath: string, realPath: string): boolean {
  // path-identity: physical -- Both sides are verified physical paths of the same listing, spelled by one realpath call.
  return normalizePath(realPath) === normalizePath(path.join(realRoot, path.relative(root, filePath)));
}

/**
 * The entries of a Git listing that resolve to a directory. Git lists a link to a directory as one file, but its
 * target is a crawl root (`resolveSafeSymlinkDirectories`), so nothing indexes it as a source file: a link to a
 * directory leaves the listing, and a link that returns to a file joins it, like any other removed or added path.
 * The caller passes only the entries it already found reached through a symlink, so an ordinary file costs no stat.
 */
async function directoryEntries(reached: RootSafePath[]): Promise<ReadonlySet<RootSafePath>> {
  const directories = new Set<RootSafePath>();
  if (!reached.length) return directories;
  await mapLimitSemaphore(reached, REALPATH_FILTER_CONCURRENCY, async (entry) => {
    try {
      if ((await fsp.stat(entry.realPath)).isDirectory()) directories.add(entry);
    } catch {
      // A target that cannot be read stays listed, as it did before this check.
    }
  });
  return directories;
}

async function filterRealPathsWithinRootEntries(
  paths: string[],
  realRoot: string,
  onPathCheckProgress?: (current: number, total: number) => void,
): Promise<RootSafePath[]> {
  const reportPathCheck = createPathCheckProgressReporter(paths.length, onPathCheckProgress);
  const filtered = await mapLimitSemaphore(paths, REALPATH_FILTER_CONCURRENCY, async (filePath) => {
    try {
      const realPath = await resolvePhysicalPath(filePath);
      return isFilePathWithinRoot(realRoot, realPath) ? { path: filePath, realPath } : null;
    } catch {
      return null;
    } finally {
      reportPathCheck();
    }
  });
  return filtered.filter((entry): entry is RootSafePath => entry !== null);
}

export async function filterRealPathsWithinRoot(
  paths: string[],
  realRoot: string,
  onPathCheckProgress?: (current: number, total: number) => void,
): Promise<string[]> {
  const entries = await filterRealPathsWithinRootEntries(paths, realRoot, onPathCheckProgress);
  return entries.map((entry) => entry.path);
}

function toProjectGlob(pattern: string): string {
  return pattern.startsWith("**/") ? pattern : `**/${pattern}`;
}

async function buildProjectFileInfo(
  def: ProjectFileDefinition,
  filePath: string,
  state?: DiscoveryContext,
): Promise<ProjectFileInfo> {
  const normalizedPath = normalizePath(filePath);
  const projectRoot = normalizePath(path.dirname(filePath));
  let name: string | null = null;
  if (def.parseName && def.kind === "file") {
    try {
      const text = await readProjectDiscoveryFileText(state, filePath);
      name = def.parseName(text, filePath);
    } catch {
      name = null;
    }
  }
  if (!name && def.nameFromPath) {
    if (def.nameFromPath === "file") {
      name = trimToNull(path.basename(filePath, path.extname(filePath)));
    } else {
      name = trimToNull(path.basename(projectRoot));
    }
  }
  return {
    path: normalizedPath,
    kind: def.kind,
    type: def.type,
    role: def.role,
    projectRoot,
    ...(name ? { name } : {}),
  };
}

export async function discoverProjectFiles(
  projectRoot: string,
  options?: ProjectMetadataPublicOptions,
): Promise<ProjectFileInfo[]> {
  return await discoverProjectFilesInternal(projectRoot, options);
}

export async function discoverProjectFilesWithGitCandidates(
  projectRoot: string,
  options?: ProjectMetadataDiscoveryOptions,
): Promise<ProjectFileInfo[]> {
  return await discoverProjectFilesInternal(projectRoot, options);
}

async function discoverProjectFilesInternal(
  projectRoot: string,
  options?: ProjectMetadataDiscoveryOptions,
): Promise<ProjectFileInfo[]> {
  const root = await ensureDirectoryReadable(projectRoot, "Project root");
  try {
    const discovery = options?.discoveryContext ?? createProjectDiscoveryContext(root);
    const realRoot = await discovery.paths.physical(root);
    const projectFileDefinitionMatchers = PROJECT_FILE_DEFINITIONS.map((definition) =>
      definition.patterns.map((pattern) =>
        pattern.includes("*") || pattern.includes("?")
          ? new RegExp("^" + pattern.replace(/\./g, "\\.").replace(/\*/g, ".*") + "$")
          : undefined,
      ),
    );
    const matchesDefinition = (fileName: string, definitionIndex: number): boolean => {
      const definition = PROJECT_FILE_DEFINITIONS[definitionIndex]!;
      return definition.patterns.some((pattern, patternIndex) => {
        const matcher = projectFileDefinitionMatchers[definitionIndex]![patternIndex];
        return matcher ? matcher.test(fileName) : pattern === fileName;
      });
    };
    let gitCandidates: GitCandidateSet | null;
    if (options?.knownGitCandidates !== undefined) {
      gitCandidates = options.knownGitCandidates;
      rememberGitCandidates(discovery, root, gitCandidates);
    } else {
      gitCandidates = await getSharedGitCandidates(
        discovery,
        root,
        options?.logLevel,
        {
          ...(options?.onDiscoveryProgress ? { onDiscoveryProgress: options.onDiscoveryProgress } : {}),
          ...(options?.onDiscoveryTiming ? { onDiscoveryTiming: options.onDiscoveryTiming } : {}),
        },
        realRoot,
      );
    }
    options?.onGitCandidatesDiscovered?.(gitCandidates);
    const reportMetadataSymlinkChecks = options?.onDiscoveryProgress
      ? (current: number, total: number) =>
          options.onDiscoveryProgress?.({ activity: "Checking project metadata symlinks", current, total })
      : undefined;
    const reportMetadataFileChecks = options?.onDiscoveryProgress
      ? (current: number, total: number) =>
          options.onDiscoveryProgress?.({ activity: "Checking project metadata files", current, total })
      : undefined;
    const reportMetadataDirectoryChecks = options?.onDiscoveryProgress
      ? (current: number, total: number) =>
          options.onDiscoveryProgress?.({ activity: "Checking project metadata directories", current, total })
      : undefined;
    let rootSafeMatches: string[];
    if (gitCandidates) {
      const toGitPath = gitCandidates.toGitPath;
      const gitignoreIndex = await sharedGitignoreIndex(discovery, `git:${rootEntryKey(discovery, root)}`, () =>
        buildGitignoreIndex(
          gitCandidates.gitignoreFiles,
          gitCandidates.gitignoreRoots,
          gitCandidates.gitignoreAliases,
          discovery,
        ),
      );
      const defaultIgnoreMatchers = DEFAULT_PROJECT_FILE_IGNORES.map((globPattern) =>
        picomatch(globPattern, { dot: true }),
      );
      const filterGitIgnoredEntries = (
        entries: RootSafePath[],
        directoryKeys: ReadonlySet<string> = new Set(),
      ): string[] =>
        entries
          .map(({ path: filePath, realPath }) => ({ filePath: normalizePath(filePath), realPath }))
          .filter(({ filePath, realPath }) => {
            const isDirectory = directoryKeys.has(fileIdentityKey(filePath));
            const rootRelative = normalizePath(path.relative(root, filePath));
            if (!isRelativePathInside(rootRelative)) return false;
            if (defaultIgnoreMatchers.some((matcher) => matcher(rootRelative))) return false;
            const gitPath = toGitPath?.(filePath) ?? filePath;
            if (isIgnoredByGitignore(gitPath, gitignoreIndex, isDirectory)) return false;
            return normalizePath(realPath) === gitPath || !isIgnoredByGitignore(realPath, gitignoreIndex, isDirectory);
          })
          .map(({ filePath }) => filePath);
      const symlinkOptions = {
        candidatePaths: gitCandidates.symlinkCandidatePaths,
        ...(options?.knownSymlinkDirectories !== undefined
          ? { knownSymlinkDirectories: options.knownSymlinkDirectories }
          : {}),
        ...(options?.onSymlinkDirectoriesDiscovered
          ? { onSymlinkDirectoriesDiscovered: options.onSymlinkDirectoriesDiscovered }
          : {}),
        ...(reportMetadataSymlinkChecks ? { onPathCheckProgress: reportMetadataSymlinkChecks } : {}),
        ...globReaddirField(discovery),
      };
      const safeSymlinkDirectories = await resolveSafeSymlinkDirectories(
        root,
        realRoot,
        DEFAULT_PROJECT_FILE_IGNORES,
        symlinkOptions,
      );
      const allPatterns = PROJECT_FILE_DEFINITIONS.flatMap((definition) => definition.patterns.map(toProjectGlob));
      const linkedMatches = await listEntriesFromSafeSymlinkDirectories(
        root,
        realRoot,
        allPatterns,
        DEFAULT_PROJECT_FILE_IGNORES,
        {
          markDirectories: true,
          onlyFiles: false,
          resolvedSafeSymlinkDirectories: safeSymlinkDirectories,
          ...globReaddirField(discovery),
        },
      );
      const candidateFiles = Array.from(new Set(gitCandidates.files.map(normalizePath)));
      // Only a candidate whose basename can name a manifest becomes a metadata entry, so
      // resolve physical paths for those alone. Probing every Git candidate first cost a
      // realpath syscall per ignored file: the same 20k-file untracked virtualenv spent
      // 0.6s here. Ancestor directories come from the candidate paths themselves and are
      // confined by their own realpath check below.
      const metadataCandidates = candidateFiles.filter((file) =>
        PROJECT_FILE_DEFINITIONS.some(
          (definition, definitionIndex) =>
            definition.kind === "file" && matchesDefinition(path.basename(file), definitionIndex),
        ),
      );
      const fileMatches = filterGitIgnoredEntries(
        await filterRealPathsWithinRootEntries(metadataCandidates, realRoot, reportMetadataFileChecks),
      );
      // Directory metadata is identified by the directory name (.idea, App.xcodeproj).
      // Walking every Git-listed JSON or CSV still produced one realpath per data folder.
      const rawCandidateDirectories = collectCandidateAncestorDirectories(root, candidateFiles).filter(
        isProjectMetadataDirectoryName,
      );
      const candidateDirectoryKeys = new Set(rawCandidateDirectories.map(fileIdentityKey));
      const safeSymlinkDirectoryKeys = new Set(safeSymlinkDirectories.map(fileIdentityKey));
      const directoryMatches = [
        ...filterGitIgnoredEntries(
          await filterRealPathsWithinRootEntries(rawCandidateDirectories, realRoot, reportMetadataDirectoryChecks),
          candidateDirectoryKeys,
        ),
        ...filterGitIgnoredEntries(
          await filterRealPathsWithinRootEntries(safeSymlinkDirectories, realRoot, reportMetadataDirectoryChecks),
          safeSymlinkDirectoryKeys,
        ),
      ].filter((directory) =>
        PROJECT_FILE_DEFINITIONS.some(
          (definition, definitionIndex) =>
            definition.kind === "dir" && matchesDefinition(path.basename(directory), definitionIndex),
        ),
      );
      const linkedDirectoryKeys = new Set(
        linkedMatches.filter((match) => match.endsWith("/")).map((match) => fileIdentityKey(match.slice(0, -1))),
      );
      const rootSafeLinked = filterGitIgnoredEntries(
        await filterRealPathsWithinRootEntries(
          linkedMatches.map((match) => (match.endsWith("/") ? match.slice(0, -1) : match)),
          realRoot,
          reportMetadataFileChecks,
        ),
        linkedDirectoryKeys,
      );
      rootSafeMatches = [...fileMatches, ...directoryMatches, ...rootSafeLinked];
    } else {
      const allPatterns = PROJECT_FILE_DEFINITIONS.flatMap((definition) => definition.patterns.map(toProjectGlob));
      const matches = await globPaths(allPatterns, {
        cwd: root,
        dot: true,
        followSymbolicLinks: false,
        ignore: DEFAULT_PROJECT_FILE_IGNORES,
        markDirectories: true,
        onlyFiles: false,
        ...globReaddirOption(discovery),
      });
      const linkedMatches = await listEntriesFromSafeSymlinkDirectories(
        root,
        realRoot,
        allPatterns,
        DEFAULT_PROJECT_FILE_IGNORES,
        {
          markDirectories: true,
          onlyFiles: false,
          ...(options?.knownSymlinkDirectories !== undefined
            ? { knownSymlinkDirectories: options.knownSymlinkDirectories }
            : {}),
          ...(options?.onSymlinkDirectoriesDiscovered
            ? { onSymlinkDirectoriesDiscovered: options.onSymlinkDirectoriesDiscovered }
            : {}),
          ...(reportMetadataSymlinkChecks ? { onPathCheckProgress: reportMetadataSymlinkChecks } : {}),
          ...globReaddirField(discovery),
        },
      );
      rootSafeMatches = await filterRealPathsWithinRoot(
        [...matches, ...linkedMatches].map((match) => (match.endsWith("/") ? match.slice(0, -1) : match)),
        realRoot,
        reportMetadataFileChecks,
      );
    }
    const entries: ProjectFileInfo[] = [];
    const matchTasks = rootSafeMatches.map(async (cleanMatch) => {
      const stats = await fsp.stat(cleanMatch);
      const isDir = stats.isDirectory();
      const fileName = path.basename(cleanMatch);

      for (let definitionIndex = 0; definitionIndex < PROJECT_FILE_DEFINITIONS.length; definitionIndex++) {
        const def = PROJECT_FILE_DEFINITIONS[definitionIndex]!;
        if (isDir && def.kind !== "dir") continue;
        if (!isDir && def.kind !== "file") continue;

        const matchesPattern = matchesDefinition(fileName, definitionIndex);

        if (matchesPattern) {
          entries.push(await buildProjectFileInfo(def, cleanMatch, discovery));
        }
      }
    });

    await Promise.all(matchTasks);

    const byKey = new Map<string, ProjectFileInfo>();
    for (const entry of entries) {
      const key = `${entry.path}::${entry.type}::${entry.role}`;
      const existing = byKey.get(key);
      if (!existing || (!existing.name && entry.name)) {
        byKey.set(key, entry);
      }
    }
    return Array.from(byKey.values()).sort((a, b) => {
      if (a.path === b.path) return compareStrings(a.type, b.type);
      return compareStrings(a.path, b.path);
    });
  } catch (error) {
    logWithLevel(options?.logLevel, "debug", `discoverProjectFiles failed for ${root}: ${stringifyUnknown(error)}`);
    throw new Error(`Failed to discover project files in ${root}: ${stringifyUnknown(error)}`);
  }
}

async function addGitExcludeFiles(
  files: Set<string>,
  repositoryRoot: string,
  gitCache?: GitDiscoveryCache,
): Promise<void> {
  const excludes = await listGitExcludeFiles(repositoryRoot, { discoveryCache: gitCache, knownWorktree: true });
  for (const source of excludes) {
    files.add(normalizePath(source.file));
  }
}

async function collectAncestorGitignoreFiles(fromDir: string, stopDir: string): Promise<string[]> {
  const files: string[] = [];
  let current = normalizePath(fromDir);
  const stopKey = fileIdentityKey(stopDir);
  while (true) {
    const hit = await gitignoreFileIfPresent(current);
    if (hit) files.push(hit);
    if (fileIdentityKey(current) === stopKey) break;
    const parent = normalizePath(path.dirname(current));
    if (parent === current) break;
    if (!isFilePathWithinRoot(stopDir, parent) && fileIdentityKey(parent) !== stopKey) break;
    current = parent;
  }
  return files;
}

async function addGitignoreFilesForRoots(
  files: Set<string>,
  roots: readonly string[],
  state: DiscoveryContext | undefined,
  scanned: Set<string>,
): Promise<void> {
  for (const ignoreRoot of roots) {
    const key = fileIdentityKey(ignoreRoot);
    if (scanned.has(key)) continue;
    scanned.add(key);
    for (const file of await findGitignoreFiles(ignoreRoot, state)) {
      files.add(normalizePath(file));
    }
  }
}

export async function collectConfigHashInputFiles(
  projectRoot: string,
  discoveryContext: ProjectDiscoveryContext,
  logLevel?: LogLevel,
  callbacks?: DiscoveryWorkCallbacks,
  includeCodegraphConfig = true,
): Promise<{ files: string[]; error?: string }> {
  const root = await ensureDirectoryReadable(projectRoot, "Project root");
  const state = discoveryContext;
  const files = new Set<string>(await listRootConfigFiles(root, state, includeCodegraphConfig));
  const gitCache = discoveryContext.git;
  const gitCandidates = await getSharedGitCandidates(discoveryContext, root, logLevel, callbacks);
  if (gitCandidates) {
    for (const source of gitCandidates.gitignoreFiles) {
      files.add(normalizePath(source.file));
    }
    return { files: Array.from(files).sort() };
  }

  const realRoot = normalizePath(await state.paths.physical(root));
  const gitRootCandidate = (await isGitRepo(root, gitCache)) ? root : realRoot;
  if (!(await isGitRepo(gitRootCandidate, gitCache))) {
    await addGitignoreFilesForRoots(files, [root], state, new Set());
    return { files: Array.from(files).sort() };
  }

  const gitRoot = await getGitRepositoryRoot(gitRootCandidate, gitCache);
  if (await isGitProjectRootIgnored(realRoot, gitCache)) {
    const scanned = new Set<string>();
    await addGitignoreFilesForRoots(files, [root], state, scanned);
    if (gitRoot) {
      await addGitExcludeFiles(files, gitRoot, gitCache);
      const submoduleDirectories = await listGitSubmoduleDirectories(gitRoot, { recurse: true });
      await addGitignoreFilesForRoots(files, [gitRoot, ...submoduleDirectories], state, scanned);
      for (const submodule of submoduleDirectories) {
        await addGitExcludeFiles(files, submodule, gitCache);
      }
    }
    return { files: Array.from(files).sort() };
  }

  if (gitRoot) {
    for (const file of await collectAncestorGitignoreFiles(root, gitRoot)) {
      files.add(normalizePath(file));
    }
    await addGitExcludeFiles(files, gitRoot, gitCache);
    const submoduleDirectories = await listGitSubmoduleDirectories(gitRoot, { recurse: true });
    for (const submodule of submoduleDirectories) {
      await addGitExcludeFiles(files, submodule, gitCache);
    }
  }
  return {
    files: Array.from(files).sort(),
    error: "Failed to enumerate config files: Git listing unavailable",
  };
}
