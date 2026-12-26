import { normalizeSwiftIdentifier } from "../../util/identifiers.js";
import type { ImportNameHooks, ReferenceHooks } from "../name-resolution-types.js";
import { isSwiftShorthandBindingName } from "../scope-binding-policies/swift-binding.js";
import { isSwiftCallArgumentLabel } from "../../util/swift-tree.js";
import { SymbolKind } from "../types.js";

export const swiftReferenceHooks: ReferenceHooks = {
  unprobeableNameScan: "non-token",
  partialOnUnprovenBinding: true,
  labelledParameterOwner: ({ parent }) => (parent?.type === "parameter" ? parent.parent : undefined),
  occurrenceRole(node, target) {
    if (isSwiftShorthandBindingName(node)) return "multiple";
    if (isSwiftCallArgumentLabel(node)) {
      return target.isMember && target.kind === SymbolKind.Variable ? "multiple" : "label";
    }
  },
};
export const swiftGraphImportHooks: ImportNameHooks = { aliasKey: normalizeSwiftIdentifier };
