/** The directories from which the imports of a Python project start, as its manifest says. */
import path from "node:path";
import { parse as parseToml } from "smol-toml";
import { isPlainRecord } from "../guards.js";
import { stripBom } from "../paths.js";
import { PYTHON_LEGACY_SETUP, PYTHON_MANIFEST } from "./python-source-layout.js";

/** The value behind some keys, or undefined where one of them leads nowhere. */
function valueAt(config: unknown, ...keys: string[]): unknown {
  return keys.reduce((value: unknown, key) => (isPlainRecord(value) ? value[key] : undefined), config);
}

/** The texts of a list, or the one that stands in place of a list. */
function textsOf(value: unknown): string[] {
  return [value].flat().filter((each) => typeof each === "string");
}

/** Without a word about it, a project has its packages beside the manifest or in `src`. */
const USUAL_ROOTS = [".", "src"];

/** Where the common build backends and pytest find the packages of a project. */
export function pythonSourceRoots(source: string): string[] {
  let tool: unknown;
  try {
    tool = valueAt(parseToml(stripBom(source)), "tool");
  } catch {
    return USUAL_ROOTS;
  }
  const from = [valueAt(tool, "poetry", "packages")].flat().flatMap((each) => textsOf(valueAt(each, "from")));
  const wheel = valueAt(tool, "hatch", "build", "targets", "wheel", "packages");
  const built = [wheel, valueAt(tool, "hatch", "build", "packages"), valueAt(tool, "pdm", "build", "includes")];
  return [
    ...USUAL_ROOTS,
    ...textsOf(valueAt(tool, "setuptools", "package-dir", "")),
    ...textsOf(valueAt(tool, "setuptools", "packages", "find", "where")),
    ...textsOf(valueAt(tool, "pdm", "build", "package-dir")),
    ...textsOf(valueAt(tool, "pytest", "ini_options", "pythonpath")),
    ...from,
    ...built.flatMap(textsOf).map((each) => path.posix.dirname(each)),
  ];
}

/** Reads the manifests of the projects in some directories. Each says in one line per directory where its imports start. */
export async function readPythonManifests<Read extends { path: string; text?: string }>(
  directories: ReadonlySet<string>,
  read: (files: string[]) => Promise<Read[]>,
): Promise<{ path: string; text: string }[]> {
  const names = [PYTHON_MANIFEST, ...PYTHON_LEGACY_SETUP];
  const found = await read(Array.from(directories).flatMap((each) => names.map((name) => `${each}/${name}`)));
  const roots = new Map<string, Set<string>>();
  for (const { path: file, text } of found) {
    const directory = path.posix.dirname(file);
    const isManifest = path.posix.basename(file) === PYTHON_MANIFEST;
    const own = isManifest && text !== undefined ? pythonSourceRoots(text) : USUAL_ROOTS;
    roots.set(directory, new Set([...(roots.get(directory) ?? []), ...own.map((each) => path.posix.normalize(each))]));
  }
  return Array.from(roots, ([directory, own]) => ({
    path: `${directory}/${PYTHON_MANIFEST}`,
    text: [...own].join("\n"),
  }));
}
