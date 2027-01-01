import fsp from "node:fs/promises";
import path from "node:path";
import { fileIdentityKey, isFilePathWithinRoot, normalizePath, stripBom } from "../paths.js";
import { fileExists } from "../workspace.js";
import { findFirstExistingResolutionCandidate } from "./find-first-existing.js";
import { findNearestFile } from "./files.js";
import { listProjectLanguageFiles, ProjectScanCache } from "./project-symbols.js";
import {
  fileHasImportableLanguageExtension,
  getImportableLanguageExtensions,
  getImportableLanguageGlobs,
} from "../resolution-candidates.js";

export type PhpComposerConfig = {
  psr4: Map<string, string[]>;
  psr0: Map<string, string[]>;
  classmap: string[];
  excludeFromClassmap: string[];
  classmapExcludePrefixes: string[];
  files: string[];
};

/** A composer.json file and its autoload configuration. */
export type PhpComposerManifest = { path: string; config: PhpComposerConfig };

const phpComposerConfigCache = new Map<string, Promise<PhpComposerConfig | null>>();
const phpComposerAutoloadFileCache = new ProjectScanCache<Promise<Set<string>>>();
const phpComposerAncestorCache = new ProjectScanCache<Promise<readonly PhpComposerManifest[]>>();

type PhpComposerAutoloadRoot = {
  path: string;
  applyClassmapExcludes: boolean;
  namespacePrefixes: string[];
};

function readComposerNamespaceDirs(value: unknown, composerDir: string): Map<string, string[]> {
  const result = new Map<string, string[]>();
  if (!value || typeof value !== "object") {
    return result;
  }
  for (const [prefix, rawTarget] of Object.entries(value as Record<string, unknown>)) {
    const targets = Array.isArray(rawTarget) ? rawTarget : [rawTarget];
    const dirs = targets
      .filter((target): target is string => typeof target === "string")
      .map((target) => resolveComposerPath(target, composerDir));
    if (dirs.length) {
      result.set(prefix, dirs);
    }
  }
  return result;
}

function mergeComposerNamespaceDirMaps(...maps: Map<string, string[]>[]): Map<string, string[]> {
  const merged = new Map<string, string[]>();
  for (const map of maps) {
    for (const [prefix, dirs] of map) {
      const currentDirs = merged.get(prefix) ?? [];
      const dedupedDirs = Array.from(new Set([...currentDirs, ...dirs]));
      merged.set(prefix, dedupedDirs);
    }
  }
  return merged;
}

function resolveComposerPath(entry: string, composerDir: string): string {
  if (entry.startsWith("/") || entry.startsWith("\\")) {
    return path.resolve(composerDir, `.${entry}`);
  }
  if (/^[A-Za-z]:[\\/]/.test(entry) || path.isAbsolute(entry)) {
    return path.resolve(entry);
  }
  return path.resolve(composerDir, entry);
}

function readComposerStringList(value: unknown, composerDir: string): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter((entry): entry is string => typeof entry === "string")
    .map((entry) => resolveComposerPath(entry, composerDir));
}

function normalizeComposerClassmapExcludePrefix(entry: string): string {
  return normalizePath(path.resolve(entry)).replace(/\/+$/, "");
}

export async function loadPhpComposerConfig(composerPath: string): Promise<PhpComposerConfig | null> {
  const cached = phpComposerConfigCache.get(composerPath);
  if (cached) return await cached;

  const pending = (async () => {
    try {
      const raw = await fsp.readFile(composerPath, "utf8");
      const parsed = JSON.parse(stripBom(raw)) as Record<string, unknown>;
      const composerDir = path.dirname(composerPath);
      const autoload =
        parsed.autoload && typeof parsed.autoload === "object" ? (parsed.autoload as Record<string, unknown>) : {};
      const autoloadDev =
        parsed["autoload-dev"] && typeof parsed["autoload-dev"] === "object"
          ? (parsed["autoload-dev"] as Record<string, unknown>)
          : {};

      const psr4 = mergeComposerNamespaceDirMaps(
        readComposerNamespaceDirs(autoload["psr-4"], composerDir),
        readComposerNamespaceDirs(autoloadDev["psr-4"], composerDir),
      );
      const psr0 = mergeComposerNamespaceDirMaps(
        readComposerNamespaceDirs(autoload["psr-0"], composerDir),
        readComposerNamespaceDirs(autoloadDev["psr-0"], composerDir),
      );
      const classmap = [
        ...readComposerStringList(autoload["classmap"], composerDir),
        ...readComposerStringList(autoloadDev["classmap"], composerDir),
      ];
      const excludeFromClassmap = [
        ...readComposerStringList(autoload["exclude-from-classmap"], composerDir),
        ...readComposerStringList(autoloadDev["exclude-from-classmap"], composerDir),
      ];
      const classmapExcludePrefixes = excludeFromClassmap.map(normalizeComposerClassmapExcludePrefix);
      const files = [
        ...readComposerStringList(autoload["files"], composerDir),
        ...readComposerStringList(autoloadDev["files"], composerDir),
      ];

      return { psr4, psr0, classmap, excludeFromClassmap, classmapExcludePrefixes, files };
    } catch {
      return null;
    }
  })();

  phpComposerConfigCache.set(composerPath, pending);
  return await pending;
}

