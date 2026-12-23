import type { LanguageSupport } from "../../languages.js";
import { generatedMembersIn } from "../../languages/generated-members.js";
import type { GraphParameterShapes } from "../../languages/callable-arity.js";
import type { SyntaxNodeLike } from "../../languages/types.js";
import { SymbolKind, type SymbolDef } from "../../indexer/types.js";
import { graphRulesFor } from "../../indexer/member-lookup-policies/graph-rules.js";
import { scopeNodesFor } from "../../indexer/scope-nodes.js";
import { isCommentNode, sliceText, unquote } from "../../util/ast.js";
import { isJsTsLanguage } from "../../languages/js-family.js";
import {
  getMemberAccessParts,
  memberExpressionTypeFor,
  memberPropertyIdentifierTypes,
} from "../../util/member-access.js";
import type { CallerContextSyntax } from "../symbol-graph.js";

export type DetailedFunctionNode = {
  name: string;
  node: SyntaxNodeLike;
  def: SymbolDef;
  /** The name/modifiers live in a preceding property for recovered split methods. */
  modifierNode?: SyntaxNodeLike;
};

export type DetailedClassNode = {
  name: string;
  node: SyntaxNodeLike;
  def: SymbolDef;
};

export type CallerContextSyntaxRules = {
  /** Callable blocks that share a grammar name with non-callable blocks in other languages. */
  additionalCallerScope?: (node: SyntaxNodeLike) => CallerContextSyntax | undefined;
  /** Extra nodes the call visitor needs, such as Ruby bare calls and block entry. */
  unownedCallVisitorTypes?: ReadonlySet<string>;
  /** A call may resolve its receiver itself. Still visit that receiver's own children. */
  ownCallSkippedChild?: (parent: SyntaxNodeLike) => SyntaxNodeLike | null;
};

type UnownedCallSite = {
  node: SyntaxNodeLike;
  scope: SyntaxNodeLike;
  syntax: CallerContextSyntax | undefined;
  recordsOwnCall: boolean;
};

type ReferencedField = {
  def: SymbolDef;
  owner: SymbolDef;
  declaration: SyntaxNodeLike;
  initializer: SyntaxNodeLike;
};

export type DetailedDeclarationPassResult = {
  functionNodes: DetailedFunctionNode[];
  classNodes: DetailedClassNode[];
  referencedFields: ReferencedField[] | undefined;
  constStringOf: Map<string, string>;
  namedBodies: ReadonlySet<SyntaxNodeLike>;
  unownedCallSites: UnownedCallSite[] | undefined;
};

export const DETAILED_CALL_NODE_TYPES: ReadonlySet<string> = new Set([
  "call_expression",
  "call",
  "method_invocation",
  "invocation_expression",
  // PHP models plain calls and receiver calls as distinct nodes.
  "function_call_expression",
  "member_call_expression",
  "nullsafe_member_call_expression",
  "scoped_call_expression",
]);

/** Callable grammar nodes, including those that do not introduce a lexical function scope. */
const ANONYMOUS_CALLER_SYNTAX: Readonly<Record<string, CallerContextSyntax>> = {
  anonymous_method_expression: "function",
  arrow_function: "arrow",
  closure_expression: "closure",
  function: "function",
  function_expression: "function",
  anonymous_function: "function",
  generator_function: "function",
  func_literal: "function",
  lambda: "lambda",
  lambda_expression: "lambda",
  lambda_literal: "lambda",
};

export const isIdentifierType = (sup: LanguageSupport, type: string): boolean =>
  Array.isArray(sup.nodeTypes?.identifier) && sup.nodeTypes.identifier.includes(type);
const FUNCTION_NAME_NODE_TYPES = new Set(["identifier", "field_identifier", "operator_name", "destructor_name"]);

/** C and C++ put the function name in a nested declarator, not a `name` field. */
const FUNCTION_EXPRESSION_TYPES = new Set(["function_expression", "function", "generator_function"]);

/**
 * A named JavaScript/TypeScript function expression that no binding names: an object property
 * value (`{ value: function render() {} }`), a callback, or an IIFE. It is a caller in its own
 * right. A function expression that a declarator or assignment binds is recorded under that name.
 */
function isStandaloneNamedFunctionExpression(sup: LanguageSupport, node: SyntaxNodeLike): boolean {
  if (!isJsTsLanguage(sup.id) || !FUNCTION_EXPRESSION_TYPES.has(node.type) || !node.childForFieldName("name")) {
    return false;
  }
  const parent = node.parent;
  if (parent?.type === "variable_declarator" && parent.childForFieldName("value")?.id === node.id) return false;
  return !(parent?.type === "assignment_expression" && parent.childForFieldName("right")?.id === node.id);
}

