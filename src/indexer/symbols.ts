import { hasOwnSymbolPath, localAt, unlistedLocal, visitLocals } from "../engine/modules.js";
import { engineAnnouncements } from "../engine/graph.js";
import { engineFileOf } from "../engine/view.js";
import type {
  ApiSurface,
  ExportEntry,
  GoToResult,
  ModuleIndex,
  ProjectIndex,
  SymbolDef,
  SymbolHandle,
  SymbolListItem,
  UndocumentedApiSymbol,
  UndocumentedApiSurface,
} from "./types.js";
import { fileIdentityKey, normalizePath, resolveFilePathFromRoot } from "../util/paths.js";
import { findReferences, resolveExport, resolveImported } from "./navigation.js";
import { parseSourceLocationInput } from "../util/source-location.js";
import { importNodeId } from "./import-types.js";
import { isDeclaredSymbol } from "./declarations.js";
import { supportForFileWithoutHeaderSample } from "../languages.js";
import { isGraphOnlyLanguage } from "../document-links/language-ids.js";
import { referenceRulesFor } from "./name-lookup-policies/reference-rules.js";
import { compareStrings } from "../util/strings.js";

export function symbolId(def: SymbolDef): SymbolHandle {
  const index = def?.range?.start?.index ?? 0;
  return `${def.file}::${def.localName}::${index}`;
}

export type QualifiedSymbolPath = {
  file: string;
  name: string;
};

/** Parse a project-relative file and local symbol identity such as `src/main.ts::run`. */
export function parseQualifiedSymbolPath(value: string): QualifiedSymbolPath | null {
  const separator = value.lastIndexOf("::");
  if (separator <= 0 || separator === value.length - 2 || value.indexOf("::") !== separator) return null;
  return { file: value.slice(0, separator), name: value.slice(separator + 2) };
}

/** Return every local definition named `name` in an already-resolved indexed file. */
export function findLocalSymbolDefinitions(index: ProjectIndex, file: string, name: string): SymbolDef[] {
  const mod = index.byFile.get(fileIdentityKey(file));
  const definitions: SymbolDef[] = [];
  if (mod) collectNamedLocals(mod, name, definitions);
  return definitions;
}

/** The local definition that a handle means, also one that {@link findLocalSymbolDefinitions} leaves out. */
export function findLocalSymbolAt(
  index: ProjectIndex,
  file: string,
  name: string,
  isMeant: (def: SymbolDef) => boolean,
): SymbolDef | undefined {
  const mod = index.byFile.get(fileIdentityKey(file));
  return findLocalSymbolDefinitions(index, file, name).findLast(isMeant) ?? (mod && unlistedLocal(mod, name, isMeant));
}

function collectNamedLocals(mod: ModuleIndex, name: string, definitions: SymbolDef[]): void {
  visitLocals(
    mod,
    (def, at) => {
      if (isDeclaredSymbol(def)) definitions.push(localAt(mod, at));
    },
    (localName) => localName === name,
  );
}

/** A canonical symbol identity paired with its indexed definition. */
export type ResolvedSymbolTarget = {
  handle: SymbolHandle;
  definition: SymbolDef;
};

/**
 * Deterministic result of resolving a symbol target against one project index.
 *
 * `exact` has one reusable handle and definition. `ambiguous` preserves every
 * deterministic candidate, while `not_found` never guesses a target.
 */
export type SymbolTargetResolution =
  | { status: "exact"; input: string; target: ResolvedSymbolTarget }
  | { status: "ambiguous"; input: string; candidates: ResolvedSymbolTarget[] }
  | { status: "not_found"; input: string };

/**
 * Resolve a canonical handle, `file::symbol`, source location, or exact name.
 *
 * Relative file targets resolve from `index.projectRoot` when it is available.
 */
export function resolveSymbolTarget(index: ProjectIndex, input: string): SymbolTargetResolution {
  const handle = resolveExactSymbolHandle(index, input);
  if (handle) {
    return { status: "exact", input, target: handle };
  }

  const qualified = parseQualifiedSymbolPath(input);
  if (qualified) {
    const file = resolveIndexedFile(index, qualified.file);
    if (!file) return resolutionForDefinitions(input, []);
    const definitions = findLocalSymbolDefinitions(index, file, qualified.name);
    if (definitions.length > 1) return resolutionForDefinitions(input, definitions.filter(hasOwnSymbolPath));
    return resolutionForDefinitions(input, definitions);
  }

  const location = parseSourceLocationInput(input);
  const file = resolveIndexedFile(index, location.file);
  if (file) {
    const definitions = (index.byFile.get(fileIdentityKey(file))?.locals ?? []).filter((definition) => {
      if (!isDeclaredSymbol(definition)) return false;
      if (location.line !== undefined && definition.range.start.line !== location.line) return false;
      if (location.column !== undefined && definition.range.start.column !== location.column) return false;
      return true;
    });
    return resolutionForDefinitions(input, definitions);
  }

  const definitions: SymbolDef[] = [];
  for (const module of index.byFile.values()) {
    collectNamedLocals(module, input, definitions);
  }
  return resolutionForDefinitions(input, definitions);
}

