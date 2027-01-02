import fs from "node:fs/promises";
import type { AnalysisSummary } from "../analysis-summary.js";
import {
  findDuplicateContext,
  findDuplicateContextsWithPreparedAnalysis,
  type DuplicateDetectionOptions,
  type DuplicateGroup,
  type DuplicateSuggestion,
  type DuplicateTarget,
} from "../duplicates.js";
import { visitLocals } from "../engine/modules.js";
import { isDeclaredSymbol } from "../indexer/declarations.js";
import { findReferences } from "../indexer/navigation.js";
import type { BuildOptions, ImportBindingRole, ReferenceCoverage, Reference, SymbolDef } from "../indexer/types.js";
import { mapReferenceCoverageFiles } from "../indexer/reference-context.js";
import { getDependencies, getReverseDependencies } from "../graphs/queries.js";
import { getHotspots } from "../graphs/hotspots.js";
import { defNodeId } from "../graphs/symbol-graph.js";
import { type SymbolNode } from "../graphs/symbol-graph.js";
import {
  AGENT_EXPLAIN_CANDIDATE_TEST_LIMIT,
  AGENT_EXPLAIN_CHANGED_FILE_LIMIT,
  AGENT_EXPLAIN_DEFAULT_DEPENDENCY_LIMIT,
  AGENT_EXPLAIN_DEFAULT_SNIPPET_LIMIT,
  AGENT_EXPLAIN_DEFAULT_SYMBOL_LIMIT,
  AGENT_EXPLAIN_DEFAULT_DUPLICATE_LIMIT,
  AGENT_EXPLAIN_FILE_SYMBOL_REF_LIMIT,
  AGENT_EXPLAIN_FORMAT_FOLLOWUP_LIMIT,
  AGENT_EXPLAIN_FORMAT_SYMBOL_LIMIT,
  AGENT_EXPLAIN_MAX_DEPENDENCY_LIMIT,
  AGENT_EXPLAIN_MAX_SNIPPET_LIMIT,
  AGENT_EXPLAIN_MAX_DUPLICATE_LIMIT,
  AGENT_EXPLAIN_MAX_SYMBOL_LIMIT,
  AGENT_EXPLAIN_REVIEW_CONTEXT_CANDIDATE_LIMIT,
  AGENT_EXPLAIN_REVIEW_TASK_LIMIT,
} from "../presentation/bounds.js";
import { buildReviewReport } from "../review.js";
import { isSqlFilePath } from "../languages/sql/classify-sql-file.js";
import { extractSqlFactsFromSource, sqlObjectBaseName } from "../languages/sql/extract-facts.js";
import type { SqlStatementFact } from "../languages/sql/types.js";
import type { Range } from "../types.js";
import { fileIdentityKey, normalizePath } from "../util/paths.js";
import { mapLimit } from "../util/concurrency.js";
import { boundAgentList, defaultAgentLimit, emptyAgentBoundedList, type BoundedAgentList } from "./bounds.js";
import {
  formatAgentFileHandle,
  formatAgentSqlHandle,
  formatAgentSymbolHandle,
  parseAgentChunkHandle,
  parseAgentFileHandle,
  parseAgentGraphHandle,
  parseAgentSqlHandle,
  parseAgentSymbolHandle,
  type AgentSymbolHandle,
} from "./handles.js";
import {
  collectDefinitionFollowUps,
  collectFileFollowUps as collectCommonFileFollowUps,
  isAgentSqlObjectNode,
  normalizeAgentFilePath,
  resolveAgentSnapshotFile,
} from "./normalize.js";
import { nodeIdIn } from "./semantic-symbols.js";
import { createRequestSession, type AgentProjectSnapshot, type AgentSession } from "./session.js";
import { declaredSymbolDef, definitionWithId, localExportIds, symbolDefsInFile } from "./symbol-lookup.js";
import { formatAgentFollowUpAsCli, type AgentFollowUp, toolFollowUp } from "./follow-ups.js";
import { compareStrings } from "../util/strings.js";

export type AgentExplainTarget = {
  root: string;
  target: string;
  buildOptions?: BuildOptions;
  includeChangedContext?: boolean;
  base?: string;
  head?: string;
  maxDependencies?: number;
  maxReferences?: number;
  maxRelatedSqlObjects?: number;
  maxSnippets?: number;
  maxSymbols?: number;
  maxDuplicates?: number;
};

export type AgentExplanationTarget = {
  kind: "file" | "symbol" | "sql_object" | "not_found";
  label: string;
  file?: string;
  range?: Range;
  handle?: string;
};

export type AgentExplanationSymbol = {
  name: string;
  kind: string;
  range: Range;
  exported: boolean;
};

export type AgentExplanationDependency = {
  file: string;
  depth: number;
};

export type AgentExplanationReference = {
  file: string;
  range: Range;
  importBinding?: ImportBindingRole;
};

/**
 * Coverage of the reference search backing `AgentExplanation.references`, mirroring
 * `FindReferencesResult.referenceCoverage`. Absent when no reference search ran (e.g. a
 * file-kind target) or the search itself failed to resolve.
 */
export type AgentExplanationReferenceCoverage = ReferenceCoverage;

export type AgentExplanationSnippet = {
  file: string;
  line: number;
  text: string;
};

export type AgentExplanationSqlObject = {
  name: string;
  kind: string;
  file: string;
  relation: string;
  range?: Range;
};

export type AgentExplanationChangedContext = {
  filesChanged: number;
  symbolsChanged: number;
  risk: string;
  changedFiles: string[];
  reviewTasks: Array<{ id: string; reason: string; summary: string; priority: string }>;
  candidateTests: Array<{ file: string; confidence: string; reason: string }>;
};

export type AgentExplanationDuplicateSide = {
  file: string;
  startLine: number;
  endLine: number;
  tokenCount: number;
  handle: string;
  fileHandle: string;
  chunkHandle: string;
  sqlHandle?: string;
  symbolHandle?: string;
  name?: string;
};

export type AgentExplanationDuplicate = {
  id: string;
  confidence: DuplicateGroup["confidence"];
  cloneType: DuplicateGroup["cloneType"];
  score: number;
  left: AgentExplanationDuplicateSide;
  right: AgentExplanationDuplicateSide;
  rawPairCount: number;
  reasons: string[];
  hint: string;
};

