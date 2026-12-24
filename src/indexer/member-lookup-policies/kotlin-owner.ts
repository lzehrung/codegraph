import { kotlinExtensionReceiverType } from "../../languages/kotlin-graph.js";
import type { SyntaxNodeLike } from "../../languages/types.js";
import { normalizeKotlinIdentifier } from "../../util/identifiers.js";
import { fileIdentityKey } from "../../util/paths.js";
import { declarationNodeOf } from "../kotlin-call-compatibility.js";
import { projectCallablesNamed } from "../kotlin-callable-index.js";
import { lookupReceiverTypeExtension } from "../kotlin-receiver-members.js";
import { SymbolKind } from "../types.js";
import type { OwnerHooks, ReceiverExtensionRules } from "./types.js";

/** Members of Any are implicit in each Kotlin type, not indexed project declarations. */
export const KOTLIN_ANY_MEMBER_ARITY: Readonly<Record<string, number>> = { equals: 1, hashCode: 0, toString: 0 };

export const kotlinOwnerSyntax: Pick<OwnerHooks, "supertypeEntry" | "implicitBase" | "valueMemberBody"> = {
  supertypeEntry: kotlinSupertypeEntry,
  implicitBase: { clauseType: "delegation_specifiers", members: KOTLIN_ANY_MEMBER_ARITY },
  valueMemberBody: (name) => {
    const entry = name.parent;
    return entry?.type === "enum_entry" ? entry.namedChildren.find((child) => child.type === "class_body") : undefined;
  },
};
/**
 * Whether a Kotlin class can name its base class bare, as in `class V : Base { constructor() : super(1) }`. A class with
 * a primary constructor, or with no constructor of its own, must initialize its base class in the base list
 * (`Base(args)`), so every bare entry of such a class is an interface. Only a class that declares secondary
 * constructors and no primary constructor writes its base class bare.
 */
export function kotlinMayNameClassBare(declaration: SyntaxNodeLike): boolean {
  if (declaration.type !== "class_declaration") return false;
  if (declaration.namedChildren.some((child) => child.type === "primary_constructor")) return false;
  const body = declaration.namedChildren.find((child) => child.type === "class_body");
  return !!body?.namedChildren.some((member) => member.type === "secondary_constructor");
}

/**
 * How a Kotlin base-list entry names its supertype. A constructor call (`Base(args)`) is a class by its syntax. A bare
 * name (`Base`, or the type of `Face by delegate`) is an interface, or, in a class that may name its base class bare, a
 * class: the declaration it resolves to decides which.
 */
export type KotlinSupertypeEntry = "invoked" | "bare";

/** Kotlin base-list nodes whose direct `user_type` child is the whole supertype the entry names. */
const KOTLIN_SUPERTYPE_ENTRY_TYPES: Record<string, true> = { delegation_specifier: true, explicit_delegation: true };

/**
 * The form of the base-list entry that `identifier` names, or `null` when the identifier is not a whole type name: a
 * qualifier (`Outer` in `Outer.Inner`), a function type's parameter or return type, or a delegate expression (`d` in
 * `Face by d`) proves no supertype.
 */
export function kotlinSupertypeEntry(identifier: SyntaxNodeLike): KotlinSupertypeEntry | null {
  for (let current = identifier.parent; current && current.type !== "delegation_specifiers"; current = current.parent) {
    if (current.type === "constructor_invocation") return "invoked";
  }
  const type = identifier.parent;
  if (type?.type !== "user_type") return null;
  const qualified = type.namedChildren.filter((child) => child.type === "identifier").length > 1;
  if (qualified) return null;
  const entry = type.parent;
  if (!entry || !KOTLIN_SUPERTYPE_ENTRY_TYPES[entry.type]) return null;
  return "bare";
}

export const kotlinReceiverExtensions: ReceiverExtensionRules = {
  mayDeclare(index, mod, name) {
    const normalized = normalizeKotlinIdentifier(name);
    const file = fileIdentityKey(mod.file);
    const hasFunction = (spelling: string): boolean =>
      projectCallablesNamed(index, spelling).some(
        (def) => def.kind === SymbolKind.Function && (!def.isMember || fileIdentityKey(def.file) === file),
      );
    return (
      hasFunction(normalized) ||
      mod.imports.some(
        (imp) =>
          imp.kind === "named" && normalizeKotlinIdentifier(imp.local) === normalized && hasFunction(imp.imported),
      )
    );
  },
  isDeclaration: (_def, name) => !!name.parent && !!kotlinExtensionReceiverType(name.parent),
  async resolve({ index, mod, node, resolveJvmTypeName, deps }, receiver, member, argumentCount) {
    const selected = await lookupReceiverTypeExtension(
      index,
      mod,
      node,
      receiver,
      member,
      argumentCount,
      resolveJvmTypeName,
      deps,
    );
    if (selected.status !== "member") return undefined;
    const declaration = await declarationNodeOf(index, selected.member);
    const type = declaration && kotlinExtensionReceiverType(declaration.node);
    const nominal = type?.type === "nullable_type" ? type.namedChildren[0] : type;
    // A nominal owner proves no concrete arguments of a generic extension receiver.
    if (nominal?.type !== "user_type" || nominal.namedChildren.some((child) => child.type === "type_arguments")) {
      return undefined;
    }
    return selected.member;
  },
};
