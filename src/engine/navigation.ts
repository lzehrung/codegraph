/** Go-to-definition and references for files that the Rust engine owns, in the shapes of the TypeScript engine. */
import type { ImportBinding } from "../indexer/import-types.js";
import { createNavigationProvenance, okGoToResult } from "../indexer/navigation-provenance.js";
import type {
  FindReferencesResult,
  GoToRequest,
  GoToResult,
  ModuleIndex,
  ProjectIndex,
  Reference,
  ReferenceCoverage,
  ReferenceCoverageReason,
  ResolutionProvenance,
  SymbolDef,
} from "../indexer/types.js";
import { findUnreadScriptUse, unreadScriptCoverage } from "../indexer/unread-script.js";
import type { Range } from "../types.js";
import { fileIdentityKey } from "../util/paths.js";
import type { EngineDefinition, EngineReferences } from "./contracts.js";
import { FAILURES, readRange } from "./modules.js";
import { declarationAt, engineFileOf, type EngineFile, type EngineView } from "./view.js";

const SITE_WORDS = 9;
const DOUBT_WORDS = 8;

/** By the number of a `How`. */
const PROVENANCE: readonly ResolutionProvenance[] = [
  createNavigationProvenance("exact", "high"),
  createNavigationProvenance("import", "high"),
  createNavigationProvenance("import-star", "high"),
  createNavigationProvenance("member-access", "high"),
];

/** By the `kind` of an answer without a declaration. */
const NOT_FOUND: Readonly<Record<number, string>> = {
  1: "The name stands for a module",
  2: "Declared outside the project",
  3: "No name to resolve at position",
  6: "The name stands for a file without code",
};

/** By the number of a `Reason` in `engine/resolve`. */
const OPEN_REASONS: readonly string[] = [
  "No declaration of the name is visible here",
  "The type of the receiver is not known",
  "The type has no such member",
  "Several members have this name",
  "The name can mean something else in another build",
  "A file that could declare the name was not read",
  "The imported module was not found",
  "An outside type could have a nearer member of this name",
  "The key is a field or an expression, depending on an unknown type",
  "The way to the declaration is too long, or leads back to where it started",
  "The syntax around the name is not supported",
];

/** The kinds of a doubt below 16; from 16 on it is an open use with a reason. */
const DOUBT_REASONS: readonly ReferenceCoverageReason[] = [
  "parser_degraded",
  "parse_error",
  "unresolved_import",
  "strategy_unavailable",
];

/** Something that can depend on the name of a declaration without being a use of it. */
export type RenameObstacle = {
  file: string;
  range?: Range;
  reason: "ambiguous_target" | "dynamic_access" | "unaccounted_occurrence" | "unsupported_syntax";
  message: string;
};

/** By the kind of a doubt: what stands against a new name although every use is known. */
const OBSTACLES: Readonly<Record<number, Pick<RenameObstacle, "reason" | "message">>> = {
  3: { reason: "ambiguous_target", message: "Another declaration can belong to this one, and no use connects them." },
  4: { reason: "unsupported_syntax", message: "This name stands for the declaration and for another one at once." },
  5: { reason: "unsupported_syntax", message: "The language itself looks for this name." },
  6: {
    reason: "dynamic_access",
    message: "Code can need this member by key or by the shape of a type, where nothing spells its name.",
  },
  7: { reason: "unaccounted_occurrence", message: "A comment that the compiler reads has this name." },
  8: {
    reason: "dynamic_access",
    message:
      "The object that holds this name is used as a value here, so code can need the name by key or by the shape of a type.",
  },
};

/** The engine's answer, or undefined when another engine must answer. */
export function engineDefinition(index: ProjectIndex, request: GoToRequest): GoToResult | undefined {
  const owned = engineFileOf(index, request.file);
  if (!owned) return undefined;
  const { view, number } = owned;
  const answer = view.generation.definition(number, request.line, request.column);
  if (answer.kind === 6) {
    // The index gives JSON one value, which it exports by default.
    const data = index.byFile.get(fileIdentityKey(view.generation.path(answer.file)));
    const value = data?.exports.find((entry) => entry.type === "local" && entry.exportedAs === "default");
    if (value?.type === "local") {
      const via = { importedFrom: value.target.file, exportedName: "default" };
      return okGoToResult(index, value.target, { via, resolution: "import", confidence: "high" });
    }
  }
  const definition = answer.kind === 0 ? declarationAt(view, answer.file, answer.decl) : undefined;
  if (!definition) {
    return { status: "not_found", reason: notFoundReason(answer) };
  }
  const { resolution, confidence } = PROVENANCE[answer.how]!;
  return okGoToResult(index, definition, {
    ...(definition.functionScoped ? {} : { via: { exportedName: definition.localName } }),
    resolution: resolution!,
    confidence: confidence!,
  });
}

