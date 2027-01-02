import type { LanguageDefinition } from "../types.js";
import { registerLanguage } from "../registry.js";
import { isNameFieldOnParent } from "./shared.js";
import {
  normalizeRustIdentifier,
  rustPatternName,
  rustAcceptsOrdinaryLocal,
  rustStructFieldOwner,
  rustPatternOwnerOfBinding,
} from "../../indexer/scope-binding-policies/rust-pattern-syntax.js";

export const RUST_DEF: LanguageDefinition = {
  id: "rust",
  rustEngineManifests: "cargo",
  extensions: [".rs"],
  capturesDocstrings: true,
  // `r#name` is the raw form of an identifier.
  identifierValidation: {
    writtenPattern: /^(?:r#)?[_\p{XID_Start}][_\p{XID_Continue}]*$/u,
    reservedNames:
      /^\.?(?:Self|_|abstract|as|async|await|become|box|break|const|continue|crate|do|dyn|else|enum|extern|false|final|fn|for|if|impl|in|let|loop|macro|match|mod|move|mut|override|priv|pub|ref|return|self|static|struct|super|trait|true|try|type|typeof|unsafe|unsized|use|virtual|where|while|yield)$/,
    fixedNames: /^main$/,
    namesNotReadAtRuntime: true,
  },
  structure: {
    blocks: [
      {
        type: "function_item",
        nameQuery: "name: (identifier) @chunk.name",
        captureId: "function",
        kind: "function",
      },
      {
        type: "struct_item",
        nameQuery: "name: (type_identifier) @chunk.name",
        captureId: "struct",
        kind: "struct",
      },
      {
        type: "enum_item",
        nameQuery: "name: (type_identifier) @chunk.name",
        captureId: "enum",
        kind: "enum",
      },
      {
        type: "trait_item",
        nameQuery: "name: (type_identifier) @chunk.name",
        captureId: "trait",
        kind: "interface",
      },
      // `impl Point`, `impl<T> Wrapper<T>`, `impl fmt::Display for Point`, `impl io::Read for net::Stream`.
      {
        type: "impl_item",
        nameQuery:
          "type: [(type_identifier) @chunk.name (scoped_type_identifier name: (type_identifier) @chunk.name) (generic_type type: [(type_identifier) @chunk.name (scoped_type_identifier name: (type_identifier) @chunk.name)])]",
        captureId: "impl",
        kind: "impl",
      },
      // An impl for any other type form (`impl Trait for &T`, `impl<T> Trait for [T]`) is still a chunk, unnamed.
      { type: "impl_item", captureId: "impl", kind: "impl" },
      {
        type: "mod_item",
        nameQuery: "name: (identifier) @chunk.name",
        captureId: "module",
        kind: "module",
      },
      {
        type: "macro_definition",
        nameQuery: "name: (identifier) @chunk.name",
        captureId: "macro",
        kind: "macro",
      },
    ],
    splitPoints: ["if_expression", "for_expression", "while_expression", "loop_expression", "match_expression"],
    comments: ["line_comment", "block_comment"],
    // Outer attributes (`#[derive(Debug)]`) are siblings before the item they apply to.
    leading: ["attribute_item"],
  },
  graph: { imports: "", exports: "", locals: "", importBindings: "" },
  nodeTypes: {
    identifier: ["identifier", "type_identifier"],
    shorthandPropertyIdentifier: ["shorthand_field_identifier"],
    shorthandPropertyParent: "shorthand_field_initializer",
    memberExpression: "field_expression",
  },
  supportsCrossModuleSymbols: true,
  isDeclarationName: (node) =>
    node.type === "shorthand_field_identifier" ||
    !!rustPatternOwnerOfBinding(node) ||
    !!rustStructFieldOwner(node) ||
    isNameFieldOnParent(node, [
      "function_item",
      "function_signature_item",
      "struct_item",
      "trait_item",
      "type_item",
      "associated_type",
      "enum_item",
      "enum_variant",
      "const_item",
      "static_item",
      "macro_definition",
    ]) ||
    (rustAcceptsOrdinaryLocal(node) && isNameFieldOnParent(node, ["let_declaration", "parameter"], "pattern")),
  normalizeIdentifier(name) {
    return name.startsWith("r#") ? rustPatternName(name) : normalizeRustIdentifier(name);
  },
  renameMatchesNormalizedIdentifiers: true,
};
registerLanguage(RUST_DEF);
