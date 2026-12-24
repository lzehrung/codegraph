import { normalizeCsharpIdentifier } from "../../util/identifiers.js";
import { isCsharpMemberDesignator, csharpUnprovenReferenceCandidate } from "../../util/csharp-designators.js";
import type { ImportNameHooks, ReferenceHooks } from "../name-resolution-types.js";

export const csharpReferenceHooks: ReferenceHooks = {
  occurrenceRole(node, target, declaration) {
    if (!csharpUnprovenReferenceCandidate(node, declaration)) return "other";
    const recordParameter =
      declaration.parent?.type === "parameter" && declaration.parent.parent?.parent?.type === "record_declaration";
    if (!recordParameter && isCsharpMemberDesignator(node) && !target.isMember) return "other";
  },
  unitPeerOptions: { csharpQualifiedName: true },
  namespaceBindingScope: "lexical-alias",
  namespaceImportDirectories: true,
  globalImports: true,
};

export const csharpGraphImportHooks: ImportNameHooks = { aliasKey: normalizeCsharpIdentifier };
