import type { CallerContextSyntax } from "../graphs/symbol-graph.js";
import {
  CALLER_CONTEXT_LIMITS,
  findCallerContexts,
  findCallHierarchy,
  type CallHierarchyDirection,
  type CallHierarchyMatch,
} from "../indexer/call-hierarchy.js";
import type { BuildOptions } from "../indexer/types.js";
import { formatAgentSymbolHandle } from "./handles.js";
import { normalizeAgentFilePath } from "./normalize.js";
import type { SemanticLocation, SemanticProvenance, SemanticResponseEnvelope, SemanticSymbol } from "./semantic.js";
import { semanticProvenance } from "./semantic.js";
import { requireSemanticSymbol, semanticSymbolFromDef } from "./semantic-symbols.js";
import {
  checkSessionFreshness,
  createRequestSession,
  type AgentProjectSnapshot,
  type AgentSession,
} from "./session.js";
import { buildSymbolLookup, type SymbolLookup } from "./symbol-lookup.js";

export type CallHierarchyRequest = {
  root: string;
  handle: string;
  depth?: number;
  limit?: number;
  includeHeuristic?: boolean;
  /** Incoming only. Defaults to true. */
  includeCallerContexts?: boolean;
  buildOptions?: BuildOptions;
};

export type CallHierarchyEntry = {
  symbol: SemanticSymbol;
  callsites: SemanticLocation[];
  depth: number;
  provenance: SemanticProvenance;
};

export type CallerContextEntry = SemanticLocation & {
  callsites: SemanticLocation[];
  provenance: SemanticProvenance;
} & ({ kind: "module" } | { kind: "anonymous"; syntax: CallerContextSyntax; enclosingHandle?: string });

export type CallHierarchyResponse = SemanticResponseEnvelope & {
  target: SemanticSymbol;
  direction: CallHierarchyDirection;
  entries: CallHierarchyEntry[];
  /** Direct callsites outside named callers; never traversed as part of the named hierarchy. */
  callerContexts?: CallerContextEntry[];
};

export async function findCallers(request: CallHierarchyRequest): Promise<CallHierarchyResponse> {
  return await runCallHierarchy(createRequestSession(request), request, "incoming");
}

export async function findCallees(request: CallHierarchyRequest): Promise<CallHierarchyResponse> {
  return await runCallHierarchy(createRequestSession(request), request, "outgoing");
}

export async function findCallersWithSession(
  session: AgentSession,
  request: CallHierarchyRequest,
): Promise<CallHierarchyResponse> {
  return await runCallHierarchy(session, request, "incoming");
}

export async function findCalleesWithSession(
  session: AgentSession,
  request: CallHierarchyRequest,
): Promise<CallHierarchyResponse> {
  return await runCallHierarchy(session, request, "outgoing");
}

async function runCallHierarchy(
  session: AgentSession,
  request: CallHierarchyRequest,
  direction: CallHierarchyDirection,
): Promise<CallHierarchyResponse> {
  const freshness = await checkSessionFreshness(session);
  const snapshot = await session.loadProject();
  const resolved = requireSemanticSymbol(snapshot, request.handle);
  const result = findCallHierarchy(snapshot.symbolGraph, resolved.id, direction, {
    ...(request.depth !== undefined ? { depth: request.depth } : {}),
    ...(request.limit !== undefined ? { limit: request.limit } : {}),
  });
  if (result.status !== "ok") throw new Error(result.reason);

  const lookup = buildSymbolLookup(snapshot);
  const provenance = semanticProvenance(snapshot);
  const entries = callHierarchyEntries(snapshot, lookup, result.entries, provenance);
  const contexts =
    direction === "incoming" && (request.includeCallerContexts ?? true)
      ? findCallerContexts(snapshot.symbolGraph, resolved.id)
      : undefined;
  const callerContexts = contexts?.matches.map(({ origin, callsites }): CallerContextEntry => {
    const file = normalizeAgentFilePath(snapshot.root, origin.file);
    const location = { file, range: origin.range, callsites: callsites.map((range) => ({ file, range })), provenance };
    if (origin.kind === "module") return { kind: "module", ...location };
    const enclosing = origin.enclosingId ? lookup.defById.get(origin.enclosingId) : undefined;
    const enclosingHandle = enclosing
      ? formatAgentSymbolHandle({
          file: normalizeAgentFilePath(snapshot.root, enclosing.file),
          name: enclosing.localName,
          line: enclosing.range.start.line,
          column: enclosing.range.start.column,
        })
      : undefined;
    return {
      kind: "anonymous",
      ...location,
      syntax: origin.syntax,
      ...(enclosingHandle ? { enclosingHandle } : {}),
    };
  });

  return {
    schemaVersion: 1,
    root: snapshot.root,
    analysis: snapshot.analysis,
    freshness,
    limits: {
      symbols: result.limit,
      callsitesPerSymbol: result.callsiteLimit,
      ...(contexts ? CALLER_CONTEXT_LIMITS : {}),
    },
    omittedCounts: {
      symbols: result.omittedSymbols,
      callsites: result.omittedCallsites,
      unresolvedSites: result.unresolvedEdges,
      ...contexts?.omittedCounts,
    },
    target: semanticSymbolFromDef(snapshot, resolved.def),
    direction,
    entries,
    ...(callerContexts ? { callerContexts } : {}),
  };
}

export function callHierarchyEntries(
  snapshot: AgentProjectSnapshot,
  lookup: SymbolLookup,
  matches: readonly CallHierarchyMatch[],
  provenance: SemanticProvenance,
): CallHierarchyEntry[] {
  return matches.flatMap((match): CallHierarchyEntry[] => {
    const def = lookup.defById.get(match.symbolId);
    if (!def) return [];
    return [
      {
        symbol: semanticSymbolFromDef(snapshot, def),
        callsites: match.callsites.map((site) => ({
          file: normalizeAgentFilePath(snapshot.root, site.file),
          range: site.range,
        })),
        depth: match.depth,
        provenance,
      },
    ];
  });
}
