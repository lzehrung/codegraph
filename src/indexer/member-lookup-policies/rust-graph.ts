import type { GraphHooks } from "./types.js";
import { rustQualifiedAliasBlocker } from "../scope-binding-policies/rust-binding.js";

export const rustGraphHooks: GraphHooks = {
  memberOwnerSyntax: "impl-self-type",
  positionedAliasProof: "lookup",
  rejectAliasAt: (node, bindingAt) => !!rustQualifiedAliasBlocker(node, bindingAt),
};
