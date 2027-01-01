import type { LanguageDefinition, SyntaxNodeLike } from "../types.js";
import { registerLanguage } from "../registry.js";
import { isNameFieldOnParent, nodeTypeIn } from "./shared.js";
import { fieldIncludesNode } from "../../util/ast.js";

const ZIG_MEMBER_INITIALIZER_TYPES = new Set([
  "struct_declaration",
  "enum_declaration",
  "union_declaration",
  "opaque_declaration",
  "error_set_declaration",
]);

function zigInitializer(declaration: SyntaxNodeLike): SyntaxNodeLike | undefined {
  for (let index = 0; ; index++) {
    const child = declaration.child(index);
    if (!child) return undefined;
    if (child.type === "=") return declaration.namedChildren.find((node) => node.startIndex >= child.endIndex);
  }
}

/** A const initialized by a container declaration names that container, not a runtime value. */
export function zigConstMemberBody(name: SyntaxNodeLike): SyntaxNodeLike | undefined {
  const declaration = name.parent;
  if (declaration?.type !== "variable_declaration") return undefined;
  if (declaration.child(0)?.type !== "const" && declaration.child(1)?.type !== "const") return undefined;
  const initializer = zigInitializer(declaration);
  return initializer && ZIG_MEMBER_INITIALIZER_TYPES.has(initializer.type) ? initializer : undefined;
}

/** The function whose signature declares this name; function types only spell labels. */
export function zigParameterOwner(node: SyntaxNodeLike): SyntaxNodeLike | undefined {
  const parameter = node.parent;
  if (parameter?.type !== "parameter" || !fieldIncludesNode(parameter, "name", node)) return undefined;
  const owner = parameter.parent?.parent;
  return owner?.type === "function_declaration" ? owner : undefined;
}

/** Namespace fields, tags, and labels never name a lexical parameter. */
export function zigNonLexicalParameterName(node: SyntaxNodeLike): boolean {
  const parent = node.parent;
  switch (parent?.type) {
    case "field_expression":
      return fieldIncludesNode(parent, "member", node);
    case "container_field":
      return fieldIncludesNode(parent, "name", node);
    case "block_label":
    case "break_label":
    case "error_set_declaration":
      return true;
    default:
      return false;
  }
}

