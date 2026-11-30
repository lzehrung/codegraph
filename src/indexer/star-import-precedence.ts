import { supportForFileWithoutHeaderSample } from "../languages.js";
import { fileIdentityKey } from "../util/paths.js";
import type { ImportBinding } from "./import-types.js";
import { csharpShadowedStarsMayHold, resolveImported } from "./navigation-resolve.js";
import { localExportsNamed } from "./reference-query-index.js";
import { sameDef } from "./reference-context.js";
import { SymbolKind, type ModuleIndex, type ProjectIndex, type SymbolDef } from "./types.js";
import { createUnionFind } from "../util/collections.js";
import { compareStrings } from "../util/strings.js";
import { importNamePolicyFor } from "./name-lookup-policies/imports.js";
import type { StarImportDeps, StarImportRules } from "./import-name-types.js";

/**
 * What a language does when more than one star import can see the same simple name.
 *
 * `last-wins` — Python. A later `from module import *` rebinds every public name it
 * defines, so the last star (or a later explicit binding) is the name. Overlap is not
 * an ambiguity.
 * `explicit-beats-star` — Java, Kotlin, and Rust. A single-type import or an explicit
 * `use` beats every wildcard/glob, in either source order. Two wildcards or globs that
 * export the same simple name are a compile error.
 * `ambiguous` — Ruby `require` / `require_relative` / `load` / `autoload`, C and C++
 * `#include`, PHP `include`, Go dot-imports, Swift module imports, and C# `using`
 * namespace directives. Two distinct definitions are unresolved. An explicit named
 * import still wins when the language has one (a C# `using` alias), because that
 * binding is not a star import.
 *
 * Ruby stays `ambiguous` only when the same simple name is two qualified paths.
 * One qualified constant path is one constant: every part the use site's load
 * closure can see is a reopening, including when a third file loads both and
 * neither file loads the other. C and C++ functions are grouped by the callable
 * family in `navigation.ts` (same qualified name and signature); different
 * signatures are overloads, not star ambiguity. Same-name typedefs and structs
 * stay ambiguous.
 */
export type StarImportPrecedence = "last-wins" | "explicit-beats-star" | "ambiguous";

export const STAR_IMPORT_PRECEDENCE: Readonly<Record<string, StarImportPrecedence>> = {
  python: "last-wins",
  java: "explicit-beats-star",
  kotlin: "explicit-beats-star",
  rust: "explicit-beats-star",
  ruby: "ambiguous",
  c: "ambiguous",
  cpp: "ambiguous",
  php: "ambiguous",
  go: "ambiguous",
  swift: "ambiguous",
  csharp: "ambiguous",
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
    if (referenceIndex === undefined || binding.csharpGlobal) return true;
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
  includeLaterModuleBindings = false,
): EffectiveExplicitOrLocalBinding | undefined {
  const bindingReferenceIndex = includeLaterModuleBindings ? undefined : referenceIndex;
  const explicit = effectiveExplicitBinding(imports, languageId, matches, bindingReferenceIndex);
  const localIsInScope =
    localStartIndex !== undefined && (bindingReferenceIndex === undefined || localStartIndex <= bindingReferenceIndex);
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
  languageId: string,
  cNamespace?: "tag" | "ordinary",
  argumentCount?: number,
  isCallableUse = argumentCount !== undefined,
  csharpGenericArity?: number,
  typeOnly = false,
): SymbolDef | null {
  if (imp.kind !== "star" || imp.staticMembersOf) return null;
  const rules = importNamePolicyFor(languageId).star;
  const result = resolveImported(index, imp, name, {
    ...(cNamespace ? { cNamespace } : {}),
    ...(argumentCount !== undefined ? { argumentCount } : {}),
    ...(isCallableUse ? { isCallableUse } : {}),
    ...(csharpGenericArity !== undefined ? { csharpGenericArity } : {}),
    ...(typeOnly ? { typeOnly } : {}),
    // Ruby star expansion already publishes exported constants. Local fallback would
    // resurrect a nested class as a bare name the exports query omitted.
    ...(rules?.localFallback === "exports-only" ? { allowLocalFallback: false } : {}),
  });
  if (!result || "namespace" in result || (rules?.excludeMembers && result.isMember)) return null;
  return result;
}

function sameStarIdentity(
  index: ProjectIndex,
  rules: StarImportRules | undefined,
  left: SymbolDef,
  right: SymbolDef,
): boolean {
  if (sameDef(left, right, index.languageExtensions)) return true;
  return rules?.sameIdentity?.(index, left, right) ?? false;
}