function functionNameNode(node: SyntaxNodeLike): SyntaxNodeLike | null {
  const named = node.childForFieldName("name");
  if (named) return named;
  let current = node.childForFieldName("declarator");
  while (current) {
    if (FUNCTION_NAME_NODE_TYPES.has(current.type)) return current;
    let name = current.childForFieldName("name");
    while (name?.childForFieldName("name")) name = name.childForFieldName("name");
    if (name && FUNCTION_NAME_NODE_TYPES.has(name.type)) return name;
    const nested =
      current.childForFieldName("declarator") ??
      current.namedChildren.find((child) => child.type.includes("declarator")) ??
      null;
    if (nested && nested.id !== current.id) {
      current = nested;
      continue;
    }
    return current.namedChildren.find((child) => FUNCTION_NAME_NODE_TYPES.has(child.type)) ?? null;
  }
  return node.childForFieldName("type");
}

export function collectDetailedDeclarations(
  rootNode: SyntaxNodeLike,
  sup: LanguageSupport,
  source: string,
  locals: SymbolDef[],
  /** What the file's scope index already knows; omitted, the source is scanned for the generating text. */
  hasGeneratedMembers?: boolean,
  callerContextRules?: CallerContextSyntaxRules,
): DetailedDeclarationPassResult {
  const functionNodes: DetailedFunctionNode[] = [];
  const classNodes: DetailedClassNode[] = [];
  const constStringOf = new Map<string, string>();
  const namedBodies = new Set<SyntaxNodeLike>();
  let unownedCallSites: UnownedCallSite[] | undefined;
  let referencedFields: ReferencedField[] | undefined;
  const comprehensionTypes = callerContextRules ? scopeNodesFor(sup.id).classScopeComprehension?.types : undefined;
  const addFunction = (fn: DetailedFunctionNode): void => {
    functionNodes.push(fn);
    namedBodies.add(fn.node);
  };
  const memberExpressionType = memberExpressionTypeFor(sup);
  const propertyIdentifierTypes = memberPropertyIdentifierTypes(sup);
  const functionNodeTypes = new Set([
    "function_declaration",
    "generator_function_declaration",
    "function_definition",
    "method_declaration",
    "method_elem",
    "method_definition",
    "method_signature",
    "abstract_method_signature",
    "function_signature",
    "constructor_declaration",
    "function_item",
    "function_signature_item",
    "method",
    "protocol_function_declaration",
    "singleton_method",
    // C# local functions are callable in their own right; ownership stays with the
    // enclosing method, not the containing class.
    "local_function_statement",
  ]);
  const typeNodeTypes = new Set([
    "class_declaration",
    "record_declaration",
    "abstract_class_declaration",
    "class_definition",
    "object_declaration",
    "class",
    "interface_declaration",
    "module",
    "protocol_declaration",
    "trait_item",
    "trait_declaration",
    "struct_item",
    "struct_declaration",
    "class_specifier",
    "struct_specifier",
    // C/C++ unions declare members like structs (cpp.ts captures and classifies
    // union names as classes).
    "union_specifier",
    // Go methods sit beside the type, not inside it. Collect the type_spec so
    // member_of can name the receiver type the same way class bodies do.
    "type_spec",
    // Enums can implement interfaces/protocols in several supported languages
    // (Java, C#, PHP, Kotlin) - treat them as class-kind nodes so
    // emitClassInheritanceEdges sees them and wires implements/extends edges.
    "enum_declaration",
  ]);

  const findDefinition = (name: string, nameNode: SyntaxNodeLike): SymbolDef | undefined => {
    const candidates = locals.filter((local) => local.localName === name);
    const exact = candidates.find((local) => local.range.start.index === nameNode.startIndex);
    if (exact) return exact;
    const containing = candidates
      .filter(
        (local) =>
          (local.range.start.index ?? Number.POSITIVE_INFINITY) <= nameNode.startIndex &&
          (local.range.end.index ?? Number.NEGATIVE_INFINITY) >= nameNode.endIndex,
      )
      .sort(
        (left, right) =>
          (left.range.end.index ?? 0) -
          (left.range.start.index ?? 0) -
          ((right.range.end.index ?? 0) - (right.range.start.index ?? 0)),
      );
    return containing[0] ?? candidates[0];
  };

  /** A definition whose name starts inside `nameNode`, without falling back to a same-named one. */
  const findDefinitionAt = (name: string, nameNode: SyntaxNodeLike): SymbolDef | undefined =>
    locals.find(
      (local) =>
        local.localName === name &&
        (local.range.start.index ?? Number.NEGATIVE_INFINITY) >= nameNode.startIndex &&
        (local.range.start.index ?? Number.POSITIVE_INFINITY) < nameNode.endIndex,
    );

  const declarationShapes = graphRulesFor(sup.id).declarationShapes;
  const splitMethodName = declarationShapes?.splitMethodName;
  const fieldInitializerMatchesTypeQuery = declarationShapes?.fieldInitializerMatchesTypeQuery;
  const propertyAccessors = declarationShapes?.propertyAccessors;
  const accessorDeclarationType = propertyAccessors?.declarationType;
  const accessorReceiverType = propertyAccessors?.receiverType;
  const accessorVariableType = propertyAccessors?.variableType;
  const accessorNameType = propertyAccessors?.nameType;
  const accessorTypes = propertyAccessors?.accessorTypes;
  const objectTypeAliasDeclaration = declarationShapes?.objectTypeAlias?.declarationType;
  const objectTypeAliasValue = declarationShapes?.objectTypeAlias?.valueType;
  const factoryAssignmentType = declarationShapes?.assignedFactoryType?.assignmentType;
  const factoryTargetType = declarationShapes?.assignedFactoryType?.targetType;
  const factoryCallType = declarationShapes?.assignedFactoryType?.callType;
  const factoryReceiverName = declarationShapes?.assignedFactoryType?.receiverName;
  const factoryMethodName = declarationShapes?.assignedFactoryType?.methodName;
  const generatedMembers = generatedMembersIn(sup, source, hasGeneratedMembers);
  const walk = (
    node: SyntaxNodeLike,
    scope?: SyntaxNodeLike,
    syntax?: CallerContextSyntax,
    recordsOwnCall = true,
  ): void => {
    const type = node.type;
    // A method a call generates is declared at its argument token and has no body to walk.
    if (generatedMembers) {
      for (const member of generatedMembers(node)) {
        const def = findDefinitionAt(member.name, member.node);
        if (def) addFunction({ name: member.name, node: member.node, def });
      }
    }
    const functionLike = functionNodeTypes.has(type) || isStandaloneNamedFunctionExpression(sup, node);
    const functionName = functionLike ? functionNameNode(node) : undefined;
    const missingName = functionName && functionName.startIndex === functionName.endIndex;
    const splitCandidate = missingName || type === "call_signature";
    const splitName = splitMethodName && splitCandidate ? splitMethodName(node) : undefined;
    if (functionLike) {
      const nameNode = splitName ?? functionName;
      const name = nameNode ? sliceText(nameNode, source) : undefined;
      if (name) {
        // A declaration is modeled only through the symbol at its own name. Falling back to a
        // same-named symbol elsewhere would give this body another declaration's identity.
        const def = findDefinitionAt(name, nameNode!);
        if (def) {
          const fn: DetailedFunctionNode = { name, node, def };
          if (splitName?.parent) fn.modifierNode = splitName.parent;
          addFunction(fn);
        }
      }
    } else if (splitName) {
      const name = sliceText(splitName, source);
      const def = findDefinitionAt(name, splitName);
      if (def) {
        const fn: DetailedFunctionNode = { name, node, def };
        if (splitName.parent) fn.modifierNode = splitName.parent;
        addFunction(fn);
      }
    } else if (accessorDeclarationType && type === accessorDeclarationType && accessorReceiverType?.(node)) {
      const variable = node.namedChildren.find((child) => child.type === accessorVariableType);
      const nameNode = variable?.namedChildren.find((child) => child.type === accessorNameType);
      const name = nameNode ? sliceText(nameNode, source) : undefined;
      const def = name && nameNode ? findDefinitionAt(name, nameNode) : undefined;
      if (def && name) {
        for (const accessor of node.namedChildren) {
          if (accessorTypes?.[accessor.type]) {
            addFunction({ name, node: accessor, def });
          }
        }
      }
    } else if (
      typeNodeTypes.has(type) ||
      (objectTypeAliasDeclaration &&
        type === objectTypeAliasDeclaration &&
        node.childForFieldName("value")?.type === objectTypeAliasValue)
    ) {
      const nameNode = node.childForFieldName("name");
      const name = nameNode ? sliceText(nameNode, source) : undefined;
      if (name) {
        const def = findDefinitionAt(name, nameNode!);
        if (def) classNodes.push({ name, node, def });
      }
    } else if (type === "variable_declarator" || type === "public_field_definition" || type === "field_definition") {
      const nameNode = node.childForFieldName("name") ?? node.childForFieldName("property");
      const valueNode = node.childForFieldName("value");
      if (nameNode && valueNode) {
        if (valueNode.type === "string") {
          const name = sliceText(nameNode, source);
          const value = unquote(sliceText(valueNode, source));
          constStringOf.set(name, value);
        }
        const valueType = String(valueNode.type || "");
        if (/arrow_function|function/.test(valueType)) {
          const name = sliceText(nameNode, source);
          const def = findDefinitionAt(name, nameNode);
          if (def) addFunction({ name, node: valueNode, def });
        } else if (fieldInitializerMatchesTypeQuery?.(node, valueNode, sup.normalizeIdentifier)) {
          const def = findDefinitionAt(sliceText(nameNode, source), nameNode);
          const ownerName = node.parent?.parent?.childForFieldName("name");
          const owner = ownerName && findDefinitionAt(sliceText(ownerName, source), ownerName);
          if (def?.kind === SymbolKind.Variable && def.isMember && owner?.kind === SymbolKind.Class) {
            (referencedFields ??= []).push({ def, owner, declaration: node, initializer: valueNode });
          }
        }
      }
    } else if (type === "assignment_expression") {
      const left = node.childForFieldName("left");
      const right = node.childForFieldName("right");
      if (left && right) {
        const valueType = String(right.type || "");
        if (/arrow_function|function/.test(valueType)) {
          let name: string | null = null;
          if (left.type === memberExpressionType) {
            const { property: prop } = getMemberAccessParts(sup, left);
            if (prop && propertyIdentifierTypes.includes(prop.type)) name = sliceText(prop, source);
          } else if (left.type === "identifier") {
            name = sliceText(left, source);
          }
          // A member target (`exports.handler = function () {}`) binds only a definition declared at
          // that assignment; a same-named declaration elsewhere in the file is a different symbol.
          let def: SymbolDef | undefined;
          if (name)
            def =
              left.type === memberExpressionType
                ? (findDefinitionAt(name, left) ?? findDefinitionAt(name, right))
                : findDefinition(name, left);
          if (name && def) {
            addFunction({ name, node: right, def });
          } else {
            // Otherwise a named function expression is the caller under its own name.
            const ownName = FUNCTION_EXPRESSION_TYPES.has(right.type) ? right.childForFieldName("name") : null;
            const ownDef = ownName ? findDefinitionAt(sliceText(ownName, source), ownName) : undefined;
            if (ownName && ownDef) addFunction({ name: sliceText(ownName, source), node: right, def: ownDef });
          }
        }
      }
    } else if (factoryAssignmentType && type === factoryAssignmentType) {
      const left = node.childForFieldName("left");
      const right = node.childForFieldName("right");
      const receiver = right?.childForFieldName("receiver");
      const method = right?.childForFieldName("method");
      if (
        left?.type === factoryTargetType &&
        right?.type === factoryCallType &&
        receiver?.text === factoryReceiverName &&
        method?.text === factoryMethodName
      ) {
        const name = sliceText(left, source);
        const def = findDefinition(name, left!);
        if (def) classNodes.push({ name, node, def });
      }
    }

    // A named body is registered here or by its parent before its subtree is visited.
    // Collect only syntax sites outside those bodies; resolution replays the sites, not the tree.
    if (scope) {
      // Parser recovery can detach a binding from its body; do not infer a source origin in that subtree.
      if (type === "ERROR" || namedBodies.has(node)) {
        scope = undefined;
      } else if (node !== rootNode) {
        const anonymous = ANONYMOUS_CALLER_SYNTAX[type] ?? callerContextRules?.additionalCallerScope?.(node);
        if (anonymous && !node.childForFieldName("name")) {
          scope = node;
          syntax = anonymous;
        } else if (anonymous || (sup.createsFunctionScope(node) && !comprehensionTypes?.has(type))) {
          // An unindexed named function or unknown callable is not a source context.
          scope = undefined;
        }
      }
    }
    if (
      scope &&
      ((recordsOwnCall && DETAILED_CALL_NODE_TYPES.has(type)) || callerContextRules?.unownedCallVisitorTypes?.has(type))
    ) {
      (unownedCallSites ??= []).push({ node, scope, syntax, recordsOwnCall });
    }
    const skipped = scope && callerContextRules?.ownCallSkippedChild?.(node);
    for (const child of node.namedChildren) {
      walk(
        child,
        scope,
        syntax,
        !skipped || skipped.startIndex !== child.startIndex || skipped.endIndex !== child.endIndex,
      );
    }
  };

  walk(rootNode, callerContextRules ? rootNode : undefined);
  return { functionNodes, classNodes, referencedFields, constStringOf, namedBodies, unownedCallSites };
}

