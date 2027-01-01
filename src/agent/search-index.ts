import { visitLocals } from "../engine/modules.js";
import { engineFileOf } from "../engine/view.js";
import { defNodeId, nodeForDef, type SymbolNode } from "../graphs/symbol-graph.js";
import type { SymbolDef } from "../indexer/types.js";
import type { CallableIdentity } from "../languages/callable-arity.js";
import { isDeclaredSymbol } from "../indexer/declarations.js";
import { compareCodeUnits } from "../util/collections.js";
import { formatAgentSqlHandle, formatAgentSymbolHandle } from "./handles.js";
import { isAgentSqlObjectNode, normalizeAgentFilePath } from "./normalize.js";
import {
  countMatchedTerms,
  matchSearchField,
  prepareSearchField,
  searchFieldMayMatch,
  type SearchField,
  type SearchQueryTerms,
  type TokenMatch,
} from "./search-scoring.js";
import type { AgentProjectSnapshot } from "./session.js";
import { localExportIds } from "./symbol-lookup.js";

/**
 * Per-snapshot search tables. Every query used to normalize each symbol name, path, and docstring again; the tables
 * hold those normalized forms once, keyed by the object they were derived from, so a refreshed session starts clean.
 */

export type SearchFileTable = {
  readonly root: string;
  readonly files: readonly string[];
  readonly relative: readonly string[];
  readonly fields: readonly SearchField[];
  readonly relativeSet: ReadonlySet<string>;
  /** False when two files share a relative path; their results would merge under one handle. */
  readonly uniqueRelative: boolean;
};

const FILE_TABLES = new WeakMap<readonly string[], SearchFileTable>();

export function getSearchFileTable(root: string, files: readonly string[]): SearchFileTable {
  const cached = FILE_TABLES.get(files);
  if (cached && cached.root === root && cached.relative.length === files.length) return cached;
  const relative = files.map((file) => normalizeAgentFilePath(root, file));
  const relativeSet = new Set(relative);
  const table: SearchFileTable = {
    root,
    files,
    relative,
    fields: relative.map((file) => prepareSearchField(file)),
    relativeSet,
    uniqueRelative: relativeSet.size === relative.length,
  };
  FILE_TABLES.set(files, table);
  return table;
}

export type SymbolSearchIndex = {
  readonly nodes: readonly SymbolNode[];
  /** Where each symbol starts. The rest of its definition is only read for a result. */
  readonly lines: Int32Array;
  readonly columns: Int32Array;
  readonly exported: Uint8Array;
  /** 1 for a property that only a structural type or an object literal declares. */
  readonly structural: Uint8Array;
  readonly nameValues: readonly string[];
  readonly names: readonly SearchField[];
  readonly nameIds: Int32Array;
  readonly relativeFiles: readonly string[];
  readonly fileFields: readonly SearchField[];
  readonly fileIds: Int32Array;
  readonly docs: readonly SearchField[];
  /** Index into `docs`, or -1 when the symbol has no docstring. */
  readonly docIds: Int32Array;
  readonly sqlObject: Uint8Array;
  /** True when two symbols would share a handle, so their results merge and cannot be ranked one by one. */
  readonly handleCollisions: boolean;
  /** 1 for an overload signature that another declaration of the function stands for. */
  readonly coveredSignatures: Uint8Array;
};

type SymbolSearchParts = Omit<SymbolSearchIndex, "handleCollisions" | "coveredSignatures">;

const SYMBOL_INDEXES = new WeakMap<AgentProjectSnapshot, SymbolSearchIndex>();

export function getSymbolSearchIndex(snapshot: AgentProjectSnapshot): SymbolSearchIndex {
  const cached = SYMBOL_INDEXES.get(snapshot);
  if (cached) return cached;
  const index = buildSymbolSearchIndex(snapshot);
  SYMBOL_INDEXES.set(snapshot, index);
  return index;
}

/** What another declaration stands for in the detailed graph is a result of its own, as it is without that graph. */
function announcedNode(snapshot: AgentProjectSnapshot, id: string, def: SymbolDef): SymbolNode | undefined {
  const isAnnounced = snapshot.symbolGraph.nodeAliases?.has(id) && engineFileOf(snapshot.index, def.file);
  return isAnnounced ? nodeForDef(def) : undefined;
}

