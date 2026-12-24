import { registerLanguage } from "../registry.js";
import { nodeTypeIn } from "./shared.js";
import {
  cFamilyBlock,
  cFamilyContainerClassifyDefinition,
  cFamilyControlSplitPoints,
  cFamilyEnclosedFunctionQueries,
  cFamilyFunctionBlock,
  cFamilyTypedefBlock,
  cFunctionNameQuery,
  cFamilyIsDeclarationName,
  cFamilyTypeIdentifierBlock,
  cppQualifiedFunctionNameQuery,
  createCFamilyLanguageDefinition,
  findAncestor,
  isInField,
  isSpecifierNameField,
} from "./c-family.js";
import type { SyntaxNodeLike } from "../types.js";
import { fieldIncludesNode } from "../../util/ast.js";

const CPP_PARAMETERS: Readonly<Record<string, true>> = {
  parameter_declaration: true,
  optional_parameter_declaration: true,
  variadic_parameter_declaration: true,
};

function innerDeclarator(node: SyntaxNodeLike): SyntaxNodeLike | null {
  const declarator = node.childForFieldName("declarator");
  if (declarator) return declarator;
  if (
    node.type === "reference_declarator" ||
    node.type === "parenthesized_declarator" ||
    node.type === "variadic_declarator"
  ) {
    return node.namedChildren.find((child) => child.type !== "comment") ?? null;
  }
  return null;
}

export const CPP_RANGE_BINDING_PARENTS: ReadonlySet<string> = new Set([
  "for_range_loop",
  "pointer_declarator",
  "reference_declarator",
  "parenthesized_declarator",
  "array_declarator",
  "attributed_declarator",
  "structured_binding_declarator",
]);

function cppRangeForBinding(name: SyntaxNodeLike): SyntaxNodeLike | null {
  let child = name;
  for (let parent = child.parent; parent && CPP_RANGE_BINDING_PARENTS.has(parent.type); parent = child.parent) {
    if (parent.type !== "structured_binding_declarator" && innerDeclarator(parent)?.id !== child.id) return null;
    if (parent.type === "for_range_loop") return parent;
    child = parent;
  }
  return null;
}

/** The range expression reads the outer scope, not the loop's iteration variable. */
export function cppRangeBindingVisibleAt(name: SyntaxNodeLike, use: SyntaxNodeLike): boolean {
  const loop = cppRangeForBinding(name);
  if (!loop || name.startIndex === use.startIndex) return true;
  const body = loop.childForFieldName("body");
  return !!body && body.startIndex <= use.startIndex && use.endIndex <= body.endIndex;
}

/** Narrow reads inside array bounds or defaults only when the parser proves a prototype. */
function parameterDeclarationName(node: SyntaxNodeLike): boolean | undefined {
  for (let parent = node.parent; parent; parent = parent.parent) {
    if (CPP_PARAMETERS[parent.type]) {
      for (let name = innerDeclarator(parent); name; name = innerDeclarator(name)) {
        if (name.id === node.id) return true;
      }
      const list = parent.parent;
      const declarator = list?.type === "parameter_list" ? list.parent : null;
      if (declarator && cppProvenPrototype(declarator)) return false;
      return undefined;
    }
    if (parent.type === "parameter_list" || parent.type === "compound_statement" || parent.type === "lambda_expression")
      break;
  }
  return undefined;
}

function cppSyntaxHasError(node: SyntaxNodeLike): boolean {
  if (node.type === "ERROR" || node.startIndex === node.endIndex) return true;
  for (let index = 0, child: SyntaxNodeLike | null; (child = node.child(index)); index += 1) {
    if (cppSyntaxHasError(child)) return true;
  }
  return false;
}

const CPP_PROTOTYPE_DECLARATIONS: Readonly<Record<string, true>> = {
  declaration: true,
  field_declaration: true,
  type_definition: true,
  alias_declaration: true,
};

/**
 * `T f(args) MACRO;` in a class body recovers the macro as a member declaration of its own, which leaves this member
 * with a missing `;`.
 */
function cppEndsAtTrailingMacro(declaration: SyntaxNodeLike, terminator: SyntaxNodeLike): boolean {
  if (terminator.startIndex !== terminator.endIndex || declaration.parent?.type !== "field_declaration_list")
    return false;
  let next = declaration.nextSibling;
  while (next?.type === "comment") next = next.nextSibling;
  return (
    next?.type === "field_declaration" &&
    next.namedChildren.length === 1 &&
    next.namedChildren[0]?.type === "type_identifier"
  );
}

