import { registerLanguage } from "../registry.js";
import {
  cFamilyBlock,
  cFamilyControlSplitPoints,
  cFamilyFunctionBlock,
  cFamilyTypedefBlock,
  cFamilyIsDeclarationName,
  cFamilyTypeIdentifierBlock,
  createCFamilyLanguageDefinition,
  findAncestor,
  isInField,
  isSpecifierNameField,
} from "./c-family.js";
import type { SyntaxNodeLike } from "../types.js";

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
function cppUsingQualifiedName(node: SyntaxNodeLike): SyntaxNodeLike | null {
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
  return inClass ? null : current;
}

export const CPP_DEF = createCFamilyLanguageDefinition({
  id: "cpp",
  // Module-interface units use `.cppm`/`.ixx`/`.mxx` by convention; without them a declared
  // `export module foo;` is never discovered, so a first-party `import foo;` stays external.
  extensions: [".cc", ".cpp", ".cxx", ".c++", ".hpp", ".hh", ".hxx", ".ipp", ".tpp", ".inl", ".cppm", ".ixx", ".mxx"],
  includeFieldIdentifier: true,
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
  nodeTypes: {
    identifier: ["identifier", "field_identifier", "type_identifier", "namespace_identifier"],
    propertyIdentifier: ["field_identifier", "identifier"],
    memberExpression: "field_expression",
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
});

registerLanguage(CPP_DEF);
