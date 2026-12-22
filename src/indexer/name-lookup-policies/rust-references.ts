import type { ImportNameHooks, ReferenceHooks } from "../name-resolution-types.js";

export const rustReferenceHooks: ReferenceHooks = {
  memberDefinition: { functionType: "function_item", containerTypes: { impl_item: true } },
  // A rescan cannot settle an opaque macro token or an unproven local pattern.
  partialOnUnprovenBinding: true,
};

export const rustGraphImportHooks: ImportNameHooks = { moduleNamedImports: true };