function notFoundReason({ kind, reason }: EngineDefinition): string {
  // Nothing follows about a name in a file that nobody could read.
  if (kind === 5) return `Syntax tree unavailable: ${FAILURES[reason]}`;
  return (kind === 4 ? OPEN_REASONS[reason] : NOT_FOUND[kind]) ?? "Could not resolve definition";
}

export type EngineReferencesRequest = { file: string; line: number; column: number } | { def: SymbolDef };

/** The declaration a request is about, with its number in the engine. */
type Target = {
  owned: EngineFile;
  file: number;
  decl: number;
  definition: SymbolDef;
  provenance: ResolutionProvenance;
};

function requestedTarget(index: ProjectIndex, request: EngineReferencesRequest): Target | null | undefined {
  const file = "def" in request ? request.def.file : request.file;
  const owned = engineFileOf(index, file);
  if (!owned) return undefined;
  const { view, number } = owned;
  const { declarations } = view.files.get(number)!;
  // A position on the name of a declaration means that declaration, even if the token has a second role.
  const isRequested = (each: SymbolDef | undefined): boolean => {
    if (!each) return false;
    const { start, end } = each.range;
    if ("def" in request)
      return start.index === request.def.range.start.index && each.localName === request.def.localName;
    // A quoted name can continue on the next line.
    const isFromStart = request.line > start.line || (request.line === start.line && request.column >= start.column);
    const isToEnd = request.line < end.line || (request.line === end.line && request.column < end.column);
    return isFromStart && isToEnd;
  };
  const declared = declarations.findIndex(isRequested);
  if (declared >= 0) {
    const definition = declarations[declared]!;
    return { owned, file: number, decl: declared, definition, provenance: PROVENANCE[0]! };
  }
  if ("def" in request) return null;
  const answer = view.generation.definition(number, request.line, request.column);
  const definition = answer.kind === 0 ? declarationAt(view, answer.file, answer.decl) : undefined;
  if (!definition) return null;
  return { owned, file: answer.file, decl: answer.decl, definition, provenance: PROVENANCE[answer.how]! };
}

type EngineReferencesOptions = {
  maxReferences?: number;
  /** Takes each other declaration that must change its name together with the requested one. */
  includeCounterpart?: (definition: SymbolDef, origin: SymbolDef) => void;
  /** Takes everything that stands against a new name. Without any, a complete list is all that a rename has to edit. */
  refuseRename?: (obstacle: RenameObstacle) => void;
};

/** The engine's reference list with its coverage, or undefined when another engine must answer. */
export function engineReferences(
  index: ProjectIndex,
  request: EngineReferencesRequest,
  mode: "all" | "usages" | "rename",
  { maxReferences, includeCounterpart, refuseRename }: EngineReferencesOptions = {},
): FindReferencesResult | undefined {
  const target = requestedTarget(index, request);
  if (target === undefined) return undefined;
  if (!target) return { status: "not_found", reason: "Could not resolve definition" };
  const { view } = target.owned;
  const found = view.generation.references(target.file, target.decl, mode === "rename");
  const uses = readSites(view, found.sites, mode);
  const twins: SymbolDef[] = [];
  for (let at = 0; at < found.twins.length; at += 2) {
    const twin = declarationAt(view, found.twins[at]!, found.twins[at + 1]!);
    if (twin) twins.push(twin);
  }
  if (mode === "rename") {
    const origin = "def" in request ? request.def : target.definition;
    for (const twin of twins) includeCounterpart?.(twin, origin);
    if (refuseRename) readObstacles(view, found.obstacles, refuseRename);
  }
  const sites = mode === "all" ? withDeclarations(uses, [...twins, target.definition]) : uses;
  const truncated = maxReferences !== undefined && sites.length > maxReferences;
  return {
    status: "ok",
    definition: target.definition,
    references: truncated ? sites.slice(0, maxReferences) : sites,
    provenance: target.provenance,
    referenceCoverage: readCoverage(view, found, truncated) ?? completeCoverage(index, target.definition),
  };
}