function resolveIndexedFile(index: ProjectIndex, file: string): string | undefined {
  const normalized = normalizePath(file);
  if (index.byFile.has(fileIdentityKey(normalized))) return normalized;
  if (!index.projectRoot) return undefined;
  const rooted = normalizePath(resolveFilePathFromRoot(index.projectRoot, file));
  return index.byFile.has(fileIdentityKey(rooted)) ? rooted : undefined;
}

function resolveExactSymbolHandle(index: ProjectIndex, input: string): ResolvedSymbolTarget | null {
  const parts = input.split("::");
  if (parts.length !== 3 || !/^\d+$/.test(parts[2] ?? "")) return null;
  const file = resolveIndexedFile(index, parts[0] ?? "");
  if (!file) return null;
  const name = parts[1] ?? "";
  const startIndex = Number(parts[2]);
  const module = index.byFile.get(fileIdentityKey(file));
  const isMeant = ({ range }: SymbolDef): boolean => (range.start.index ?? 0) === startIndex;
  const definition =
    module?.locals.find((candidate) => candidate.localName === name && isMeant(candidate)) ??
    (module && unlistedLocal(module, name, isMeant));
  if (!definition) return null;
  return { handle: symbolId(definition), definition };
}

function resolutionForDefinitions(input: string, definitions: readonly SymbolDef[]): SymbolTargetResolution {
  const candidates = definitions
    .map((definition) => ({ handle: symbolId(definition), definition }))
    .sort(compareResolvedSymbolTargets);
  if (candidates.length === 1) {
    return { status: "exact", input, target: candidates[0]! };
  }
  if (candidates.length) return { status: "ambiguous", input, candidates };
  return { status: "not_found", input };
}

function compareResolvedSymbolTargets(left: ResolvedSymbolTarget, right: ResolvedSymbolTarget): number {
  return (
    compareStrings(left.definition.file, right.definition.file) ||
    (left.definition.range.start.index ?? 0) - (right.definition.range.start.index ?? 0) ||
    compareStrings(left.definition.localName, right.definition.localName)
  );
}

export function defFromSymbolId(index: ProjectIndex, id: SymbolHandle): SymbolDef | null {
  if (!id) return null;
  const parts = id.split("::");
  if (parts.length < 3) return null;
  const rawFile = parts[0]!;
  const localName = parts[1]!;
  const startStr = parts[2]!;
  const file = normalizePath(rawFile);
  const startIndex = Number(startStr);
  const mod = index.byFile.get(fileIdentityKey(file));
  if (!mod) return null;
  const isMeant = (def: SymbolDef): boolean => (def.range?.start?.index ?? 0) === startIndex;
  const exact =
    mod.locals.find((def) => def.localName === localName && isMeant(def)) ?? unlistedLocal(mod, localName, isMeant);
  if (exact) return exact;
  const byName = mod.locals.find((def) => def.localName === localName);
  return byName ?? null;
}

export function resolveSymbolId(index: ProjectIndex, id: SymbolHandle): SymbolDef | null {
  if (!id) return null;
  const tailStart = id.lastIndexOf("::");
  const tail = id.slice(tailStart + 2);
  if (tail === "import" || tail.startsWith("import:")) {
    const fileSeparator = id.indexOf("::");
    if (fileSeparator < 0 || fileSeparator === tailStart) return null;
    const file = normalizePath(id.slice(0, fileSeparator));
    const mod = index.byFile.get(fileIdentityKey(file));
    if (!mod) return null;

    // Match through the shared ID rule, including roles and qualified alias names.
    const normalizedId = `${file}${id.slice(fileSeparator)}`;
    const binding = mod.imports.find((imp) => imp.kind !== "star" && importNodeId(file, imp) === normalizedId);
    const named = binding?.kind === "named" ? binding : undefined;
    if (named) {
      const result = resolveImported(index, named, named.imported);
      return result && !("namespace" in result) ? result : null;
    }

    const defaultImport = binding?.kind === "default" ? binding : undefined;
    if (defaultImport) {
      const result = resolveImported(index, defaultImport, "default");
      if (result && !("namespace" in result)) return result;
      const target = typeof defaultImport.resolved === "string" ? defaultImport.resolved : undefined;
      if (target) {
        const hit = resolveExport(index, target, "default");
        if (hit?.kind === "resolved") return hit.def;
        const targetModule = index.byFile.get(fileIdentityKey(target));
        const first = targetModule?.exports.find(
          (entry): entry is ExportEntry & { type: "local" } => entry.type === "local",
        );
        if (first) return first.target;
      }
    }

    const namespaceImport = binding?.kind === "namespace" ? binding : undefined;
    if (namespaceImport) {
      const target = typeof namespaceImport.resolved === "string" ? namespaceImport.resolved : undefined;
      if (target) {
        const targetModule = index.byFile.get(fileIdentityKey(target));
        const first = targetModule?.exports.find(
          (entry): entry is ExportEntry & { type: "local" } => entry.type === "local",
        );
        if (first) return first.target;
        const firstLocal = targetModule?.locals?.[0];
        if (firstLocal) return firstLocal;
      }
    }

    return null;
  }

  return defFromSymbolId(index, id);
}