export type AgentExplanation = {
  schemaVersion: 1;
  root: string;
  analysis: AnalysisSummary;
  target: AgentExplanationTarget;
  summary: string[];
  symbols: AgentExplanationSymbol[];
  dependencies: AgentExplanationDependency[];
  reverseDependencies: AgentExplanationDependency[];
  references: AgentExplanationReference[];
  referenceCoverage?: AgentExplanationReferenceCoverage;
  relatedSqlObjects: AgentExplanationSqlObject[];
  duplicates: AgentExplanationDuplicate[];
  snippets: AgentExplanationSnippet[];
  hotspots: Array<{ file: string; fanIn: number; fanOut: number; score: number }>;
  followUps: AgentFollowUp[];
  limits: {
    symbols: number;
    dependencies: number;
    references: number;
    relatedSqlObjects: number;
    duplicates: number;
    snippets: number;
  };
  omittedCounts: {
    symbols: number;
    dependencies: number;
    reverseDependencies: number;
    references: number;
    relatedSqlObjects: number;
    duplicates: number;
    snippets: number;
  };
  omittedCountsLowerBounds: {
    references: boolean;
  };
  changedContext?: AgentExplanationChangedContext;
};

type ReferenceContext = {
  references: BoundedAgentList<AgentExplanationReference>;
  snippets: BoundedAgentList<AgentExplanationSnippet>;
  referencesOmittedLowerBound: boolean;
  referenceCoverage: AgentExplanationReferenceCoverage | undefined;
};

type ResolvedExplainTarget =
  | { kind: "file"; file: string }
  | { kind: "symbol"; def: SymbolDef; node?: SymbolNode }
  | { kind: "sql_object"; def: SymbolDef; node?: SymbolNode }
  | { kind: "not_found"; label: string };

const SQL_FACT_READ_CONCURRENCY = 32;
const AGENT_DUPLICATE_MAX_PAIRS = 20_000;
const AGENT_EXPLAIN_REFERENCE_COLLECTION_MULTIPLIER = 10;

export async function explainCodegraphTarget(request: AgentExplainTarget): Promise<AgentExplanation> {
  const session = createRequestSession(request);
  return await explainCodegraphTargetWithSession(session, request);
}

export async function explainCodegraphTargetWithSession(
  session: AgentSession,
  request: AgentExplainTarget,
): Promise<AgentExplanation> {
  const snapshot = await session.loadProject();
  const resolved = resolveTarget(snapshot, request.target);
  return await buildExplanation(snapshot, resolved, request, session);
}

/**
 * Resolve the same target as explain without collecting references, duplicates, or related SQL.
 */
export async function resolveCodegraphTargetWithSession(
  session: AgentSession,
  request: { target: string },
): Promise<AgentExplanationTarget> {
  const snapshot = await session.loadProject();
  const resolved = resolveTarget(snapshot, request.target);
  if (resolved.kind === "not_found") {
    return { kind: "not_found", label: resolved.label };
  }
  const file = resolved.kind === "file" ? resolved.file : normalizePath(resolved.def.file);
  const relFile = normalizeAgentFilePath(snapshot.root, file);
  return explainTarget(snapshot, resolved, relFile);
}

/** The `references` section of an explanation, with the reference limit it applied. */
export type AgentExplanationReferences = {
  references: AgentExplanationReference[];
  limit: number;
  omitted: number;
  referenceCoverage?: AgentExplanationReferenceCoverage;
};

/**
 * The `references` section of `explainCodegraphTargetWithSession`. A portable symbol handle that names a definition
 * outside SQL files needs only the reference search, so it skips the detailed symbol graph, the duplicate analysis,
 * and every other section; any other target takes the full explanation.
 */
export async function explainTargetReferencesWithSession(
  session: AgentSession,
  request: AgentExplainTarget,
): Promise<AgentExplanationReferences> {
  const direct = await collectSymbolHandleReferences(session, request);
  if (direct) return direct;
  const explanation = await explainCodegraphTargetWithSession(session, request);
  return {
    references: explanation.references,
    limit: explanation.limits.references,
    omitted: explanation.omittedCounts.references,
    ...(explanation.referenceCoverage ? { referenceCoverage: explanation.referenceCoverage } : {}),
  };
}

async function collectSymbolHandleReferences(
  session: AgentSession,
  request: AgentExplainTarget,
): Promise<AgentExplanationReferences | undefined> {
  const parsed = parseAgentSymbolHandle(request.target);
  if (!parsed) return undefined;
  const snapshot = await session.loadProject({ symbolGraph: "skip" });
  // Resolution tries a project file first, then the handle's file; either failing leaves the answer to the full path.
  if (resolveAgentSnapshotFile(snapshot, request.target)) return undefined;
  const file = resolveAgentSnapshotFile(snapshot, parsed.file);
  if (!file) return undefined;
  const def = findHandleDefinition(snapshot, parsed, file);
  if (!def) return undefined;
  const { maxReferences, maxSnippets } = explainReferenceLimits(request);
  const context = await collectReferenceContext(snapshot, def, maxReferences, maxSnippets, false);
  return {
    references: context.references.items,
    limit: maxReferences,
    omitted: context.references.omitted,
    ...(context.referenceCoverage ? { referenceCoverage: context.referenceCoverage } : {}),
  };
}

/** The reference and snippet limits an explanation applies; the search collects a multiple of the larger. */
function explainReferenceLimits(request: AgentExplainTarget): { maxReferences: number; maxSnippets: number } {
  return {
    maxReferences: defaultAgentLimit(
      request.maxReferences ?? request.maxDependencies,
      AGENT_EXPLAIN_DEFAULT_DEPENDENCY_LIMIT,
      AGENT_EXPLAIN_MAX_DEPENDENCY_LIMIT,
    ),
    maxSnippets: defaultAgentLimit(
      request.maxSnippets,
      AGENT_EXPLAIN_DEFAULT_SNIPPET_LIMIT,
      AGENT_EXPLAIN_MAX_SNIPPET_LIMIT,
    ),
  };
}

