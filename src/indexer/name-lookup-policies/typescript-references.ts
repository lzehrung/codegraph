import type { SyntaxNodeLike } from "../../languages/types.js";
import { typescriptUnprovenPropertyKey } from "../../languages/definitions/typescript-properties.js";
import type { ReferenceHooks } from "../name-resolution-types.js";
import { fileIdentityKey } from "../../util/paths.js";

function commonJsExportName(node: SyntaxNodeLike): boolean {
  const access = node.parent;
  if (access?.type !== "member_expression" || access.childForFieldName("property")?.id !== node.id) return false;
  const assignment = access.parent;
  if (assignment?.type !== "assignment_expression" || assignment.childForFieldName("left")?.id !== access.id)
    return false;
  const object = access.childForFieldName("object")?.text;
  return object === "exports" || object === "module.exports";
}

export const javascriptReferenceHooks: ReferenceHooks = {
  occurrenceRole(node, target, _declaration, inTargetFile) {
    if (!target.isMember && node.parent?.type === "pair" && node.parent.childForFieldName("key")?.id === node.id) {
      return "other";
    }
    // `exports.name = value` names an export of its own module. In the target's module it may be how callers reach it.
    if (!inTargetFile && !target.isMember && commonJsExportName(node)) return "other";
  },
  occurrenceFileLocal(node, { tree, sup }, module) {
    const root = tree.rootNode;
    let declaration = node;
    if (!sup.isDeclarationName(node)) return false;
    while (declaration.parent && declaration.parent.id !== root.id) {
      declaration = declaration.parent;
      if (declaration.type === "ambient_declaration" || declaration.type === "internal_module") return false;
    }
    if (declaration.type === "export_statement") return false;
    if (
      module.exports.some(
        (entry) =>
          entry.type === "local" &&
          fileIdentityKey(entry.target.file) === fileIdentityKey(module.file) &&
          entry.target.range.start.index === node.startIndex,
      )
    )
      return false;
    return root.namedChildren.some((child) => child.type === "import_statement" || child.type === "export_statement");
  },
};

export const typescriptReferenceHooks: ReferenceHooks = {
  ...javascriptReferenceHooks,
  callableVerification: "overloads",
  literalPropertyNameTypes: { string_fragment: true },
  unprovenPropertyKey: typescriptUnprovenPropertyKey,
};
