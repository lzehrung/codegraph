/** Go-to-definition and references for files that the Rust engine owns, in the shapes of the TypeScript engine. */
import path from "node:path";
import type { ImportBinding } from "../indexer/import-types.js";
import { createNavigationProvenance, okGoToResult } from "../indexer/navigation-provenance.js";
import {
  SymbolKind,
  type FindReferencesResult,
  type GoToRequest,
  type GoToResult,
  type ProjectIndex,
  type Reference,
  type ReferenceCoverage,
  type ReferenceCoverageReason,
  type ResolutionProvenance,
  type SymbolDef,
} from "../indexer/types.js";
import { readQuerySourceForIndexSync } from "../indexer/parsed-cache.js";
import { findUnreadScriptUse, unreadScriptCoverage } from "../indexer/unread-script.js";
import { supportForFileWithoutHeaderSample } from "../languages.js";
import { unreadStyles } from "../languages/scss/hosts.js";
import { SCSS_LANGUAGE_ID } from "../languages/scss/syntax.js";
import type { Range } from "../types.js";
import { fileIdentityKey } from "../util/paths.js";
import type { EngineDefinition, EngineReferences } from "./contracts.js";
import { decodeDeclarations, FAILURES, FLAG, readRange } from "./modules.js";
import { dataIn, declarationAt, engineFileOf, type EngineFile, type EngineView } from "./view.js";

const SITE_WORDS = 11;
const DOUBT_WORDS = 8;

/** Where a name stands in the import and export clauses, by the number of a `place` in `engine/binding`. */
const PLACE = { elsewhere: 0, imported: 1, local: 2, exported: 3 } as const;

/** By the number of a `How`. */
const PROVENANCE: readonly ResolutionProvenance[] = [
  createNavigationProvenance("exact", "high"),
  createNavigationProvenance("import", "high"),
  createNavigationProvenance("import-star", "high"),
  createNavigationProvenance("member-access", "high"),
  createNavigationProvenance("exact", "medium"),
  { backend: "native", confidence: "low" },
];

/** The `kind` of an answer that is a whole module. */
const MODULE = 1;

/** The `kind` of an answer that depends on something open, and of one about an unread file. */
const OPEN = 4;
const UNREAD = 5;

/** The `kind` of an answer about a place that only another build reads, because `#if` leaves it out. */
const LEFT_OUT = 8;

