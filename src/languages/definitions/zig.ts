import type { LanguageDefinition, SyntaxNodeLike } from "../types.js";
import { registerLanguage } from "../registry.js";
import { isNameFieldOnParent } from "./shared.js";

const VARIABLE_HEAD = '["var" "const"] . (comment)* . (identifier)';
const INITIALIZER = '"=" . (comment)* .';

function zigVariableKeyword(name: SyntaxNodeLike): string | undefined {
  if (name.type !== "identifier" || name.parent?.type !== "variable_declaration" || name.text === "_") return;
  let prefix = name.previousSibling;
  while (prefix?.type === "comment") prefix = prefix.previousSibling;
  if (prefix?.type === "const" || prefix?.type === "var") return prefix.type;
}

export function zigVariableDeclarationName(name: SyntaxNodeLike): boolean {
  return !!zigVariableKeyword(name);
}

export const ZIG_DEF: LanguageDefinition = {
  id: "zig",
  rustEngineManifests: "none",
  extensions: [".zig"],
  capturesDocstrings: true,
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
    reservedNames: new RegExp(
      "^\\.?(?:_|addrspace|align|allowzero|and|anyerror|anyframe|anytype|asm|async|await|bool|break|callconv|catch|" +
        "comptime|const|continue|defer|else|enum|errdefer|error|export|extern|[iu]\\d+|f16|f32|f64|f128|false|fn|for|" +
        "if|inline|[iu]size|linksection|noalias|noinline|noreturn|nosuspend|null|opaque|or|orelse|packed|pub|resume|" +
        "return|struct|suspend|switch|test|threadlocal|true|try|type|undefined|union|unreachable|usingnamespace|var|void|volatile|while)$",
    ),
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
        nameQuery: `${VARIABLE_HEAD} @chunk.name ${INITIALIZER} (struct_declaration)`,
        captureId: "struct",
        kind: "struct",
      },
      {
        type: "variable_declaration",
        nameQuery: `${VARIABLE_HEAD} @chunk.name ${INITIALIZER} (enum_declaration)`,
        captureId: "enum",
        kind: "enum",
      },
      {
        type: "variable_declaration",
        nameQuery: `${VARIABLE_HEAD} @chunk.name ${INITIALIZER} (union_declaration)`,
        captureId: "union",
        kind: "struct",
      },
      {
        type: "variable_declaration",
        nameQuery: `${VARIABLE_HEAD} @chunk.name ${INITIALIZER} (opaque_declaration)`,
        captureId: "opaque",
        kind: "type",
      },
    ],
    splitPoints: ["if_expression", "for_expression", "while_expression", "switch_expression"],
    comments: ["comment"],
  },
  graph: { imports: "", exports: "", locals: "", importBindings: "" },
  nodeTypes: {
    identifier: ["identifier"],
    memberExpression: "field_expression",
    propertyIdentifier: ["identifier"],
  },
  supportsCrossModuleSymbols: true,
  isDeclarationName: (node) =>
    zigVariableDeclarationName(node) ||
    (isNameFieldOnParent(node, ["function_declaration", "parameter"]) && node.text !== "_"),
};

registerLanguage(ZIG_DEF);
