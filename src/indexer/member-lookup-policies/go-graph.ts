import type { GraphHooks } from "./types.js";

export const goGraphHooks: GraphHooks = {
  memberOwnerSyntax: "receiver-parameter",
  qualifiedTypeChains: true,
  // The representative file of a Go package cannot stand in for an ambiguous package export.
  aliasExportOptions: { allowLocalFallback: false },
};
