import type { CallableArity } from "../../languages/callable-arity.js";
import {
  kotlinClassParameterIsProperty,
  kotlinExtensionReceiverType,
  kotlinEnclosingReceiverScopes,
  kotlinIsClassBody,
  kotlinPlatformRole,
} from "../../languages/kotlin-graph.js";
import type { SyntaxNodeLike } from "../../languages/types.js";
import { isCommentNode } from "../../util/ast.js";
import { normalizeKotlinIdentifier, normalizeKotlinQualifiedName } from "../../util/identifiers.js";
import { fileIdentityKey } from "../../util/paths.js";
import { AMBIGUOUS_RECEIVER_MEMBER_REASON, UNPLACED_NAME_REASON } from "../ambiguous-resolution.js";
import type { MemberLookupPolicy, ReceiverHooks } from "./types.js";
import { kotlinReceiverExtensions } from "./kotlin-owner.js";
import type { ImplicitReceiverRules, MemberUseSyntax } from "./receiver-syntax-types.js";

const CALL = { nodeType: "call_expression", calleeNamedIndex: 0 };
export const kotlinMemberUseSyntax: MemberUseSyntax = {
  parentCall: CALL,
  openReferenceTypes: { callable_reference: true },
  openSeparator: "::",
};
export const kotlinImplicitReceiverRules: ImplicitReceiverRules = {
  call: CALL,
  references: { callable_reference: true },
  memberRoot(name) {
    const parent = name.parent;
    if (parent?.type === "value_argument") {
      // Admit direct reads of enclosing members without extending implicit
      // lambda or extension-receiver lookup to every argument expression.
      return (
        parent.namedChildren.findLast((child) => !isCommentNode(child))?.id === name.id &&
        !kotlinEnclosingReceiverScopes(name).length
      );
    }
    const root = parent?.type === "unary_expression" && parent.child(1)?.type === "!!" ? parent : name;
    return root.parent?.type === "navigation_expression" && root.parent.namedChildren[0]?.id === root.id;
  },
  staticContext: true,
  staticMissChecksInstance: true,
};
/** A Kotlin property is invokable when its declared function type or initializer proves it. */
export function kotlinPropertyInvocationArity(nameNode: SyntaxNodeLike): CallableArity | null | undefined {
  const variable = nameNode.parent;
  if (variable?.type !== "variable_declaration" || variable.parent?.type !== "property_declaration") return undefined;
  const type = variable.namedChildren.find((child) => child.type === "function_type");
  const parameters = type?.namedChildren.find((child) => child.type === "function_type_parameters");
  if (parameters) {
    const count = parameters.namedChildren.filter((child) => !isCommentNode(child)).length;
    return { minArgs: count, maxArgs: count };
  }
  const initializer = variable.parent.namedChildren.find((child) => child !== variable);
  if (initializer?.type === "callable_reference") return null;
  if (initializer?.type !== "lambda_literal") return undefined;
  const lambdaParameters = initializer.namedChildren.find((child) => child.type === "lambda_parameters");
  if (!lambdaParameters) return null;
  const count = lambdaParameters.namedChildren.filter((child) => !isCommentNode(child)).length;
  return { minArgs: count, maxArgs: count };
}

function kotlinWrittenType(name: SyntaxNodeLike, nullableAccess: boolean): SyntaxNodeLike | null | undefined {
  const binding = name.parent;
  if (!binding) return null;
  if (binding.type !== "parameter" && binding.type !== "class_parameter" && binding.type !== "variable_declaration") {
    return null;
  }
  let type = binding.namedChildren.find((child) => child.startIndex >= name.endIndex);
  let modifiers = binding.previousNamedSibling;
  while (modifiers && isCommentNode(modifiers)) modifiers = modifiers.previousNamedSibling;
  if (binding.type === "class_parameter") modifiers = binding.namedChildren.find((child) => child.type === "modifiers");
  if (
    (modifiers?.type === "modifiers" || modifiers?.type === "parameter_modifiers") &&
    modifiers.namedChildren.some((child) => child.type === "parameter_modifier" && child.child(0)?.type === "vararg")
  )
    return null;
  // A getter and a delegate wrap their expressions; neither is a direct property initializer.
  if (!type && binding.parent?.type === "property_declaration") return undefined;
  if (nullableAccess && type?.type === "nullable_type") type = type.namedChildren[0];
  if (type?.type !== "user_type") return null;
  return type.namedChildren.findLast((child) => child.type === "identifier") ?? null;
}

