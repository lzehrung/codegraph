/**
 * PHP additions to member lookup and reference collection. This module imports no navigation module: those import the
 * policy registry.
 */
import { AMBIGUOUS_PHP_CONSTANT_REASON } from "../ambiguous-resolution.js";
import type { SyntaxNodeLike } from "../../languages/types.js";
import type { MemberLookupPolicy } from "./types.js";
import { foldPhpIdentifierCase } from "../../util/identifiers.js";
import { comparePhpReferenceNames } from "../navigation-php.js";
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

export const phpMemberLookupPolicy: MemberLookupPolicy = {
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
  unprovenReference: (_node, reason) => reason === AMBIGUOUS_PHP_CONSTANT_REASON,
};
