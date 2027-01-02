import type { SyntaxNodeLike } from "../../languages/types.js";
import type { ReferenceHooks } from "../name-resolution-types.js";
import { AMBIGUOUS_CPP_OVERLOAD_REASON } from "../ambiguous-resolution.js";
import { cppFilesWithUnboundModuleImport } from "../cpp-module-importers.js";

const macroFormalRole = (node: SyntaxNodeLike): "other" | undefined =>
  node.parent?.type === "preproc_params" ? "other" : undefined;

export const cReferenceHooks: ReferenceHooks = {
  callableVerification: "all",
  callableEquivalence: { links: "includes" },
  separateTagNamespace: true,
  occurrenceRole: macroFormalRole,
  occurrenceLocalSelector: true,
};

export const cppReferenceHooks: ReferenceHooks = {
  callableVerification: "all",
  callableEquivalence: { links: "qualified-owners" },
  verifyLexicalOccurrence: (node) => (node.parent?.type === "macro_statement" ? "required" : false),
  occurrenceRole: (node, _target, declaration) => {
    if (node.parent?.type === "macro_statement" && declaration.parent?.type !== "preproc_def") return "other";
    return macroFormalRole(node);
  },
  occurrenceLocalSelector: true,
  includedCallableMissReason: AMBIGUOUS_CPP_OVERLOAD_REASON,
  exportedNameSeparator: "::",
  memberDefinition: {
    functionType: "function_definition",
    containerTypes: { class_specifier: true, struct_specifier: true, union_specifier: true },
  },
  structuralOverloadExports: true,
  unboundImportFiles: cppFilesWithUnboundModuleImport,
};
