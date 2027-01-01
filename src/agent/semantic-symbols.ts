import { engineModuleAt } from "../engine/navigation.js";
import { engineFileOf } from "../engine/view.js";
import { defNodeId } from "../graphs/symbol-graph.js";
import { isProjectSymbolExported } from "../indexer/declarations.js";
import { findLocalSymbolDefinitions, parseQualifiedSymbolPath, resolveSymbolTarget } from "../indexer/symbols.js";
import type { SymbolDef } from "../indexer/types.js";
import { parseSourceLocationInput } from "../util/source-location.js";
import { formatAgentSymbolHandle, parseAgentSymbolHandle } from "./handles.js";
import { normalizeAgentFilePath, resolveAgentSnapshotFile } from "./normalize.js";
import type { AgentProjectSnapshot } from "./session.js";
import { semanticProvenance, type SemanticSymbol } from "./semantic.js";

export type ResolvedSemanticSymbol = {
  /** The node of the symbol graph that stands for it, which can be another declaration of the same thing. */
  id: string;
  def: SymbolDef;
};

export function resolveSemanticSymbol(snapshot: AgentProjectSnapshot, handle: string): ResolvedSemanticSymbol | null {
  const parsed = parseAgentSymbolHandle(handle);
  if (!parsed) return null;
  const file = resolveAgentSnapshotFile(snapshot, parsed.file);
  if (!file) return null;
  const def = findLocalSymbolDefinitions(snapshot.index, file, parsed.name).findLast(
    ({ range }) => range.start.line === parsed.line && range.start.column === parsed.column,
  );
  return def ? { id: nodeIdIn(snapshot, def), def } : null;
}

function looksLikeLegacyDefNodeId(input: string): boolean {
  const parts = input.split("::");
  return parts.length === 3 && /^\d+(?:\D.*)?$/.test(parts[2] ?? "");
}

function formatSemanticCandidate(snapshot: AgentProjectSnapshot, candidate: ResolvedSemanticSymbol): string {
  return formatAgentSymbolHandle({
    file: normalizeAgentFilePath(snapshot.root, candidate.def.file),
    name: candidate.def.localName,
    line: candidate.def.range.start.line,
    column: candidate.def.range.start.column,
  });
}

/**
 * The id of the node that stands for a declaration. In files of the Rust engine that can be another declaration of the same
 * thing. What the older rules keep under `nodeAliases` has no handle.
 */
export function nodeIdIn(snapshot: AgentProjectSnapshot, def: SymbolDef): string {
  const id = defNodeId(def);
  const isJoined = engineFileOf(snapshot.index, def.file);
  return (isJoined && snapshot.symbolGraph.nodeAliases?.get(id)) || id;
}

/** Resolve a target that can be passed to semantic agent queries or return a clear target error. */
export function requireSemanticSymbol(snapshot: AgentProjectSnapshot, input: string): ResolvedSemanticSymbol {
  const portable = resolveSemanticSymbol(snapshot, input);
  if (portable) return portable;
  if (parseAgentSymbolHandle(input)) {
    throw new Error(
      'Symbol handle is stale or missing. Run codegraph symbols "<query>" or workspace_symbols to resolve it again.',
    );
  }

  const resolution = resolveSymbolTarget(snapshot.index, input);
  if (resolution.status === "exact") {
    const def = resolution.target.definition;
    return { id: nodeIdIn(snapshot, def), def };
  }
  if (resolution.status === "ambiguous") {
    const choices = resolution.candidates
      .slice(0, 5)
      .map((candidate) => formatSemanticCandidate(snapshot, { id: candidate.handle, def: candidate.definition }));
    const omitted = resolution.candidates.length - choices.length;
    const suffix = omitted ? ` (and ${omitted} more)` : "";
    throw new Error(`Ambiguous symbol target "${input}". Use one of: ${choices.join(", ")}${suffix}`);
  }
  if (looksLikeLegacyDefNodeId(input)) {
    throw new Error(
      'Symbol handle is stale or missing. Run codegraph symbols "<query>" or workspace_symbols to resolve it again.',
    );
  }
  const { file, line, column } = parseSourceLocationInput(input);
  const place = line && column ? { file: resolveAgentSnapshotFile(snapshot, file) ?? file, line, column } : undefined;
  const module = place && engineModuleAt(snapshot.index, place);
  if (module) {
    throw new Error(
      `"${module.localName}" names a whole module, and this needs a symbol that code declares. Nothing here renames files.`,
    );
  }
  const qualifiedSymbol = parseQualifiedSymbolPath(input);
  if (qualifiedSymbol) {
    throw new Error(
      `Symbol path "${input}" was not found. Run codegraph symbols "${qualifiedSymbol.file}::${qualifiedSymbol.name}" to locate it.`,
    );
  }
  throw new Error(
    `Symbol target "${input}" was not found. Run codegraph search "<query>" or workspace_symbols to locate it.`,
  );
}

export function semanticSymbolFromDef(
  snapshot: AgentProjectSnapshot,
  def: SymbolDef,
  options?: { name?: string; qualifiedName?: string; exported?: boolean },
): SemanticSymbol {
  const file = normalizeAgentFilePath(snapshot.root, def.file);
  const name = options?.name ?? def.localName;
  const exported = options?.exported ?? isProjectSymbolExported(snapshot.index, def.file, def);
  return {
    handle: formatAgentSymbolHandle({
      file,
      name: def.localName,
      line: def.range.start.line,
      column: def.range.start.column,
    }),
    name,
    localName: def.localName,
    ...(options?.qualifiedName ? { qualifiedName: options.qualifiedName } : {}),
    kind: def.kind,
    location: { file, range: def.range },
    exported,
    provenance: semanticProvenance(snapshot),
  };
}