function buildSymbolSearchIndex(snapshot: AgentProjectSnapshot): SymbolSearchIndex {
  const graph = snapshot.symbolGraph.nodes;
  const nodes: SymbolNode[] = [];
  const size = graph.size + (snapshot.symbolGraph.nodeAliases?.size ?? 0);
  const lines = new Int32Array(size);
  const columns = new Int32Array(size);
  const exported = new Uint8Array(size);
  const structural = new Uint8Array(size);
  const callables = new Map<number, CallableIdentity>();
  const nameIds = new Int32Array(size);
  const fileIds = new Int32Array(size);
  const docIds = new Int32Array(size);
  const sqlObject = new Uint8Array(size);
  const nameValues: string[] = [];
  const names: SearchField[] = [];
  const nameIdByValue = new Map<string, number>();
  const relativeFiles: string[] = [];
  const fileFields: SearchField[] = [];
  const fileIdByRelative = new Map<string, number>();
  const docs: SearchField[] = [];

  for (const module of snapshot.index.byFile.values()) {
    // Of several declarations with one id the last counts. None is kept, so that a search does not make them all.
    const locals = new Map<string, SymbolDef>();
    visitLocals(module, (def) => locals.set(defNodeId(def), def));
    if (!locals.size) continue;
    const exportedIds = localExportIds(module);
    const relative = normalizeAgentFilePath(snapshot.root, module.file);
    let fileId = fileIdByRelative.get(relative);
    if (fileId === undefined) {
      fileId = relativeFiles.push(relative) - 1;
      fileIdByRelative.set(relative, fileId);
      fileFields.push(prepareSearchField(relative));
    }
    for (const [id, def] of locals) {
      // A Swift extension header is the graph's member owner, not a symbol: the type it extends is the one result.
      const node = graph.get(id) ?? announcedNode(snapshot, id, def);
      if (!node || !isDeclaredSymbol(def)) continue;
      const slot = nodes.push(node) - 1;
      lines[slot] = def.range.start.line;
      columns[slot] = def.range.start.column;
      if (exportedIds.has(id)) exported[slot] = 1;
      if (def.structuralProperty) structural[slot] = 1;
      if (def.callable) callables.set(slot, def.callable);

      let nameId = nameIdByValue.get(node.name);
      if (nameId === undefined) {
        nameId = names.length;
        nameIdByValue.set(node.name, nameId);
        nameValues.push(node.name);
        names.push(prepareSearchField(node.name));
      }
      nameIds[slot] = nameId;
      fileIds[slot] = fileId;
      docIds[slot] = node.docstring ? docs.push(prepareSearchField(node.docstring)) - 1 : -1;
      if (isAgentSqlObjectNode(node)) sqlObject[slot] = 1;
    }
  }

  const parts: SymbolSearchParts = {
    nodes,
    lines,
    columns,
    exported,
    structural,
    nameValues,
    names,
    nameIds,
    relativeFiles,
    fileFields,
    fileIds,
    docs,
    docIds,
    sqlObject,
  };
  const namesakes = groupNamesakes(parts);
  const handleCollisions = namesakes.some((slots) =>
    slots.some((slot, at) => at > 0 && compareHandles(parts, slots[at - 1]!, slot) === 0),
  );
  // The function with the body stands for its signatures, or else the first of them. It answers for every docstring.
  const coveredSignatures = new Uint8Array(nodes.length);
  for (const overloads of groupOverloads(callables, namesakes)) {
    const last = overloads.at(-1)!;
    const shown = callables.get(last)?.role === "implementation" ? last : overloads[0]!;
    for (const slot of overloads) coveredSignatures[slot] = slot === shown ? 0 : 1;
    const docstrings = overloads.flatMap((slot) => nodes[slot]!.docstring ?? []);
    if (docstrings.length) docIds[shown] = docs.push(prepareSearchField(docstrings.join("\n"))) - 1;
  }
  return { ...parts, handleCollisions, coveredSignatures };
}

/** The symbols of one file and one name in the order of the text, where there are several. */
function groupNamesakes(parts: SymbolSearchParts): number[][] {
  const nameCount = parts.names.length;
  const groups = new Map<number, number | number[]>();
  for (let slot = 0; slot < parts.nodes.length; slot += 1) {
    const key = parts.fileIds[slot]! * nameCount + parts.nameIds[slot]!;
    const existing = groups.get(key);
    if (existing === undefined) {
      groups.set(key, slot);
      continue;
    }
    if (typeof existing === "number") groups.set(key, [existing, slot]);
    else existing.push(slot);
  }
  const namesakes = [...groups.values()].filter((group) => typeof group !== "number");
  return namesakes.map((slots) => slots.sort((left, right) => compareHandles(parts, left, right)));
}

