import {
  zigContainerOfReceiver,
  zigDeclarationContainer,
  zigNonLexicalParameterName,
  zigParameterOwner,
  zigSelectorObject,
  zigVariableDeclarationName,
} from "../../languages/definitions/zig.js";
import { containsNode, toRange } from "../../util/ast.js";
import { fileIdentityKey } from "../../util/paths.js";
import { findClosestScopeBinding } from "../scope-lookup.js";
import type { MemberLookupPolicy } from "./types.js";

/** Alternate quoted spellings can hide a use from lexical references. */
export const zigBindingReferencesUnproven: NonNullable<MemberLookupPolicy["referenceFamilyUnproven"]> = (
  name,
  _mod,
  { source, sup, tree },
) => {
  if (!name) return false;
  const owner = zigParameterOwner(name);
  if (!owner) {
    if (!zigVariableDeclarationName(name)) return false;
    const spelling = name.text;
    if (spelling.startsWith('@"')) {
      return spelling.includes("\\") || /^[_\p{ID_Start}][_\p{ID_Continue}]*$/u.test(spelling.slice(2, -1));
    }
    const quoted = `@"${spelling}"`;
    for (let at = source.indexOf(quoted); at >= 0; at = source.indexOf(quoted, at + quoted.length)) {
      const token = tree.rootNode.descendantForIndex(at, at + quoted.length);
      if (token.type === "identifier" && token.startIndex === at && !zigNonLexicalParameterName(token)) return true;
    }
    return false;
  }
  const { startIndex, endIndex } = owner;
  const parameter = name.text;
  if (parameter.startsWith('@"')) return true;
  const key = sup.normalizeIdentifier(parameter);
  const signatureAndBody = source.slice(startIndex, endIndex);
  for (let offset = signatureAndBody.indexOf('@"'); offset >= 0; offset = signatureAndBody.indexOf('@"', offset + 2)) {
    const start = startIndex + offset;
    const candidate = tree.rootNode.descendantForIndex(start, start + 2);
    if (candidate.type !== "identifier" || candidate.startIndex !== start) continue;
    if (sup.isDeclarationName(candidate) || zigNonLexicalParameterName(candidate)) continue;
    const spelling = candidate.text;
    if (spelling.includes("\\") || sup.normalizeIdentifier(spelling.slice(2, -1)) === key) {
      return true;
    }
  }
  return false;
};

/** A lexical occurrence does not prove a selector, label, or capture; import aliases can also miss lexical uses. */
export const zigUnprovenReferenceFile: NonNullable<MemberLookupPolicy["findUnprovenReferenceFile"]> = (
  index,
  definition,
  declaration,
  { sup, source, tree },
  hasReference,
  deps,
  _isRename,
  findSameFileName,
) => {
  const file = definition.file;
  const mod = index.byFile.get(fileIdentityKey(file))!;
  const alias = mod.imports.some(
    (binding) =>
      (binding.kind === "namespace" || binding.kind === "named") &&
      binding.localRange?.start.index === declaration.startIndex,
  );
  const owner = zigDeclarationContainer(declaration);
  const nested = owner?.type !== "source_file" ? owner : undefined;
  const witness = findSameFileName((node) => {
    if (sup.isDeclarationName(node)) {
      const other = owner && zigDeclarationContainer(node);
      return !!other && owner?.id !== other.id;
    }
    const parent = node.parent;
    const otherRole = parent?.type === "payload" || parent?.type === "error_type" || zigNonLexicalParameterName(node);
    if (otherRole) {
      const receiver = zigSelectorObject(node);
      if ((!nested || !receiver) && !hasReference(file, toRange(node))) return false;
      if (!receiver) return true;
      const ownerAtUse = zigContainerOfReceiver(receiver, (use) => {
        const scope = deps.getScopeIndex(index, mod, source, sup, tree);
        return findClosestScopeBinding(scope, use.text, use, sup)?.node;
      });
      return !owner || owner.id !== ownerAtUse?.id;
    }
    const mayBeUnlisted = alias || (nested && containsNode(nested, node));
    return !!mayBeUnlisted && !hasReference(file, toRange(node));
  });
  return witness && { file, range: toRange(witness) };
};