function sortPhpComposerMappings(mappings: Map<string, string[]>): Array<[string, string[]]> {
  return Array.from(mappings.entries()).sort((left, right) => right[0].length - left[0].length);
}

/** Whether a PSR-4 or PSR-0 prefix of `composerConfig` starts the class name `spec`, as either lookup requires. */
export function phpComposerPrefixApplies(composerConfig: PhpComposerConfig, spec: string): boolean {
  for (const prefix of composerConfig.psr4.keys()) {
    if (spec.startsWith(prefix)) return true;
  }
  for (const prefix of composerConfig.psr0.keys()) {
    if (spec.startsWith(prefix)) return true;
  }
  return false;
}

export async function resolvePhpPsr4MappedPath(spec: string, mappings: Map<string, string[]>): Promise<string | null> {
  const normalizedSpec = spec.replace(/^\\+/, "");
  const mappingEntries = sortPhpComposerMappings(mappings);

  for (const [prefix, dirs] of mappingEntries) {
    if (!normalizedSpec.startsWith(prefix)) continue;
    const suffix = normalizedSpec.slice(prefix.length).replace(/\\/g, "/");
    for (const dir of dirs) {
      const basePath = suffix ? path.join(dir, suffix) : dir;
      const resolved = await findFirstExistingResolutionCandidate(basePath, getImportableLanguageExtensions("php"));
      if (resolved) return resolved;
    }
  }

  return null;
}

function phpPsr0RelativePath(spec: string): string {
  const namespaceParts = spec.split("\\");
  const classPart = namespaceParts.pop() ?? "";
  const namespacePath = namespaceParts.filter(Boolean).join("/");
  const classPath = classPart.replace(/_/g, "/");
  return [namespacePath, classPath].filter(Boolean).join("/");
}

export async function resolvePhpPsr0MappedPath(spec: string, mappings: Map<string, string[]>): Promise<string | null> {
  const normalizedSpec = spec.replace(/^\\+/, "");
  const mappingEntries = sortPhpComposerMappings(mappings);

  for (const [prefix, dirs] of mappingEntries) {
    if (!normalizedSpec.startsWith(prefix)) continue;
    const relativePath = phpPsr0RelativePath(normalizedSpec.slice(prefix.length));
    for (const dir of dirs) {
      const basePath = relativePath ? path.join(dir, relativePath) : dir;
      const resolved = await findFirstExistingResolutionCandidate(basePath, getImportableLanguageExtensions("php"));
      if (resolved) return resolved;
    }
  }

  return null;
}

export async function findPhpComposerPath(projectRoot: string, fromFile: string): Promise<string | null> {
  return (
    (await findNearestFile(path.dirname(fromFile), projectRoot, "composer.json")) ??
    ((await fileExists(path.join(projectRoot, "composer.json"))) ? path.join(projectRoot, "composer.json") : null)
  );
}

export async function getPhpComposerImplicitFiles(projectRoot: string, fromFile: string): Promise<string[]> {
  const composerPath = await findPhpComposerPath(projectRoot, fromFile);
  if (!composerPath) {
    return [];
  }

  const composerConfig = await loadPhpComposerConfig(composerPath);
  if (!composerConfig) {
    return [];
  }

  const deduped = new Set<string>();
  for (const filePath of composerConfig.files) {
    if (!(await fileExists(filePath))) continue;
    deduped.add(path.resolve(filePath));
  }
  return Array.from(deduped);
}