export function formatAgentExplanation(explanation: AgentExplanation): string {
  const lines = [
    `${explanation.target.kind}: ${explanation.target.label}`,
    `Analysis: ${explanation.analysis.label}`,
    ...explanation.summary.map((entry) => `- ${entry}`),
  ];
  if (explanation.symbols.length) {
    lines.push(
      `symbols: ${explanation.symbols
        .map((symbol) => symbol.name)
        .slice(0, AGENT_EXPLAIN_FORMAT_SYMBOL_LIMIT)
        .join(", ")}`,
    );
  }
  if (explanation.dependencies.length) {
    lines.push(`deps: ${explanation.dependencies.map((entry) => entry.file).join(", ")}`);
  }
  if (explanation.reverseDependencies.length) {
    lines.push(`rdeps: ${explanation.reverseDependencies.map((entry) => entry.file).join(", ")}`);
  }
  if (explanation.followUps.length) {
    lines.push(
      "follow-ups:",
      ...explanation.followUps
        .slice(0, AGENT_EXPLAIN_FORMAT_FOLLOWUP_LIMIT)
        .map((followUp) => `  ${formatAgentFollowUpAsCli(followUp)}`),
    );
  }
  return lines.join("\n");
}

function resolveTarget(snapshot: AgentProjectSnapshot, target: string): ResolvedExplainTarget {
  const fileHandle = parseAgentFileHandle(target);
  const chunkHandle = parseAgentChunkHandle(target);
  const graphHandle = parseAgentGraphHandle(target);
  const fileTarget = fileHandle?.file ?? chunkHandle?.file ?? graphHandle?.file ?? target;
  const file = resolveAgentSnapshotFile(snapshot, fileTarget);
  if (file) return { kind: "file", file };

  if (target.startsWith("symbol:")) {
    const resolvedSymbolHandle = resolveSymbolHandle(snapshot, target);
    if (resolvedSymbolHandle) return resolvedSymbolHandle;
  }

  if (target.startsWith("sql:")) {
    const resolvedSqlHandle = resolveSqlHandle(snapshot, target);
    if (resolvedSqlHandle) return resolvedSqlHandle;
  }

  const exactSymbol = findSymbolByName(snapshot, target, false);
  if (exactSymbol) return exactSymbol;

  const sqlObject = findSqlObjectByName(snapshot, target);
  if (sqlObject) return sqlObject;

  // A table comes before a column or a variable of its name.
  const sqlSymbol = findSymbolByName(snapshot, target, true);
  if (sqlSymbol) return sqlSymbol;

  return { kind: "not_found", label: target };
}

function resolveSymbolHandle(
  snapshot: AgentProjectSnapshot,
  handle: string,
): Extract<ResolvedExplainTarget, { kind: "symbol" }> | null {
  const parsed = parseAgentSymbolHandle(handle);
  if (parsed) {
    const file = resolveAgentSnapshotFile(snapshot, parsed.file);
    if (!file) return null;
    const def = findHandleDefinition(snapshot, parsed, file);
    if (def) return symbolTarget(def, snapshot.symbolGraph.nodes.get(nodeIdIn(snapshot, def)));
    for (const node of snapshot.symbolGraph.nodes.values()) {
      if (node.name !== parsed.name || isAgentSqlObjectNode(node) || normalizePath(node.file) !== file) continue;
      const nodeDef = declaredSymbolDef(snapshot, node.id);
      if (!nodeDef) continue;
      if (nodeDef.range.start.line !== parsed.line || nodeDef.range.start.column !== parsed.column) continue;
      return symbolTarget(nodeDef, node);
    }
    return null;
  }

  const id = handle.slice("symbol:".length);
  const def = declaredSymbolDef(snapshot, id);
  return def ? symbolTarget(def, snapshot.symbolGraph.nodes.get(id)) : null;
}

/** The first definition that a portable symbol handle names in its file. SQL objects have handles of their own. */
function findHandleDefinition(
  snapshot: AgentProjectSnapshot,
  parsed: AgentSymbolHandle,
  file: string,
): SymbolDef | null {
  for (const { def } of symbolDefsInFile(snapshot, file)) {
    if (isAgentSqlObjectNode(def)) continue;
    if (def.localName !== parsed.name) continue;
    if (def.range.start.line !== parsed.line || def.range.start.column !== parsed.column) continue;
    return def;
  }
  return null;
}

function resolveSqlHandle(
  snapshot: AgentProjectSnapshot,
  handle: string,
): Extract<ResolvedExplainTarget, { kind: "sql_object" }> | null {
  const parsed = parseAgentSqlHandle(handle);
  if (!parsed) return null;

  for (const node of snapshot.symbolGraph.nodes.values()) {
    if (node.name !== parsed.name || !isAgentSqlObjectNode(node)) continue;
    if (normalizeAgentFilePath(snapshot.root, node.file) !== parsed.file) continue;
    const def = definitionWithId(snapshot, node.id);
    if (def?.range.start.line === parsed.line) return { kind: "sql_object", def, node };
  }
  return null;
}

/** A symbol with a name that is no SQL object, either in SQL files or in all others. */
function findSymbolByName(
  snapshot: AgentProjectSnapshot,
  name: string,
  isInSql: boolean,
): Extract<ResolvedExplainTarget, { kind: "symbol" }> | null {
  // A Swift extension header carries the type's name but names no symbol: the type it extends is the answer.
  const namesSymbol = (node: SymbolNode): boolean => {
    if (isAgentSqlObjectNode(node) || node.name !== name) return false;
    if (isSqlFilePath(node.file, snapshot.index.languageExtensions) !== isInSql) return false;
    const def = definitionWithId(snapshot, node.id);
    return !def || isDeclaredSymbol(def);
  };
  const matches = [...snapshot.symbolGraph.nodes.values()].filter(namesSymbol).sort(compareSymbolNodes);
  const node = matches[0];
  if (node) {
    const def = definitionWithId(snapshot, node.id);
    if (def) return symbolTarget(def, node);
  }

  const defMatches: SymbolDef[] = [];
  for (const module of snapshot.index.byFile.values()) {
    if (isInSql || isSqlFilePath(module.file, snapshot.index.languageExtensions)) continue;
    visitLocals(
      module,
      (def) => {
        if (isDeclaredSymbol(def)) defMatches.push(def);
      },
      (localName) => localName === name,
    );
  }
  const first = defMatches.sort(compareSymbolDefs)[0];
  const def = first && definitionWithId(snapshot, defNodeId(first));
  return def ? symbolTarget(def, snapshot.symbolGraph.nodes.get(nodeIdIn(snapshot, def))) : null;
}

