import fs from "node:fs";
import path from "node:path";
import { AsyncLocalStorage } from "node:async_hooks";
import { isForbiddenAnchor } from "./paths.js";
import { isMissingPathError } from "./errors.js";

export function isWritableDirectory(candidate: string): boolean {
  try {
    return fs.statSync(candidate).isDirectory() && fs.accessSync(candidate, fs.constants.W_OK) === undefined;
  } catch {
    return false;
  }
}

type ImplicitCacheAnchor = { anchor: string; layer: "manifest" | "git" | "project" };
type GitLocation = { root: string; bare: boolean };
type RepositoryDirectory = {
  path: string;
  parent?: RepositoryDirectory | null;
  gitExists?: boolean;
  gitLocation?: GitLocation | null;
  cacheAnchor?: ImplicitCacheAnchor;
};
type RepositoryAnchorStore = Map<string, RepositoryDirectory> & { ended?: boolean };

const repositoryAnchorMemo = new AsyncLocalStorage<RepositoryAnchorStore>();

/** The walk memo for the build that is still running in this async context. An ended store is not one. */
function activeRepositoryAnchorMemo(): RepositoryAnchorStore | undefined {
  const store = repositoryAnchorMemo.getStore();
  if (!store || store.ended) return undefined;
  return store;
}

/** True while a build is reusing one repository-anchor walk. */
export function repositoryAnchorMemoActive(): boolean {
  return activeRepositoryAnchorMemo() !== undefined;
}

/**
 * Reuse one anchor walk for every cache-path and Git discovery lookup in this build.
 * The memo ends when the build's promise settles, including when a timer scheduled during the build
 * fires later, so that later build walks again. A `.git` directory added or removed between builds is visible.
 * A build started while this one is still running shares the walk. Callers outside a build always walk.
 */
export function runWithRepositoryAnchorMemo<T>(fn: () => Promise<T>): Promise<T> {
  if (activeRepositoryAnchorMemo()) return fn();
  const memoStore: RepositoryAnchorStore = new Map();
  return repositoryAnchorMemo.run(memoStore, async () => {
    try {
      return await fn();
    } finally {
      memoStore.ended = true;
      memoStore.clear();
    }
  });
}

function repositoryDirectory(spelling: string): RepositoryDirectory {
  const memo = activeRepositoryAnchorMemo();
  const cached = memo?.get(spelling);
  if (cached) return cached;
  const directory = { path: spelling };
  memo?.set(spelling, directory);
  return directory;
}

function parentDirectory(directory: RepositoryDirectory): RepositoryDirectory | null {
  if (directory.parent === undefined) {
    const parent = path.dirname(directory.path);
    directory.parent = parent === directory.path ? null : repositoryDirectory(parent);
  }
  return directory.parent;
}

function gitMarkerExists(directory: RepositoryDirectory): boolean {
  return (directory.gitExists ??= fs.existsSync(path.join(directory.path, ".git")));
}

function hasPossibleGitMarker(file: string): boolean {
  try {
    return !!fs.lstatSync(file, { throwIfNoEntry: false });
  } catch (error) {
    return !isMissingPathError(error);
  }
}

/** Git discovery uses physical ancestors. Check for bare or inaccessible Git markers only on a miss. */
export function findGitLocation(physicalRoot: string): GitLocation | null {
  const start = repositoryDirectory(path.resolve(physicalRoot));
  if (start.gitLocation !== undefined) return start.gitLocation;
  for (let entry: RepositoryDirectory | null = start; entry; entry = parentDirectory(entry)) {
    if (gitMarkerExists(entry)) return (start.gitLocation = { root: entry.path, bare: false });
  }
  for (let entry: RepositoryDirectory | null = start; entry; entry = parentDirectory(entry)) {
    if (hasPossibleGitMarker(path.join(entry.path, ".git"))) {
      return (start.gitLocation = { root: entry.path, bare: false });
    }
    if (hasPossibleGitMarker(path.join(entry.path, "HEAD"))) {
      return (start.gitLocation = { root: entry.path, bare: true });
    }
  }
  return (start.gitLocation = null);
}

/** Cache anchoring uses logical ancestors and shares their Git marker probes with discovery when spellings agree. */
export function findRepositoryAnchor(projectRoot: string): ImplicitCacheAnchor {
  const start = repositoryDirectory(path.resolve(projectRoot));
  if (start.cacheAnchor) return start.cacheAnchor;
  for (let entry: RepositoryDirectory | null = start; entry; entry = parentDirectory(entry)) {
    const manifest = fs.existsSync(path.join(entry.path, ".codegraph", "manifest.json"));
    if (!(manifest || gitMarkerExists(entry)) || !isWritableDirectory(entry.path) || isForbiddenAnchor(entry.path)) {
      continue;
    }
    return (start.cacheAnchor = { anchor: entry.path, layer: manifest ? "manifest" : "git" });
  }
  return (start.cacheAnchor = { anchor: start.path, layer: "project" });
}

/** The files that package managers and build tools keep at the top of a project. */
export const DEFAULT_PROJECT_MANIFESTS = [
  "package.json",
  "package-lock.json",
  "pnpm-lock.yaml",
  "yarn.lock",
  "bun.lockb",
  "pnpm-workspace.yaml",
  "lerna.json",
  "nx.json",
  "turbo.json",
  "tsconfig.json",
  "jsconfig.json",
  "requirements.txt",
  "requirements.in",
  "pyproject.toml",
  "Pipfile",
  "Pipfile.lock",
  "poetry.lock",
  "setup.py",
  "setup.cfg",
  "Cargo.toml",
  "Cargo.lock",
  "rust-toolchain",
  "rust-toolchain.toml",
  "go.mod",
  "go.sum",
  "go.work",
  "Gemfile",
  "Gemfile.lock",
  "*.gemspec",
  "pom.xml",
  "mvnw",
  "build.gradle",
  "build.gradle.kts",
  "settings.gradle",
  "settings.gradle.kts",
  "gradle.properties",
  "gradlew",
  "*.csproj",
  "*.fsproj",
  "*.vbproj",
  "*.sln",
  "Directory.Build.props",
  "Directory.Build.targets",
  "global.json",
  "composer.json",
  "composer.lock",
  "Package.swift",
  "Package.resolved",
  "CMakeLists.txt",
  "CMakePresets.json",
  "CMakeUserPresets.json",
  "Makefile",
  "makefile",
  "GNUmakefile",
  "configure.ac",
  "configure.in",
  "meson.build",
  "meson_options.txt",
  "conanfile.txt",
  "conanfile.py",
  "vcpkg.json",
];

/** Tells a project without Git and without an index from any other folder, which nobody should walk through. */
export function hasProjectManifest(root: string): boolean {
  if (isForbiddenAnchor(root)) return false;
  const isNamed = (file: string, name: string): boolean =>
    name.startsWith("*") ? file.endsWith(name.slice(1)) : file === name;
  try {
    return fs.readdirSync(root).some((file) => DEFAULT_PROJECT_MANIFESTS.some((name) => isNamed(file, name)));
  } catch {
    return false;
  }
}