export function goToDefinitionById(index: ProjectIndex, id: SymbolHandle): GoToResult {
  const def = resolveSymbolId(index, id);
  if (def) return { status: "ok", definition: def };
  return { status: "not_found", reason: "No matching definition for handle" };
}

export async function findReferencesById(index: ProjectIndex, id: SymbolHandle) {
  const def = resolveSymbolId(index, id);
  if (!def) {
    return {
      status: "not_found",
      reason: "No matching definition for handle",
    } as const;
  }
  return await findReferences(index, { def });
}

export function listSymbols(index: ProjectIndex, opts?: { file?: string; includeImports?: boolean }): SymbolListItem[] {
  const out: SymbolListItem[] = [];
  const files = opts?.file ? [opts.file] : Array.from(index.byFile.values(), (module) => module.file);

  for (const file of files) {
    const mod = index.byFile.get(fileIdentityKey(file));
    if (!mod) continue;
    const displayFile = mod.file;
    visitLocals(
      mod,
      (def) => {
        if (!isDeclaredSymbol(def)) return;
        out.push({
          id: symbolId(def),
          file: displayFile,
          name: def.localName,
          kind: def.kind,
          range: def.range,
          ...(def.docstring ? { docstring: def.docstring } : {}),
        });
      },
      undefined,
      "outline",
    );
    if (opts?.includeImports) {
      for (const imp of mod.imports) {
        if (imp.kind === "named" || imp.kind === "default") {
          out.push({
            id: importNodeId(displayFile, imp),
            file: displayFile,
            name: imp.local,
            kind: "import",
          });
        } else if (imp.kind === "namespace") {
          out.push({
            id: importNodeId(displayFile, imp),
            file: displayFile,
            name: imp.localNS,
            kind: "namespaceImport",
          });
        }
      }
    }
  }

  return out;
}

/** Whether a public name can be traced through the current index, including through another barrel. */
function hasPublicName(index: ProjectIndex, mod: ModuleIndex, name: string, seen: Set<string>): boolean {
  const key = fileIdentityKey(mod.file);
  if (seen.has(key)) return false;
  seen.add(key);
  for (const entry of mod.exports) {
    if (entry.type !== "exportStar") {
      if (entry.exportedAs === name) return true;
      continue;
    }
    const target = index.byFile.get(fileIdentityKey(entry.fromModule));
    if (!target) continue;
    const names = target.pythonStarNames;
    if (names === "dynamic") continue;
    if (Array.isArray(names) ? !names.includes(name) : name.startsWith("_")) continue;
    if (hasPublicName(index, target, name, seen)) return true;
  }
  return false;
}

function hasPartialPublicApi(index: ProjectIndex, mod: ModuleIndex): boolean {
  if (mod.exportsUnchecked) return true;
  const names = mod.pythonStarNames;
  if (names === undefined) {
    // A star with no literal list of its own cannot be checked if any source has an unknown list.
    if (!mod.imports.some((imp) => imp.kind === "star" && imp.mechanism === "python")) return false;
    if (!engineFileOf(index, mod.file)) return false;
    return hasUncheckedStar(index, mod);
  }
  if (!Array.isArray(names) || !names.length || !engineFileOf(index, mod.file)) return false;
  return hasUnexplainedPublicName(index, mod, names);
}

function hasUnexplainedPublicName(index: ProjectIndex, mod: ModuleIndex, names: readonly string[]): boolean {
  const direct = new Set<string>();
  for (const entry of mod.exports) if (entry.type !== "exportStar") direct.add(entry.exportedAs);
  return names.some((name) => !direct.has(name) && !hasPublicName(index, mod, name, new Set()));
}