/** Puts declarations into their places among the uses of their files. Files without a use come first. */
function withDeclarations(uses: readonly Reference[], declarations: readonly SymbolDef[]): Reference[] {
  const waiting = new Map<string, Reference[]>();
  for (const { file, range } of declarations) {
    const others = waiting.get(file);
    if (others) others.push({ file, range });
    else waiting.set(file, [{ file, range }]);
  }
  // The next one of a file is the last one of its list.
  for (const others of waiting.values()) {
    others.sort((left, right) => left.range.start.index! - right.range.start.index!).reverse();
  }
  const sites: Reference[] = [];
  for (const [at, use] of uses.entries()) {
    const others = waiting.get(use.file) ?? [];
    while (others.length && others.at(-1)!.range.start.index! < use.range.start.index!) sites.push(others.pop()!);
    sites.push(use);
    const isLast = uses[at + 1]?.file !== use.file;
    while (isLast && others.length) sites.push(others.pop()!);
  }
  const alone = [...waiting.values()].reverse().flatMap((others) => others.reverse());
  return [...alone, ...sites];
}

function readSites(view: EngineView, words: Uint32Array, mode: "all" | "usages" | "rename"): Reference[] {
  const sites: Reference[] = [];
  const bindingsOf = new Map<ModuleIndex, ReadonlyMap<number, ImportBinding>>();
  const importAt = (module: ModuleIndex, index: number): ImportBinding | undefined => {
    const bindings = bindingsOf.get(module) ?? importsByPosition(module.imports);
    bindingsOf.set(module, bindings);
    return bindings.get(index);
  };
  for (let at = 0; at < words.length; at += SITE_WORDS) {
    const { module } = view.files.get(words[at]!)!;
    const range = readRange(words, at + 1);
    const place = words[at + 8]!;
    const how = words[at + 7]!;
    const binding = place === 1 || place === 2 ? importAt(module, range.start.index!) : undefined;
    // An alias is a name of its own, which a new name of the declaration leaves alone.
    if (mode === "rename" && place === 2) continue;
    sites.push({
      file: module.file,
      range,
      ...(binding ? { via: { import: binding } } : {}),
      ...(how === 0 ? {} : { provenance: PROVENANCE[how]! }),
    });
  }
  return sites;
}

/** The import that a name belongs to, by the offset of the name in the other module or of the one bound here. */
function importsByPosition(imports: readonly ImportBinding[]): ReadonlyMap<number, ImportBinding> {
  const found = new Map<number, ImportBinding>();
  for (const binding of imports) {
    const imported = binding.kind === "named" ? binding.importedRange : undefined;
    const local = binding.kind === "star" ? undefined : binding.localRange;
    for (const index of [imported?.start.index, local?.start.index]) {
      if (index !== undefined && !found.has(index)) found.set(index, binding);
    }
  }
  return found;
}

function readObstacles(view: EngineView, words: Uint32Array, add: (obstacle: RenameObstacle) => void): void {
  for (let at = 0; at < words.length; at += DOUBT_WORDS) {
    const range = readRange(words, at + 2);
    const { file } = view.files.get(words[at + 1]!)!.module;
    add({ file, ...(range.start.line ? { range } : {}), ...OBSTACLES[words[at]!]! });
  }
}

/** The engine accounts for every name it reads. Script that no parser reads can still hold a use. */
function completeCoverage(index: ProjectIndex, definition: SymbolDef): ReferenceCoverage {
  const exports = index.byFile.get(fileIdentityKey(definition.file))?.exports ?? [];
  // A module hides what it does not export. A script exports nothing, and shares its names.
  const isExported = exports.some((entry) => entry.type === "local" && entry.target.localName === definition.localName);
  const isHidden = !definition.isMember && !!exports.length && !isExported;
  const unread = isHidden ? undefined : findUnreadScriptUse(index, definition);
  return unread ? unreadScriptCoverage(unread) : { scope: "indexed_candidates", state: "complete" };
}

function readCoverage(
  view: EngineView,
  { doubts }: EngineReferences,
  truncated: boolean,
): ReferenceCoverage | undefined {
  const reasons = new Set<ReferenceCoverageReason>();
  const affected = new Map<string, string>();
  let unaccounted: ReferenceCoverage["unaccountedOccurrence"];
  for (let at = 0; at < doubts.length; at += DOUBT_WORDS) {
    const { file } = view.files.get(doubts[at + 1]!)!.module;
    const kind = doubts[at]!;
    reasons.add(DOUBT_REASONS[kind] ?? "unaccounted_occurrence");
    affected.set(fileIdentityKey(file), file);
    if (kind >= 16) unaccounted ??= { file, range: readRange(doubts, at + 2) };
  }
  if (truncated) reasons.add("truncated");
  if (!reasons.size) return undefined;
  return {
    scope: "indexed_candidates",
    state: "partial",
    reasons: [...reasons],
    ...(affected.size ? { affectedFiles: [...affected.values()] } : {}),
    ...(unaccounted ? { unaccountedOccurrence: unaccounted } : {}),
  };
}