function findSqlObjectByName(
  snapshot: AgentProjectSnapshot,
  name: string,
): Extract<ResolvedExplainTarget, { kind: "sql_object" }> | null {
  const exactMatches = [...snapshot.symbolGraph.nodes.values()]
    .filter((node) => isAgentSqlObjectNode(node) && node.name === name)
    .sort(compareSymbolNodes);
  const exactNode = exactMatches[0];
  if (exactNode) {
    const def = definitionWithId(snapshot, exactNode.id);
    return def ? { kind: "sql_object", def, node: exactNode } : null;
  }

  if (name.includes(".")) return null;

  const matches = [...snapshot.symbolGraph.nodes.values()]
    .filter((node) => isAgentSqlObjectNode(node) && basename(node.name) === name)
    .sort(compareSymbolNodes);
  if (matches.length !== 1) return null;
  const node = matches[0];
  if (!node) return null;
  const def = definitionWithId(snapshot, node.id);
  return def ? { kind: "sql_object", def, node } : null;
}

function symbolTarget(
  def: SymbolDef,
  node: SymbolNode | undefined,
): Extract<ResolvedExplainTarget, { kind: "symbol" }> {
  return {
    kind: "symbol",
    def,
    ...(node ? { node } : {}),
  };
}

function compareSymbolDefs(left: SymbolDef, right: SymbolDef): number {
  const fileDelta = compareStrings(left.file, right.file);
  if (fileDelta !== 0) return fileDelta;
  const lineDelta = left.range.start.line - right.range.start.line;
  if (lineDelta !== 0) return lineDelta;
  return compareStrings(left.localName, right.localName);
}

function compareSymbolNodes(left: SymbolNode, right: SymbolNode): number {
  const nameDelta = compareStrings(left.name, right.name);
  if (nameDelta !== 0) return nameDelta;
  return compareStrings(left.file, right.file);
}

function basename(name: string): string {
  const parts = name.split(".");
  return parts[parts.length - 1] ?? name;
}

async function buildExplanation(
  snapshot: AgentProjectSnapshot,
  resolved: ResolvedExplainTarget,
  request: AgentExplainTarget,
  session: AgentSession,
): Promise<AgentExplanation> {
  const maxDependencies = defaultAgentLimit(
    request.maxDependencies,
    AGENT_EXPLAIN_DEFAULT_DEPENDENCY_LIMIT,
    AGENT_EXPLAIN_MAX_DEPENDENCY_LIMIT,
  );
  const { maxReferences, maxSnippets } = explainReferenceLimits(request);
  const maxRelatedSqlObjects = defaultAgentLimit(
    request.maxRelatedSqlObjects ?? request.maxDependencies,
    AGENT_EXPLAIN_DEFAULT_DEPENDENCY_LIMIT,
    AGENT_EXPLAIN_MAX_DEPENDENCY_LIMIT,
  );
  const maxSymbols = defaultAgentLimit(
    request.maxSymbols,
    AGENT_EXPLAIN_DEFAULT_SYMBOL_LIMIT,
    AGENT_EXPLAIN_MAX_SYMBOL_LIMIT,
  );
  const maxDuplicates = defaultAgentLimit(
    request.maxDuplicates,
    AGENT_EXPLAIN_DEFAULT_DUPLICATE_LIMIT,
    AGENT_EXPLAIN_MAX_DUPLICATE_LIMIT,
  );

  if (resolved.kind === "not_found") {
    return emptyExplanation(snapshot, {
      kind: "not_found",
      label: resolved.label,
    });
  }

  const file = resolved.kind === "file" ? resolved.file : normalizePath(resolved.def.file);
  const relFile = normalizeAgentFilePath(snapshot.root, file);
  const allSymbols = collectFileSymbols(snapshot, file);
  const boundedSymbols = boundAgentList(allSymbols, maxSymbols);
  const dependencies = collectDependencies(snapshot, file, maxDependencies, "forward");
  const reverseDependencies = collectDependencies(snapshot, file, maxDependencies, "reverse");
  const hotspots = collectTargetHotspots(snapshot, file);
  const referenceContext =
    resolved.kind === "file"
      ? emptyReferenceContext()
      : await collectReferenceContext(snapshot, resolved.def, maxReferences, maxSnippets, true);
  const references = referenceContext.references;
  const snippets = referenceContext.snippets;
  const relatedSqlObjects = await collectRelatedSqlObjects(snapshot, resolved, file, maxRelatedSqlObjects);
  const duplicates = await collectDuplicateContext(snapshot, session, resolved, relFile, maxDuplicates);
  const followUps = collectFollowUps(snapshot, resolved, boundedSymbols.items, relFile, duplicates.items);
  const changedContext = await collectChangedContext(request);

  return {
    schemaVersion: 1,
    root: snapshot.root,
    analysis: snapshot.analysis,
    target: explainTarget(snapshot, resolved, relFile),
    summary: buildSummary(
      resolved,
      relFile,
      allSymbols.length,
      dependencies.items,
      reverseDependencies.items,
      references.items,
      relatedSqlObjects.items,
    ),
    symbols: boundedSymbols.items,
    dependencies: dependencies.items,
    reverseDependencies: reverseDependencies.items,
    references: references.items,
    ...(referenceContext.referenceCoverage ? { referenceCoverage: referenceContext.referenceCoverage } : {}),
    relatedSqlObjects: relatedSqlObjects.items,
    duplicates: duplicates.items,
    snippets: snippets.items,
    hotspots,
    followUps,
    limits: {
      symbols: maxSymbols,
      dependencies: maxDependencies,
      references: maxReferences,
      relatedSqlObjects: maxRelatedSqlObjects,
      duplicates: maxDuplicates,
      snippets: maxSnippets,
    },
    omittedCounts: {
      symbols: boundedSymbols.omitted,
      dependencies: dependencies.omitted,
      reverseDependencies: reverseDependencies.omitted,
      references: references.omitted,
      relatedSqlObjects: relatedSqlObjects.omitted,
      duplicates: duplicates.omitted,
      snippets: snippets.omitted,
    },
    omittedCountsLowerBounds: {
      references: referenceContext.referencesOmittedLowerBound,
    },
    ...(changedContext ? { changedContext } : {}),
  };
}