function compareSymbolDefs(left: SymbolDef, right: SymbolDef): number {
  const byFile = compareStrings(fileIdentityKey(left.file), fileIdentityKey(right.file));
  if (byFile !== 0) return byFile;
  const leftIndex = left.range.start.index ?? 0;
  const rightIndex = right.range.start.index ?? 0;
  if (leftIndex !== rightIndex) return leftIndex - rightIndex;
  if (left.range.start.line !== right.range.start.line) return left.range.start.line - right.range.start.line;
  return left.range.start.column - right.range.start.column;
}

function groupStarDefinitions(
  index: ProjectIndex,
  rules: StarImportRules | undefined,
  defs: readonly SymbolDef[],
): SymbolDef[][] {
  const { find, unite } = createUnionFind(defs.length);
  for (let left = 0; left < defs.length; left += 1) {
    for (let right = left + 1; right < defs.length; right += 1) {
      if (sameStarIdentity(index, rules, defs[left]!, defs[right]!)) unite(left, right);
    }
  }
  const groups = new Map<number, SymbolDef[]>();
  for (let defIndex = 0; defIndex < defs.length; defIndex += 1) {
    const root = find(defIndex);
    const group = groups.get(root);
    if (group) group.push(defs[defIndex]!);
    else groups.set(root, [defs[defIndex]!]);
  }
  return [...groups.values()];
}

/**
 * The part a Ruby use site loads first. Other languages, and a single declaration,
 * keep the definition the star import resolved.
 */
function representativeDefinition(
  index: ProjectIndex,
  rules: StarImportRules | undefined,
  group: readonly SymbolDef[],
  ordered: readonly SymbolDef[],
  useFile?: string,
): SymbolDef {
  if (rules?.representative && group.length >= 2 && useFile) {
    const specialized = rules.representative(index, group, useFile);
    if (specialized) return specialized;
  }
  for (const candidate of ordered) {
    const found = group.find((part) => sameDef(part, candidate, index.languageExtensions));
    if (found) return found;
  }
  return [...group].sort(compareSymbolDefs)[0]!;
}

/**
 * `blocked` marks a star import that may hold the name but resolved nothing. Unread Kotlin package
 * declarations likewise prevent another wildcard from proving a callable target.
 */
export function decideStarImportCandidates(
  index: ProjectIndex,
  languageId: string,
  candidates: readonly StarImportCandidate[],
  useFile?: string,
  blocked = false,
  isCallableUse = false,
): StarImportDecision {
  if (!candidates.length) return { status: "none" };
  const rules = importNamePolicyFor(languageId).star;
  const incompleteWildcard = rules?.blocksCandidates?.(index, candidates, isCallableUse, useFile);
  if (blocked || incompleteWildcard) return { status: "ambiguous" };
  const groups = groupStarDefinitions(
    index,
    rules,
    candidates.map((candidate) => candidate.def),
  );
  if (groups.length !== 1) return { status: "ambiguous" };
  const group = groups[0]!;
  const definition = representativeDefinition(
    index,
    rules,
    group,
    candidates.map((candidate) => candidate.def),
    useFile,
  );
  const match = candidates.find((candidate) => sameDef(candidate.def, definition, index.languageExtensions));
  if (!match) return { status: "ambiguous" };
  return { status: "resolved", imp: match.imp, definition };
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
    const def = resolveStarImportedDefinition(index, imp, name, languageId);
    if (def) candidates.push({ imp, def });
  }
  if (starImportPrecedence(languageId) === "last-wins") {
    const last = candidates.at(-1);
    return last ? { status: "resolved", imp: last.imp, definition: last.def } : { status: "none" };
  }
  const namespaceLookup = importNamePolicyFor(languageId).namespaceLookup;
  const blocked = !!namespaceLookup && csharpShadowedStarsMayHold(index, mod, name);
  return decideStarImportCandidates(index, languageId, candidates, mod.file, blocked);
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
    if (imp.kind !== "star" || imp.staticMembersOf) continue;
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

export type RubyReopenedConstant = {
  /** Other declarations of this constant. The queried declaration is not included. */
  parts: SymbolDef[];
  /** Kept for callers. Source is not re-read, so the part list is not truncated that way. */
  incomplete: boolean;
};

const STAR_IMPORT_DEPS: StarImportDeps = { localExportsNamed };

/**
 * Other declarations of this qualified constant in the same load component.
 * A third file that requires both sides is enough; the two files need not require
 * each other. Files that are never loaded together stay apart.
 */
export function findRubyReopenedConstantParts(index: ProjectIndex, def: SymbolDef): RubyReopenedConstant {
  const languageId = supportForFileWithoutHeaderSample(def.file, index.languageExtensions)?.id;
  const reopenedParts = importNamePolicyFor(languageId).star?.reopenedParts;
  if (!reopenedParts || def.kind !== SymbolKind.Class) return { parts: [], incomplete: false };
  return reopenedParts(index, def, STAR_IMPORT_DEPS);
}
