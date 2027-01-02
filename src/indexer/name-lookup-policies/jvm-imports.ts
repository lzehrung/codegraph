import { JAVA_SUPPORT, KOTLIN_SUPPORT } from "../../languages.js";
import { normalizeKotlinIdentifier } from "../../util/identifiers.js";
import { SymbolKind, type SymbolDef } from "../types.js";
import type { ImportNameRules } from "../import-name-types.js";

/**
 * One function from an overload set, or null when the count is not accepted by exactly one.
 * Only indexed `callable.arity` is consulted: a missing arity does not accept, and a count
 * two overloads both accept stays unresolved.
 */
export function selectFunctionOverloadByArity(
  candidates: readonly SymbolDef[],
  argumentCount: number,
): SymbolDef | null {
  if (candidates.length < 2 || candidates.some((candidate) => candidate.kind !== SymbolKind.Function)) return null;
  const accepting = candidates.filter((candidate) => {
    const arity = candidate.callable?.arity;
    return !!arity && argumentCount >= arity.minArgs && (arity.maxArgs === null || argumentCount <= arity.maxArgs);
  });
  return accepting.length === 1 ? (accepting[0] ?? null) : null;
}

const JVM_IMPORT_NAME_RULES: ImportNameRules = {
  aliasKey: normalizeKotlinIdentifier,
  selectOverload: selectFunctionOverloadByArity,
};

export const JAVA_IMPORT_NAME_RULES: ImportNameRules = {
  ...JVM_IMPORT_NAME_RULES,
  starExpansion: {
    normalizeTypeName: JAVA_SUPPORT.normalizeIdentifier,
    classifierKinds: { [SymbolKind.Class]: true, [SymbolKind.Interface]: true, [SymbolKind.TypeAlias]: true },
  },
};

export const KOTLIN_IMPORT_NAME_RULES: ImportNameRules = {
  ...JVM_IMPORT_NAME_RULES,
  starExpansion: {
    normalizeTypeName: KOTLIN_SUPPORT.normalizeIdentifier,
    classifierKinds: { [SymbolKind.Class]: true, [SymbolKind.Interface]: true },
  },
};
