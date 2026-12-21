import type { ImportNameHooks, ReferenceHooks } from "../name-resolution-types.js";

export const rustReferenceHooks: ReferenceHooks = {
  memberDefinition: { functionType: "function_item", containerTypes: { impl_item: true } },
  // A macro's tokens can name a local without a lexical occurrence (`name =` and `{name}`), which a rescan cannot settle.
  partialOnUnprovenBinding: true,
};

export const rustGraphImportHooks: ImportNameHooks = { moduleNamedImports: true };
