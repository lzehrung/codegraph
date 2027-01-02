import type { ChunkKind } from "../../chunking/types.js";
import type { BlockDefinition, LanguageDefinition, SyntaxNodeLike } from "../types.js";

export const cFamilyControlSplitPoints = [
  "if_statement",
  "for_statement",
  "while_statement",
  "do_statement",
  "switch_statement",
  "case_statement",
];

const cFamilyParameterListTypes = new Set(["parameter_declaration", "parameter_list"]);

/**
 * Deepest qualification captured as the name of a chunk, counted in scope segments: 5 covers `a::b::c::d::Box::run`.
 * Tree-sitter queries cannot match a recursive `qualified_identifier` chain, so the name nests one alternation per
 * level, which keeps query compile time flat.
 */
const CPP_QUALIFIED_DEFINITION_DEPTH = 5;

export function cppQualifiedFunctionNameQuery(captureName: string): string {
  const leaves = [
    `(identifier) @${captureName}`,
    `(destructor_name) @${captureName}`,
    `(operator_name) @${captureName}`,
    `(template_function name: (identifier) @${captureName})`,
  ].join(" ");
  let names = `[${leaves}]`;
  for (let depth = 1; depth < CPP_QUALIFIED_DEFINITION_DEPTH; depth += 1) {
    names = `[${leaves} (qualified_identifier name: ${names})]`;
  }
  return `(qualified_identifier name: ${names})`;
}

export function cFunctionNameQuery(captureName: string, includeFieldIdentifier: boolean): string {
  const identifierTypes = includeFieldIdentifier ? ["identifier", "field_identifier"] : ["identifier"];
  const patterns: string[] = [];
  for (const identifierType of identifierTypes) {
    patterns.push(`(function_declarator declarator: (${identifierType}) @${captureName})`);
    patterns.push(
      `(function_declarator declarator: (pointer_declarator declarator: (${identifierType}) @${captureName}))`,
    );
    patterns.push(
      `(pointer_declarator declarator: (function_declarator declarator: (${identifierType}) @${captureName}))`,
    );
    patterns.push(
      `(function_declarator declarator: (parenthesized_declarator (pointer_declarator declarator: (${identifierType}) @${captureName})))`,
    );
    if (includeFieldIdentifier) {
      patterns.push(`(reference_declarator (function_declarator declarator: (${identifierType}) @${captureName}))`);
    }
  }
  if (includeFieldIdentifier) {
    // `Box::run`, `ns::Box::run`, and `a::b::Box::run` nest one qualified_identifier per scope
    // segment, and `T* Box::make()` wraps the function declarator in a pointer declarator.
    const qualified = cppQualifiedFunctionNameQuery(captureName);
    patterns.push(
      `(function_declarator declarator: ${qualified})`,
      `(reference_declarator (function_declarator declarator: ${qualified}))`,
      `(pointer_declarator declarator: (function_declarator declarator: ${qualified}))`,
    );
    patterns.push(
      `(function_declarator declarator: (destructor_name) @${captureName})`,
      `(function_declarator declarator: (operator_name) @${captureName})`,
      `(reference_declarator (function_declarator declarator: (operator_name) @${captureName}))`,
    );
  }
  return `
  declarator: [
    ${patterns.join("\n    ")}
  ]
`;
}

type CFamilyLanguageDefinitionOptions = {
  id: string;
  extensions: string[];
  includeFieldIdentifier: boolean;
  blocks: (functionNameQuery: string) => BlockDefinition[];
  splitPoints?: readonly string[];
  nodeTypes: NonNullable<LanguageDefinition["nodeTypes"]>;
  isDeclarationName: NonNullable<LanguageDefinition["isDeclarationName"]>;
};

export function cFamilyBlock(type: string, nameQuery: string, captureId: string, kind: ChunkKind): BlockDefinition {
  return {
    type,
    nameQuery,
    captureId,
    kind,
  };
}

export function cFamilyFunctionBlock(functionNameQuery: string): BlockDefinition {
  return cFamilyBlock("function_definition", functionNameQuery, "function", "function");
}

export function cFamilyTypeIdentifierBlock(type: string, captureId: string, kind: ChunkKind): BlockDefinition {
  return cFamilyBlock(type, "name: (type_identifier) @chunk.name", captureId, kind);
}

/**
 * Deepest declarator chain read for a typedef's names, counted in wrapping declarators: 4 covers
 * `typedef int (*Table[4])(int);` (function, parenthesized, pointer and array declarators).
 */
const C_TYPEDEF_DECLARATOR_DEPTH = 4;

/**
 * A typedef block that names every type it declares (`typedef int *Pointer, Value;`). Like the walk that indexes a
 * typedef's names (`declaratorNameNode`), the name query follows each declarator's `declarator` field and the
 * declarator inside a parenthesized one, so it never reaches a parameter's name. A query cannot repeat a pattern to any
 * depth, so the chain nests one alternation per level.
 */
export function cFamilyTypedefBlock(): BlockDefinition {
  const names = typedefNameAlternatives(C_TYPEDEF_DECLARATOR_DEPTH).join(" ");
  return cFamilyBlock("type_definition", `declarator: [${names}]`, "type", "type");
}

/**
 * The alternatives that capture a typedef name behind at most `levels` declarators. A parenthesized declarator is read
 * where C needs one, as the declarator of another declarator (`(*Mapper)(int)`), so each level holds one copy of the
 * next level and one of the level after it; redundant parentheses (`typedef int (Name);`) are not read.
 */
