import type { DetailedSymbolGraph } from "../../src/graphs/symbol-graph-detailed.js";

type CanonicalizedGraph = DetailedSymbolGraph & { nodeAliases?: ReadonlyMap<string, string> };

/**
 * Every fact of a graph in order: each node with its map key and its own key order, each edge, then the alias table
 * and flags.
 */
export function detailedGraphRecords(graph: DetailedSymbolGraph): string[] {
  const records: string[] = [];
  for (const [id, node] of graph.nodes) records.push(`node ${JSON.stringify(id)} ${JSON.stringify(node)}`);
  for (const edge of graph.edges) records.push(`edge ${JSON.stringify(edge)}`);
  for (const call of graph.callerContextCalls ?? []) records.push(`context call ${JSON.stringify(call)}`);
  const aliases = (graph as CanonicalizedGraph).nodeAliases;
  if (aliases) for (const [aliasId, canonicalId] of aliases) records.push(`alias ${aliasId} -> ${canonicalId}`);
  records.push(
    `flags ${JSON.stringify({ truncated: graph.truncated, limits: graph.limits, omittedCounts: graph.omittedCounts })}`,
  );
  return records;
}