/** The composer.json files from `file`'s directory up to `projectRoot`, nearest first. */
async function composerPathsAbove(projectRoot: string, file: string): Promise<string[]> {
  const rootKey = fileIdentityKey(path.resolve(projectRoot));
  const composerPaths: string[] = [];
  let directory = path.dirname(path.resolve(file));
  for (;;) {
    const composerPath = await findNearestFile(directory, projectRoot, "composer.json");
    if (!composerPath) return composerPaths;
    composerPaths.push(composerPath);
    const composerDirectory = path.dirname(composerPath);
    if (fileIdentityKey(composerDirectory) === rootKey) return composerPaths;
    directory = path.dirname(composerDirectory);
  }
}

/** The new path of a class Composer loads by its written name, not through a classmap or files entry. */
export async function renamedPhpAutoloadFile(
  projectRoot: string,
  file: string,
  qualified: string,
  newQualified: string,
): Promise<string | undefined> {
  for (const manifest of await composerPathsAbove(projectRoot, file)) {
    const config = await loadPhpComposerConfig(manifest);
    if (!config) continue;
    for (const [mappings, psr4] of [
      [config.psr4, true],
      [config.psr0, false],
    ] as const) {
      for (const [prefix, dirs] of mappings) {
        if (!qualified.startsWith(prefix) || (psr4 && prefix && !prefix.endsWith("\\"))) continue;
        // PSR-4 removes the namespace prefix; Composer's PSR-0 paths keep it.
        const tail = psr4 ? qualified.slice(prefix.length).replaceAll("\\", "/") : phpPsr0RelativePath(qualified);
        for (const dir of dirs) {
          if (normalizePath(path.relative(dir, file)) !== `${tail}.php`) continue;
          const newTail = psr4
            ? newQualified.slice(prefix.length).replaceAll("\\", "/")
            : phpPsr0RelativePath(newQualified);
          return path.join(dir, `${newTail}.php`);
        }
      }
    }
  }
}

/**
 * The readable composer.json files above the directory of `composerPath`, the manifest that governs some file, up to
 * `projectRoot`, nearest first, with their configurations. In a monorepo they map the packages that a package's own
 * composer.json leaves out. A build reads them once per governing manifest, however many names it resolves below it.
 */
export function phpComposerAncestors(
  projectRoot: string,
  composerPath: string,
): Promise<readonly PhpComposerManifest[]> {
  const key = `${projectRoot}\0${composerPath}`;
  let ancestors = phpComposerAncestorCache.get(key);
  if (!ancestors) {
    ancestors = loadPhpComposerAncestors(projectRoot, composerPath);
    phpComposerAncestorCache.set(key, ancestors);
  }
  return ancestors;
}

async function loadPhpComposerAncestors(projectRoot: string, composerPath: string): Promise<PhpComposerManifest[]> {
  const directory = path.dirname(path.resolve(composerPath));
  const atRoot = fileIdentityKey(directory) === fileIdentityKey(path.resolve(projectRoot));
  if (atRoot || !isFilePathWithinRoot(projectRoot, directory)) return [];
  const manifests: PhpComposerManifest[] = [];
  for (const ancestorPath of await composerPathsAbove(projectRoot, directory)) {
    const config = await loadPhpComposerConfig(ancestorPath);
    if (config) manifests.push({ path: ancestorPath, config });
  }
  return manifests;
}

/**
 * The `importers` whose composer.json lists one of `addedFiles` under `autoload.files` or `autoload-dev.files`: once
 * that file exists, `getPhpComposerImplicitFiles` imports it into each of them. Only the composer.json files above an
 * added file are read, and no importer is looked up unless one of them lists it.
 */
export async function composerAutoloadFileImporters(
  projectRoot: string,
  addedFiles: readonly string[],
  importers: Iterable<string>,
): Promise<string[]> {
  const listing = new Set<string>();
  for (const file of addedFiles) {
    const fileKey = fileIdentityKey(path.resolve(file));
    for (const composerPath of await composerPathsAbove(projectRoot, file)) {
      const config = await loadPhpComposerConfig(composerPath);
      if (config?.files.some((entry) => fileIdentityKey(path.resolve(entry)) === fileKey)) {
        listing.add(fileIdentityKey(composerPath));
      }
    }
  }
  if (!listing.size) return [];
  const governed: string[] = [];
  for (const importer of importers) {
    const composerPath = await findPhpComposerPath(projectRoot, importer);
    if (composerPath && listing.has(fileIdentityKey(composerPath))) governed.push(importer);
  }
  return governed;
}

