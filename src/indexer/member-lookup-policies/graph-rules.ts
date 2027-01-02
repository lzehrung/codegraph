import { phpGraphHooks } from "./php-graph.js";
import { swiftGraphHooks } from "./swift-graph.js";
import type { GraphHooks } from "./types.js";

const NO_GRAPH_RULES: GraphHooks = {};
const GRAPH_RULES: Readonly<Record<string, GraphHooks>> = {
  java: { importResolverVisibility: true },
  php: phpGraphHooks,
  swift: swiftGraphHooks,
};

/** Leaf selection for graph consumers that the full member-policy registry depends on. */
export function graphRulesFor(languageId: string): GraphHooks {
  return GRAPH_RULES[languageId] ?? NO_GRAPH_RULES;
}
