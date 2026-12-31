const fileExistsCache = new Map<string, boolean>();
const directoryExistsCache = new Map<string, boolean>();

import fsp from "node:fs/promises";
import path from "node:path";
import { globPaths } from "./glob.js";
import type { Observation, Observations } from "./observation-types.js";
import { observeText } from "./observation.js";
import { fileIdentityKey, normalizePath } from "./paths.js";
import { stripHashInlineComment } from "./comments.js";
import { resolvePackageExportTargets, type PackageExportConditionMode } from "./package-exports.js";
import { listResolutionCandidates } from "./resolution-candidates.js";
import { currentProbeCache, currentResolutionProbes, probeKind, resetCurrentProbeCache } from "./fs-probe-cache.js";
import { compareStrings } from "./strings.js";

async function pathMatchesCachedStat(
  cache: Map<string, boolean>,
  pathName: string,
  matches: (stat: Awaited<ReturnType<typeof fsp.stat>>) => boolean,
): Promise<boolean> {
  const cached = cache.get(pathName);
  if (cached !== undefined) return cached;
  try {
    const stat = await fsp.stat(pathName);
    const exists = matches(stat);
    cache.set(pathName, exists);
    return exists;
  } catch {
    cache.set(pathName, false);
    return false;
  }
}

export async function fileExists(p: string): Promise<boolean> {
  if (currentResolutionProbes()) return (await probeKind(p)) === "file";
  const probes = currentProbeCache();
  if (probes) return (await probes.kind(p)) === "file";
  return await pathMatchesCachedStat(fileExistsCache, p, (stat) => stat.isFile());
}

export async function directoryExists(p: string): Promise<boolean> {
  if (currentResolutionProbes()) return (await probeKind(p)) === "directory";
  const probes = currentProbeCache();
  if (probes) return (await probes.kind(p)) === "directory";
  return await pathMatchesCachedStat(directoryExistsCache, p, (stat) => stat.isDirectory());
}