export async function getPhpComposerAutoloadFiles(
  composerPath: string,
  composerConfig: PhpComposerConfig,
): Promise<Set<string>> {
  const cached = phpComposerAutoloadFileCache.get(composerPath);
  if (cached) {
    return await cached;
  }

  const pending = (async () => {
    const candidates = new Set<string>();
    const roots: PhpComposerAutoloadRoot[] = [];
    const addRoot = (rootPath: string, applyClassmapExcludes: boolean, namespacePrefix?: string): void => {
      const resolvedRoot = path.resolve(rootPath);
      const existingRoot = roots.find(
        (root) => root.path === resolvedRoot && root.applyClassmapExcludes === applyClassmapExcludes,
      );
      const normalizedPrefix = normalizePhpNamespacePrefix(namespacePrefix);
      if (existingRoot) {
        if (normalizedPrefix === undefined) {
          existingRoot.namespacePrefixes = [""];
        } else if (
          !existingRoot.namespacePrefixes.includes("") &&
          !existingRoot.namespacePrefixes.includes(normalizedPrefix)
        ) {
          existingRoot.namespacePrefixes.push(normalizedPrefix);
        }
        return;
      }
      roots.push({
        path: resolvedRoot,
        applyClassmapExcludes,
        namespacePrefixes: normalizedPrefix === undefined ? [""] : [normalizedPrefix],
      });
    };

    for (const root of composerConfig.classmap) {
      addRoot(root, true);
    }
    for (const root of composerConfig.files) {
      addRoot(root, false);
    }
    for (const [prefix, dirs] of composerConfig.psr4) {
      for (const root of dirs) {
        addRoot(root, false, prefix);
      }
    }
    for (const [prefix, dirs] of composerConfig.psr0) {
      for (const root of dirs) {
        addRoot(root, false, prefix);
      }
    }

    for (const root of roots) {
      try {
        const stat = await fsp.stat(root.path);
        if (stat.isDirectory()) {
          const files = await listProjectLanguageFiles(root.path, getImportableLanguageGlobs("php"));
          for (const filePath of files) {
            if (!(await phpFileMatchesNamespacePrefixes(filePath, root.namespacePrefixes))) {
              continue;
            }
            if (root.applyClassmapExcludes && isPhpComposerClassmapExcluded(filePath, composerConfig)) {
              continue;
            }
            candidates.add(path.resolve(filePath));
          }
          continue;
        }
        if (stat.isFile() && fileHasImportableLanguageExtension(root.path, "php")) {
          if (!(await phpFileMatchesNamespacePrefixes(root.path, root.namespacePrefixes))) continue;
          if (root.applyClassmapExcludes && isPhpComposerClassmapExcluded(root.path, composerConfig)) continue;
          candidates.add(path.resolve(root.path));
        }
      } catch {
        // Ignore missing Composer autoload roots.
      }
    }

    return candidates;
  })();

  phpComposerAutoloadFileCache.set(composerPath, pending);
  return await pending;
}

function normalizePhpNamespacePrefix(prefix: string | undefined): string | undefined {
  if (prefix === undefined) return undefined;
  return prefix.replace(/^\\+|\\+$/g, "");
}

async function phpFileMatchesNamespacePrefixes(
  filePath: string,
  namespacePrefixes: readonly string[],
): Promise<boolean> {
  if (!namespacePrefixes.length || namespacePrefixes.includes("")) {
    return true;
  }
  let source: string;
  try {
    source = stripBom(await fsp.readFile(filePath, "utf8"));
  } catch {
    return false;
  }
  const namespaceMatch = source.match(/\bnamespace\s+([^;{]+)/);
  const namespaceName = namespaceMatch?.[1]?.trim().replace(/^\\+|\\+$/g, "");
  if (namespaceName === undefined) {
    return false;
  }
  return namespacePrefixes.some((prefix) => namespaceName === prefix || namespaceName.startsWith(`${prefix}\\`));
}

export function isPhpComposerClassmapExcluded(filePath: string, composerConfig: PhpComposerConfig): boolean {
  const normalizedFile = normalizePath(path.resolve(filePath));
  return composerConfig.classmapExcludePrefixes.some((prefix) => {
    return normalizedFile === prefix || normalizedFile.startsWith(`${prefix}/`);
  });
}

export function clearPhpComposerResolutionCaches(): void {
  phpComposerConfigCache.clear();
  phpComposerAutoloadFileCache.clear();
  phpComposerAncestorCache.clear();
}