/** Error recovery can put a function definition's declarator in a declaration or an ERROR node. */
function cppProvenPrototype(node: SyntaxNodeLike): boolean {
  if (node.type !== "function_declarator" && node.type !== "abstract_function_declarator") return false;
  if (!node.childForFieldName("parameters")?.namedChildren.length) return false;
  let declaration = node.parent;
  while (declaration && !CPP_PROTOTYPE_DECLARATIONS[declaration.type]) {
    if (
      declaration.type === "ERROR" ||
      declaration.type === "function_definition" ||
      declaration.type === "lambda_expression"
    )
      return false;
    declaration = declaration.parent;
  }
  if (!declaration) return false;
  let terminator: SyntaxNodeLike | null = null;
  let hasError = false;
  for (let index = 0, child: SyntaxNodeLike | null; (child = declaration.child(index)); index += 1) {
    if (child.type === "comment") continue;
    if (terminator && cppSyntaxHasError(terminator)) hasError = true;
    terminator = child;
  }
  if (terminator?.type !== ";" || hasError) return false;
  if (cppSyntaxHasError(terminator) && !cppEndsAtTrailingMacro(declaration, terminator)) return false;
  let next = declaration.nextSibling;
  while (next?.type === "comment") next = next.nextSibling;
  if (next && (next.type === "ERROR" || next.startIndex === next.endIndex)) return false;
  for (let parent = declaration.parent; parent; parent = parent.parent) {
    if (parent.type === "ERROR") return false;
  }
  return true;
}

const cppOpensBlock = nodeTypeIn(["compound_statement", "for_statement", "for_range_loop", "catch_clause"]);
const cppHasCondition = nodeTypeIn(["if_statement", "while_statement", "switch_statement"]);

function createsCppBlockScope(node: SyntaxNodeLike): boolean {
  if (cppOpensBlock(node)) return true;
  if (cppHasCondition(node)) {
    const condition = node.childForFieldName("condition");
    if (condition?.childForFieldName("value")?.type === "declaration") return true;
    const initializer = condition?.childForFieldName("initializer");
    return !!initializer?.namedChildren.some((child) => child.type === "declaration");
  }
  return cppProvenPrototype(node);
}

/** The member named by a constructor initializer, not an expression in its argument list. */
export function cppMemberInitializerName(node: SyntaxNodeLike): boolean {
  return node.type === "field_identifier" && node.parent?.type === "field_initializer";
}

/**
 * The name before `::`, plain (`Foo::make`) or with template arguments (`Box<T>::make`). It names a class, enum or
 * namespace, never the entity the path ends in.
 */
export function cppQualifierName(node: SyntaxNodeLike): boolean {
  const parent = node.parent;
  const head = parent?.type === "template_type" && parent.childForFieldName("name")?.id === node.id ? parent : node;
  const path = head.parent;
  return path?.type === "qualified_identifier" && path.childForFieldName("scope")?.id === head.id;
}

/** Declarations that end the walk from an array bound to the declarator that holds it. */
const CPP_DECLARATOR_OWNERS: Readonly<Record<string, true>> = {
  ...CPP_PROTOTYPE_DECLARATIONS,
  ...CPP_PARAMETERS,
  function_definition: true,
  compound_statement: true,
};

function cppInArrayBound(node: SyntaxNodeLike): boolean {
  for (let child = node, parent = node.parent; parent && !CPP_DECLARATOR_OWNERS[parent.type]; ) {
    if (parent.type === "array_declarator" && parent.childForFieldName("declarator")?.id !== child.id) return true;
    child = parent;
    parent = parent.parent;
  }
  return false;
}

/** Finds the qualified path of a using-declaration at its terminal name. */
export function cppUsingQualifiedName(
  node: SyntaxNodeLike,
  scope: "lexical" | "class" = "lexical",
): SyntaxNodeLike | null {
  let current = node;
  for (
    let parent = node.parent;
    parent?.type === "qualified_identifier" && parent.childForFieldName("name")?.id === current.id;
    parent = parent.parent
  ) {
    current = parent;
  }
  const declaration = current.parent;
  if (current === node || declaration?.type !== "using_declaration") return null;
  // A class using-declaration exposes a base member; `using Base::Base` must not shadow the base type.
  const inClass = declaration.parent?.type === "field_declaration_list";
  return inClass === (scope === "class") ? current : null;
}

