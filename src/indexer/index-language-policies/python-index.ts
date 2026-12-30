import { normalizePythonIdentifier } from "../../util/python-targets.js";
import type { ModuleIndex } from "../types.js";

export function pythonStarAllowsName(module: ModuleIndex, name: string): boolean {
  const names = module.pythonStarNames;
  const canonical = normalizePythonIdentifier(name);
  if (names === "dynamic" || module.parserDegraded || module.parseErrorRanges?.length) return true;
  return names ? names.includes(canonical) : !canonical.startsWith("_");
}