function emptyExplanation(snapshot: AgentProjectSnapshot, target: AgentExplanationTarget): AgentExplanation {
  return {
    schemaVersion: 1,
    root: snapshot.root,
    analysis: snapshot.analysis,
    target,
    summary: [`No indexed target resolved for ${target.label}.`],
    symbols: [],
    dependencies: [],
    reverseDependencies: [],
    references: [],
    relatedSqlObjects: [],
    duplicates: [],
    snippets: [],
    hotspots: [],
    followUps: [toolFollowUp("search", { query: target.label })],
    limits: {
      symbols: AGENT_EXPLAIN_DEFAULT_SYMBOL_LIMIT,
      dependencies: AGENT_EXPLAIN_DEFAULT_DEPENDENCY_LIMIT,
      references: AGENT_EXPLAIN_DEFAULT_DEPENDENCY_LIMIT,
      relatedSqlObjects: AGENT_EXPLAIN_DEFAULT_DEPENDENCY_LIMIT,
      duplicates: AGENT_EXPLAIN_DEFAULT_DUPLICATE_LIMIT,
      snippets: AGENT_EXPLAIN_DEFAULT_SNIPPET_LIMIT,
    },
    omittedCounts: {
      symbols: 0,
      dependencies: 0,
      reverseDependencies: 0,
      references: 0,
      relatedSqlObjects: 0,
      duplicates: 0,
      snippets: 0,
    },
    omittedCountsLowerBounds: {
      references: false,
    },
  };
}

function explainTarget(
  snapshot: AgentProjectSnapshot,
  resolved: Exclude<ResolvedExplainTarget, { kind: "not_found" }>,
  relFile: string,
): AgentExplanationTarget {
  if (resolved.kind === "file") {
    return {
      kind: "file",
      label: relFile,
      file: relFile,
      handle: formatAgentFileHandle({ file: relFile }),
    };
  }

  const nodeName = resolved.node?.name ?? resolved.def.localName;
  if (resolved.kind === "sql_object") {
    return {
      kind: "sql_object",
      label: nodeName,
      file: relFile,
      range: resolved.def.range,
      handle: formatAgentSqlHandle({ name: nodeName, file: relFile, line: resolved.def.range.start.line }),
    };
  }

  return {
    kind: "symbol",
    label: nodeName,
    file: relFile,
    range: resolved.def.range,
    handle: formatAgentSymbolHandle({
      file: relFile,
      name: nodeName,
      line: resolved.def.range.start.line,
      column: resolved.def.range.start.column,
    }),
  };
}

function collectFileSymbols(snapshot: AgentProjectSnapshot, file: string): AgentExplanationSymbol[] {
  const moduleIndex = snapshot.index.byFile.get(fileIdentityKey(file));
  if (!moduleIndex) return [];
  const exportedIds = localExportIds(moduleIndex);
  const symbols: AgentExplanationSymbol[] = [];
  visitLocals(
    moduleIndex,
    (local) => {
      if (!isDeclaredSymbol(local)) return;
      symbols.push({
        name: local.localName,
        kind: local.kind,
        range: local.range,
        exported: exportedIds.has(defNodeId(local)),
      });
    },
    undefined,
    "outline",
  );
  return symbols.sort((left, right) => {
    const lineDelta = left.range.start.line - right.range.start.line;
    if (lineDelta !== 0) return lineDelta;
    return compareStrings(left.name, right.name);
  });
}

function collectDependencies(
  snapshot: AgentProjectSnapshot,
  file: string,
  limit: number,
  direction: "forward" | "reverse",
): BoundedAgentList<AgentExplanationDependency> {
  const startFile = normalizePath(file);
  const dependencies =
    direction === "forward"
      ? getDependencies(snapshot.fileGraph, startFile, { depth: 1 })
      : getReverseDependencies(snapshot.fileGraph, startFile, { depth: 1 });
  const sortedDependencies = dependencies
    .map((dependency) => ({
      file: normalizeAgentFilePath(snapshot.root, dependency.file),
      depth: dependency.depth,
    }))
    .sort(compareDependencies);
  return boundAgentList(sortedDependencies, limit);
}

function compareDependencies(left: AgentExplanationDependency, right: AgentExplanationDependency): number {
  const depthDelta = left.depth - right.depth;
  if (depthDelta !== 0) return depthDelta;
  return compareStrings(left.file, right.file);
}

async function collectDuplicateContext(
  snapshot: AgentProjectSnapshot,
  session: AgentSession,
  resolved: Exclude<ResolvedExplainTarget, { kind: "not_found" }>,
  relFile: string,
  limit: number,
): Promise<BoundedAgentList<AgentExplanationDuplicate>> {
  if (resolved.kind === "sql_object") return emptyAgentBoundedList();
  const target =
    resolved.kind === "file"
      ? { file: relFile }
      : {
          file: relFile,
          startLine: resolved.def.range.start.line,
          endLine: resolved.def.range.end.line,
        };
  const options: DuplicateDetectionOptions = {
    projectRoot: snapshot.root,
    minConfidence: "medium",
    includeSameFile: true,
    limit,
    maxPairs: AGENT_DUPLICATE_MAX_PAIRS,
  };
  // The session prepares the duplicate analysis once, so a call that waited for it reuses it instead of scanning again.
  const analysis = await session.loadDuplicateAnalysis?.();
  const result = analysis
    ? (await findDuplicateContextsWithPreparedAnalysis(analysis, [target], options))[0]!
    : await findDuplicateContext(snapshot.index, target, options);
  return {
    items: result.groups.map((group) => summarizeDuplicateGroup(group, result.target)),
    omitted: result.omittedCounts.groups + result.omittedCounts.candidatePairs,
  };
}