const cppFunctionIdentifier = "[(identifier) (field_identifier)] @candidate_name";
// Keep the name as the last step of the match, but do not make Tree-sitter analyze all the
// declaration and function-definition states to reach it.
const cppFunctionSymbolQuery = `(function_declarator declarator: [
  (identifier) @candidate_name
  (field_identifier) @candidate_name
  (destructor_name) @candidate_name
  (operator_name) @candidate_name
  (pointer_declarator declarator: ${cppFunctionIdentifier})
  (parenthesized_declarator (pointer_declarator declarator: ${cppFunctionIdentifier}))
  ${cppQualifiedFunctionNameQuery("candidate_name")}
])`;

function cppFunctionQueryWithoutTree(query: string, kind: "exports" | "locals"): string {
  return query.replace(cppFunctionSymbolQuery, () =>
    cFamilyEnclosedFunctionQueries(cFunctionNameQuery("name", true), kind).join("\n"),
  );
}

/** Check the outer half of a function-name match, including its actual declarator field. */
export function cppAcceptFunctionName(name: SyntaxNodeLike): boolean {
  let declarator = name;
  let fn = name.parent;
  while (fn && fn.type !== "function_declarator") {
    declarator = fn;
    fn = fn.parent;
  }
  if (!fn) return false;
  let root = fn;
  let owner = root.parent;
  if (owner?.type === "pointer_declarator" || owner?.type === "reference_declarator") {
    const wrapsName =
      declarator.type === "identifier" ||
      declarator.type === "field_identifier" ||
      declarator.type === "qualified_identifier" ||
      (owner.type === "reference_declarator" && declarator.type === "operator_name");
    if (!wrapsName) return false;
    if (owner.type === "pointer_declarator" && !fieldIncludesNode(owner, "declarator", root)) return false;
    root = owner;
    owner = root.parent;
  }
  return (
    !!owner &&
    (owner.type === "function_definition" || owner.type === "declaration") &&
    fieldIncludesNode(owner, "declarator", root)
  );
}

