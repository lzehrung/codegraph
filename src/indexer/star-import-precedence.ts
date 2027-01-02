import { fileIdentityKey } from "../util/paths.js";
import type { ImportBinding } from "./import-types.js";
import { resolveImported } from "./navigation-resolve.js";
import { sameDef } from "./reference-context.js";
import type { ModuleIndex, ProjectIndex, SymbolDef } from "./types.js";

/**
 * What a language does when more than one star import can see the same simple name.
 *
 * `last-wins` — Python. A later `from module import *` rebinds every public name it
 * defines, so the last star (or a later explicit binding) is the name. Overlap is not
 * an ambiguity.
 * `ambiguous` - PHP `include`, Go dot-imports, and Swift module imports. Two distinct definitions are unresolved.
 */
export type StarImportPrecedence = "last-wins" | "ambiguous";

export const STAR_IMPORT_PRECEDENCE: Readonly<Record<string, StarImportPrecedence>> = {
  python: "last-wins",
  php: "ambiguous",
  go: "ambiguous",
  swift: "ambiguous",
};

export function starImportPrecedence(languageId: string): StarImportPrecedence {
  return STAR_IMPORT_PRECEDENCE[languageId] ?? "ambiguous";
}

export type StarImportCandidate = {
  imp: Extract<ImportBinding, { kind: "star" }>;
  def: SymbolDef;
};

export type StarImportDecision =
  | { status: "none" }
  | { status: "ambiguous" }
  | { status: "resolved"; imp: StarImportCandidate["imp"]; definition: SymbolDef };

export type StarImportNamespaceCandidate = {
  imp: Extract<ImportBinding, { kind: "star" }>;
  namespace: string;
};

export type StarImportNamespaceDecision =
  | { status: "none" }
  | { status: "ambiguous" }
  | { status: "resolved"; imp: StarImportNamespaceCandidate["imp"]; namespace: string };

function resolvedImportKey(resolved: ImportBinding["resolved"]): string {
  if (!resolved) return "";
  return typeof resolved === "string" ? `file:${fileIdentityKey(resolved)}` : `external:${resolved.external}`;
}

/**
 * The `resolvedImportKey` of every target of a list's star imports, by the star import's specifier, with the length of
 * the list it was built from.
 */
type StarImportTargets = { size: number; targets: ReadonlyMap<string, ReadonlySet<string>> };

const NO_STAR_IMPORT_TARGETS: StarImportTargets["targets"] = new Map();
/**
 * A list of at most this many bindings is scanned instead: one check costs less than building its table, and a Python
 * module-scope lookup passes a new one-binding list each time.
 */
const STAR_IMPORT_SCAN_MAX_BINDINGS = 8;
/**
 * Each longer import list's star targets, built on its first range-less binding check. A list never changes once a
 * module holds it (star expansion and C# global usings build new lists); the recorded length still makes a list that
 * grew in place build a new table instead of answering from the old one.
 */
const starImportTargetsByList = new WeakMap<readonly ImportBinding[], StarImportTargets>();

function starImportTargets(imports: readonly ImportBinding[]): StarImportTargets["targets"] {
  const cached = starImportTargetsByList.get(imports);
  if (cached?.size === imports.length) return cached.targets;
  let targets: Map<string, Set<string>> | undefined;
  for (const candidate of imports) {
    if (candidate.kind !== "star") continue;
    targets ??= new Map();
    let keys = targets.get(candidate.from);
    if (!keys) {
      keys = new Set();
      targets.set(candidate.from, keys);
    }
    if (candidate.jvmPackageFiles) {
      for (const file of candidate.jvmPackageFiles) keys.add(resolvedImportKey(file));
    } else {
      keys.add(resolvedImportKey(candidate.resolved));
    }
  }
  const built = { size: imports.length, targets: targets ?? NO_STAR_IMPORT_TARGETS };
  starImportTargetsByList.set(imports, built);
  return built.targets;
}

/** Whether a star import of `from` in `imports` targets the file or external module whose key is `resolved`. */
function hasStarImportTarget(imports: readonly ImportBinding[], from: string, resolved: string): boolean {
  for (const candidate of imports) {
    if (candidate.kind !== "star" || candidate.from !== from) continue;
    if (candidate.jvmPackageFiles) {
      for (const file of candidate.jvmPackageFiles) if (resolvedImportKey(file) === resolved) return true;
    } else if (resolvedImportKey(candidate.resolved) === resolved) {
      return true;
    }
  }
  return false;
}

/**
 * expandStarImports copies each star import into a named or namespace binding with the
 * same source specifier and one of its resolved target files, without a source range.
 * These copies remain star imports. Explicit bindings retain their source ranges or
 * an alias flag that star expansion never adds.
 */
export function isExpandedStarBinding(binding: ImportBinding, imports: readonly ImportBinding[]): boolean {
  if (binding.kind !== "named" && binding.kind !== "namespace") return false;
  if (binding.explicitAlias) return false;
  if (binding.kind === "named" && (binding.localRange || binding.importedRange)) return false;
  if (binding.kind === "namespace" && binding.localRange) return false;
  const resolved = resolvedImportKey(binding.resolved);
  if (!resolved) return false;
  if (imports.length <= STAR_IMPORT_SCAN_MAX_BINDINGS) return hasStarImportTarget(imports, binding.from, resolved);
  return !!starImportTargets(imports).get(binding.from)?.has(resolved);
}

/** Source position of an explicit import's binding token for source-order arbitration. */
export function explicitBindingStartIndex(binding: ImportBinding): number | undefined {
  if (binding.kind === "star") return undefined;
  if (binding.localRange?.start.index !== undefined) return binding.localRange.start.index;
  return binding.kind === "named" ? binding.importedRange?.start.index : undefined;
}