function summarizeDuplicateSide(side: DuplicateGroup["primaryLeft"]): AgentExplanationDuplicateSide {
  return {
    file: side.file,
    startLine: side.startLine,
    endLine: side.endLine,
    tokenCount: side.tokenCount,
    handle: side.handle,
    fileHandle: side.fileHandle,
    chunkHandle: side.chunkHandle,
    ...(side.sqlHandle !== undefined ? { sqlHandle: side.sqlHandle } : {}),
    ...(side.symbolHandle !== undefined ? { symbolHandle: side.symbolHandle } : {}),
    ...(side.name !== undefined ? { name: side.name } : {}),
  };
}

function duplicateRepairHint(group: DuplicateGroup): string {
  if (group.cloneType === "exact" || group.cloneType === "renamed") {
    return "Possible extraction candidate; verify behavior before refactoring.";
  }
  return "Check related duplicate implementation for drift.";
}

function duplicateUnitTouchesTarget(side: DuplicateGroup["primaryLeft"], target: DuplicateTarget): boolean {
  if (side.file !== target.file) return false;
  if (target.startLine === undefined) return true;
  const targetEndLine = target.endLine ?? target.startLine;
  return side.startLine <= targetEndLine && target.startLine <= side.endLine;
}

function duplicatePairForTarget(
  group: DuplicateGroup,
  target: DuplicateTarget,
): Pick<DuplicateSuggestion, "left" | "right"> {
  if (duplicateUnitTouchesTarget(group.primaryLeft, target) || duplicateUnitTouchesTarget(group.primaryRight, target)) {
    return { left: group.primaryLeft, right: group.primaryRight };
  }
  return (
    group.variants.find(
      (variant) =>
        duplicateUnitTouchesTarget(variant.left, target) || duplicateUnitTouchesTarget(variant.right, target),
    ) ?? { left: group.primaryLeft, right: group.primaryRight }
  );
}

function summarizeDuplicateGroup(group: DuplicateGroup, target: DuplicateTarget): AgentExplanationDuplicate {
  const pair = duplicatePairForTarget(group, target);
  return {
    id: group.id,
    confidence: group.confidence,
    cloneType: group.cloneType,
    score: group.score,
    left: summarizeDuplicateSide(pair.left),
    right: summarizeDuplicateSide(pair.right),
    rawPairCount: group.rawPairCount,
    reasons: group.reasons,
    hint: duplicateRepairHint(group),
  };
}

function collectTargetHotspots(
  snapshot: AgentProjectSnapshot,
  file: string,
): Array<{ file: string; fanIn: number; fanOut: number; score: number }> {
  const normalizedFile = normalizePath(file);
  return getHotspots(snapshot.fileGraph, { limit: snapshot.files.length })
    .filter((hotspot) => normalizePath(hotspot.file) === normalizedFile)
    .map((hotspot) => ({
      file: normalizeAgentFilePath(snapshot.root, hotspot.file),
      fanIn: hotspot.fanIn,
      fanOut: hotspot.fanOut,
      score: hotspot.score,
    }));
}

async function collectReferenceContext(
  snapshot: AgentProjectSnapshot,
  def: SymbolDef,
  referenceLimit: number,
  snippetLimit: number,
  includeSnippets: boolean,
): Promise<ReferenceContext> {
  const displayLimit = Math.max(referenceLimit, snippetLimit);
  if (displayLimit <= 0) {
    return emptyReferenceContext();
  }
  const collectionLimit = displayLimit * AGENT_EXPLAIN_REFERENCE_COLLECTION_MULTIPLIER;
  const result = await findReferences(
    snapshot.index,
    { def },
    {
      ...(includeSnippets ? { context: "line" as const } : {}),
      maxReferences: collectionLimit,
    },
  );
  if (result.status !== "ok") return emptyReferenceContext();

  const references = result.references
    .map((reference) => ({
      file: normalizeAgentFilePath(snapshot.root, reference.file),
      range: reference.range,
      ...(reference.via?.importBinding ? { importBinding: reference.via.importBinding } : {}),
    }))
    .sort((left, right) => {
      const fileDelta = compareStrings(left.file, right.file);
      if (fileDelta !== 0) return fileDelta;
      return left.range.start.line - right.range.start.line;
    });
  const boundedReferences = boundAgentList(references, referenceLimit);

  const referencesWithContext = result.references.filter((reference) => reference.context !== undefined);
  const snippets = referencesWithContext
    .map((reference) => snippetFromReference(snapshot, reference))
    .sort((left, right) => {
      const fileDelta = compareStrings(left.file, right.file);
      if (fileDelta !== 0) return fileDelta;
      return left.line - right.line;
    });
  const boundedSnippets = boundAgentList(snippets, snippetLimit);

  return {
    references: boundedReferences,
    snippets: boundedSnippets,
    // Core now reports `truncated` exactly (it probes one past `maxReferences` internally), so
    // reuse that signal instead of guessing from a boundary count: a returned length that merely
    // happens to equal `collectionLimit` is not by itself evidence of truncation.
    referencesOmittedLowerBound:
      Boolean(result.referenceCoverage.reasons?.includes("truncated")) && boundedReferences.omitted > 0,
    referenceCoverage: normalizeReferenceCoverage(snapshot, result.referenceCoverage),
  };
}

function normalizeReferenceCoverage(
  snapshot: AgentProjectSnapshot,
  coverage: AgentExplanationReferenceCoverage | undefined,
): AgentExplanationReferenceCoverage | undefined {
  if (!coverage) return undefined;
  return mapReferenceCoverageFiles(coverage, (file) => normalizeAgentFilePath(snapshot.root, file));
}

function snippetFromReference(snapshot: AgentProjectSnapshot, reference: Reference): AgentExplanationSnippet {
  return {
    file: normalizeAgentFilePath(snapshot.root, reference.file),
    line: reference.range.start.line,
    text: reference.context ?? "",
  };
}