async function findWorkspaceRoot(startDir: string): Promise<string | null> {
  let dir = path.resolve(startDir);
  while (true) {
    const pkgJson = path.join(dir, "package.json");
    const pnpmYaml = path.join(dir, "pnpm-workspace.yaml");
    const lernaJson = path.join(dir, "lerna.json");
    if (await fileExists(pkgJson)) {
      try {
        const raw = await fsp.readFile(pkgJson, "utf8");
        const json = JSON.parse(raw) as { workspaces?: unknown };
        if (json.workspaces) return dir;
      } catch {
        /* invalid JSON: ignore */
      }
    }
    if (await fileExists(pnpmYaml)) return dir;
    if (await fileExists(lernaJson)) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

export async function loadJSON<T = unknown>(p: string): Promise<T | null> {
  return parseJSON<T>((await observeText(p)).text);
}

function parseJSON<T>(raw: string | undefined): T | null {
  if (raw === undefined) return null;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

export type WorkspacePackageInfo = {
  name: string;
  path: string;
  main?: string;
  exports?: unknown;
};
export type WorkspaceConfig = {
  packages: Map<string, WorkspacePackageInfo>;
  rootDir: string;
  /** The manifests that say so, as they were read, and those that the root does not have. */
  inputs?: Observations;
};
const workspaceCache = new Map<string, WorkspaceConfig>();

type WorkspaceGlobSet = { include: string[]; ignore: string[] };

function addWorkspaceGlob(globs: WorkspaceGlobSet, raw: unknown) {
  if (typeof raw !== "string") return;
  const trimmed = raw.trim();
  if (!trimmed) return;
  if (trimmed.startsWith("!")) {
    const neg = trimmed.slice(1).trim();
    if (neg) globs.ignore.push(neg);
    return;
  }
  globs.include.push(trimmed);
}

function toPackageJsonGlob(rawGlob: string): string {
  const normalized = rawGlob.replace(/\\/g, "/").trim();
  if (!normalized) return "";
  if (normalized.endsWith("package.json")) return normalized;
  return path.posix.join(normalized, "package.json");
}

function parsePnpmWorkspacePackages(rawYaml: string): string[] {
  const src = rawYaml.replace(/^\uFEFF/, "");
  const lines = src.split(/\r?\n/);
  const out: string[] = [];

  // Remove surrounding single or double quotes from a YAML string value,
  // preserving values that are not enclosed in matching quotes.
  const unquoteMaybe = (value: string): string => {
    const t = value.trim();
    if ((t.startsWith("'") && t.endsWith("'")) || (t.startsWith('"') && t.endsWith('"'))) {
      return t.slice(1, -1);
    }
    return t;
  };

  // Support flow style, including multi-line:
  // packages: ['a/*', '!b/*']
  // packages: [
  //   'a/*',
  //   '!b/*'
  // ]
  {
    const cleanedSrc = lines.map((line) => stripHashInlineComment(line, "preserve")).join("\n");
    const m = cleanedSrc.match(/^packages\s*:\s*\[([\s\S]*?)\]\s*$/m);
    if (m) {
      const inner = m[1] ?? "";
      const parts = inner
        .split(",")
        .map((p) => unquoteMaybe(p))
        .map((p) => p.trim())
        .filter(Boolean);
      out.push(...parts);
      return out;
    }
  }

  // Block style:
  // packages:
  //   - 'a/*'
  //   - '!b/*'
  let inPackages = false;
  let packagesIndent: number | null = null;
  for (const rawLine of lines) {
    const commentStripped = stripHashInlineComment(rawLine, "preserve");
    const line = commentStripped.replace(/\t/g, "  ");
    if (!inPackages) {
      const m = line.match(/^(\s*)packages\s*:\s*$/);
      if (m) {
        inPackages = true;
        packagesIndent = (m[1] ?? "").length;
      }
      continue;
    }

    if (!line.trim()) continue;
    const indent = line.match(/^\s*/)?.[0]?.length ?? 0;
    if (packagesIndent !== null && indent <= packagesIndent) break;
    const itemMatch = line.trim().match(/^[-]\s*(.+)\s*$/);
    if (!itemMatch) continue;
    const value = unquoteMaybe(itemMatch[1] ?? "").trim();
    if (value) out.push(value);
  }

  return out;
}

export type MinimalPackageJson = {
  name?: string;
  main?: string;
  exports?: unknown;
  workspaces?: string[] | { packages?: string[] };
};

type MinimalLernaJson = {
  packages?: string[];
};

export async function loadWorkspaceConfig(projectRoot: string): Promise<WorkspaceConfig | undefined> {
  const root = (await findWorkspaceRoot(projectRoot)) ?? path.resolve(projectRoot);
  if (workspaceCache.has(root)) return workspaceCache.get(root)!;

  const packages = new Map<string, WorkspacePackageInfo>();
  const inputs = new Map<string, Observation>();
  const readInput = async (file: string): Promise<string | undefined> => {
    const { text, seen } = await observeText(file);
    inputs.set(normalizePath(file), seen);
    return text;
  };

  const rootPkg = parseJSON<MinimalPackageJson>(await readInput(path.join(root, "package.json")));
  const workspaceGlobs: WorkspaceGlobSet = { include: [], ignore: [] };
  if (rootPkg?.workspaces) {
    if (Array.isArray(rootPkg.workspaces)) {
      for (const g of rootPkg.workspaces) addWorkspaceGlob(workspaceGlobs, g);
    } else if (
      typeof rootPkg.workspaces === "object" &&
      rootPkg.workspaces !== null &&
      "packages" in rootPkg.workspaces
    ) {
      const workspacePackagePatterns = (rootPkg.workspaces as { packages?: unknown }).packages;
      if (Array.isArray(workspacePackagePatterns)) {
        for (const g of workspacePackagePatterns) addWorkspaceGlob(workspaceGlobs, g);
      }
    }
  }

  const pnpmYaml = await readInput(path.join(root, "pnpm-workspace.yaml"));
  if (pnpmYaml !== undefined) for (const g of parsePnpmWorkspacePackages(pnpmYaml)) addWorkspaceGlob(workspaceGlobs, g);

  const lerna = parseJSON<MinimalLernaJson>(await readInput(path.join(root, "lerna.json")));
  if (lerna?.packages && Array.isArray(lerna.packages)) {
    for (const g of lerna.packages) addWorkspaceGlob(workspaceGlobs, g);
  }

  const include = Array.from(new Set(workspaceGlobs.include));
  const ignore = Array.from(new Set(workspaceGlobs.ignore));

  if (include.length) {
    const patterns = include.map(toPackageJsonGlob).filter(Boolean);
    const ignorePatterns = ignore.map(toPackageJsonGlob).filter(Boolean);
    const found = await globPaths(patterns, {
      cwd: root,
      dot: true,
      ignore: ["**/node_modules/**", ...ignorePatterns],
    });
    // A directory link can reach one package by several paths (a link cycle repeats it).
    // Register each real package directory once, at its own path when a pattern matched it
    // there, else at the shortest alias, so a link never replaces the package's directory.
    const byDepth = (left: string, right: string): number =>
      left.split("/").length - right.split("/").length || compareStrings(left, right);
    let realRoot = root;
    try {
      realRoot = await fsp.realpath(root);
    } catch {
      // An unreadable root still has comparable matched paths below it.
    }
    const byRealDirectory = new Map<string, { pkgPath: string; direct: boolean }>();
    for (const pkgPath of [...found].sort(byDepth)) {
      let realDirectory: string;
      try {
        realDirectory = await fsp.realpath(path.dirname(pkgPath));
      } catch {
        continue;
      }
      const realKey = fileIdentityKey(realDirectory);
      const ownDirectory = path.join(realRoot, path.relative(root, path.dirname(pkgPath)));
      const direct = fileIdentityKey(ownDirectory) === realKey;
      const chosen = byRealDirectory.get(realKey);
      if (!chosen || (direct && !chosen.direct)) byRealDirectory.set(realKey, { pkgPath, direct });
    }
    const selected = [...byRealDirectory.values()].map(({ pkgPath }) => pkgPath).sort(byDepth);
    for (const pkgPath of selected) {
      const info = parseJSON<MinimalPackageJson>(await readInput(pkgPath));
      if (!info || !info.name) continue;
      const name = info.name;
      const dir = path.dirname(pkgPath);
      packages.set(name, {
        name,
        path: dir,
        ...(typeof info.main === "string" ? { main: info.main } : {}),
        ...(Object.hasOwn(info, "exports") ? { exports: info.exports } : {}),
      });
    }
  }

  const cfg: WorkspaceConfig = { packages, rootDir: root, inputs };
  workspaceCache.set(root, cfg);
  return cfg;
}

export function resolvePackageSubpath(spec: string): {
  name: string;
  subpath?: string | undefined;
} {
  if (spec.startsWith("@")) {
    const parts = spec.split("/");
    const name = parts.slice(0, 2).join("/");
    const sub = parts.slice(2).join("/");
    return { name, subpath: sub || undefined };
  }
  const parts = spec.split("/");
  const name = parts[0]!;
  const sub = parts.slice(1).join("/");
  return { name, subpath: sub || undefined };
}

export function listWorkspacePackageResolutionCandidates(
  spec: string,
  ws: WorkspaceConfig | undefined,
  resolutionExtensions?: readonly string[],
  exportCondition: PackageExportConditionMode = "import",
): string[] {
  if (!ws) return [];
  const { name, subpath } = resolvePackageSubpath(spec);
  const pkg = ws.packages.get(name);
  if (!pkg) return [];
  const baseDir = pkg.path;
  const candidates: string[] = [];
  const pushRelativeCandidates = (rel: string): void => {
    candidates.push(...listResolutionCandidates(path.resolve(baseDir, rel), resolutionExtensions));
  };
  if (Object.hasOwn(pkg, "exports")) {
    const key = subpath ? `./${subpath}` : ".";
    for (const target of resolvePackageExportTargets(pkg.exports, key, exportCondition)) {
      pushRelativeCandidates(target);
    }
    return Array.from(new Set(candidates));
  }

  if (subpath) {
    pushRelativeCandidates(subpath);
    return Array.from(new Set(candidates));
  }

  if (pkg.main) {
    pushRelativeCandidates(pkg.main);
  }
  candidates.push(...listResolutionCandidates(path.join(baseDir, "index"), resolutionExtensions));
  return Array.from(new Set(candidates));
}

export async function resolveWorkspacePackage(
  spec: string,
  ws: WorkspaceConfig | undefined,
  resolutionExtensions?: readonly string[],
  exportCondition: PackageExportConditionMode = "import",
): Promise<string | null> {
  if (!ws) return null;
  const { name } = resolvePackageSubpath(spec);
  const pkg = ws.packages.get(name);
  if (!pkg) return null;
  for (const candidate of listWorkspacePackageResolutionCandidates(spec, ws, resolutionExtensions, exportCondition)) {
    if (await fileExists(candidate)) {
      return path.resolve(candidate);
    }
  }
  return null;
}

export function clearFileExistsCache(): void {
  fileExistsCache.clear();
  directoryExistsCache.clear();
  resetCurrentProbeCache();
}

export function clearWorkspaceCaches(): void {
  clearFileExistsCache();
  workspaceCache.clear();
}