/** By the `kind` of an answer without a definition. */
const NOT_FOUND: Readonly<Record<number, string>> = {
  2: "Declared outside the project",
  3: "No name to resolve at position",
  6: "The name stands for a file without code",
  7: "The name stands for a namespace package with no declaration file",
  9: "The language gives this name",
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

/** The kind of a doubt about another declaration. */
const LINKED = 3;

/** The kinds of a doubt below 32; from 32 on it is an open use with a reason. */
const DOUBT_REASONS: Readonly<Record<number, ReferenceCoverageReason>> = {
  0: "parser_degraded",
  1: "parse_error",
  2: "unresolved_import",
  3: "strategy_unavailable",
  26: "untracked_selector_uses",
};

/** Something that can depend on the name of a declaration without being a use of it. */
export type RenameObstacle = {
  file: string;
  range?: Range;
  reason: "ambiguous_target" | "dynamic_access" | "unaccounted_occurrence" | "unsupported_syntax";
  message: string;
  /** What can need the name: a type outside the project, whose name can stand at the place, or a declaration in it. */
  neededBy?: "outside type" | "declaration" | "other type";
};

/** What a new name already means where a rename would write it. */
export type NewNameConflict = Omit<RenameObstacle, "reason"> & {
  reason: "duplicate_export" | "invalid_identifier" | "name_collision" | "shadowing";
};

/** By the kind of a doubt: what stands against a new name although every use is known. */
const OBSTACLES: Readonly<Record<number, Omit<RenameObstacle, "file" | "range">>> = {
  3: {
    reason: "ambiguous_target",
    message: "Another declaration can belong to this one, and no use connects them.",
  },
  4: { reason: "unsupported_syntax", message: "This name stands for the declaration and for another one at once." },
  5: { reason: "unsupported_syntax", message: "The language itself looks for this name." },
  6: {
    reason: "ambiguous_target",
    message: "A type from outside the project can have this member as well.",
    neededBy: "outside type",
  },
  7: { reason: "unaccounted_occurrence", message: "A comment that the compiler reads has this name." },
  8: {
    reason: "dynamic_access",
    message:
      "The object that holds this name is used as a value here, so code can need the name by key or by the shape of a type.",
  },
  10: {
    reason: "ambiguous_target",
    message: "Values of one type can become values of the other one as long as both have this name.",
    neededBy: "other type",
  },
  13: { reason: "dynamic_access", message: "A type makes other names out of this one." },
  14: {
    reason: "unaccounted_occurrence",
    message: "A string equals this name. Code or a framework may look up the member by name.",
  },
  17: { reason: "unaccounted_occurrence", message: "A project file has this name." },
  18: {
    reason: "dynamic_access",
    message: "The project finds members by their names here, as a serializer, a mapper or ASP.NET does.",
  },
  19: { reason: "dynamic_access", message: "A framework or serializer may look up this name." },
  20: {
    reason: "dynamic_access",
    message: "Code that is made from this name, such as an accessor or the result of a macro, is not renamed with it.",
  },
  21: { reason: "unsupported_syntax", message: "The public type must have the same name as its source file." },
  23: {
    reason: "unaccounted_occurrence",
    message:
      "A database that has run this file keeps the name, and programs can use it. Rename it there with a statement of its own.",
  },
  24: { reason: "dynamic_access", message: "The program reads this name here while it runs." },
  25: { reason: "unsupported_syntax", message: "Renaming a block label is not supported." },
  27: { reason: "unaccounted_occurrence", message: "A statement that Codegraph cannot read has this name." },
};

/** By the kind of a doubt: why the new name itself does not fit. */
const CONFLICTS: Readonly<Record<number, { reason: NewNameConflict["reason"]; message: (name: string) => string }>> = {
  9: { reason: "invalid_identifier", message: (name) => `This package cannot see "${name}".` },
  11: { reason: "shadowing", message: (name) => `"${name}" already has a meaning here.` },
  12: { reason: "name_collision", message: (name) => `"${name}" already has a meaning here.` },
  15: { reason: "invalid_identifier", message: (name) => `An element "${name}" is one of the page and no component.` },
  22: { reason: "invalid_identifier", message: (name) => `"${name}" has a meaning of its own in the language here.` },
  16: { reason: "duplicate_export", message: (name) => `The edited export module already exports "${name}".` },
};

/** The engine's answer, or undefined when another engine must answer. */
export function engineDefinition(index: ProjectIndex, request: GoToRequest): GoToResult | undefined {
  const owned = engineFileOf(index, request.file);
  if (!owned) return undefined;
  const { view, number } = owned;
  const answer = view.generation.definition(number, request.line, request.column);
  if (answer.kind === LEFT_OUT) return leftOutDefinition(index, owned, request, answer);
  const data = answer.kind === 6 ? dataIn(index, view.generation.path(answer.file)) : undefined;
  if (data) {
    const via = { importedFrom: data.file, exportedName: "default" };
    return okGoToResult(index, data, { via, resolution: "import", confidence: "high" });
  }
  const definition = definitionOf(view, answer);
  if (!definition) {
    return { status: "not_found", reason: notFoundReason(answer) };
  }
  const { resolution, confidence } = provenanceOf(answer);
  const source = answer.from ? view.files.get(answer.from - 1)?.module.file : undefined;
  return okGoToResult(index, definition, {
    ...(source ? { via: { importedFrom: source, exportedName: answer.exported } } : {}),
    resolution: resolution!,
    confidence: confidence!,
  });
}

/** The files that use a declaration, without a limit. Nothing if other rules read its language. */
export function engineUserFiles(index: ProjectIndex, def: SymbolDef): readonly string[] {
  const found = engineReferences(index, { def }, "usages", {});
  return found?.status === "ok" ? [...new Set(found.references.map(({ file }) => file))] : [];
}

/** What a name means that the usual build leaves out, in the build that has every symbol the other way round. */
function leftOutDefinition(
  index: ProjectIndex,
  { view, number }: EngineFile,
  { line, column }: GoToRequest,
  asked: EngineDefinition,
): GoToResult {
  const pathOf = (file: number): string => view.files.get(file)!.module.file;
  let answer = asked;
  if (answer.files) {
    const texts = Array.from(answer.files, (file) => readQuerySourceForIndexSync(index, pathOf(file)));
    view.generation.readElsewhere(answer.files, texts);
    answer = view.generation.definition(number, line, column);
  }
  let definition: SymbolDef | undefined;
  if (answer.declared) {
    decodeDeclarations(answer.declared, pathOf, (_file, declared) => {
      definition = declared.at(answer.decl);
    });
  }
  if (!definition) return { status: "not_found", reason: "Only another build reads this name" };
  const { resolution, confidence } = provenanceOf(answer);
  const own = view.declarationsOf(answer.file);
  const known = own.numberOf(definition.localName, definition.range.start.index);
  return okGoToResult(index, known === undefined ? definition : own.at(known)!, {
    resolution: resolution!,
    confidence: confidence === "high" ? "medium" : confidence!,
  });
}

/** What an answer leads to: a declaration of the index, or a whole module. A file as a whole opens at its start. */
export function definitionOf(
  view: EngineView,
  { kind, file: number, decl }: Pick<EngineDefinition, "kind" | "file" | "decl">,
): SymbolDef | undefined {
  if (kind === 0) return declarationAt(view, number, decl);
  if (kind !== MODULE) return undefined;
  if (decl) return view.files.get(number)!.packages[decl - 1];
  const file = view.files.get(number)?.module.file ?? view.generation.path(number);
  const range = { start: { line: 1, column: 1, index: 0 }, end: { line: 1, column: 1, index: 0 } };
  return { file, localName: path.parse(file).name, kind: SymbolKind.Module, range };
}

/** The import in the same file proves the name of a package. Every other name for a module came through a clause. */
function provenanceOf({ kind, decl, how }: EngineDefinition): ResolutionProvenance {
  if (kind === MODULE && !how) return PROVENANCE[Number(!decl)]!;
  // From there on, something that nobody has read could have the name as well.
  const isLikely = how >= PROVENANCE.length;
  return isLikely ? { ...PROVENANCE[how - PROVENANCE.length]!, confidence: "low" } : PROVENANCE[how]!;
}

/** The module that a name at this place stands for, in a file that the engine owns. */
export function engineModuleAt(index: ProjectIndex, { file, line, column }: GoToRequest): SymbolDef | undefined {
  const owned = engineFileOf(index, file);
  const answer = owned?.view.generation.definition(owned.number, line, column);
  return answer?.kind === MODULE ? definitionOf(owned!.view, answer) : undefined;
}

function notFoundReason({ kind, reason }: EngineDefinition): string {
  // Nothing follows about a name in a file that nobody could read.
  if (kind === UNREAD) return `Syntax tree unavailable: ${FAILURES[reason]}`;
  return (kind === OPEN ? OPEN_REASONS[reason] : NOT_FOUND[kind]) ?? "Could not resolve definition";
}

export type EngineReferencesRequest = { file: string; line: number; column: number } | { def: SymbolDef };

/** The declaration or the module a request is about, with its numbers in the engine. */
type Target = {
  owned: EngineFile;
  file: number;
  decl: number;
  isModule?: boolean;
  definition: SymbolDef;
  provenance: ResolutionProvenance;
};

function requestedTarget(index: ProjectIndex, request: EngineReferencesRequest): Target | null | undefined {
  const file = "def" in request ? request.def.file : request.file;
  const owned = engineFileOf(index, file);
  if (!owned) return undefined;
  const { view, number } = owned;
  const { packages } = view.files.get(number)!;
  const all = view.declarationsOf(number);
  const own = (decl: number, definition: SymbolDef): Target => {
    return { owned, file: number, decl, definition, provenance: PROVENANCE[0]! };
  };
  if ("def" in request) {
    const { localName, range } = request.def;
    const isRequested = (each: SymbolDef | undefined): boolean =>
      each?.localName === localName && each.range.start.index === range.start.index;
    const decl = all.numberOf(localName, range.start.index);
    if (decl !== undefined) return own(decl, all.at(decl)!);
    if (request.def.kind !== SymbolKind.Module) return null;
    // Only a whole file has its place at the start of the text.
    const at = range.start.index ? packages.findIndex(isRequested) + 1 : 0;
    const module = definitionOf(view, { kind: MODULE, file: number, decl: at });
    return isRequested(module) ? { ...own(at, module!), isModule: true } : null;
  }
  const answer = view.generation.definition(number, request.line, request.column);
  if (answer.kind === LEFT_OUT) {
    const found = leftOutDefinition(index, owned, request, answer);
    const target = found.status === "ok" ? requestedTarget(index, { def: found.definition }) : null;
    return (
      target && { ...target, ...(found.status === "ok" && found.provenance ? { provenance: found.provenance } : {}) }
    );
  }
  // The place means what go-to-definition opens there. Only a name that leads nowhere else means its declaration.
  const declared = answer.declares ? all.at(answer.declares - 1) : undefined;
  // A module declaration opens the file, but its handle belongs to the declaring token.
  if (declared && answer.kind === MODULE) {
    return { ...own(answer.decl, declared), file: answer.file, isModule: true };
  }
  if (declared) return own(answer.declares - 1, declared);
  // No engine lists the uses of data, and the other one says so.
  if (answer.kind === 6) return undefined;
  const definition = definitionOf(view, answer);
  if (!definition) return null;
  const { file: at, decl, kind } = answer;
  return { owned, file: at, decl, isModule: kind === MODULE, definition, provenance: provenanceOf(answer) };
}

/** What a rename asks beside the uses. */
export type NewNameOptions = {
  /** Takes everything that stands against a new name. Without any, a complete list is all that a rename has to edit. */
  refuseRename?: (obstacle: RenameObstacle) => void;
  /** Takes everything that `newName` already means where the rename would write it. */
  refuseNewName?: (conflict: NewNameConflict) => void;
  /** Takes the start of each name to edit that stands for a property and a variable at once. */
  noteShorthand?: (file: string, start: number, renamesKey: boolean) => void;
  /** Hears that a member gets the name together with a variable, such as the parameter that declares a field. */
  noteVariable?: () => void;
  newName?: string;
};

type EngineReferencesOptions = NewNameOptions & {
  maxReferences?: number;
  /** Takes each other declaration that must change its name together with the requested one. */
  includeCounterpart?: (definition: SymbolDef, origin: SymbolDef) => void;
};

/**
 * The other declarations of the same thing, such as the prototype in a header or the parts of a type. Nothing for a
 * file of the TypeScript engine.
 */
export function engineCounterparts(index: ProjectIndex, def: SymbolDef): SymbolDef[] | undefined {
  const target = requestedTarget(index, { def });
  if (!target) return undefined;
  const { view } = target.owned;
  return target.isModule ? [] : twinsOf(view, view.generation.references(target.file, target.decl));
}

/** Whether a definition is one of the places that open a namespace. */
export function opensNamespace(index: ProjectIndex, def: SymbolDef): boolean {
  const target = requestedTarget(index, { def });
  if (!target || target.isModule) return false;
  return target.owned.view.declarationsOf(target.file).isNamespace(target.decl);
}

function twinsOf(view: EngineView, found: EngineReferences): SymbolDef[] {
  const twins: SymbolDef[] = [];
  for (let at = 0; at < found.twins.length; at += 2) {
    const twin = declarationAt(view, found.twins[at]!, found.twins[at + 1]!);
    if (twin) twins.push(twin);
  }
  return twins;
}

/** The engine's reference list with its coverage, or undefined when another engine must answer. */
export function engineReferences(
  index: ProjectIndex,
  request: EngineReferencesRequest,
  mode: "all" | "usages" | "rename",
  { maxReferences, includeCounterpart, newName, ...rename }: EngineReferencesOptions = {},
): FindReferencesResult | undefined {
  const target = requestedTarget(index, request);
  if (target === undefined) return undefined;
  if (!target) return { status: "not_found", reason: "Could not resolve definition" };
  const { view } = target.owned;
  const nextName = mode === "rename" ? (newName ?? target.definition.localName) : undefined;
  const found = target.isModule
    ? view.generation.moduleReferences(target.file, target.decl)
    : view.generation.references(target.file, target.decl, nextName);
  const uses = readSites(view, found, target.definition, mode);
  const twins = twinsOf(view, found);
  if (mode === "rename") {
    const origin = "def" in request ? request.def : target.definition;
    for (const twin of twins) includeCounterpart?.(twin, origin);
    readObstacles(view, found, nextName!, rename);
  }
  // The start of a file writes no name.
  const declared = target.isModule && !target.decl ? [] : [...twins, target.definition];
  const sites = mode === "all" ? withDeclarations(uses, declared) : uses;
  const truncated = maxReferences !== undefined && sites.length > maxReferences;
  return {
    status: "ok",
    definition: target.definition,
    references: truncated ? sites.slice(0, maxReferences) : sites,
    provenance: target.provenance,
    referenceCoverage: readCoverage(view, found, truncated) ?? completeCoverage(index, target, mode),
  };
}

/** Puts declarations into their places among the uses, which stand by file and position. */
function withDeclarations(uses: readonly Reference[], declarations: readonly SymbolDef[]): Reference[] {
  const sites = [...uses];
  for (const { file, range } of declarations) {
    // One token can declare a parameter and a field.
    if (sites.some((site) => site.file === file && site.range.start.index === range.start.index)) continue;
    const isBehind = (site: Reference): boolean =>
      site.file === file ? site.range.start.index! > range.start.index! : site.file > file;
    const next = sites.findIndex(isBehind);
    sites.splice(next < 0 ? sites.length : next, 0, { file, range });
  }
  return sites;
}

function readSites(
  view: EngineView,
  { names, sites: words }: EngineReferences,
  definition: SymbolDef,
  mode: "all" | "usages" | "rename",
): Reference[] {
  const sites: Reference[] = [];
  for (let at = 0; at < words.length; at += SITE_WORDS) {
    const { module, imports } = view.files.get(words[at]!)!;
    const [how, place, binding, member] = words.subarray(at + 7, at + SITE_WORDS);
    // The names in an import or export clause pass the declaration on and do nothing with it.
    if (mode === "usages" && place !== PLACE.elsewhere) continue;
    const via = viaOf(place!, imports[binding! - 1], names[member! - 1]);
    const isBare = !via || (!via.namespaceMember && !via.importBinding && !via.reexport);
    // The scopes of its own file prove a name without further words.
    const isLocal = how === 0 && module.file === definition.file;
    const isProven = (!isBare || isLocal) && PROVENANCE[how!]!.confidence === "high";
    sites.push({
      file: module.file,
      range: readRange(words, at + 1),
      ...(via ? { via } : {}),
      ...(isProven ? {} : { provenance: PROVENANCE[how!]! }),
    });
  }
  return sites;
}

/** How a name goes through an import or an export clause of its file. */
function viaOf(place: number, binding: ImportBinding | undefined, member: string | undefined): Reference["via"] {
  if (place === PLACE.exported) return { reexport: true };
  if (!binding) return undefined;
  if (member !== undefined) return { import: binding, namespaceMember: member };
  if (place === PLACE.elsewhere) return { import: binding };
  return { import: binding, importBinding: place === PLACE.imported ? "imported" : "local" };
}

function readObstacles(
  view: EngineView,
  { obstacles, shorthands, isVariable }: EngineReferences,
  newName: string,
  { refuseRename, refuseNewName, noteShorthand, noteVariable }: NewNameOptions,
): void {
  if (isVariable) noteVariable?.();
  for (let at = 0; at < obstacles.length; at += DOUBT_WORDS) {
    const range = readRange(obstacles, at + 2);
    const { file } = view.files.get(obstacles[at + 1]!)!.module;
    const place = { file, ...(range.start.line ? { range } : {}) };
    const conflict = CONFLICTS[obstacles[at]!];
    if (conflict) refuseNewName?.({ ...place, reason: conflict.reason, message: conflict.message(newName) });
    else refuseRename?.({ ...place, ...OBSTACLES[obstacles[at]!]! });
  }
  for (let at = 0; at < shorthands.length; at += 3) {
    noteShorthand?.(view.files.get(shorthands[at]!)!.module.file, shorthands[at + 1]!, !!shorthands[at + 2]);
  }
}

/** The engine accounts for every name it reads. Script that no parser reads can still hold a use. */
function completeCoverage(
  index: ProjectIndex,
  { owned, file, decl, definition }: Target,
  mode: string,
): ReferenceCoverage {
  const exports = index.byFile.get(fileIdentityKey(definition.file))?.exports ?? [];
  // A module hides what it does not export, but not itself. Its list of exports leaves out types. A script exports
  // nothing, and shares its names.
  const isExported = exports.some((entry) => entry.type === "local" && entry.target.localName === definition.localName);
  const canHide = !definition.isMember && ![SymbolKind.Module, SymbolKind.TypeAlias].includes(definition.kind);
  const isHidden = canHide && !!exports.length && !isExported;
  const isParameter = owned.view.declarationsOf(file).is(decl, FLAG.parameter);
  if (
    !isParameter &&
    !definition.functionScoped &&
    supportForFileWithoutHeaderSample(definition.file, index.languageExtensions)?.id === SCSS_LANGUAGE_ID
  ) {
    const styles = unreadStyles(index, owned.view, definition.file);
    if (styles) return styles;
  }
  const unread = findUnreadScriptUse(index, definition, { isRename: mode === "rename", isHidden, isParameter });
  return unread ? unreadScriptCoverage(unread) : { scope: "indexed_candidates", state: "complete" };
}

function readCoverage(
  view: EngineView,
  { doubts, complete }: EngineReferences,
  truncated: boolean,
): ReferenceCoverage | undefined {
  const reasons = new Set<ReferenceCoverageReason>();
  const affected = new Map<string, string>();
  let unaccounted: ReferenceCoverage["unaccountedOccurrence"];
  for (let at = 0; at < doubts.length; at += DOUBT_WORDS) {
    const { file } = view.files.get(doubts[at + 1]!)!.module;
    const kind = doubts[at]!;
    reasons.add(DOUBT_REASONS[kind] ?? "unaccounted_occurrence");
    // A selector may be used in markup we cannot see. The sheet itself is not a missing reader.
    if (DOUBT_REASONS[kind] !== "untracked_selector_uses") affected.set(fileIdentityKey(file), file);
    const range = readRange(doubts, at + 2);
    // A declaration that may belong to this one is no occurrence to look at. Every other doubt is about one.
    // Nobody shows a place in a file that can hold secrets.
    const isHidden = !!supportForFileWithoutHeaderSample(file)?.isTextHidden;
    if (kind !== LINKED && range.start.line && !isHidden) unaccounted ??= { file, range };
  }
  if (truncated) reasons.add("truncated");
  if (!complete && !reasons.size) reasons.add("strategy_unavailable");
  if (!reasons.size) return undefined;
  return {
    scope: "indexed_candidates",
    state: "partial",
    reasons: [...reasons],
    ...(affected.size ? { affectedFiles: [...affected.values()] } : {}),
    ...(unaccounted ? { unaccountedOccurrence: unaccounted } : {}),
  };
}