async function collectRelatedSqlObjects(
  snapshot: AgentProjectSnapshot,
  resolved: Exclude<ResolvedExplainTarget, { kind: "not_found" }>,
  file: string,
  limit: number,
): Promise<BoundedAgentList<AgentExplanationSqlObject>> {
  if (resolved.kind !== "sql_object" && !isSqlFilePath(file, snapshot.index.languageExtensions)) {
    return emptyAgentBoundedList();
  }

  const sqlObjects = collectSqlObjectNodes(snapshot);
  const targetName = resolved.kind === "sql_object" ? (resolved.node?.name ?? resolved.def.localName) : undefined;
  const related = new Map<string, AgentExplanationSqlObject>();
  const addRelated = (object: SqlObjectNodeInfo, relation: string): void => {
    const entry: AgentExplanationSqlObject = {
      name: object.name,
      kind: object.kind,
      file: normalizeAgentFilePath(snapshot.root, object.file),
      relation,
      ...(object.def ? { range: object.def.range } : {}),
    };
    related.set(`${entry.relation}:${entry.file}:${entry.name}`, entry);
  };

  const normalizedFile = normalizePath(file);
  if (!targetName) {
    for (const object of sqlObjects) {
      if (normalizePath(object.file) === normalizedFile) addRelated(object, "same_file");
    }
  } else {
    for (const object of sqlObjects) {
      if (normalizePath(object.file) === normalizedFile && !sqlObjectNamesEquivalent(object.name, targetName)) {
        addRelated(object, "same_file");
      }
    }
    await addRelatedSqlObjectsFromFacts(snapshot, sqlObjects, targetName, addRelated);
  }

  const matches = [...related.values()].sort((left, right) => {
    const relationDelta = sqlRelationRank(left.relation) - sqlRelationRank(right.relation);
    if (relationDelta !== 0) return relationDelta;
    const fileDelta = compareStrings(left.file, right.file);
    if (fileDelta !== 0) return fileDelta;
    return compareStrings(left.name, right.name);
  });
  return boundAgentList(matches, limit);
}

type SqlObjectNodeInfo = {
  id: string;
  name: string;
  kind: string;
  file: string;
  def?: SymbolDef;
};

function collectSqlObjectNodes(snapshot: AgentProjectSnapshot): SqlObjectNodeInfo[] {
  return [...snapshot.symbolGraph.nodes.values()]
    .filter((node) => isAgentSqlObjectNode(node))
    .map((node) => {
      const base = {
        id: node.id,
        name: node.name,
        kind: node.kind,
        file: normalizePath(node.file),
      };
      const def = definitionWithId(snapshot, node.id);
      return def ? { ...base, def } : base;
    });
}

function sqlObjectNamesEquivalent(candidate: string, target: string): boolean {
  const normalizedCandidate = candidate.toLowerCase();
  const normalizedTarget = target.toLowerCase();
  if (normalizedCandidate === normalizedTarget) return true;
  if (candidate.includes(".") && target.includes(".")) return false;
  return sqlObjectBaseName(candidate).toLowerCase() === sqlObjectBaseName(target).toLowerCase();
}

function findSqlObjectsByReferenceName(
  sqlObjects: readonly SqlObjectNodeInfo[],
  objectName: string,
): SqlObjectNodeInfo[] {
  const normalizedName = objectName.toLowerCase();
  const exact = sqlObjects.filter((candidate) => candidate.name.toLowerCase() === normalizedName);
  if (exact.length) return exact;
  const baseName = sqlObjectBaseName(objectName).toLowerCase();
  const basenameMatches = sqlObjects.filter(
    (candidate) => sqlObjectBaseName(candidate.name).toLowerCase() === baseName,
  );
  return basenameMatches.length === 1 ? basenameMatches : [];
}

function referenceTargetsSqlName(
  sqlObjects: readonly SqlObjectNodeInfo[],
  referenceName: string,
  targetName: string,
): boolean {
  return findSqlObjectsByReferenceName(sqlObjects, referenceName).some((candidate) =>
    sqlObjectNamesEquivalent(candidate.name, targetName),
  );
}

async function addRelatedSqlObjectsFromFacts(
  snapshot: AgentProjectSnapshot,
  sqlObjects: SqlObjectNodeInfo[],
  targetName: string,
  addRelated: (object: SqlObjectNodeInfo, relation: string) => void,
): Promise<void> {
  const factsByFile = await collectSqlFacts(snapshot);
  for (const facts of factsByFile.values()) {
    for (const statementFacts of sqlStatementFactGroups(facts)) {
      const definitions = statementFacts.filter(isSqlDefinitionFact);
      const references = statementFacts.filter(isSqlReferenceFact);
      const statementDefinesTarget = definitions.some(
        (fact) => fact.objectName !== null && sqlObjectNamesEquivalent(fact.objectName, targetName),
      );
      const referencesToTarget = references.filter(
        (fact) => fact.objectName !== null && referenceTargetsSqlName(sqlObjects, fact.objectName, targetName),
      );

      if (statementDefinesTarget) {
        for (const reference of references) {
          if (!reference.objectName) continue;
          for (const object of findSqlObjectsByReferenceName(sqlObjects, reference.objectName)) {
            addRelated(object, `outgoing:${reference.kind}`);
          }
        }
      }

      for (const reference of referencesToTarget) {
        for (const definition of definitions) {
          if (!definition.objectName) continue;
          for (const object of findSqlObjectsByReferenceName(sqlObjects, definition.objectName)) {
            addRelated(object, `incoming:${reference.kind}`);
          }
        }
      }
    }
  }
}

async function collectSqlFacts(snapshot: AgentProjectSnapshot): Promise<Map<string, SqlStatementFact[]>> {
  const sqlFiles = snapshot.files
    .filter((file) => isSqlFilePath(file, snapshot.index.languageExtensions))
    .sort((left, right) => compareStrings(left, right));
  const entries = await mapLimit(sqlFiles, SQL_FACT_READ_CONCURRENCY, async (file) => {
    const facts = extractSqlFactsFromSource(file, await fs.readFile(file, "utf8"));
    return [file, facts] as const;
  });
  return new Map(entries);
}