export function findFirstNodeByType(node: SyntaxNodeLike, type: string): SyntaxNodeLike | null {
  for (const child of node.namedChildren ?? []) {
    if (child.type === type) return child;
    const found = findFirstNodeByType(child, type);
    if (found) return found;
  }
  return null;
}
/**
 * Parameter-list nodes shared by receiver classification and declaration arity. The union keeps
 * Kotlin `function_value_parameters` and Ruby `block_parameters` recognized; declaration arity
 * excludes the block and lambda forms because they belong to nested scopes.
 */
export const PARAMETER_LIST_NODE_TYPES: Record<string, true> = {
  block_parameters: true,
  formal_parameters: true,
  function_parameter_clause: true,
  function_value_parameters: true,
  lambda_parameters: true,
  method_parameters: true,
  parameter_list: true,
  parameters: true,
};

/**
 * C/C++ trailing parameter-list markers that accept zero or more arguments and so are not fixed
 * positional parameters. tree-sitter-c spells a bare `...` as a named `variadic_parameter`;
 * tree-sitter-cpp spells a parameter pack `T... name` as `variadic_parameter_declaration` (its
 * bare `...` is an unnamed token the parser already omits from the named children). Go's
 * `variadic_parameter_declaration` shares the C++ name but is a different language's rest form,
 * so callers gate on the C/C++ language ids.
 */
