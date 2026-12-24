import type { ImportNameHooks, ReferenceHooks } from "../name-resolution-types.js";
import { supportForFileWithoutHeaderSample } from "../../languages.js";
import { fileIdentityKey } from "../../util/paths.js";
import { isRustSuperSpecifier } from "../../util/resolution/rust.js";
import { rustQualifiedNameRoot } from "../scope-binding-policies/rust-binding.js";
import { rustModulePathSegment, rustPathBefore } from "../scope-binding-policies/rust-modules.js";
import { rustPatternName } from "../scope-binding-policies/rust-pattern-syntax.js";
import { SymbolKind } from "../types.js";

export const rustReferenceHooks: ReferenceHooks = {
  memberDefinition: { functionType: "function_item", containerTypes: { impl_item: true } },
  occurrenceRole(node, target) {
    if (target.kind !== SymbolKind.Function) return;
    if (node.type === "type_identifier" || rustModulePathSegment(node)) return "other";
    const parent = node.parent;
    if (target.isMember && parent?.type === "attribute" && parent.namedChildren[0]?.id === node.id) return "other";
  },
  // A rescan cannot settle an opaque macro token or an unproven local pattern.
  partialOnUnprovenBinding: true,
  verifyLexicalOccurrence(node) {
    if (rustQualifiedNameRoot(node)) return true;
    const path = rustPathBefore(node);
    if (node.parent?.type === "token_tree") return path?.[0] === "crate" ? "required" : false;
    return !!path;
  },
  additionalSameFileReferences(name) {
    if (name.parent?.type === "mod_item") return rustModulePathSegment;
  },
  requiresRenameReceiverOccurrenceProof: (node) =>
    node.parent?.type === "function_item" && node.parent.parent?.parent?.type === "impl_item",
  namesFile: ({ parent }) => parent?.type === "mod_item" && !parent.childForFieldName("body"),
  namespaceReexportMembers: true,
  unboundImportFiles(index, definition) {
    if (definition.functionScoped || definition.typeParameter) return [];
    const name = rustPatternName(definition.localName);
    const files = index.referenceCandidates?.unresolvedRustImportsByName?.get(name);
    const module = index.byFile.get(fileIdentityKey(definition.file));
    const inlineForward = module?.exports.some(
      (entry) =>
        entry.type === "reexport" &&
        entry.fromModule === entry.moduleSpecifier &&
        isRustSuperSpecifier(entry.fromModule) &&
        rustPatternName(entry.sourceSpecifier) === name,
    );
    const affected: string[] = inlineForward ? [definition.file] : [];
    if (!files) return affected;
    const support = supportForFileWithoutHeaderSample(definition.file, index.languageExtensions);
    for (const key of files) {
      // path-identity: file-key -- The unresolved import table stores importer file identity keys.
      const file = index.byFile.get(key)?.file;
      if (file && supportForFileWithoutHeaderSample(file, index.languageExtensions) === support) affected.push(file);
    }
    return affected;
  },
};

export const rustGraphImportHooks: ImportNameHooks = { moduleNamedImports: true };