function sqlStatementFactGroups(facts: readonly SqlStatementFact[]): SqlStatementFact[][] {
  const groups = new Map<string, SqlStatementFact[]>();
  for (const fact of facts) {
    const key = `${fact.filePath}:${fact.startLine}:${fact.endLine}:${fact.statementText}`;
    const group = groups.get(key);
    if (group) group.push(fact);
    else groups.set(key, [fact]);
  }
  return [...groups.values()];
}

function isSqlDefinitionFact(fact: SqlStatementFact): boolean {
  return (
    fact.kind === "defines_table" ||
    fact.kind === "defines_view" ||
    fact.kind === "defines_index" ||
    fact.kind === "defines_routine"
  );
}

function isSqlReferenceFact(fact: SqlStatementFact): boolean {
  return (
    fact.kind === "alters_table" ||
    fact.kind === "drops_object" ||
    fact.kind === "reads_from" ||
    fact.kind === "writes_to" ||
    fact.kind === "joins" ||
    fact.kind === "references_object" ||
    fact.kind === "renames_object"
  );
}

function sqlRelationRank(relation: string): number {
  if (relation.startsWith("incoming:")) return 0;
  if (relation.startsWith("outgoing:")) return 1;
  if (relation === "same_file") return 2;
  return 3;
}

function emptyReferenceContext(): ReferenceContext {
  return {
    references: emptyAgentBoundedList(),
    snippets: emptyAgentBoundedList(),
    referencesOmittedLowerBound: false,
    referenceCoverage: undefined,
  };
}

function collectFollowUps(
  snapshot: AgentProjectSnapshot,
  resolved: Exclude<ResolvedExplainTarget, { kind: "not_found" }>,
  symbols: AgentExplanationSymbol[],
  relFile: string,
  duplicates: AgentExplanationDuplicate[],
): AgentFollowUp[] {
  const followUps = new Map<string, AgentFollowUp>();
  const add = (followUp: AgentFollowUp): void => {
    followUps.set(JSON.stringify(followUp), followUp);
  };
  for (const followUp of collectCommonFileFollowUps(relFile)) add(followUp);

  if (resolved.kind === "file") {
    for (const symbol of symbols.slice(0, AGENT_EXPLAIN_FILE_SYMBOL_REF_LIMIT)) {
      add(
        toolFollowUp("refs", {
          file: relFile,
          line: symbol.range.start.line,
          column: symbol.range.start.column,
        }),
      );
    }
  } else {
    for (const followUp of collectDefinitionFollowUps(
      relFile,
      resolved.def.range.start.line,
      resolved.def.range.start.column,
    )) {
      add(followUp);
    }
    add(
      toolFollowUp("search", {
        query: resolved.node?.name ?? resolved.def.localName,
        from: relFile,
      }),
    );
  }

  if (isSqlFilePath(relFile, snapshot.index.languageExtensions)) {
    add(toolFollowUp("search", { query: relFile, mode: "sql" }));
  }

  if (duplicates.length) {
    add(formatDuplicateFollowUp(duplicates));
  }

  return [...followUps.values()].sort((left, right) =>
    compareStrings(formatAgentFollowUpAsCli(left), formatAgentFollowUpAsCli(right)),
  );
}

function formatDuplicateFollowUp(duplicates: readonly AgentExplanationDuplicate[]): AgentFollowUp {
  const files = new Set<string>();
  for (const duplicate of duplicates) {
    files.add(duplicate.left.file);
    files.add(duplicate.right.file);
  }
  return toolFollowUp("duplicates", {
    root: ".",
    files: [...files].sort(),
    json: true,
    minConfidence: "medium",
    includeSameFile: true,
  });
}

function buildSummary(
  resolved: Exclude<ResolvedExplainTarget, { kind: "not_found" }>,
  relFile: string,
  symbolCount: number,
  dependencies: AgentExplanationDependency[],
  reverseDependencies: AgentExplanationDependency[],
  references: AgentExplanationReference[],
  relatedSqlObjects: AgentExplanationSqlObject[],
): string[] {
  if (resolved.kind === "sql_object") {
    return [
      `${resolved.node?.name ?? resolved.def.localName} is a SQL object defined in ${relFile}.`,
      `Codegraph reports extracted SQL relation facts from indexed .sql files only.`,
      `${relatedSqlObjects.length} related SQL object(s), ${references.length} reference(s).`,
    ];
  }

  if (resolved.kind === "symbol") {
    return [
      `${resolved.node?.name ?? resolved.def.localName} is defined in ${relFile}.`,
      `${references.length} reference(s), ${dependencies.length} direct dependency file(s), ${reverseDependencies.length} direct dependent file(s).`,
    ];
  }

  return [
    `${relFile} contains ${symbolCount} indexed symbol(s).`,
    `${dependencies.length} direct dependency file(s), ${reverseDependencies.length} direct dependent file(s).`,
  ];
}

async function collectChangedContext(request: AgentExplainTarget): Promise<AgentExplanationChangedContext | undefined> {
  if (!request.includeChangedContext || request.base === undefined || request.head === undefined) {
    return undefined;
  }
  const report = await buildReviewReport(request.root, {
    gitBase: request.base,
    gitHead: request.head,
    reviewDepth: "minimal",
    maxCandidates: AGENT_EXPLAIN_REVIEW_CONTEXT_CANDIDATE_LIMIT,
  });
  return {
    filesChanged: report.summary.filesChanged,
    symbolsChanged: report.summary.symbolsChanged,
    risk: report.riskSummary.level,
    changedFiles: report.changedFiles.map((entry) => entry.file).slice(0, AGENT_EXPLAIN_CHANGED_FILE_LIMIT),
    reviewTasks: report.reviewTasks.slice(0, AGENT_EXPLAIN_REVIEW_TASK_LIMIT).map((task) => ({
      id: task.id,
      reason: task.reason,
      summary: task.description,
      priority: task.priority,
    })),
    candidateTests: report.candidateTests.slice(0, AGENT_EXPLAIN_CANDIDATE_TEST_LIMIT).map((candidate) => ({
      file: candidate.file,
      confidence: candidate.confidence,
      reason: candidate.reason,
    })),
  };
}