function typedefNameAlternatives(levels: number): string[] {
  const alternatives = ["(type_identifier) @chunk.name"];
  if (!levels) return alternatives;
  const inner = typedefNameAlternatives(levels - 1);
  if (levels > 1) inner.push(`(parenthesized_declarator [${typedefNameAlternatives(levels - 2).join(" ")}])`);
  alternatives.push(`(_ declarator: [${inner.join(" ")}])`);
  return alternatives;
}

export function createCFamilyLanguageDefinition(options: CFamilyLanguageDefinitionOptions): LanguageDefinition {
  const functionNameQuery = cFunctionNameQuery("chunk.name", options.includeFieldIdentifier);
  return {
    id: options.id,
    extensions: [...options.extensions],
    rustEngineManifests: "include-path",
    structure: {
      blocks: options.blocks(functionNameQuery),
      splitPoints: [...(options.splitPoints ?? cFamilyControlSplitPoints)],
      comments: ["comment"],
    },
    graph: { imports: "", exports: "", locals: "", importBindings: "" },
    nodeTypes: options.nodeTypes,
    isDeclarationName: options.isDeclarationName,
    supportsCrossModuleSymbols: true,
    identifierValidation: {
      reservedNames:
        /^\.?(?:_Alignas|_Alignof|_Atomic|_Bool|_Complex|_Generic|_Imaginary|_Noreturn|_Static_assert|_Thread_local|alignas|alignof|and|and_eq|asm|auto|bitand|bitor|bool|break|case|catch|char|char8_t|char16_t|char32_t|class|co_await|co_return|co_yield|compl|concept|const|const_cast|consteval|constexpr|constinit|continue|decltype|default|delete|do|double|dynamic_cast|else|enum|explicit|export|extern|false|float|for|friend|goto|if|inline|int|long|mutable|namespace|new|noexcept|not|not_eq|nullptr|operator|or|or_eq|private|protected|public|register|reinterpret_cast|requires|restrict|return|short|signed|sizeof|static|static_assert|static_cast|struct|switch|template|this|thread_local|throw|true|try|typedef|typeid|typename|union|unsigned|using|virtual|void|volatile|wchar_t|while|xor|xor_eq)$/,
      fixedNames: /^main$/,
      namesNotReadAtRuntime: true,
    },
  };
}

export function isWithin(node: SyntaxNodeLike, ancestor: SyntaxNodeLike | null): boolean {
  let current: SyntaxNodeLike | null = node;
  while (current) {
    if (ancestor && current.id === ancestor.id) return true;
    current = current.parent;
  }
  return false;
}

export function isInField(node: SyntaxNodeLike, parent: SyntaxNodeLike, field: string): boolean {
  return isWithin(node, parent.childForFieldName(field));
}

export function findAncestor(node: SyntaxNodeLike, types: Set<string>): SyntaxNodeLike | null {
  let current: SyntaxNodeLike | null = node.parent;
  while (current) {
    if (types.has(current.type)) return current;
    current = current.parent;
  }
  return null;
}

export function isInParameterList(node: SyntaxNodeLike): boolean {
  return !!findAncestor(node, cFamilyParameterListTypes);
}

/** True when `node` sits inside the `name` field of a parent of one of the listed types. */
export function isSpecifierNameField(node: SyntaxNodeLike, specifierTypes: readonly string[]): boolean {
  const parent = node.parent;
  return !!parent && specifierTypes.includes(parent.type) && isInField(node, parent, "name");
}

/**
 * Declarator-chain and preprocessor declaration checks shared by C and C++: parameter, field,
 * initializer, typedef, function, and plain declarations name their declarator, and enumerator
 * and preprocessor definitions carry a `name` field.
 */
export function cFamilyIsDeclarationName(node: SyntaxNodeLike): boolean {
  if (
    isInAncestorDeclarator(node, new Set(["parameter_declaration"])) ||
    isInAncestorDeclarator(node, new Set(["field_declaration"])) ||
    isInAncestorDeclarator(node, new Set(["init_declarator"])) ||
    isInAncestorDeclarator(node, new Set(["type_definition"]))
  )
    return true;
  if (isInAncestorDeclarator(node, new Set(["function_definition"])) && !isInParameterList(node)) return true;
  if (isInAncestorDeclarator(node, new Set(["declaration"])) && !isInParameterList(node)) return true;
  return isSpecifierNameField(node, ["enumerator", "preproc_def", "preproc_function_def"]);
}

function resolveDeclaratorRoot(ancestor: SyntaxNodeLike): SyntaxNodeLike | null {
  let declaratorNode = ancestor.childForFieldName("declarator");
  if (!declaratorNode) return null;
  if (declaratorNode.type === "init_declarator") {
    const inner = declaratorNode.childForFieldName("declarator");
    if (inner) declaratorNode = inner;
  }
  if (declaratorNode.type === "function_declarator") {
    const inner = declaratorNode.childForFieldName("declarator");
    if (inner) declaratorNode = inner;
  }
  return declaratorNode;
}

export function isInAncestorDeclarator(node: SyntaxNodeLike, ancestorTypes: Set<string>): boolean {
  const ancestor = findAncestor(node, ancestorTypes);
  if (!ancestor) return false;
  const declaratorNode = resolveDeclaratorRoot(ancestor);
  if (!declaratorNode) return false;
  return isWithin(node, declaratorNode);
}
