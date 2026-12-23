import type { ImportNameHooks, ReferenceHooks } from "../name-resolution-types.js";
import { supportForFileWithoutHeaderSample } from "../../languages.js";
import { fileIdentityKey } from "../../util/paths.js";
import { isRustSuperSpecifier } from "../../util/resolution/rust.js";
import { rustQualifiedNameRoot } from "../scope-binding-policies/rust-binding.js";
import { rustPatternName } from "../scope-binding-policies/rust-pattern-syntax.js";

export const rustReferenceHooks: ReferenceHooks = {
  memberDefinition: { functionType: "function_item", containerTypes: { impl_item: true } },
  // A rescan cannot settle an opaque macro token or an unproven local pattern.
  partialOnUnprovenBinding: true,
  verifyLexicalOccurrence: (node) => !!rustQualifiedNameRoot(node),
  verifyMissingOccurrences(node) {
    if (node.parent?.type === "enum_variant") return "all";
    if (node.parent?.type === "function_item" && node.parent.parent?.parent?.type === "impl_item") return "rename";
  },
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
