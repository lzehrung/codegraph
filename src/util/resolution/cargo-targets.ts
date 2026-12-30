import type { Dirent, Stats } from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { parse as parseToml } from "smol-toml";
import {
  directoryListingPath,
  fileIdentityKey,
  isPhysicalPathWithinRoot,
  readUtf8WithoutBom,
  stripBom,
} from "../paths.js";

type TomlTable = Record<string, unknown>;

const DEFAULT_LIBRARY_PATH = path.join("src", "lib.rs");

/** A project-relative Cargo manifest observed by the build's resolver fingerprint. */
export type CargoManifestRead = {
  path: string;
  /** Complete bytes when a fingerprint sample covered the whole file. */
  source?: Buffer;
};

const AUTO_DISCOVERY_GROUPS = [
  { flag: "autobins", directory: path.join("src", "bin") },
  { flag: "autotests", directory: "tests" },
  { flag: "autoexamples", directory: "examples" },
  { flag: "autobenches", directory: "benches" },
] as const;

function isTomlTable(value: unknown): value is TomlTable {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function tomlTables(value: unknown): TomlTable[] {
  if (Array.isArray(value)) return value.filter(isTomlTable);
  return isTomlTable(value) ? [value] : [];
}

function tomlString(table: TomlTable, key: string): string | undefined {
  const value = table[key];
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function packageAutoFlag(parsed: TomlTable, key: string): boolean {
  const pkg = isTomlTable(parsed.package) ? parsed.package : undefined;
  const fromPackage = pkg?.[key];
  if (typeof fromPackage === "boolean") return fromPackage;
  const fromRoot = parsed[key];
  if (typeof fromRoot === "boolean") return fromRoot;
  return true;
}

function packageBuildScriptPath(parsed: TomlTable): string | null {
  const pkg = isTomlTable(parsed.package) ? parsed.package : undefined;
  const build = pkg?.build;
  if (typeof build === "boolean") {
    if (!build) return null;
    return "build.rs";
  }
  if (typeof build === "string" && build.length) return build;
  return "build.rs";
}

function packageName(parsed: TomlTable): string | undefined {
  const pkg = isTomlTable(parsed.package) ? parsed.package : undefined;
  return pkg ? tomlString(pkg, "name") : undefined;
}

function cargoIdentifier(name: string): string {
  return name.replace(/-/gu, "_");
}

function libraryIdentifier(parsed: TomlTable): string | undefined {
  const lib = isTomlTable(parsed.lib) ? parsed.lib : undefined;
  const name = (lib ? tomlString(lib, "name") : undefined) ?? packageName(parsed);
  return name && cargoIdentifier(name);
}

function libraryPath(parsed: TomlTable): string | undefined {
  if (!isTomlTable(parsed.package)) return undefined;
  const lib = isTomlTable(parsed.lib) ? parsed.lib : undefined;
  if (!lib && !packageAutoFlag(parsed, "autolib")) return undefined;
  return (lib ? tomlString(lib, "path") : undefined) ?? DEFAULT_LIBRARY_PATH;
}

function inferredNamedTargetDirectory(kind: "bin" | "example" | "test" | "bench"): string {
  if (kind === "bin") return path.join("src", "bin");
  if (kind === "example") return "examples";
  if (kind === "test") return "tests";
  return "benches";
}

function inferredNamedTargetPaths(
  kind: "bin" | "example" | "test" | "bench",
  name: string,
  pkgName: string | undefined,
): string[] {
  const directory = inferredNamedTargetDirectory(kind);
  const candidates = [path.join(directory, `${name}.rs`), path.join(directory, name, "main.rs")];
  if (kind === "bin" && pkgName && name === pkgName) {
    candidates.push(path.join("src", "main.rs"));
  }
  return candidates;
}

function explicitTargetPaths(parsed: TomlTable): string[] {
  const paths: string[] = [];
  const pkgName = packageName(parsed);
  for (const key of ["bin", "example", "test", "bench"] as const) {
    for (const target of tomlTables(parsed[key])) {
      const targetPath = tomlString(target, "path");
      if (targetPath) {
        paths.push(targetPath);
        continue;
      }
      const name = tomlString(target, "name");
      if (!name) continue;
      paths.push(...inferredNamedTargetPaths(key, name, pkgName));
    }
  }
  return paths;
}

function parseCargoSource(source: string): TomlTable | null {
  try {
    const parsed = parseToml(source);
    return isTomlTable(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * The Cargo.toml in `cargoRoot`, read only when the manifest file itself physically lies
 * inside `projectRoot`: a symlinked manifest from outside the project must not steer
 * crate targets or dependency resolution.
 */
async function parseCargoToml(cargoRoot: string, projectRoot: string): Promise<TomlTable | null> {
  const manifest = path.join(cargoRoot, "Cargo.toml");
  if (!(await isPhysicalPathWithinRoot(projectRoot, manifest))) return null;
  try {
    return parseCargoSource(await readUtf8WithoutBom(manifest));
  } catch {
    return null;
  }
}

type CargoPathStat = (target: string) => Promise<Stats | null>;

async function statCargoPath(target: string): Promise<Stats | null> {
  try {
    return await fsp.stat(target);
  } catch {
    return null;
  }
}

async function acceptCrateRoot(
  candidate: string,
  projectRoot: string,
  requireRustExtension = false,
  stat: CargoPathStat = statCargoPath,
): Promise<string | null> {
  const resolved = path.resolve(candidate);
  if (requireRustExtension && !resolved.endsWith(".rs")) return null;
  if (!(await stat(resolved))?.isFile()) return null;
  if (!(await isPhysicalPathWithinRoot(projectRoot, resolved))) return null;
  return resolved;
}
/** Verified Cargo library root, or undefined when the package has no library. */
export async function rustLibraryRootFile(
  cargoRoot: string,
  projectRoot: string,
  parsed?: TomlTable,
  stat?: CargoPathStat,
): Promise<string | undefined> {
  const manifest = parsed ?? (await parseCargoToml(cargoRoot, projectRoot));
  const relative = manifest && libraryPath(manifest);
  if (!relative) return undefined;
  const candidate = path.resolve(cargoRoot, relative);
  return (await acceptCrateRoot(candidate, projectRoot, false, stat)) ?? undefined;
}

async function addCrateRoot(
  roots: Set<string>,
  stat: CargoPathStat,
  candidate: string,
  projectRoot: string,
  requireRustExtension = false,
): Promise<void> {
  const resolved = path.resolve(candidate);
  if (roots.has(resolved)) return;
  const accepted = await acceptCrateRoot(resolved, projectRoot, requireRustExtension, stat);
  if (accepted) roots.add(accepted);
}

async function addAutodiscoveredDirectory(
  roots: Set<string>,
  stat: CargoPathStat,
  directory: string,
  projectRoot: string,
): Promise<void> {
  if (!(await stat(directory))?.isDirectory()) return;
  let entries: Dirent[] = [];
  try {
    entries = await fsp.readdir(directoryListingPath(directory), { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (entry.isDirectory()) {
      await addCrateRoot(roots, stat, path.join(directory, entry.name, "main.rs"), projectRoot, true);
      continue;
    }
    if (!entry.name.endsWith(".rs")) continue;
    const entryPath = path.join(directory, entry.name);
    await addCrateRoot(roots, stat, entryPath, projectRoot, true);
  }
}

export type RustCrateRoots = {
  /** Existing, resolved, project-confined crate root files. */
  roots: string[];
  /** The verified library target, if this package declares one. */
  libraryRoot?: string;
};

export async function rustCrateRootFiles(
  cargoRoot: string,
  projectRoot: string,
  stat: CargoPathStat,
): Promise<RustCrateRoots> {
  const root = path.resolve(cargoRoot);
  const roots = new Set<string>();
  const parsed = await parseCargoToml(root, projectRoot);

  if (parsed && !isTomlTable(parsed.package)) {
    return { roots: [] };
  }

  let libraryRoot: string | undefined;
  if (parsed) {
    for (const relativePath of explicitTargetPaths(parsed)) {
      await addCrateRoot(roots, stat, path.resolve(root, relativePath), projectRoot);
    }
    const buildScript = packageBuildScriptPath(parsed);
    if (buildScript) {
      await addCrateRoot(roots, stat, path.resolve(root, buildScript), projectRoot);
    }
    libraryRoot = await rustLibraryRootFile(root, projectRoot, parsed, stat);
    if (libraryRoot) roots.add(libraryRoot);
    if (packageAutoFlag(parsed, "autobins")) {
      await addCrateRoot(roots, stat, path.join(root, "src", "main.rs"), projectRoot);
    }
  } else {
    await addCrateRoot(roots, stat, path.join(root, "build.rs"), projectRoot);
    await addCrateRoot(roots, stat, path.join(root, DEFAULT_LIBRARY_PATH), projectRoot);
    await addCrateRoot(roots, stat, path.join(root, "src", "main.rs"), projectRoot);
  }

  for (const group of AUTO_DISCOVERY_GROUPS) {
    if (parsed && !packageAutoFlag(parsed, group.flag)) continue;
    await addAutodiscoveredDirectory(roots, stat, path.join(root, group.directory), projectRoot);
  }

  return { roots: [...roots], ...(libraryRoot ? { libraryRoot } : {}) };
}

function isBinaryTarget(parsed: TomlTable, cargoRoot: string, from: string): boolean {
  const pkgName = packageName(parsed);
  if (!from.endsWith(".rs")) return false;
  const fromKey = fileIdentityKey(from);
  for (const bin of tomlTables(parsed.bin)) {
    const explicitPath = tomlString(bin, "path");
    const binName = tomlString(bin, "name");
    let paths: string[] = [];
    if (explicitPath) paths = [explicitPath];
    else if (binName) paths = inferredNamedTargetPaths("bin", binName, pkgName);
    if (paths.some((candidate) => fileIdentityKey(path.resolve(cargoRoot, candidate)) === fromKey)) return true;
  }
  if (!packageAutoFlag(parsed, "autobins")) return false;
  if (fromKey === fileIdentityKey(path.join(cargoRoot, "src/main.rs"))) return true;
  const binRelative = path.relative(path.join(cargoRoot, "src/bin"), from);
  const parts = binRelative.split(path.sep);
  return (
    (parts.length === 1 && !!parts[0]?.endsWith(".rs")) || (parts.length === 2 && !!parts[0] && parts[1] === "main.rs")
  );
}

/** The library root reachable by its crate identifier from one of its package's binary targets. */
export async function rustOwnLibraryTarget(
  cargoRoot: string,
  projectRoot: string,
  fromFile: string,
  identifier: string,
): Promise<string | null> {
  const parsed = await parseCargoToml(cargoRoot, projectRoot);
  if (!parsed || !isTomlTable(parsed.package) || libraryIdentifier(parsed) !== identifier) return null;
  const from = path.resolve(fromFile);
  if (!isBinaryTarget(parsed, cargoRoot, from) || !(await acceptCrateRoot(from, projectRoot, true))) return null;

  return (await rustLibraryRootFile(cargoRoot, projectRoot, parsed)) ?? null;
}

/** Inline dependency tables naming `crateIdentifier`, across the dependency groups. */
function dependencyEntries(parsed: TomlTable, crateIdentifier: string): TomlTable[] {
  const matches: TomlTable[] = [];
  for (const key of ["dependencies", "dev-dependencies", "build-dependencies"] as const) {
    const table = isTomlTable(parsed[key]) ? parsed[key] : undefined;
    if (!table) continue;
    for (const [depName, entry] of Object.entries(table)) {
      if (cargoIdentifier(depName) !== crateIdentifier || !isTomlTable(entry)) continue;
      matches.push(entry);
    }
  }
  return matches;
}

type PathDependency = {
  depPath: string;
  /** `package = "..."` rename: the dependency's real package name, when it differs from the key. */
  packageName?: string;
};

function pathDependencyEntry(entry: TomlTable): PathDependency | undefined {
  const depPath = tomlString(entry, "path");
  if (!depPath) return undefined;
  const renamed = tomlString(entry, "package");
  return renamed ? { depPath, packageName: renamed } : { depPath };
}

function dependencyNamesPackage(parsed: TomlTable, dependency: PathDependency, identifier: string): boolean {
  const actual = packageName(parsed);
  return !!actual && cargoIdentifier(actual) === cargoIdentifier(dependency.packageName ?? identifier);
}

/**
 * A `path`-only Cargo dependency declared under `[dependencies]`, `[dev-dependencies]`, or
 * `[build-dependencies]` (inline-table `name = { path = "..." }` or dotted-section
 * `[dependencies.name]` form), matched by the Rust identifier the dependency's own manifest
 * key spells (hyphens folded to underscores, matching Cargo's own crate-identifier rule). A
 * version-only or registry dependency has no `path` field and is not returned;
 * workspace-inherited (`{ workspace = true }`) dependencies carry no `path` here and are
 * resolved through the workspace manifest instead.
 */
function pathDependencySpec(parsed: TomlTable, crateIdentifier: string): PathDependency | undefined {
  for (const entry of dependencyEntries(parsed, crateIdentifier)) {
    const dependency = pathDependencyEntry(entry);
    if (dependency) return dependency;
  }
  return undefined;
}

/** Whether the manifest's own dependency entry asks the workspace to supply the spec. */
function workspaceInheritanceRequested(parsed: TomlTable, crateIdentifier: string): boolean {
  for (const entry of dependencyEntries(parsed, crateIdentifier)) {
    const workspace = entry.workspace;
    if (typeof workspace === "boolean") return workspace;
  }
  return false;
}

function workspacePathDependency(workspace: TomlTable, identifier: string): PathDependency | undefined {
  const table = isTomlTable(workspace.dependencies) ? workspace.dependencies : undefined;
  for (const [name, entry] of Object.entries(table ?? {})) {
    if (cargoIdentifier(name) === identifier && isTomlTable(entry)) return pathDependencyEntry(entry);
  }
  return undefined;
}
const DEPENDENCY_TABLES = ["dependencies", "dev-dependencies", "build-dependencies"];

/**
 * The features of a package that a build turns on without being asked: `default`, and whatever that turns on in turn.
 * `dep:tls` and `tls/std` are features of a dependency, but `tls/std` also turns on the one that an optional dependency
 * is by itself. No feature is, once something names `dep:tls`.
 */
function defaultFeatures(source: TomlTable, optional: ReadonlySet<string>): Set<string> {
  const features = isTomlTable(source.features) ? source.features : {};
  const listed = Object.values(features).flat();
  const given = new Set("default" in features ? ["default"] : []);
  // The loop also goes over what it adds.
  for (const feature of given) {
    for (const each of [features[feature] ?? []].flat()) {
      const [owner = "", ofOwner] = String(each).split("/");
      const isImplicit = optional.has(owner) && (owner in features || !listed.includes(`dep:${owner}`));
      if (ofOwner === undefined ? !owner.startsWith("dep:") : isImplicit) given.add(owner);
    }
  }
  return given;
}

/** Project-local Cargo targets, from only the manifests observed by this build. A crate from outside has no path. */
export async function readCargoManifests(
  directories: ReadonlySet<string>,
  read: (files: string[]) => Promise<{ path: string; text?: string }[]>,
): Promise<{ path: string; text?: string }[]> {
  const entries = await read(Array.from(directories, (directory) => `${directory}/Cargo.toml`));
  const parsed = new Map(
    entries.map((entry) => [fileIdentityKey(path.dirname(entry.path)), entry.text && parseCargoSource(entry.text)]),
  );
  return entries.map((entry) => {
    const directory = path.dirname(entry.path);
    const source = parsed.get(fileIdentityKey(directory));
    if (!source) return { path: entry.path };
    const rows: string[] = [];
    const add = (name: string, file: string) => {
      if (!/[\r\n\t]/u.test(file + name)) rows.push(`${name}\t${file.replaceAll("\\", "/")}`);
    };
    const lib = libraryPath(source);
    const identifier = libraryIdentifier(source);
    if (lib && identifier) {
      add(identifier, lib);
      add("", lib);
    }
    const script = packageBuildScriptPath(source);
    for (const target of [...explicitTargetPaths(source), ...(script ? [script] : [])]) add("", target);
    if (isTomlTable(source.package)) {
      if (packageAutoFlag(source, "autobins")) add("", "src/main.rs");
      for (const group of AUTO_DISCOVERY_GROUPS) {
        if (packageAutoFlag(source, group.flag)) add("*", group.directory);
      }
    }
    const optional = new Set<string>();
    const systems = isTomlTable(source.target) ? Object.values(source.target).filter(isTomlTable) : [];
    for (const table of [source, ...systems].flatMap((of) => DEPENDENCY_TABLES.map((key) => of[key]))) {
      if (!isTomlTable(table)) continue;
      for (const [raw, spec] of Object.entries(table)) {
        const name = cargoIdentifier(raw);
        if (!isTomlTable(spec)) {
          add(name, "");
          continue;
        }
        if (spec.optional) optional.add(raw);
        let base = directory;
        let dependency = pathDependencyEntry(spec);
        if (spec.workspace) {
          for (;;) {
            const owner = parsed.get(fileIdentityKey(base));
            if (owner && isTomlTable(owner.workspace)) {
              dependency = workspacePathDependency(owner.workspace, name);
              break;
            }
            const parent = path.dirname(base);
            if (parent === base || !directories.has(parent.replaceAll("\\", "/"))) break;
            base = parent;
          }
        }
        if (!dependency) {
          add(name, "");
          continue;
        }
        const target = path.resolve(base, dependency.depPath);
        const dep = parsed.get(fileIdentityKey(target));
        if (!dep || !dependencyNamesPackage(dep, dependency, name)) continue;
        const root = libraryPath(dep);
        if (root) add(dependency.packageName ? name : (libraryIdentifier(dep) ?? name), path.resolve(target, root));
      }
    }
    // As a condition in the code writes it. A name with a space is no crate.
    for (const feature of defaultFeatures(source, optional)) add(`feature = ${JSON.stringify(feature)}`, "");
    return { path: entry.path, text: rows.join("\n") };
  });
}

/**
 * The `path` from the nearest ancestor workspace manifest's `[workspace.dependencies]` entry
 * for `crateIdentifier`, plus the manifest directory the path is relative to. The walk goes
 * from `cargoRoot` up to and including `projectRoot` and never reads a manifest outside it.
 * The nearest manifest declaring `[workspace]` governs inheritance, matching Cargo: an entry
 * missing there is not inherited from a more distant workspace.
 */
async function workspaceInheritedDependencyPath(
  cargoRoot: string,
  projectRoot: string,
  crateIdentifier: string,
): Promise<({ manifestDir: string } & PathDependency) | null> {
  const root = path.resolve(projectRoot);
  let current = path.resolve(cargoRoot);
  while (await isPhysicalPathWithinRoot(root, current)) {
    const parsed = await parseCargoToml(current, root);
    const workspace = parsed && isTomlTable(parsed.workspace) ? parsed.workspace : undefined;
    if (workspace) {
      const dependency = workspacePathDependency(workspace, crateIdentifier);
      return dependency ? { manifestDir: current, ...dependency } : null;
    }
    const parent = path.dirname(current);
    if (parent === current) return null;
    current = parent;
  }
  return null;
}

/**
 * Resolves a Cargo path dependency (including workspace inheritance) to its verified library
 * target, rather than assuming the dependency's conventional src/lib.rs file is its root.
 */
export async function rustPathDependencyLibraryRoot(
  cargoRoot: string,
  projectRoot: string,
  crateIdentifier: string,
): Promise<string | null> {
  const parsed = await parseCargoToml(cargoRoot, projectRoot);
  if (!parsed) return null;
  let manifestDir = cargoRoot;
  let dependency = pathDependencySpec(parsed, crateIdentifier);
  if (!dependency && workspaceInheritanceRequested(parsed, crateIdentifier)) {
    const inherited = await workspaceInheritedDependencyPath(cargoRoot, projectRoot, crateIdentifier);
    if (!inherited) return null;
    manifestDir = inherited.manifestDir;
    dependency = inherited;
  }
  if (!dependency) return null;
  const resolved = path.resolve(manifestDir, dependency.depPath);
  if (!(await isPhysicalPathWithinRoot(projectRoot, resolved))) return null;
  const dependencyManifest = await parseCargoToml(resolved, projectRoot);
  if (!dependencyManifest || !dependencyNamesPackage(dependencyManifest, dependency, crateIdentifier)) return null;
  return (await rustLibraryRootFile(resolved, projectRoot, dependencyManifest)) ?? null;
}

type AddedLibraryMatcher = (importer: string) => ((specifier: string, unresolved: boolean) => boolean) | undefined;

/** Recheck crate-relative imports and unresolved names of an added conventional library, not all Rust imports. */
export function rustAddedLibraryImportMatcher(
  projectRoot: string,
  addedFiles: readonly string[],
  reads: readonly CargoManifestRead[],
): Promise<AddedLibraryMatcher> | undefined {
  let libraries: Map<string, string> | undefined;
  for (const file of addedFiles) {
    const directory = path.dirname(path.dirname(file));
    const key = fileIdentityKey(file);
    if (key === fileIdentityKey(path.join(directory, DEFAULT_LIBRARY_PATH))) {
      (libraries ??= new Map()).set(fileIdentityKey(directory), key);
    }
  }
  if (libraries) return rustLibraryImportCandidates(path.resolve(projectRoot), libraries, reads);
}

async function rustLibraryImportCandidates(
  projectRoot: string,
  libraries: ReadonlyMap<string, string>,
  reads: readonly CargoManifestRead[],
): Promise<AddedLibraryMatcher> {
  const manifests = new Map<string, TomlTable | null>();
  for (const read of reads) {
    const directory = path.dirname(path.resolve(projectRoot, read.path));
    const parsed = read.source
      ? parseCargoSource(stripBom(read.source.toString("utf8")))
      : await parseCargoToml(directory, projectRoot);
    manifests.set(fileIdentityKey(directory), parsed);
  }
  const rootKey = fileIdentityKey(projectRoot);
  const knownAncestors = function* (directory: string): Generator<[string, TomlTable | null], void> {
    for (let current = directory; ; current = path.dirname(current)) {
      const key = fileIdentityKey(current);
      const parsed = manifests.get(key);
      if (parsed !== undefined) yield [current, parsed];
      if (key === rootKey || path.dirname(current) === current) return;
    }
  };
  const dependencyMatches = new Map<string, Map<string, boolean>>();
  return (importer) => {
    const nearest = knownAncestors(path.dirname(importer)).next().value;
    const [directory, manifest] = nearest ?? [projectRoot, null];
    const directoryKey = fileIdentityKey(directory);
    const localLibrary = libraries.get(directoryKey);
    if (!manifest && !localLibrary) return undefined;
    const ownName = manifest && localLibrary ? libraryIdentifier(manifest) : undefined;
    return (specifier, unresolved) => {
      const start = specifier.startsWith("::") ? 2 : 0;
      const end = specifier.indexOf("::", start);
      const head = specifier.slice(start, end < 0 ? specifier.length : end).trim();
      if (head === "crate" || head === "super") return !!localLibrary;
      if (!head || !unresolved || !manifest) return false;
      if (head === ownName) {
        const relative = libraryPath(manifest);
        const addedOwnLibrary = relative && fileIdentityKey(path.resolve(directory, relative)) === localLibrary;
        if (addedOwnLibrary && isBinaryTarget(manifest, directory, path.resolve(importer))) return true;
      }
      let matches = dependencyMatches.get(directoryKey);
      if (!matches) dependencyMatches.set(directoryKey, (matches = new Map()));
      const known = matches.get(head);
      if (known !== undefined) return known;
      let dependencyDir = directory;
      let dependency = pathDependencySpec(manifest, head);
      if (!dependency && workspaceInheritanceRequested(manifest, head)) {
        for (const [ancestor, parsed] of knownAncestors(directory)) {
          if (!parsed || !isTomlTable(parsed.workspace)) continue;
          dependencyDir = ancestor;
          dependency = workspacePathDependency(parsed.workspace, head);
          break;
        }
      }
      const matchesLibrary = dependency !== undefined && dependencyHasAddedLibrary(dependencyDir, dependency, head);
      matches.set(head, matchesLibrary);
      return matchesLibrary;
    };
  };

  function dependencyHasAddedLibrary(from: string, dependency: PathDependency, identifier: string): boolean {
    const directory = path.resolve(from, dependency.depPath);
    const key = fileIdentityKey(directory);
    const added = libraries.get(key);
    if (!added) return false;
    const manifest = manifests.get(key);
    // A crate with no previous Rust sources may not have been in the fingerprint. Its importer
    // has a path to the added library; let ordinary resolution verify the new manifest and target.
    if (manifest === undefined) return true;
    if (!manifest || !dependencyNamesPackage(manifest, dependency, identifier)) return false;
    const relative = libraryPath(manifest);
    return !!relative && fileIdentityKey(path.resolve(directory, relative)) === added;
  }
}
