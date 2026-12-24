import { swiftAcceptExportName } from "../../languages/definitions/swift.js";
import { swiftExtensionOwnerType } from "../../util/swift-tree.js";
import type { DeclarationHooks } from "../language-hook-types.js";

export const swiftDeclarations: DeclarationHooks = {
  acceptCandidateName: swiftAcceptExportName,
  extensionOwner: swiftExtensionOwnerType,
};