function propertyOwner(name: SyntaxNodeLike): SyntaxNodeLike | undefined {
  const binding = name.parent;
  if (binding?.type === "class_parameter" && kotlinClassParameterIsProperty(binding)) {
    return binding.parent?.parent?.parent ?? undefined;
  }
  if (binding?.type !== "variable_declaration" || binding.parent?.type !== "property_declaration") return undefined;
  const body = binding.parent.parent;
  if (kotlinIsClassBody(body)) return body?.parent ?? undefined;
}

export const kotlinPropertyReferences: Pick<
  MemberLookupPolicy,
  "unprovenReference" | "unprovenMemberImport" | "referenceFamilyUnproven"
> = {
  referenceFamilyUnproven(name) {
    const declaration = name.parent;
    // Navigation can choose the common declaration; rename cannot edit the unlinked platform implementations.
    return !!declaration && !!kotlinPlatformRole(declaration) && !!kotlinExtensionReceiverType(declaration);
  },
  unprovenReference(node, reason, definition, { sameFile }) {
    if (reason !== UNPLACED_NAME_REASON || node.type !== "identifier") return false;
    const owner = propertyOwner(definition);
    if (!owner) return false;
    const enclosing = owner.type === "companion_object" ? owner.parent?.parent : owner;
    if (!enclosing) return false;
    if (sameFile && node.startIndex >= enclosing.startIndex && node.endIndex <= enclosing.endIndex) return true;
    if (owner.type === "companion_object") return false;
    const name = owner.childForFieldName("name");
    if (!name) return false;
    // An ordinary argument can read an inherited property even though it is not a member-access root.
    for (let current = node.parent; current; current = current.parent) {
      if (current.type !== "class_declaration" && current.type !== "object_declaration") continue;
      const bases = current.namedChildren.find((child) => child.type === "delegation_specifiers");
      if (!bases) continue;
      for (const base of bases.namedChildren) {
        const entry = base.namedChildren[0];
        const type = entry?.type === "constructor_invocation" ? entry.namedChildren[0] : entry;
        const id = type?.namedChildren.findLast((child) => child.type === "identifier");
        if (id && normalizeKotlinIdentifier(id.text) === normalizeKotlinIdentifier(name.text)) return true;
      }
    }
    return false;
  },
  unprovenMemberImport(index, file, definition, name) {
    const owner = propertyOwner(name);
    if (owner?.type !== "companion_object" && owner?.type !== "object_declaration") return false;
    const imports = index.byFile.get(fileIdentityKey(file))?.imports;
    if (!imports?.length) return false;
    const member = normalizeKotlinIdentifier(definition.localName);
    for (const imp of imports) {
      if (
        imp.kind !== "named" ||
        typeof imp.resolved === "string" ||
        normalizeKotlinIdentifier(imp.imported) !== member
      )
        continue;
      let path = member;
      for (let current: SyntaxNodeLike | null | undefined = owner; current; current = current.parent?.parent) {
        const part = current.childForFieldName("name")?.text ?? "Companion";
        path = `${normalizeKotlinIdentifier(part)}.${path}`;
        if (!kotlinIsClassBody(current.parent)) break;
      }
      const pkg = index.byFile.get(fileIdentityKey(definition.file))?.jvmFacts?.packageName;
      const qualified = pkg ? `${normalizeKotlinQualifiedName(pkg)}.${path}` : path;
      if (normalizeKotlinQualifiedName(imp.from) === qualified) return true;
    }
    return false;
  },
};

export const kotlinReceiverHooks: ReceiverHooks = {
  implicit: kotlinImplicitReceiverRules,
  extensions: kotlinReceiverExtensions,
  memberUse: kotlinMemberUseSyntax,
  syntax: {
    writtenType: kotlinWrittenType,
    outerInstanceBoundary(container) {
      if (!kotlinIsClassBody(container.parent)) return false;
      if (container.type === "object_declaration" || container.type === "companion_object") return true;
      const modifiers = container.namedChildren.find((child) => child.type === "modifiers");
      return (
        container.type === "class_declaration" &&
        !modifiers?.namedChildren.some((modifier) => modifier.child(0)?.type === "inner")
      );
    },
    initializerBinding: (binding) => binding.parent ?? binding,
    nullableReceiver(receiver) {
      if (receiver.type === "unary_expression" && receiver.child(1)?.type === "!!") {
        return receiver.namedChildren[0] ?? null;
      }
      return receiver.parent?.child(1)?.type === "?." ? receiver : null;
    },
  },
  callablePropertyArity: kotlinPropertyInvocationArity,
  namedOwnMemberMissReason: AMBIGUOUS_RECEIVER_MEMBER_REASON,
  trailingLambdaCalls: true,
  lambdaReceiverThis: true,
  access: { typeNameType: "user_type", unitPeerNames: true },
};
