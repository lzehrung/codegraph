/**
 * PHP additions to member lookup and reference collection. This module imports no navigation module: those import the
 * policy registry.
 */
import path from "node:path";
import { AMBIGUOUS_PHP_CONSTANT_REASON } from "../ambiguous-resolution.js";
import type { SyntaxNodeLike } from "../../languages/types.js";
import type { MemberLookupPolicy, UnprovenReferenceContext } from "./types.js";
import { containsNode } from "../../util/ast.js";
import { foldPhpIdentifierCase } from "../../util/identifiers.js";
import { fileIdentityKey } from "../../util/paths.js";
import { renamedPhpAutoloadFile } from "../../util/resolution/php-composer.js";
import {
  comparePhpReferenceNames,
  isPhpQualifiedReferenceNode,
  phpConstructorPromotedVariable,
  readPhpNamespaceFromRange,
} from "../navigation-php.js";
import { tryEnsureParsedContextForIndex } from "../parsed-cache.js";
import { PHP_CLASS_LIKE_KINDS } from "../php-namespace-symbols.js";
import { SymbolKind } from "../types.js";
import { phpReceiverSyntax } from "./php-receiver.js";

/** Only the class constructed by this assignment supplies members, not a nested call argument. */
function phpAnonymousClassBody(name: SyntaxNodeLike): SyntaxNodeLike | undefined {
  const assignment = name.parent;
  if (assignment?.type !== "assignment_expression" || assignment.childForFieldName("left")?.id !== name.id) return;
  let value = assignment.childForFieldName("right");
  while (value) {
    switch (value.type) {
      case "object_creation_expression": {
        const anonymousClass = value.namedChildren.find((child) => child.type === "anonymous_class");
        return anonymousClass?.childForFieldName("body") ?? undefined;
      }
      case "assignment_expression":
        value = value.childForFieldName("right");
        break;
      case "parenthesized_expression":
      case "error_suppression_expression":
      case "clone_expression":
        value = value.namedChildren.find((child) => child.type !== "comment") ?? null;
        break;
      default:
        return;
    }
  }
}

/** A class's own, different constructor cannot consume this parameter's label. */
async function phpNewMayUsePromotedParameter(
  creation: SyntaxNodeLike,
  declaration: SyntaxNodeLike,
  { index, definition, resolve }: UnprovenReferenceContext,
): Promise<boolean> {
  const written = creation.namedChildren.find((child) => child.type !== "comment");
  const name = written && isPhpQualifiedReferenceNode(written) ? written.namedChildren.at(-1) : written;
  if (name?.type !== "name") return true;
  const spelling = foldPhpIdentifierCase(name.text);
  if (spelling === "self" || spelling === "parent" || spelling === "static") return true;
  const target = await resolve(name);
  if (target?.kind !== SymbolKind.Class || target.range.start.index === undefined) return true;
  const parsed = await tryEnsureParsedContextForIndex(index, target.file);
  const start = target.range.start.index;
  const klass = parsed?.tree.rootNode.descendantForIndex(start, start).parent;
  if (klass?.type !== "class_declaration") return true;
  const sameFile = fileIdentityKey(target.file) === fileIdentityKey(definition.file);
  if (sameFile && containsNode(klass, declaration)) return true;
  // Without its own constructor, the other class may inherit or compose one.
  return !klass.childForFieldName("body")?.namedChildren.some((child) => {
    if (child.type !== "method_declaration") return false;
    const method = child.childForFieldName("name");
    return method !== null && foldPhpIdentifierCase(method.text) === "__construct";
  });
}

export const phpMemberLookupPolicy: MemberLookupPolicy = {
  async renamedTypeFile(index, { file, kind, localName, range }, newName) {
    if (!PHP_CLASS_LIKE_KINDS.has(kind) || path.basename(file) !== `${localName}.php`) return;
    if (localName === newName || !index.projectRoot) return;
    const parsed = await tryEnsureParsedContextForIndex(index, file);
    if (!parsed) return;
    const namespace = readPhpNamespaceFromRange(parsed.tree, parsed.source, range);
    const prefix = namespace ? `${namespace}\\` : "";
    return renamedPhpAutoloadFile(index.projectRoot, file, prefix + localName, prefix + newName);
  },
  selection: { caseInsensitiveCallableNames: true },
  compareMemberNames: comparePhpReferenceNames,
  staticDeclarationTypes: { const_declaration: true, enum_case: true },
  receiverResolution: {
    syntax: phpReceiverSyntax,
    construction: { namespaceSymbolTypes: true },
    access: { traitPropertyAccessType: "member_access_expression" },
  },
  ownerResolution: {
    lookup: { hierarchy: true },
    valueMemberBody: phpAnonymousClassBody,
    composedOwnerType: "trait_declaration",
    // A class inherits a method from its parents and traits; an interface it implements only declares one.
    contractOwners: { nodeTypes: { interface_declaration: true }, graphKinds: { interface: true } },
  },
  namespaceClassNames: true,
  roleQualifiedImports: true,
  // PHP method names fold case, so a method named like its class or trait (`$this->deep()` in `class Deep`) would
  // otherwise match that declaration's own name.
  excludesContainerNameFromMembers: true,
  memberNameKey: foldPhpIdentifierCase,
  typeNameKey: foldPhpIdentifierCase,
  // Any PHP file can read a project constant without an import, so a read that several constants compete for may name
  // the one being searched whether or not the file requires it.
  unprovenReference(node, reason, declaration, context) {
    if (reason === AMBIGUOUS_PHP_CONSTANT_REASON) return true;
    const argument = node.parent;
    if (argument?.type !== "argument" || argument.childForFieldName("name")?.id !== node.id) return false;
    const creation = argument.parent?.parent;
    if (creation?.type !== "object_creation_expression" || !phpConstructorPromotedVariable(declaration)) return false;
    return phpNewMayUsePromotedParameter(creation, declaration, context);
  },
};