/**
 * The declarations of each overloaded function, in the order of the text. Its signatures stand right before its body, so
 * the next declaration of the same callable belongs to them until one has a body.
 */
function groupOverloads(callables: ReadonlyMap<number, CallableIdentity>, namesakes: readonly number[][]): number[][] {
  const groups: number[][] = [];
  for (const slots of namesakes) {
    const open = new Map<string, number[]>();
    for (const slot of slots) {
      const { key, role } = callables.get(slot) ?? {};
      if (!key || (role !== "signature" && role !== "implementation")) continue;
      const group = open.get(key) ?? [];
      group.push(slot);
      if (group.length === 1) groups.push(group);
      if (role === "signature") open.set(key, group);
      else open.delete(key);
    }
  }
  return groups.filter((group) => group.length > 1);
}

/** Orders symbols of one file and one name. Equal ones share a handle, and the handle of an SQL object has no column. */
function compareHandles(parts: SymbolSearchParts, left: number, right: number): number {
  const leftSql = parts.sqlObject[left]!;
  const order = leftSql - parts.sqlObject[right]! || parts.lines[left]! - parts.lines[right]!;
  return order || leftSql ? order : parts.columns[left]! - parts.columns[right]!;
}

/** The handle a symbol result carries: SQL objects and other symbols format differently. */
export function symbolHandleAt(index: SymbolSearchIndex, slot: number): string {
  const node = index.nodes[slot]!;
  const line = index.lines[slot]!;
  const file = index.relativeFiles[index.fileIds[slot]!]!;
  if (index.sqlObject[slot] === 1) return formatAgentSqlHandle({ name: node.name, file, line });
  return formatAgentSymbolHandle({ file, name: node.name, line, column: index.columns[slot]! });
}

/** Symbols that score above zero for a query, in symbol graph order, with what the scores were built from. */
export type SymbolCandidates = {
  readonly index: SymbolSearchIndex;
  readonly slots: readonly number[];
  readonly scores: readonly number[];
  readonly matchedTerms: readonly number[];
  readonly nameMatches: ReadonlyArray<TokenMatch | undefined>;
  readonly fileMatches: ReadonlyArray<TokenMatch | undefined>;
  readonly docMatches: ReadonlyArray<TokenMatch | undefined>;
  readonly structuralScores: ReadonlySet<number> | undefined;
};

const NO_TERMS: readonly string[] = [];

/**
 * Collects the symbols a full scan would keep. A field scores only when a rank token occurs in its compact text
 * (`searchFieldMayMatch`), so testing each distinct name, path, and docstring once selects exactly the symbols
 * whose name, path, or docstring score, with no fuzzy or short-token match left out.
 */
export function collectSymbolCandidates(
  index: SymbolSearchIndex,
  query: SearchQueryTerms,
  includeSqlObjects: boolean,
): SymbolCandidates {
  const { rankTokens } = query;
  const matchHits = (fields: readonly SearchField[]): Array<TokenMatch | undefined> =>
    fields.map((field) =>
      searchFieldMayMatch(field.compact, rankTokens) ? matchSearchField(field, query) : undefined,
    );
  const nameMatches = matchHits(index.names);
  const fileMatches = matchHits(index.fileFields);
  const docMatches = matchHits(index.docs);

  const slots: number[] = [];
  const scores: number[] = [];
  const matchedTerms: number[] = [];
  let structuralScores: Set<number> | undefined;
  for (let slot = 0; slot < index.nodes.length; slot += 1) {
    if (index.coveredSignatures[slot] || (!includeSqlObjects && index.sqlObject[slot] === 1)) continue;
    const nameMatch = nameMatches[index.nameIds[slot]!];
    const fileMatch = fileMatches[index.fileIds[slot]!];
    const docId = index.docIds[slot]!;
    const docMatch = docId >= 0 ? docMatches[docId] : undefined;
    if (!nameMatch && !fileMatch && !docMatch) continue;
    slots.push(slot);
    const exported = index.exported[slot]! * 5;
    const score = (nameMatch?.score ?? 0) * 4 + (fileMatch?.score ?? 0) + (docMatch?.score ?? 0) + exported;
    scores.push(score);
    if (index.structural[slot]) (structuralScores ??= new Set<number>()).add(score);
    matchedTerms.push(
      countMatchedTerms(nameMatch?.matched ?? NO_TERMS, fileMatch?.matched ?? NO_TERMS, docMatch?.matched ?? NO_TERMS),
    );
  }
  return { index, slots, scores, matchedTerms, nameMatches, fileMatches, docMatches, structuralScores };
}