const VARIADIC_PARAMETER_MARKER_TYPES: Record<string, true> = {
  variadic_parameter: true,
  variadic_parameter_declaration: true,
};

/** Whether a parameter node is a C/C++ variadic marker rather than a fixed positional parameter. */
export function isVariadicParameterMarker(node: SyntaxNodeLike): boolean {
  return !!VARIADIC_PARAMETER_MARKER_TYPES[node.type];
}

/**
 * Positional parameter count of a member/function declaration node, or undefined when the node
 * declares no parameter list. A direct-parameter shape distinguishes a zero-parameter declaration
 * from an unknown shape; callers select the shapes before walking declarations.
 * Used for public declaration metadata and C++ declaration correspondence, never to establish
 * accepted call ranges. Receiver call selection uses the shared callable ranges instead.
 *
 * The count is the number of *required-or-defaulted* fixed parameters; C/C++ variadic markers are
 * excluded because they accept zero arguments, while each language's own maximum-arity handling
 * keeps their upper bound unbounded.
 */
export function declarationMemberArity(
  declarationNode: SyntaxNodeLike,
  shapes?: GraphParameterShapes,
): number | undefined {
  const directParameterChildType = shapes?.directParameterChildType;
  const variadicMarkerTypes = shapes?.variadicMarkerTypes;
  const positionalParameterChildType = shapes?.positionalParameterChildType;
  const ignoredParameterTypes = shapes?.ignoredParameterTypes;
  let parameters = declarationNode.childForFieldName("parameters");
  if (!parameters) {
    for (const type of Object.keys(PARAMETER_LIST_NODE_TYPES)) {
      if (type === "block_parameters" || type === "lambda_parameters") continue;
      parameters = findFirstNodeByType(declarationNode, type);
      if (parameters) break;
    }
  }
  if (!parameters) {
    if (!directParameterChildType) return undefined;
    return (declarationNode.namedChildren ?? []).filter((child) => child.type === directParameterChildType).length;
  }
  let positionalParameters = (parameters.namedChildren ?? []).filter((child) => !isCommentNode(child));
  if (variadicMarkerTypes) {
    positionalParameters = positionalParameters.filter((child) => !variadicMarkerTypes.has(child.type));
  }
  if (positionalParameterChildType) {
    positionalParameters = positionalParameters.filter((child) => child.type === positionalParameterChildType);
  }
  if (ignoredParameterTypes) {
    positionalParameters = positionalParameters.filter((child) => !ignoredParameterTypes.has(child.type));
  }
  if (shapes?.soleVoidMeansEmpty && positionalParameters.length === 1) {
    const parameterParts = positionalParameters[0]!.namedChildren.filter((child) => !isCommentNode(child));
    if (
      parameterParts.length === 1 &&
      parameterParts[0]?.type === "primitive_type" &&
      parameterParts[0].text === "void"
    ) {
      return 0;
    }
  }
  return positionalParameters.length;
}

export function scanForAliasUse(
  node: SyntaxNodeLike,
  sup: LanguageSupport,
  source: string,
  cb: (name: string, atNode: SyntaxNodeLike) => void,
): void {
  if (isIdentifierType(sup, node.type)) {
    const name = sliceText(node, source);
    cb(name, node);
  }
  for (const child of node.namedChildren) scanForAliasUse(child, sup, source, cb);
}
