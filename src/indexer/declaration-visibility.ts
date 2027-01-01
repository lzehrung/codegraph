import type { SyntaxNodeLike } from "../languages/types.js";
import { fileIdentityKey } from "../util/paths.js";
import { type SymbolDef } from "./types.js";
import { enclosingSwiftExtension } from "./declaration-visibility-policies/swift-index.js";

/**
 * Per-language declaration visibility for module exports and Swift shared-owner member lookup.
 * Rows are keyed by language id. `locals-and-exports.ts` filters module exports; Swift
 * shared-owner navigation and detailed membership reuse the same hidden-modifier tokens.
 *
 * A missing row keeps today's behavior: every module-scope capture is exported. Python stays on
 * its existing `__all__` / underscore filter rather than a row here.
 */

export type DeclarationVisibilityRow = {
  /** Ancestors (and the node itself) that own a visibility modifier. */
  declarationTypes: ReadonlySet<string>;
  /** Named nodes that spell visibility (`pub`, `private`, `internal`, ...). */
  modifierNodeTypes: ReadonlySet<string>;
  /**
   * When set, a declaration is exported only when one of these modifier texts is present.
   * Unmarked items are module-local (Rust).
   */
  publicModifierTexts?: ReadonlySet<string>;
  /** Modifier tokens that hide a declaration from module exports at any scope. */
  hiddenModifierTexts: ReadonlySet<string>;
  /** Extra hidden tokens that apply only outside a type body (C# `internal` at namespace scope). */
  namespaceHiddenModifierTexts?: ReadonlySet<string>;
  /** Ancestor types that mean the declaration is nested in a type, not at namespace/file scope. */
  typeContainerTypes?: ReadonlySet<string>;
  /** An enclosing owner whose visibility also restricts a member to its file. */
  fileHiddenOwner?: (node: SyntaxNodeLike) => SyntaxNodeLike | null;
};

const SWIFT_ROW: DeclarationVisibilityRow = {
  declarationTypes: new Set([
    "class_declaration",
    "protocol_declaration",
    "function_declaration",
    "property_declaration",
    "typealias_declaration",
    "associatedtype_declaration",
    "macro_declaration",
    "operator_declaration",
  ]),
  modifierNodeTypes: new Set(["visibility_modifier"]),
  hiddenModifierTexts: new Set(["private", "fileprivate"]),
  fileHiddenOwner: enclosingSwiftExtension,
};

/**
 * C and C++ `storage_class_specifier` is a named child of `function_definition`,
 * `declaration`, and `field_declaration` with no field name (pinned tree-sitter-c
 * 0.24.1 and tree-sitter-cpp 8b5b49eb). File-scope `static` is internal linkage;
 * `static` on a class/struct/union member is storage duration and stays exported.
 */
const C_FAMILY_ROW: DeclarationVisibilityRow = {
  declarationTypes: new Set(["function_definition", "declaration", "field_declaration"]),
  modifierNodeTypes: new Set(["storage_class_specifier"]),
  hiddenModifierTexts: new Set(),
  namespaceHiddenModifierTexts: new Set(["static"]),
  typeContainerTypes: new Set(["class_specifier", "struct_specifier", "union_specifier"]),
};

/**
 * Zig `pub` is an anonymous keyword child of the declaration (tree-sitter-zig 1.1.2),
 * not a named modifier node. Unmarked top-level items stay module-local, matching
 * `@import` visibility. `export` without `pub` is C ABI only and is not a Zig export.
 */
const ZIG_ROW: DeclarationVisibilityRow = {
  declarationTypes: new Set([
    "function_declaration",
    "variable_declaration",
    "using_namespace_declaration",
    "test_declaration",
    "comptime_declaration",
  ]),
  modifierNodeTypes: new Set(["pub"]),
  publicModifierTexts: new Set(["pub"]),
  hiddenModifierTexts: new Set(),
};

/** The same for languages whose exports the Rust engine lists: what is missing there is hidden. */
const LISTED_BY_THE_RUST_ENGINE: ReadonlySet<string> = new Set(["csharp", "java", "kotlin", "rust", "zig"]);

const VISIBILITY_BY_LANGUAGE: Record<string, DeclarationVisibilityRow> = {
  swift: SWIFT_ROW,
  zig: ZIG_ROW,
  c: C_FAMILY_ROW,
  cpp: C_FAMILY_ROW,
};

/** True when `languageId` has a visibility row that filters module exports. */
export function languageHasDeclarationVisibility(languageId: string): boolean {
  return LISTED_BY_THE_RUST_ENGINE.has(languageId) || VISIBILITY_BY_LANGUAGE[languageId] !== undefined;
}

function collectModifierTexts(declaration: SyntaxNodeLike, row: DeclarationVisibilityRow): string[] {
  const texts: string[] = [];
  const visit = (node: SyntaxNodeLike): void => {
    if (row.modifierNodeTypes.has(node.type) && node.text) texts.push(node.text.trim());
  };
  // Zig `pub` is unnamed. Named-only walks miss it; other languages still match named modifiers.
  for (let index = 0; ; index += 1) {
    const child = declaration.child(index);
    if (!child) break;
    visit(child);
    for (const grand of child.namedChildren) visit(grand);
  }
  return texts;
}