/**
 * Keeps the best `limit` entries of `count` candidates, best first. `compare` orders two candidate positions the way
 * the final ranking orders their results; this is the bounded insertion that ranking uses.
 */
export function selectTopCandidates(
  count: number,
  limit: number,
  compare: (left: number, right: number) => number,
): number[] {
  const top: number[] = [];
  if (limit <= 0) return top;
  for (let candidate = 0; candidate < count; candidate += 1) {
    let insertIndex = top.length;
    while (insertIndex > 0 && compare(candidate, top[insertIndex - 1]!) < 0) insertIndex -= 1;
    if (insertIndex >= limit) continue;
    top.splice(insertIndex, 0, candidate);
    if (top.length > limit) top.pop();
  }
  return top;
}

/** In a group tied on score, prefer stronger name evidence, then put structural properties last. */
export function symbolScoreTieBreak(candidates: SymbolCandidates, position: number): number {
  if (!candidates.structuralScores?.has(candidates.scores[position]!)) return 0;
  const { index, slots, nameMatches } = candidates;
  const slot = slots[position]!;
  const nameScore = nameMatches[index.nameIds[slot]!]?.score ?? 0;
  return nameScore * 2 - index.structural[slot]!;
}

/** Orders bounded candidates the same way as the final result comparator. */
export function selectTopSymbolCandidates(candidates: SymbolCandidates, limit: number): number[] {
  const { index, slots, scores, matchedTerms } = candidates;
  return selectTopCandidates(slots.length, limit, (left, right) => {
    const scoreDelta = scores[right]! - scores[left]!;
    if (scoreDelta !== 0) return scoreDelta;
    const coverageDelta = matchedTerms[right]! - matchedTerms[left]!;
    if (coverageDelta !== 0) return coverageDelta;
    const tieBreak = symbolScoreTieBreak(candidates, right) - symbolScoreTieBreak(candidates, left);
    if (tieBreak) return tieBreak;
    const leftSlot = slots[left]!;
    const rightSlot = slots[right]!;
    const leftName = index.nameIds[leftSlot]!;
    const rightName = index.nameIds[rightSlot]!;
    if (leftName !== rightName) return compareCodeUnits(index.nameValues[leftName]!, index.nameValues[rightName]!);
    const leftFile = index.fileIds[leftSlot]!;
    const rightFile = index.fileIds[rightSlot]!;
    if (leftFile !== rightFile) {
      return compareCodeUnits(index.relativeFiles[leftFile]!, index.relativeFiles[rightFile]!);
    }
    return compareCodeUnits(symbolHandleAt(index, leftSlot), symbolHandleAt(index, rightSlot));
  });
}

/** Files whose relative path scores above zero for a query, in file order. */
export type FileCandidates = {
  readonly table: SearchFileTable;
  readonly slots: readonly number[];
  readonly matches: readonly TokenMatch[];
};

export function collectFileCandidates(table: SearchFileTable, query: SearchQueryTerms): FileCandidates {
  const slots: number[] = [];
  const matches: TokenMatch[] = [];
  for (let slot = 0; slot < table.fields.length; slot += 1) {
    const field = table.fields[slot]!;
    if (!searchFieldMayMatch(field.compact, query.rankTokens)) continue;
    slots.push(slot);
    matches.push(matchSearchField(field, query));
  }
  return { table, slots, matches };
}

/** Orders file candidates like `compareResults` orders their results; the relative path is label, file, and handle. */
export function selectTopFileCandidates(candidates: FileCandidates, limit: number): number[] {
  const { table, slots, matches } = candidates;
  return selectTopCandidates(slots.length, limit, (left, right) => {
    const scoreDelta = matches[right]!.score - matches[left]!.score;
    if (scoreDelta !== 0) return scoreDelta;
    const coverageDelta = matches[right]!.matched.length - matches[left]!.matched.length;
    if (coverageDelta !== 0) return coverageDelta;
    return compareCodeUnits(table.relative[slots[left]!]!, table.relative[slots[right]!]!);
  });
}
