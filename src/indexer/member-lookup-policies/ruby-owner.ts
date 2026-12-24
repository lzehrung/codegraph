import type { OwnerHooks } from "./types.js";
import { readRubyConstantReference, resolveRubyConstantReference } from "../name-lookup-policies/ruby-constants.js";

export const rubyQualifiedOwner: NonNullable<OwnerHooks["qualified"]> = (
  index,
  mod,
  baseName,
  path,
  _normalize,
  _sup,
  use,
  deps,
) => {
  const reference = use
    ? readRubyConstantReference(use.node, index)
    : { names: [baseName, ...path], anchor: "lexical" as const, namespaces: [] };
  if (!reference) return null;
  const definition = resolveRubyConstantReference(index, mod, reference);
  return definition ? (deps.memberContainerForDefinition(index, definition) ?? null) : null;
};
