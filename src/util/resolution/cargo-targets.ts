import path from "node:path";
import { parse as parseToml } from "smol-toml";
import { fileIdentityKey } from "../paths.js";

type TomlTable = Record<string, unknown>;

const DEFAULT_LIBRARY_PATH = path.join("src", "lib.rs");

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
