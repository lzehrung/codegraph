import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { unquote } from "../ast.js";
import { directoryListingPath, normalizePath, stripBom } from "../paths.js";
import { fileExists } from "../workspace.js";
import { findNearestFile } from "./files.js";
import { compareStrings } from "../strings.js";

/** The module manifest the resolver reads from an importer's nearest module root. */
export const GO_MODULE_MANIFEST = "go.mod";
/** The workspace manifest whose `use` directories name the modules an importer below it can import. */
export const GO_WORKSPACE_MANIFEST = "go.work";

type GoModuleInfo = {
  modulePath: string;
  moduleRoot: string;
  replacements: Map<string, string>;
};

function stripInlineComment(line: string): string {
  const idx = line.indexOf("//");
  return idx === -1 ? line.trim() : line.slice(0, idx).trim();
}

async function parseGoMod(moduleRoot: string): Promise<GoModuleInfo | null> {
  const modPath = path.join(moduleRoot, GO_MODULE_MANIFEST);
  if (!(await fileExists(modPath))) return null;
  const raw = stripBom(await fsp.readFile(modPath, "utf8"));
  const lines = raw.split(/\r?\n/);
  let modulePath: string | null = null;
  const replacements = new Map<string, string>();
  for (const rawLine of lines) {
    const line = stripInlineComment(rawLine);
    if (!line) continue;
    if (!modulePath) {
      const moduleMatch = line.match(/^module\s+(.+)$/);
      if (moduleMatch) {
        modulePath = unquote(moduleMatch[1]?.trim() ?? "");
        continue;
      }
    }
    const replaceMatch = line.match(/^replace\s+(\S+)(?:\s+v[^\s]+)?\s+=>\s+(\S+)/);
    if (replaceMatch) {
      const from = unquote(replaceMatch[1] ?? "");
      const toRaw = unquote(replaceMatch[2] ?? "");
      if (!from || !toRaw) continue;
      if (path.isAbsolute(toRaw) || toRaw.startsWith(".")) {
        const toPath = path.resolve(moduleRoot, toRaw);
        replacements.set(from, toPath);
      }
    }
  }
  if (!modulePath) return null;
  return {
    modulePath,
    moduleRoot,
    replacements,
  };
}

/** Resolve the `use` directories in order, relative to the workspace manifest that names them. */
export function parseGoWorkModuleRoots(goWorkPath: string, source: string): string[] {
  const workDir = path.dirname(goWorkPath);
  const modules: string[] = [];
  let inUseBlock = false;
  for (const rawLine of stripBom(source).split(/\r?\n/)) {
    const line = stripInlineComment(rawLine);
    if (!line) continue;
    if (line.startsWith("use (")) {
      inUseBlock = true;
      continue;
    }
    if (inUseBlock && line.startsWith(")")) {
      inUseBlock = false;
      continue;
    }
    const use = inUseBlock ? line : line.match(/^use\s+(.+)$/)?.[1];
    if (!use) continue;
    const directory = unquote(use);
    if (directory) modules.push(path.resolve(workDir, directory));
  }
  return modules;
}

export async function findGoPackageEntry(dirPath: string): Promise<string | null> {
  try {
    const stat = await fsp.stat(dirPath);
    if (!stat.isDirectory()) return null;
  } catch {
    return null;
  }
  let entries: fs.Dirent[] = [];
  try {
    entries = await fsp.readdir(directoryListingPath(dirPath), { withFileTypes: true });
  } catch {
    return null;
  }
  const goFiles = entries
    .filter((entry) => entry.isFile() && entry.name.endsWith(".go") && !entry.name.endsWith("_test.go"))
    .map((entry) => entry.name)
    .sort((a, b) => compareStrings(a, b));
  if (!goFiles.length) return null;
  return path.join(dirPath, goFiles[0] ?? "");
}

function isGoStdLib(spec: string): boolean {
  const base = spec.split("/")[0] ?? "";
  return !!base.length && !base.includes(".");
}

async function resolveGoModuleImport(moduleInfo: GoModuleInfo, spec: string): Promise<string | null> {
  const { modulePath, moduleRoot, replacements } = moduleInfo;
  if (spec === modulePath || spec.startsWith(`${modulePath}/`)) {
    const subPath = spec === modulePath ? "" : spec.slice(modulePath.length + 1);
    const targetDir = path.join(moduleRoot, subPath);
    const entry = await findGoPackageEntry(targetDir);
    if (entry) return entry;
  }
  for (const [from, toPath] of replacements.entries()) {
    if (spec === from || spec.startsWith(`${from}/`)) {
      const subPath = spec === from ? "" : spec.slice(from.length + 1);
      const targetDir = path.join(toPath, subPath);
      const entry = await findGoPackageEntry(targetDir);
      if (entry) return entry;
    }
  }
  const vendorDir = path.join(moduleRoot, "vendor", spec);
  const vendored = await findGoPackageEntry(vendorDir);
  if (vendored) return vendored;
  return null;
}

/** Reads the manifests that imports from some directories follow: their own, and those that a workspace names. */
export async function readGoManifests<Read extends { path: string; text?: string }>(
  directories: ReadonlySet<string>,
  read: (files: string[]) => Promise<Read[]>,
): Promise<Read[]> {
  const workspaces = await read(Array.from(directories, (directory) => `${directory}/${GO_WORKSPACE_MANIFEST}`));
  const used = workspaces.flatMap((workspace) => parseGoWorkModuleRoots(workspace.path, workspace.text ?? ""));
  const modules = new Set([...directories, ...used.map(normalizePath)]);
  return [...workspaces, ...(await read(Array.from(modules, (directory) => `${directory}/${GO_MODULE_MANIFEST}`)))];
}

export async function resolveGoImportPath(projectRoot: string, fromFile: string, spec: string): Promise<string | null> {
  const startDir = path.dirname(fromFile);
  // A relative import names a directory beside the importer; no module, replace, or vendor rule applies to it.
  // Without that directory, the shared path resolver still matches a file, which legacy relative layouts rely on.
  if (spec.startsWith(".")) return findGoPackageEntry(path.resolve(startDir, spec));
  const goWorkPath = await findNearestFile(startDir, projectRoot, GO_WORKSPACE_MANIFEST);
  const moduleInfos: GoModuleInfo[] = [];

  if (goWorkPath) {
    const source = await fsp.readFile(goWorkPath, "utf8");
    for (const moduleRoot of parseGoWorkModuleRoots(goWorkPath, source)) {
      const modInfo = await parseGoMod(moduleRoot);
      if (modInfo) moduleInfos.push(modInfo);
    }
  }

  if (!moduleInfos.length) {
    const goModPath = await findNearestFile(startDir, projectRoot, GO_MODULE_MANIFEST);
    if (goModPath) {
      const moduleRoot = path.dirname(goModPath);
      const modInfo = await parseGoMod(moduleRoot);
      if (modInfo) moduleInfos.push(modInfo);
    }
  }

  for (const moduleInfo of moduleInfos) {
    const resolved = await resolveGoModuleImport(moduleInfo, spec);
    if (resolved) return resolved;
  }

  if (isGoStdLib(spec)) {
    const goRoot = process.env.GOROOT;
    if (goRoot) {
      const stdlibDir = path.join(goRoot, "src", spec);
      const entry = await findGoPackageEntry(stdlibDir);
      if (entry) return entry;
    }
  }

  // An import path names a package directory, never a file. Without a go.mod (GOPATH layout) it can name a directory
  // below the project root; with one, only module, replace, and vendor paths are first-party.
  if (moduleInfos.length) return null;
  return findGoPackageEntry(path.join(projectRoot, spec));
}