function modifierTokens(texts: readonly string[]): string[] {
  const tokens: string[] = [];
  for (const text of texts) {
    for (const part of text.split(/\s+/)) {
      if (part) tokens.push(part);
    }
  }
  return tokens;
}

function enclosingAncestor(node: SyntaxNodeLike, types: ReadonlySet<string>): SyntaxNodeLike | null {
  let current: SyntaxNodeLike | null = node.parent;
  while (current) {
    if (types.has(current.type)) return current;
    current = current.parent;
  }
  return null;
}

function findVisibilityDeclaration(node: SyntaxNodeLike, row: DeclarationVisibilityRow): SyntaxNodeLike | null {
  let current: SyntaxNodeLike | null = node;
  while (current) {
    if (row.declarationTypes.has(current.type)) return current;
    current = current.parent;
  }
  return null;
}

function hasAnyToken(tokens: readonly string[], wanted: ReadonlySet<string>): boolean {
  return tokens.some((token) => wanted.has(token));
}

function compactedModifierTexts(texts: readonly string[]): string[] {
  return texts.map((text) => text.replace(/\s+/g, ""));
}

function matchesPublicModifier(compacted: readonly string[], row: DeclarationVisibilityRow): boolean {
  const publicTexts = row.publicModifierTexts;
  if (!publicTexts) return false;
  if (hasAnyToken(compacted, row.hiddenModifierTexts)) return false;
  if (hasAnyToken(compacted, publicTexts)) return true;
  return false;
}

function isExportedByRow(declaration: SyntaxNodeLike, row: DeclarationVisibilityRow): boolean {
  const target = declaration;
  const texts = collectModifierTexts(target, row);
  const compacted = compactedModifierTexts(texts);
  const tokens = modifierTokens(texts);
  if (row.publicModifierTexts) {
    return matchesPublicModifier(compacted, row);
  }
  if (hasAnyToken(tokens, row.hiddenModifierTexts)) return false;
  if (
    row.namespaceHiddenModifierTexts &&
    hasAnyToken(tokens, row.namespaceHiddenModifierTexts) &&
    row.typeContainerTypes &&
    !enclosingAncestor(declaration, row.typeContainerTypes)
  ) {
    return false;
  }
  return true;
}

/**
 * Whether `node` (typically a name capture, or the declaration itself) is a module export.
 * Languages with no table row are exported, matching pre-visibility behavior.
 */
export function isExportedDeclaration(languageId: string, node: SyntaxNodeLike): boolean {
  const row = VISIBILITY_BY_LANGUAGE[languageId];
  if (!row) return true;
  const declaration = findVisibilityDeclaration(node, row);
  if (!declaration) return true;
  return isExportedByRow(declaration, row);
}

/** Package-qualified JVM types follow the same visibility rule as package wildcard imports. */
export function isJvmPackageSymbolVisible(target: SymbolDef, samePackage: boolean): boolean {
  if (target.javaPackagePrivate && !samePackage) return false;
  if (target.isMember) return true;
  return true;
}

/**
 * Whether `node`'s declaration is `private` (and not C# `private protected`). A private member is
 * not accessible to a subclass, so it cannot be reached through the implicit `this` there.
 */
export function isPrivateDeclaration(languageId: string, node: SyntaxNodeLike): boolean {
  const row = VISIBILITY_BY_LANGUAGE[languageId];
  const declaration = row ? findVisibilityDeclaration(node, row) : null;
  if (!row || !declaration) return false;
  const tokens = modifierTokens(collectModifierTexts(declaration, row));
  // C# `private protected` stays accessible to derived classes in the same assembly.
  if (tokens.includes("private")) return !tokens.includes("protected");
  return false;
}

/**
 * Swift `private`/`fileprivate` is file-scoped, including when that modifier is on the
 * enclosing `extension` rather than the member.
 */
export function isSwiftFileHiddenSharedOwnerMember(languageId: string, memberNode: SyntaxNodeLike): boolean {
  const fileHiddenOwner = VISIBILITY_BY_LANGUAGE[languageId]?.fileHiddenOwner;
  if (!fileHiddenOwner) return false;
  if (!isExportedDeclaration(languageId, memberNode)) return true;
  const extension = fileHiddenOwner(memberNode);
  return !!extension && !isExportedDeclaration(languageId, extension);
}

/**
 * Shared-owner navigation and detailed membership drop Swift file-hidden members when
 * the owner lives in another file, and keep same-file matches plus ordinary cross-file
 * internal/public members.
 */
export function isSwiftCrossFileHiddenSharedOwnerMember(
  languageId: string,
  ownerFile: string,
  memberFile: string,
  memberNode: SyntaxNodeLike,
): boolean {
  if (fileIdentityKey(ownerFile) === fileIdentityKey(memberFile)) return false;
  return isSwiftFileHiddenSharedOwnerMember(languageId, memberNode);
}