/**
 * The explicit import binding effective at a simple-name use. Python overwrites a prior binding;
 * other supported languages either reject duplicate explicit imports or retain the first.
 * A positioned use never sees an import whose source binding begins after that use.
 */
export function effectiveExplicitBinding(
  imports: readonly ImportBinding[],
  languageId: string,
  matches: (binding: ImportBinding) => boolean,
  referenceIndex?: number,
): ImportBinding | undefined {
  const candidates = starImportPrecedence(languageId) === "last-wins" ? [...imports].reverse() : imports;
  return candidates.find((binding) => {
    if (isExpandedStarBinding(binding, imports) || !matches(binding)) return false;
    if (referenceIndex === undefined) return true;
    const startIndex = explicitBindingStartIndex(binding);
    return startIndex !== undefined && startIndex <= referenceIndex;
  });
}

export type EffectiveExplicitOrLocalBinding = { kind: "explicit"; binding: ImportBinding } | { kind: "local" };

/**
 * Decide whether the explicit import or a module-local declaration owns a simple name at a use.
 * Python executes module statements in source order, while other languages retain their explicit
 * import precedence. A Python function body reads module names after initialization, so callers
 * set includeLaterModuleBindings to compare all competing module bindings rather than hide a
 * lone declaration that appears later than the body's text. Callers still resolve the selected
 * binding and must leave an unresolved winner unresolved rather than falling back to an older one.
 */
export function effectiveExplicitOrLocalBinding(
  imports: readonly ImportBinding[],
  languageId: string,
  matches: (binding: ImportBinding) => boolean,
  localStartIndex?: number,
  referenceIndex?: number,
): EffectiveExplicitOrLocalBinding | undefined {
  const explicit = effectiveExplicitBinding(imports, languageId, matches, referenceIndex);
  const localIsInScope =
    localStartIndex !== undefined && (referenceIndex === undefined || localStartIndex <= referenceIndex);
  if (!explicit) return localIsInScope ? { kind: "local" } : undefined;
  if (starImportPrecedence(languageId) !== "last-wins") return { kind: "explicit", binding: explicit };
  const importStartIndex = explicitBindingStartIndex(explicit);
  if (localIsInScope && (importStartIndex === undefined || localStartIndex > importStartIndex)) {
    return { kind: "local" };
  }
  return { kind: "explicit", binding: explicit };
}

export function resolveStarImportedDefinition(
  index: ProjectIndex,
  imp: ImportBinding,
  name: string,
  argumentCount?: number,
  isCallableUse = argumentCount !== undefined,
  typeOnly = false,
): SymbolDef | null {
  if (imp.kind !== "star") return null;
  const result = resolveImported(index, imp, name, {
    ...(argumentCount !== undefined ? { argumentCount } : {}),
    ...(isCallableUse ? { isCallableUse } : {}),
    ...(typeOnly ? { typeOnly } : {}),
  });
  if (!result || "namespace" in result) return null;
  return result;
}

/** What several star imports make of one name: the definition that all of them bring, or nothing certain. */
export function decideStarImportCandidates(
  index: ProjectIndex,
  candidates: readonly StarImportCandidate[],
): StarImportDecision {
  const first = candidates[0];
  if (!first) return { status: "none" };
  const isOne = candidates.every(({ def }) => sameDef(def, first.def, index.languageExtensions));
  return isOne ? { status: "resolved", imp: first.imp, definition: first.def } : { status: "ambiguous" };
}

/**
 * One simple name through every star import of `mod`, under the language's precedence.
 * Bare names, member receivers, and base-class lookups all reach star imports through this,
 * so one rule decides for every consumer. Explicit imports are the caller's concern.
 */
export function resolveStarImportedName(
  index: ProjectIndex,
  mod: ModuleIndex,
  languageId: string,
  name: string,
): StarImportDecision {
  const candidates: StarImportCandidate[] = [];
  for (const imp of mod.imports) {
    if (imp.kind !== "star") continue;
    const def = resolveStarImportedDefinition(index, imp, name);
    if (def) candidates.push({ imp, def });
  }
  if (starImportPrecedence(languageId) === "last-wins") {
    const last = candidates.at(-1);
    return last ? { status: "resolved", imp: last.imp, definition: last.def } : { status: "none" };
  }
  return decideStarImportCandidates(index, candidates);
}

/**
 * One namespace-valued simple name through every star import of a module, under the same
 * precedence as declaration-valued star imports. Distinct namespace targets are ambiguous
 * outside Python; Python's later star binding replaces the earlier one.
 */
export function resolveStarImportedNamespace(
  index: ProjectIndex,
  mod: ModuleIndex,
  languageId: string,
  name: string,
): StarImportNamespaceDecision {
  const candidates: StarImportNamespaceCandidate[] = [];
  for (const imp of mod.imports) {
    if (imp.kind !== "star") continue;
    const result = resolveImported(index, imp, name);
    if (!result || !("namespace" in result)) continue;
    candidates.push({ imp, namespace: result.namespace });
  }
  if (!candidates.length) return { status: "none" };
  if (starImportPrecedence(languageId) === "last-wins") {
    const last = candidates.at(-1)!;
    return { status: "resolved", imp: last.imp, namespace: last.namespace };
  }
  const namespaces = new Set(candidates.map((candidate) => fileIdentityKey(candidate.namespace)));
  if (namespaces.size !== 1) return { status: "ambiguous" };
  const first = candidates[0]!;
  return { status: "resolved", imp: first.imp, namespace: first.namespace };
}
