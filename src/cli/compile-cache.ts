import fs from "node:fs";
import module from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

/** The content hash of the bundled commands (`scripts/bundle-cli-lib.mjs`). Not defined in the unbundled build. */
declare const __CODEGRAPH_BUNDLE_ID__: string | undefined;

/**
 * Compile caches kept on disk, one per build, Node version and install directory. An entry in use is never refreshed,
 * so the oldest one goes even if a command still reads it; that command then writes it again.
 */
const MAX_COMPILE_CACHES = 8;
const NODE_VERSION = String.raw`v\d+\.\d+\.\d+(?:-(?:pre|rc\.\d+|(?:nightly|v8-canary|test)[0-9a-z]+))?`;
/**
 * A folder that `compileCacheName` makes. The cache root is below the user's cache folder, where anyone can keep files,
 * so only a whole generated name is ever removed.
 */
const BUILD_CACHE_NAME = new RegExp(`^build-(?:[0-9a-f]{12}|unbundled)-[0-9a-f]{1,8}-${NODE_VERSION}$`);
/**
 * A folder that Node made in the cache root while every build shared it: Node version, architecture, V8's cache tag and,
 * on POSIX, the user id (`GetCacheVersionTag` in Node's `src/compile_cache.cc`).
 */
const SHARED_CACHE_NAME = new RegExp(
  `^${NODE_VERSION}-(?:arm|arm64|ia32|loong64|mips|mips64el|mipsel|ppc|ppc64|riscv64|s390|s390x|x64)-[0-9a-f]{8}(?:-\\d+)?$`,
);

export type CompileCacheEnableResult = {
  status: number;
  message?: string;
  directory?: string;
};

type EnableCompileCacheFn = {
  (directory?: string): CompileCacheEnableResult;
  (options: { directory?: string; portable?: boolean }): CompileCacheEnableResult;
};

/**
 * Per-user codegraph cache root (not project-local `.codegraph/`), so V8 compile cache
 * never enters discovery.
 */
export function resolveCodegraphUserCacheRoot(
  env: NodeJS.ProcessEnv = process.env,
  homedir: string = os.homedir(),
  platform: NodeJS.Platform = process.platform,
): string {
  if (platform === "win32") {
    const localAppData = env.LOCALAPPDATA?.trim();
    if (localAppData) {
      return path.join(localAppData, "codegraph");
    }
    return path.join(homedir, "AppData", "Local", "codegraph");
  }

  const xdgCacheHome = env.XDG_CACHE_HOME?.trim();
  if (xdgCacheHome) {
    return path.join(xdgCacheHome, "codegraph");
  }
  return path.join(homedir, ".cache", "codegraph");
}

/**
 * Per-user Codegraph state root. Long-lived server lifecycle records live here,
 * separate from replaceable package files and disposable compiler cache data.
 */
export function resolveCodegraphUserStateRoot(
  env: NodeJS.ProcessEnv = process.env,
  homedir: string = os.homedir(),
  platform: NodeJS.Platform = process.platform,
): string {
  if (platform === "win32") {
    const localAppData = env.LOCALAPPDATA?.trim();
    if (localAppData) {
      return path.join(localAppData, "codegraph");
    }
    return path.join(homedir, "AppData", "Local", "codegraph");
  }

  const xdgStateHome = env.XDG_STATE_HOME?.trim();
  if (xdgStateHome) {
    return path.join(xdgStateHome, "codegraph");
  }
  return path.join(homedir, ".local", "state", "codegraph");
}

export function resolveCliCompileCacheDirectory(
  env: NodeJS.ProcessEnv = process.env,
  homedir: string = os.homedir(),
  platform: NodeJS.Platform = process.platform,
): string {
  const override = env.NODE_COMPILE_CACHE?.trim();
  if (override) {
    return override;
  }
  return path.join(resolveCodegraphUserCacheRoot(env, homedir, platform), "compile-cache");
}

/** Node keys its cache by file path and never removes an entry, so every build, Node version and install gets a directory. */
function compileCacheName(): string {
  const bundleId = typeof __CODEGRAPH_BUNDLE_ID__ === "string" ? __CODEGRAPH_BUNDLE_ID__ : "unbundled";
  // FNV-1a: loading `node:crypto` here would cost each command about 4 ms.
  let install = 0x811c9dc5;
  for (const character of fileURLToPath(import.meta.url)) {
    install = Math.imul(install ^ character.codePointAt(0)!, 0x01000193);
  }
  return `build-${bundleId}-${(install >>> 0).toString(16)}-${process.version}`;
}

/**
 * Removes the folders that earlier versions shared between builds, and all but the newest compile caches. Every other
 * entry stays, and so does a link or junction: it is not a directory here, so its target is never read or removed.
 */
function pruneCompileCaches(cacheRoot: string): void {
  try {
    const obsolete: string[] = [];
    const builds: Array<{ directory: string; createdAt: number }> = [];
    for (const entry of fs.readdirSync(cacheRoot, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const directory = path.join(cacheRoot, entry.name);
      if (SHARED_CACHE_NAME.test(entry.name)) obsolete.push(directory);
      else if (BUILD_CACHE_NAME.test(entry.name)) builds.push({ directory, createdAt: fs.statSync(directory).mtimeMs });
    }
    builds.sort((left, right) => right.createdAt - left.createdAt);
    obsolete.push(...builds.slice(MAX_COMPILE_CACHES).map(({ directory }) => directory));
    for (const directory of obsolete) fs.rmSync(directory, { recursive: true, force: true });
  } catch {
    // Another process may be using or removing a cache. The next new build prunes again.
  }
}

/**
 * Enable Node's module compile cache as early as possible. Failures are
 * non-fatal: the CLI must still run when the cache directory is unusable.
 */
export function enableCliCompileCache(
  env: NodeJS.ProcessEnv = process.env,
  homedir: string = os.homedir(),
  platform: NodeJS.Platform = process.platform,
): CompileCacheEnableResult | null {
  try {
    const enableCompileCache = module.enableCompileCache as EnableCompileCacheFn | undefined;
    if (typeof enableCompileCache !== "function") {
      return null;
    }

    // Explicit opt-out: do not call enableCompileCache() at all. Passing no
    // directory can still arm Node's default temp cache.
    if (env.NODE_DISABLE_COMPILE_CACHE === "1") {
      return null;
    }

    let directory = resolveCliCompileCacheDirectory(env, homedir, platform);
    if (!env.NODE_COMPILE_CACHE?.trim()) {
      const cacheRoot = directory;
      directory = path.join(cacheRoot, compileCacheName());
      const created = fs.mkdirSync(directory, { recursive: true });
      if (created) pruneCompileCaches(cacheRoot);
    }

    // Node 24+ accepts `{ directory, portable }` (path-independent cache keys).
    // Node 22 (engines minimum) only accepts a string cacheDir and throws
    // "cacheDir should be a string" for the options object — fall back.
    try {
      return enableCompileCache({ directory, portable: true });
    } catch {
      return enableCompileCache(directory);
    }
  } catch {
    return null;
  }
}