function hasUncheckedStar(index: ProjectIndex, mod: ModuleIndex): boolean {
  const todo = [mod];
  const seen = new Set<string>();
  while (todo.length) {
    const current = todo.pop()!;
    const key = fileIdentityKey(current.file);
    if (seen.has(key)) continue;
    seen.add(key);
    for (const entry of current.exports) {
      if (entry.type !== "exportStar") continue;
      const target = index.byFile.get(fileIdentityKey(entry.fromModule));
      if (!target || target.exportsUnchecked || target.parserDegraded) return true;
      const names = target.pythonStarNames;
      if (names === undefined) todo.push(target);
      else if (names === "dynamic" || hasUnexplainedPublicName(index, target, names)) return true;
    }
  }
  return false;
}

export function getApiSurface(index: ProjectIndex): ApiSurface {
  const out: ApiSurface = [];
  for (const mod of index.byFile.values()) {
    const exports = mod.exports.map((entry) => {
      if (entry.type === "local") {
        return {
          name: entry.target.localName,
          kind: entry.target.kind,
          exportedAs: entry.exportedAs,
        };
      }
      if (entry.type === "reexport") {
        return {
          name: entry.sourceSpecifier,
          kind: "reexport",
          exportedAs: entry.exportedAs,
          target: { file: entry.fromModule, name: entry.sourceSpecifier },
        };
      }
      if (entry.type === "namespaceReexport") {
        return {
          name: "*",
          kind: "namespaceReexport",
          exportedAs: entry.exportedAs,
          target: { file: entry.fromModule, name: "*" },
        };
      }
      return {
        name: "*",
        kind: "exportStar",
        exportedAs: "*",
        target: { file: entry.fromModule, name: "*" },
      };
    });
    const partial = hasPartialPublicApi(index, mod);
    if (exports.length || partial) {
      const names = mod.pythonStarNames;
      const starNames =
        Array.isArray(names) && exports.some((entry) => entry.kind === "exportStar") ? names : undefined;
      out.push({
        file: mod.file,
        exports,
        ...(partial ? { coverage: "partial" } : {}),
        ...(starNames ? { starNames } : {}),
      });
    }
  }
  return out;
}

/** List local exports proven to have no captured docstring, with unchecked-file coverage. */
export function getUndocumentedApiSurface(index: ProjectIndex): UndocumentedApiSurface {
  const items: UndocumentedApiSymbol[] = [];
  const uncheckedFiles = new Set<string>();
  // A function of C has its comment at the prototype or at the body, and is one thing all the same.
  const standing = engineAnnouncements(index, (file) => {
    const language = supportForFileWithoutHeaderSample(file, index.languageExtensions);
    return !!language && !!referenceRulesFor(language.id).callableEquivalence;
  });
  const documented = new Set<string>();
  for (const { exports } of standing.size ? index.byFile.values() : []) {
    for (const entry of exports) {
      if (entry.type !== "local" || !entry.target.docstring?.trim()) continue;
      const id = symbolId(entry.target);
      documented.add(standing.get(id) ?? id);
    }
  }
  for (const mod of index.byFile.values()) {
    const partial = hasPartialPublicApi(index, mod);
    const support = supportForFileWithoutHeaderSample(mod.file, index.languageExtensions);
    if (partial || !mod.docstringsChecked || support?.hasDescriptions) {
      if (!support || isGraphOnlyLanguage(support.id)) continue;
      // Languages without docstring capture contribute nothing checkable when
      // they export nothing local (e.g. an export-less .php file alongside a
      // fully documented .ts API), so they must not force partial coverage on
      // their own. Re-exports are excluded too: they have no local declaration
      // to check. Languages WITH capture always count as unchecked — without
      // a parse we cannot know whether exports exist (reduced mode).
      const mightHaveExports = partial || support.capturesDocstrings;
      if (!mightHaveExports && !mod.exports.some((entry) => entry.type === "local")) continue;
      uncheckedFiles.add(mod.file);
      continue;
    }
    for (const entry of mod.exports) {
      if (entry.type !== "local" || entry.target.docstring?.trim()) continue;
      const id = symbolId(entry.target);
      if (standing.has(id) || documented.has(id)) continue;
      items.push({
        file: entry.target.file,
        name: entry.target.localName,
        exportedAs: entry.exportedAs,
        kind: entry.target.kind,
        range: entry.target.range,
      });
    }
  }
  if (uncheckedFiles.size) {
    return { symbols: items, coverage: { state: "partial", uncheckedFiles: [...uncheckedFiles].sort() } };
  }
  return { symbols: items, coverage: { state: "complete" } };
}