export const CPP_DEF = createCFamilyLanguageDefinition({
  id: "cpp",
  // Module-interface units use `.cppm`/`.ixx`/`.mxx` by convention; without them a declared
  // `export module foo;` is never discovered, so a first-party `import foo;` stays external.
  extensions: [".cc", ".cpp", ".cxx", ".c++", ".hpp", ".hh", ".hxx", ".ipp", ".tpp", ".inl", ".cppm", ".ixx", ".mxx"],
  includeFieldIdentifier: true,
  native: { queryWithoutTree: cppFunctionQueryWithoutTree },
  functionSymbolQuery: cppFunctionSymbolQuery,
  usesQueryDrivenLocals: true,
  membersAreImplicitlyInScope: true,
  blocks: (functionNameQuery) => [
    cFamilyFunctionBlock(functionNameQuery),
    cFamilyTypeIdentifierBlock("class_specifier", "class", "class"),
    cFamilyTypeIdentifierBlock("struct_specifier", "struct", "struct"),
    cFamilyTypeIdentifierBlock("enum_specifier", "enum", "enum"),
    cFamilyBlock("namespace_definition", "name: (namespace_identifier) @chunk.name", "namespace", "module"),
    cFamilyTypeIdentifierBlock("alias_declaration", "type", "type"),
    cFamilyTypedefBlock(),
  ],
  splitPoints: [...cFamilyControlSplitPoints, "try_statement", "catch_clause"],
  extraSymbolQueries: [
    `(class_specifier name: (type_identifier) @name)`,
    `(class_specifier name: (template_type name: (type_identifier) @name))`,
    `(union_specifier name: (type_identifier) @name)`,
    `(enumerator name: (identifier) @name)`,
    `(namespace_definition name: (namespace_identifier) @name)`,
    `(namespace_definition name: (nested_namespace_specifier (namespace_identifier) @name))`,
    `(alias_declaration name: (type_identifier) @name)`,
    `(concept_definition name: (identifier) @name)`,
    `(preproc_def name: (identifier) @name)`,
    `(preproc_function_def name: (identifier) @name)`,
    `(for_range_loop declarator: [(identifier) @name (reference_declarator (identifier) @name) (pointer_declarator declarator: (identifier) @name)])`,
    // Data members written behind a pointer, reference, or array declarator (`Doc* doc_;`, `T items_[4];`).
    `(field_declaration declarator: [(pointer_declarator declarator: [(field_identifier) @name (pointer_declarator declarator: (field_identifier) @name) (array_declarator declarator: (field_identifier) @name)]) (reference_declarator (field_identifier) @name) (array_declarator declarator: (field_identifier) @name)])`,
    // Only class, struct, and union specifiers use a field_declaration_list as their body.
    `body: (field_declaration_list [
      (field_declaration declarator: [
        (function_declarator declarator: (field_identifier) @name)
        (pointer_declarator declarator: (function_declarator declarator: (field_identifier) @name))
        (reference_declarator (function_declarator declarator: [(field_identifier) (operator_name)] @name))
      ])
      (declaration declarator: (function_declarator declarator: (destructor_name) @name))
    ])`,
    `(module_declaration name: (module_name) @name)`,
  ],
  extraLocalQueries: [
    `(catch_clause parameters: (parameter_list (parameter_declaration declarator: (reference_declarator (identifier) @name))))`,
  ],
  nodeTypes: {
    identifier: ["identifier", "field_identifier", "type_identifier", "namespace_identifier"],
    propertyIdentifier: ["field_identifier", "identifier"],
    memberExpression: "field_expression",
  },
  classifyDefinition: (node) => {
    const parent = node.parent;
    if (!parent) return "variable";
    if (parent.type === "enum_specifier") return "type";
    if (
      parent.type === "class_specifier" ||
      parent.type === "struct_specifier" ||
      parent.type === "union_specifier" ||
      parent.type === "namespace_definition" ||
      parent.type === "nested_namespace_specifier" ||
      parent.type === "module_declaration"
    )
      return "class";
    if (parent.type === "module_name") {
      const moduleDeclaration = findAncestor(node, new Set(["module_declaration"]));
      if (moduleDeclaration) return "class";
    }
    if (
      parent.type === "alias_declaration" ||
      (parent.type === "type_definition" && isInField(node, parent, "declarator"))
    )
      return "type";
    return cFamilyContainerClassifyDefinition(node);
  },
  isDeclarationName: (node) => {
    // An out-of-line definition (`void Foo::bar()`) declares `bar`; its qualifier only names the class, and an array
    // bound (`bool flags[RANGE];`) is read.
    if (cppQualifierName(node) || cppInArrayBound(node)) return false;
    if (isSpecifierNameField(node, ["class_specifier", "struct_specifier", "union_specifier", "enum_specifier"]))
      return true;
    const parent = node.parent;
    if (!parent) return false;
    // Recovery can place a macro-decorated class body inside a malformed function qualifier.
    if (parent.type === "ERROR" && parent.parent?.type === "dependent_name") return false;
    if (parent.type === "namespace_definition" && isInField(node, parent, "name")) return true;
    if (parent.type === "module_declaration" && isInField(node, parent, "name")) return true;
    if (parent.type === "module_name") {
      const moduleDeclaration = findAncestor(node, new Set(["module_declaration"]));
      if (moduleDeclaration && isInField(node, moduleDeclaration, "name")) return true;
    }
    if (parent.type === "nested_namespace_specifier") {
      const namespaceDefinition = findAncestor(node, new Set(["namespace_definition"]));
      if (namespaceDefinition && isInField(node, namespaceDefinition, "name")) return true;
    }
    if (parent.type === "alias_declaration" && isInField(node, parent, "name")) return true;
    if (parent.type === "concept_definition" && isInField(node, parent, "name")) return true;
    if (parent.type === "qualified_identifier" && cppUsingQualifiedName(node)) return true;
    if (cppRangeForBinding(node)) return true;
    return parameterDeclarationName(node) ?? cFamilyIsDeclarationName(node);
  },
  createsFunctionScope: nodeTypeIn(["function_definition", "lambda_expression"]),
  createsBlockScope: createsCppBlockScope,
});

const cppModuleQuery = `
      (import_declaration name: (module_name) @from) @stmt
      (import_declaration header: (string_literal) @from) @stmt
      (import_declaration header: (system_lib_string) @from) @stmt
    `;
CPP_DEF.graph.imports += cppModuleQuery;
CPP_DEF.graph.importBindings += cppModuleQuery;

registerLanguage(CPP_DEF);
