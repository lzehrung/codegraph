import { zigNonLexicalParameterName, zigParameterOwner } from "../../languages/definitions/zig.js";
import { containsNode, toRange } from "../../util/ast.js";
import { fileIdentityKey } from "../../util/paths.js";
import type { MemberLookupPolicy } from "./types.js";

/** Alternate quoted spellings can hide a use from lexical references. */
export const zigParameterReferencesUnproven: NonNullable<MemberLookupPolicy["referenceFamilyUnproven"]> = (
  name,
  _mod,
  { source, sup, tree },
) => {
  if (!name) return false;
  const owner = zigParameterOwner(name);
  if (!owner) return false;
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
export const zigUnprovenReferenceFile: NonNullable<MemberLookupPolicy["findUnprovenReferenceFile"]> = async (
  index,
  definition,
  declaration,
  { sup },
  hasReference,
  _deps,
  _isRename,
  findSameFileName,
) => {
  const file = definition.file;
  const alias = index.byFile
    .get(fileIdentityKey(file))
    ?.imports.some(
      (binding) =>
        (binding.kind === "namespace" || binding.kind === "named") &&
        binding.localRange?.start.index === declaration.startIndex,
    );
  const owner = declaration.parent?.parent;
  const nested = !definition.functionScoped && owner?.type.endsWith("_declaration") ? owner : undefined;
  const witness = findSameFileName((node) => {
    const parent = node.parent;
    const otherRole = parent?.type === "payload" || parent?.type === "error_type" || zigNonLexicalParameterName(node);
    if (otherRole) {
      const mayBeMember =
        definition.isMember && parent?.type === "field_expression" && parent.childForFieldName("object");
      return !mayBeMember && hasReference(file, toRange(node));
    }
    const mayBeUnlisted = alias || (nested && containsNode(nested, node));
    return !!mayBeUnlisted && !sup.isDeclarationName(node) && !hasReference(file, toRange(node));
  });
  return witness && { file, range: toRange(witness) };
};
