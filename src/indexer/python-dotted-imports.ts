import { normalizePath } from "../util/paths.js";
import type { ImportBinding } from "./import-types.js";

const INITIALIZER_NAMES = ["__init__.py", "__init__.pyi"] as const;
const MODULE_SUFFIXES = [...INITIALIZER_NAMES.map((name) => `/${name}`), ".py", ".pyi"];

/** The module path of a Python file without its extension or `__init__` initializer. */
function moduleStem(file: string): string {
  const suffix = MODULE_SUFFIXES.find((candidate) => file.endsWith(candidate));
  return suffix ? file.slice(0, -suffix.length) : file;
}

/**
 * Every file that can be a package of an unaliased Python `import a.b.c`, whether or not it is indexed. The import loads
 * the leaf `a.b.c`, which its binding resolves to, and the `__init__` of `a` and of `a.b`. The packages stand beside the
 * leaf on disk, so a leaf whose path does not end with the dotted name (a symlinked directory, say) names none.
 */
export function pythonDottedImportPackageCandidates(imp: ImportBinding): readonly string[] {
  if (imp.kind !== "namespace" || imp.mechanism !== "python" || imp.explicitAlias) return [];
  const segments = imp.from.split(".");
  if (segments.length < 2 || imp.localNS !== segments[0] || typeof imp.resolved !== "string") return [];
  const dottedPath = `/${segments.join("/")}`;
  const stem = moduleStem(normalizePath(imp.resolved));
  if (!stem.endsWith(dottedPath)) return [];
  const root = stem.slice(0, -dottedPath.length);
  return segments.slice(1).flatMap((_, at) => {
    const directory = `${root}/${segments.slice(0, at + 1).join("/")}`;
    return INITIALIZER_NAMES.map((name) => `${directory}/${name}`);
  });
}
