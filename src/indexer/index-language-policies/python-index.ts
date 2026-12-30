import path from "node:path";
import { normalizePythonIdentifier } from "../../util/python-targets.js";
import type { ImportBinding, ModuleIndex } from "../types.js";

const PACKAGE_INIT = /^__init__\.pyi?$/iu;

export function pythonStarAllowsName(module: ModuleIndex, name: string): boolean {
  const names = module.pythonStarNames;
  const canonical = normalizePythonIdentifier(name);
  if (names === "dynamic" || module.parserDegraded || module.parseErrorRanges?.length) return true;
  return names ? names.includes(canonical) : !canonical.startsWith("_");
}

/** A failed lookup of a loaded child does not prove the name was never bound. */
export function pythonLoadedChildMayBind(module: ModuleIndex | undefined): boolean {
  if (!module || !PACKAGE_INIT.test(path.basename(module.file))) return false;
  return module.imports.some(() => false);
}

/**
 * Whether an indented import between the load of `child` and `end`, such as one in a `try` suite, can bind the
 * child's name to another module.
 */
export function pythonChildMayBeReplaced(
  imports: readonly ImportBinding[],
  child: Extract<ImportBinding, { kind: "namespace" }>,
  end = Infinity,
): boolean {
  return imports.slice(imports.indexOf(child) + 1).some((other) => {
    if (other.kind === "star" || other.typeOnly || other.resolved === child.resolved) return false;
    const name = other.kind === "namespace" ? other.localNS : other.local;
    if (normalizePythonIdentifier(name) !== child.localNS) return false;
    return (other.localRange?.start.index ?? 0) < end;
  });
}
