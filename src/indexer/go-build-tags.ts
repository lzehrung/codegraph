import path from "node:path";
import { compareCodeUnits } from "../util/collections.js";
import { fileIdentityKey } from "../util/paths.js";
import { SymbolKind, type ProjectIndex, type SymbolDef } from "./types.js";

export function goBuildTagsOppose(left: string | undefined, right: string | undefined): boolean {
  return !!left && !!right && (left === `!${right}` || right === `!${left}`);
}

export function isGoPackageFunction(definition: SymbolDef): boolean {
  return (
    definition.kind === SymbolKind.Function &&
    definition.callable?.kind === "function" &&
    !definition.isMember &&
    !definition.functionScoped &&
    definition.localName !== "init" &&
    definition.localName !== "_"
  );
}

export function isGoPackageVariable(definition: SymbolDef): boolean {
  return definition.kind === SymbolKind.Variable && !definition.isMember && !definition.functionScoped;
}

/** The candidates already share a Go declaration name and package (and receiver, for methods). */
export function goBuildTagPair(
  index: ProjectIndex,
  candidates: readonly SymbolDef[],
): readonly [representative: SymbolDef, alternate: SymbolDef] | undefined {
  const first = candidates[0];
  const second = candidates[1];
  if (candidates.length !== 2 || !first || !second) return;
  const firstKey = fileIdentityKey(first.file);
  const secondKey = fileIdentityKey(second.file);
  if (firstKey === secondKey) return;
  const left = index.byFile.get(firstKey);
  const right = index.byFile.get(secondKey);
  if (!goBuildTagsOppose(left?.goBuildTag, right?.goBuildTag)) return;
  // Use lexical Go filename order, without choosing an active build variant.
  return compareCodeUnits(path.basename(first.file), path.basename(second.file)) <= 0
    ? [first, second]
    : [second, first];
}
