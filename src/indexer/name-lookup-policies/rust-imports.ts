import type { LanguageSupport } from "../../languages.js";
import type { SyntaxNodeLike } from "../../languages/types.js";
import { rustModuleAt, rustPathBefore, rustStarImports } from "../scope-binding-policies/rust-modules.js";
import { findClosestScopeBinding } from "../scope-lookup.js";
import { closestContainingScope } from "../scope-nodes.js";
import type { Binding, ScopeIndex } from "../scope-types.js";
import type { ModuleIndex } from "../types.js";

/** `mod` with the imports that can bind a name here: the one its closest binding is, or the wildcards in reach. */
export function rustModuleInScope(
  mod: ModuleIndex,
  scopeIndex: ScopeIndex,
  node: SyntaxNodeLike,
  support: LanguageSupport,
  closest: Binding | null = findClosestScopeBinding(scopeIndex, node.text, node, support),
): ModuleIndex {
  // `mod name;` declares the module and imports its file.
  let binding = closest;
  while (binding && !binding.import) binding = binding.earlierSameScope ?? null;
  if (binding?.import) return { ...mod, imports: [binding.import], exports: [] };
  if (closest) return { ...mod, imports: [], exports: [] };
  let from = closestContainingScope(scopeIndex, node);
  const path = from && rustPathBefore(node);
  if (from && path) from = rustModuleAt(from, path, support.normalizeIdentifier) ?? undefined;
  return { ...mod, imports: rustStarImports(from), exports: [] };
}