export const ZIG_DEF: LanguageDefinition = {
  id: "zig",
  extensions: [".zig"],
  capturesDocstrings: true,
  usesQueryDrivenLocals: true,
  // `@"name"` is the escaped form of an identifier.
  identifierValidation: {
    engineSourceName(text) {
      return text.startsWith('@"') && text.endsWith('"') ? text.slice(2, -1) : text;
    },
    engineSpelling(name) {
      if (/^[a-zA-Z_]\w*$/.test(name) || /^@"[^"\\\p{Cc}]+"$/u.test(name)) return name;
      return undefined;
    },
    writtenPattern: /^(?:[_\p{ID_Start}][_\p{ID_Continue}]*|@"(?:[^"\\]|\\.)*")$/u,
    reservedNames:
      /^\.?(?:_|addrspace|align|allowzero|and|anyerror|anyframe|anytype|asm|async|await|bool|break|callconv|catch|comptime|const|continue|defer|else|enum|errdefer|error|export|extern|[iu]\d+|f16|f32|f64|f128|false|fn|for|if|inline|[iu]size|linksection|noalias|noinline|noreturn|nosuspend|null|opaque|or|orelse|packed|pub|resume|return|struct|suspend|switch|test|threadlocal|true|try|type|undefined|union|unreachable|usingnamespace|var|void|volatile|while)$/,
    fixedNames: /^(?:main|\.format)$/,
  },
  structure: {
    blocks: [
      {
        type: "function_declaration",
        nameQuery: "name: (identifier) @chunk.name",
        captureId: "function",
        kind: "function",
      },
      { type: "test_declaration", nameQuery: "(string) @chunk.name", captureId: "test", kind: "function" },
      // Containers bound to a name: `const Point = struct { ... };`.
      {
        type: "variable_declaration",
        nameQuery: ". (identifier) @chunk.name (struct_declaration)",
        captureId: "struct",
        kind: "struct",
      },
      {
        type: "variable_declaration",
        nameQuery: ". (identifier) @chunk.name (enum_declaration)",
        captureId: "enum",
        kind: "enum",
      },
      {
        type: "variable_declaration",
        nameQuery: ". (identifier) @chunk.name (union_declaration)",
        captureId: "union",
        kind: "struct",
      },
      {
        type: "variable_declaration",
        nameQuery: ". (identifier) @chunk.name (opaque_declaration)",
        captureId: "opaque",
        kind: "type",
      },
    ],
    splitPoints: ["if_expression", "for_expression", "while_expression", "switch_expression"],
    comments: ["comment"],
  },
  graph: {
    imports: `
      (builtin_function (builtin_identifier) @fn (arguments (string) @from) (#eq? @fn "@import")) @stmt
      ;; @cImport has no path argument; the builtin identifier is the specifier.
      (builtin_function (builtin_identifier) @from (arguments) (#eq? @from "@cImport")) @stmt
    `,
    exports: `
      ;; Top-level names. The Zig declaration-visibility row keeps only pub declarations.
      (source_file (function_declaration name: (identifier) @name))
      (source_file (variable_declaration . (identifier) @name (_)))
    `,
    locals: `
      (function_declaration name: (identifier) @name)
      (function_declaration (parameters (parameter name: (identifier) @name)))
      (variable_declaration . (identifier) @name (_))
    `,
    importBindings: `
      (variable_declaration
        (identifier) @alias
        (field_expression
          (builtin_function (builtin_identifier) @fn (arguments (string) @from) (#eq? @fn "@import"))
          (identifier) @iname)
      ) @stmt
      (variable_declaration
        (identifier) @alias
        (builtin_function (builtin_identifier) @fn (arguments (string) @from) (#eq? @fn "@import"))
      ) @stmt
      (variable_declaration
        (identifier) @alias
        (builtin_function (builtin_identifier) @from (arguments) (#eq? @from "@cImport"))
      ) @stmt
      (using_namespace_declaration
        (builtin_function (builtin_identifier) @fn (arguments (string) @from) (#eq? @fn "@import"))
      ) @stmt @wild
    `,
  },
  nodeTypes: {
    identifier: ["identifier"],
    memberExpression: "field_expression",
    propertyIdentifier: ["identifier"],
  },
  supportsCrossModuleSymbols: true,
  classifyDefinition: (node) => {
    const parent = node.parent;
    if (!parent) return "variable";
    if (parent.type === "function_declaration") return "function";
    if (parent.type !== "variable_declaration") return "variable";

    const declaredName = parent.namedChildren.find((child) => child.type === "identifier");
    if (declaredName?.id !== node.id) return "variable";

    const initializerType = zigInitializer(parent)?.type;
    if (!initializerType) return "variable";
    const declaresType =
      ZIG_MEMBER_INITIALIZER_TYPES.has(initializerType) ||
      initializerType === "builtin_type" ||
      initializerType === "error_union_type";
    return declaresType ? "type" : "variable";
  },
  createsFunctionScope: nodeTypeIn(["function_declaration"]),
  createsBlockScope: nodeTypeIn(["block"]),
  // The parameter list has no field in the grammar, so the scope walk binds the names in source order.
  scopeDeclarationNames: (node) => !!zigParameterOwner(node),
  isDeclarationName: (node) =>
    isNameFieldOnParent(node, ["function_declaration", "parameter"]) ||
    // No named field distinguishes the declared identifier from an initializer that is
    // itself a bare identifier (e.g. `const x = y;` puts both `x` and `y` directly under
    // `variable_declaration`); the declared name is always the first identifier child,
    // matching the lookup classifyDefinition above already relies on.
    (node.parent?.type === "variable_declaration" &&
      node.parent.namedChildren.find((child) => child.type === "identifier")?.id === node.id),
};

registerLanguage(ZIG_DEF);
