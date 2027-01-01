import { normalizeSwiftIdentifier } from "../../util/identifiers.js";
import type { ImportNameHooks, ReferenceHooks } from "../name-resolution-types.js";
import { isSwiftShorthandBindingName } from "../scope-binding-policies/swift-binding.js";
import { isSwiftCallArgumentLabel, isSwiftDeclarationLabel } from "../../util/swift-tree.js";
import { SymbolKind } from "../types.js";

export const swiftReferenceHooks: ReferenceHooks = {
  unprobeableNameScan: "non-token",
  partialOnUnprovenBinding: true,
  labelledParameterOwner: ({ parent }) => (parent?.type === "parameter" ? parent.parent : undefined),
  // Swift's lexical scope can supply a same-named type; only the receiver can prove this use.
  verifyLexicalOccurrence: (node) => node.parent?.type === "navigation_suffix",
  occurrenceRole(node, target) {
    if (isSwiftShorthandBindingName(node)) return "multiple";
    if (isSwiftDeclarationLabel(node)) return "other";
    if (isSwiftCallArgumentLabel(node)) {
      return target.isMember && target.kind === SymbolKind.Variable ? "multiple" : "label";
    }
  },
};
export const swiftGraphImportHooks: ImportNameHooks = { aliasKey: normalizeSwiftIdentifier };
