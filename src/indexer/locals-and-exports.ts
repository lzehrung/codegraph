import type { LogLevel } from "../logging.js";
import { isGraphOnlyLanguage } from "../document-links.js";
import { capturesByName, capturesNamed, rangeFromNativeCapture } from "../native/query-results.js";
import { buildByteToStringIndexMap, type ByteToStringIndexMap } from "../native/byte-index.js";
import { ProjectedSyntaxTree } from "../native/projected-tree.js";
import {
  assertNativeRequiredAvailable,
  getNativeSyntaxTreeExecution,
  getNativeQueryExecution,
  isNativeRequiredUnavailableError,
  type NativeCapture,
  type NativeQueryResults,
} from "../native/tree-sitter-native.js";
import { maskJsLikeCommentsAndStrings, maskJsLikeCommentsStringsAndRegex } from "../util/comments.js";
import { isCommentNode, sliceText, toRange, unquote } from "../util/ast.js";
import { callableIdentityForDeclaration, callableIdentityForGeneratedMember } from "./callable-identity.js";
import { indexLanguagePolicyFor } from "./index-language-policies/index.js";
import type { DeclarationHooks } from "./language-hook-types.js";
import { callableIdentityPolicyFor } from "./callable-identity-policies/index.js";
import { bindingKindToSymbolKind } from "./declarations.js";
import { buildScopeIndexFromSource } from "./scope.js";
import { isTypeParameterBinding, isTypeParameterName, scopeNodesFor } from "./scope-nodes.js";
import { findClosestScopeBinding } from "./scope-lookup.js";
import { SymbolKind } from "./types.js";
import type { LanguageSupport } from "../languages.js";
import { isJsTsLanguage } from "../languages/js-family.js";
import { isPythonInstanceAttributeDeclaration } from "../languages/definitions/python.js";
import type { SyntaxNodeLike, SyntaxTreeLike } from "../languages/types.js";
import { importCapture } from "../languages/graph-captures.js";
import type { ExportEntry, ImportBinding, ModuleIndex, SymbolDef } from "./types.js";
import { resolvedImportFile } from "./imports/context.js";
import type { CallableIdentity } from "../languages/callable-arity.js";
import type { Range } from "../types.js";

import { ECMASCRIPT_IDENTIFIER_SOURCE, XID_IDENTIFIER_SOURCE } from "../util/identifiers.js";
import { isExportedDeclaration } from "./declaration-visibility.js";
import { InheritedMethodFactCollector } from "./inherited-method-facts.js";

/**
 * Matches one `exportScopeBlockers` entry against an ancestor node. A plain entry compares the
 * node type; a `parent>node` entry also requires that parent type, which is how Python separates a
 * function body from a class body when the grammar spells both `block`.
 */
function matchesExportScopeBlocker(node: SyntaxNodeLike, blocker: string): boolean {
  const separator = blocker.indexOf(">");
  if (separator < 0) return node.type === blocker;
  return node.type === blocker.slice(separator + 1) && node.parent?.type === blocker.slice(0, separator);
}

/** Whether `name` lies inside the node that `scope` holds in `field`. */
function nameWithinField(scope: SyntaxNodeLike, field: string, name: SyntaxNodeLike): boolean {
  const part = scope.childForFieldName(field);
  return !!part && part.startIndex <= name.startIndex && name.endIndex <= part.endIndex;
}

/**
 * Whether a declaration sits inside a function, lambda or comprehension scope. A function's name, and in C-family
 * syntax its declarator, declare it in the scope around it, and a declaration that the language binds outside a scope
 * (a Python assignment expression in a comprehension) skips that scope.
 */
function isFunctionScopedDeclaration(
  support: LanguageSupport,
  name: SyntaxNodeLike,
  declarationOutsideScope: ((name: SyntaxNodeLike, scope: SyntaxNodeLike) => boolean) | undefined,
): boolean {
  for (let scope = name.parent; scope; scope = scope.parent) {
    if (!support.createsFunctionScope(scope)) continue;
    if (nameWithinField(scope, "name", name) || nameWithinField(scope, "declarator", name)) continue;
    if (declarationOutsideScope?.(name, scope)) continue;
    return true;
  }
  return false;
}

const JS_FALLBACK_DECLARATION_PATTERN = new RegExp(
  String.raw`\bexport\s+(?:const|let|var|function|class)\s+(${ECMASCRIPT_IDENTIFIER_SOURCE})`,
  "gu",
);
const JS_FALLBACK_DEFAULT_PATTERN = new RegExp(
  String.raw`\bexport\s+default\s+(${ECMASCRIPT_IDENTIFIER_SOURCE})`,
  "gu",
);
const JS_FALLBACK_EXPORT_ASSIGN_PATTERN = new RegExp(
  String.raw`\bexport\s*=\s*(${ECMASCRIPT_IDENTIFIER_SOURCE})`,
  "gu",
);
const JS_FALLBACK_REEXPORT_SPECIFIER_PATTERN = new RegExp(
  String.raw`^(?:type\s+)?(${ECMASCRIPT_IDENTIFIER_SOURCE})(?:\s+as\s+(${ECMASCRIPT_IDENTIFIER_SOURCE}))?$`,
  "u",
);
const JS_FALLBACK_REEXPORT_TYPE_SPECIFIER_PATTERN = new RegExp(
  String.raw`^type\s+(${ECMASCRIPT_IDENTIFIER_SOURCE})(?:\s+as\s+(${ECMASCRIPT_IDENTIFIER_SOURCE}))?$`,
  "u",
);
const JS_FALLBACK_REEXPORT_NAMESPACE_PATTERN = new RegExp(
  String.raw`\bexport(\s+type)?\s*\*\s+as\s+(${ECMASCRIPT_IDENTIFIER_SOURCE})\s+from\s*("|')([^"']*)\3`,
  "gu",
);
const JS_FALLBACK_CJS_FUNCTION_PATTERN = new RegExp(
  String.raw`(?:^|[;\n\r])\s*(?:exports|module\.exports)\.(${ECMASCRIPT_IDENTIFIER_SOURCE})\s*=\s*(function\b|\([^)]*\)\s*=>)`,
  "gu",
);
const JS_FALLBACK_CJS_MODULE_FUNCTION_PATTERN = new RegExp(
  String.raw`(?:^|[;\n\r])\s*module\.exports\s*=\s*(?:async\s+)?(?:function\b\s*\*?\s*(${ECMASCRIPT_IDENTIFIER_SOURCE})?\s*\(|\([^)]*\)\s*=>|${ECMASCRIPT_IDENTIFIER_SOURCE}\s*=>)`,
  "gu",
);
const JS_FALLBACK_CJS_MODULE_IDENTIFIER_PATTERN = new RegExp(
  String.raw`(?:^|[;\n\r])\s*module\.exports\s*=\s*(${ECMASCRIPT_IDENTIFIER_SOURCE})(?![$_\p{ID_Continue}\u200c\u200d])(?=\s*(?:;|$|\r|\n))`,
  "gu",
);
const JS_FALLBACK_TOP_LEVEL_LOCAL_PATTERN = new RegExp(
  String.raw`(?:^|[;{}\n\r])\s*(?:export\s+)?(?:default\s+)?(?:declare\s+)?((?:abstract\s+)?class|(?:async\s+)?function|const|let|var)\s+(${ECMASCRIPT_IDENTIFIER_SOURCE})(?![$_\p{ID_Continue}\u200c\u200d])`,
  "gu",
);
const JS_FALLBACK_CJS_OBJECT_FUNCTION_PATTERN = new RegExp(
  String.raw`(${ECMASCRIPT_IDENTIFIER_SOURCE})\s*:\s*(function\b|\([^)]*\)\s*=>)`,
  "gu",
);
const JS_DEFAULT_FUNCTION_PATTERN = new RegExp(
  String.raw`\bexport\s+default\s+(?:async\s+)?function\b\s*\*?\s*(${ECMASCRIPT_IDENTIFIER_SOURCE})`,
  "u",
);
const JS_DEFAULT_CLASS_PATTERN = new RegExp(
  String.raw`\bexport\s+default\s+(?:abstract\s+)?class\s+(${ECMASCRIPT_IDENTIFIER_SOURCE})`,
  "u",
);
const JS_DEFAULT_IDENTIFIER_PATTERN = new RegExp(
  String.raw`\bexport\s+default\s+(${ECMASCRIPT_IDENTIFIER_SOURCE})(?![$_\p{ID_Continue}\u200c\u200d])`,
  "u",
);
const METHOD_LIKE_BINDING_NODE_TYPES = new Set([
  "method_definition",
  "method_signature",
  "abstract_method_signature",
  "method_declaration",
  "method",
  "function_item",
  "function_declaration",
  "function_definition",
]);

// TypeScript/TSX and JavaScript class field declarations are absent from
// those languages' native `locals` query (only method-like declarations
// are queried there), so `#private` and public class fields resolve to
// zero definitions without this structural supplement.
const FIELD_LIKE_BINDING_NODE_TYPES = new Set([
  "public_field_definition", // TypeScript/TSX
  "field_definition", // JavaScript
]);

const MEMBER_CONTAINER_NODE_TYPES: Record<string, true> = {
  class_body: true,
  class_declaration: true,
  record_declaration: true,
  annotation_type_declaration: true,
  abstract_class_declaration: true,
  class_definition: true,
  class_specifier: true,
  struct_specifier: true,
  union_specifier: true,
  class: true,
  interface_declaration: true,
  interface_type: true,
  impl_item: true,
  trait_item: true,
  trait_declaration: true,
  protocol_declaration: true,
  enum_declaration: true,
  enum_item: true,
  struct_item: true,
  // Zig has no implicit member scope of its own; a function nested in one of these container
  // forms is a method, matching the receiver-call detection in receiver-calls.ts's
  // MEMBER_CONTAINER_TYPES, which already lists all three.
  struct_declaration: true,
  union_declaration: true,
  opaque_declaration: true,
};

const CALLABLE_DECLARATION_NODE_TYPES: Record<string, true> = {
  function_declaration: true,
  generator_function_declaration: true,
  function_definition: true,
  function_item: true,
  method_definition: true,
  method_declaration: true,
  method_elem: true,
  method: true,
  singleton_method: true,
  // Swift: a protocol requirement, an initializer, and a subscript own their parameters and locals like a function.
  protocol_function_declaration: true,
  init_declaration: true,
  deinit_declaration: true,
  subscript_declaration: true,
};

/** Local binders do not become members when they appear inside a member initializer. */
const LOCAL_BINDER_NODE_TYPES: Record<string, true> = {
  declaration_expression: true,
  declaration_pattern: true,
  instanceof_expression: true,
  record_pattern_component: true,
  type_pattern: true,
};

function isTypeMemberDeclaration(
  node: SyntaxNodeLike,
  promotedVariable: ((node: SyntaxNodeLike) => SyntaxNodeLike | null) | undefined,
): boolean {
  if (isPythonInstanceAttributeDeclaration(node)) return true;
  if (node.parent && LOCAL_BINDER_NODE_TYPES[node.parent.type]) return false;
  let current = node.parent?.parent ?? null;
  while (current) {
    if (MEMBER_CONTAINER_NODE_TYPES[current.type]) return true;
    if (CALLABLE_DECLARATION_NODE_TYPES[current.type]) return !!promotedVariable?.(node);
    current = current.parent;
  }
  return false;
}

const C_DECLARATOR_IDENTIFIER_PATTERN = new RegExp(`^${XID_IDENTIFIER_SOURCE}`, "u");
const C_DECLARATOR_QUALIFIER_PATTERN = /^(?:const|volatile|restrict|_Atomic)\b/;

function cDeclaratorDeclaredName(text: string): { name: string; start: number; end: number } | undefined {
  const masked = maskJsLikeCommentsAndStrings(text);
  let index = 0;
  while (index < masked.length) {
    if (/[\s(*&]/.test(masked[index]!)) {
      index += 1;
      continue;
    }
    const rest = masked.slice(index);
    const qualifier = C_DECLARATOR_QUALIFIER_PATTERN.exec(rest);
    if (qualifier) {
      index += qualifier[0].length;
      continue;
    }
    const ident = C_DECLARATOR_IDENTIFIER_PATTERN.exec(rest);
    if (!ident || rest.slice(ident[0].length).trimStart().startsWith("::")) return undefined;
    return { name: ident[0], start: index, end: index + ident[0].length };
  }
  return undefined;
}

function declaratorNameNode(node: SyntaxNodeLike | undefined, recoverPrefix = false): SyntaxNodeLike | undefined {
  let current = node;
  while (current) {
    if (current.type === "identifier" || current.type === "type_identifier" || current.type === "field_identifier") {
      return current;
    }
    const next = current.childForFieldName("declarator");
    if (next) {
      current = next;
    } else if (current.type === "parenthesized_declarator") {
      current = current.namedChildren.find((child, position, siblings) => {
        if (child.type === "comment") return false;
        // The pointer declarator can survive a recovered calling-convention prefix.
        const prefix = recoverPrefix && child.type === "ERROR" && siblings[position + 1]?.type === "pointer_declarator";
        return !prefix;
      });
    } else {
      return undefined;
    }
  }
  return undefined;
}

function localExportDedupeKey(entry: Extract<ExportEntry, { type: "local" }>): string {
  return `${entry.exportedAs}\0${entry.target.localName}\0${entry.target.range.start.index ?? 0}\0${entry.target.range.end.index ?? 0}`;
}

function dedupeExportEntries(entries: ExportEntry[], policy: DeclarationHooks | undefined): ExportEntry[] {
  const seen = new Map<string, number>();
  const out: ExportEntry[] = [];
  const keyForLocal = policy?.localExportKey ?? localExportDedupeKey;
  const preferredTagRole = policy?.preferredTagRole;
  for (const entry of entries) {
    if (entry.type !== "local") {
      out.push(entry);
      continue;
    }
    const key = keyForLocal(entry);
    const previousIndex = seen.get(key);
    if (previousIndex !== undefined) {
      const previous = out[previousIndex];
      if (
        preferredTagRole &&
        entry.target.cTag === preferredTagRole &&
        previous?.type === "local" &&
        previous.target.cTag &&
        previous.target.cTag !== preferredTagRole
      ) {
        out[previousIndex] = entry;
      }
      continue;
    }
    seen.set(key, out.length);
    out.push(entry);
  }
  return out;
}

function appendJsLikeRegexFallbackExports(
  file: string,
  source: string,
  locals: SymbolDef[],
  exports: ExportEntry[],
  leadingDocstringAt: (index: number) => string | undefined,
  tree: SyntaxTreeLike | null,
  maskedSource: string,
): void {
  JS_FALLBACK_DECLARATION_PATTERN.lastIndex = 0;
  JS_FALLBACK_DEFAULT_PATTERN.lastIndex = 0;
  JS_FALLBACK_EXPORT_ASSIGN_PATTERN.lastIndex = 0;
  JS_FALLBACK_REEXPORT_NAMESPACE_PATTERN.lastIndex = 0;
  JS_FALLBACK_CJS_FUNCTION_PATTERN.lastIndex = 0;
  JS_FALLBACK_CJS_MODULE_FUNCTION_PATTERN.lastIndex = 0;
  JS_FALLBACK_CJS_MODULE_IDENTIFIER_PATTERN.lastIndex = 0;
  JS_FALLBACK_TOP_LEVEL_LOCAL_PATTERN.lastIndex = 0;
  JS_FALLBACK_CJS_OBJECT_FUNCTION_PATTERN.lastIndex = 0;
  const reDecl = JS_FALLBACK_DECLARATION_PATTERN;
  const reDefault = JS_FALLBACK_DEFAULT_PATTERN;
  const reExportAssign = JS_FALLBACK_EXPORT_ASSIGN_PATTERN;
  const reReexport = new RegExp(String.raw`\bexport\b\s*(type\s+)?\{\s*([^}]*)\}\s*from\s*("|')([^"']*)\3`, "gu");
  const reReexportNs = JS_FALLBACK_REEXPORT_NAMESPACE_PATTERN;
  const reStar = /\bexport\s*\*\s*from\s*("|')([^"']*)\1/gu;
  const reCjsFn = JS_FALLBACK_CJS_FUNCTION_PATTERN;
  const reCjsModuleFn = JS_FALLBACK_CJS_MODULE_FUNCTION_PATTERN;
  const reCjsModuleIdentifier = JS_FALLBACK_CJS_MODULE_IDENTIFIER_PATTERN;
  const reTopLevelLocal = JS_FALLBACK_TOP_LEVEL_LOCAL_PATTERN;
  const reCjsObjFn = JS_FALLBACK_CJS_OBJECT_FUNCTION_PATTERN;
  const moduleExportsObject = /module\.exports\s*=\s*\{([^}]*)\}/su;

  const capturedCommonJsFunctionAt = (exportedAs: string, propertyIndex: number) => {
    const root = tree?.rootNode;
    if (!root || propertyIndex < 0 || propertyIndex >= source.length) return undefined;
    let node: SyntaxNodeLike | null = root.descendantForIndex(propertyIndex, propertyIndex + 1);
    while (node && node !== root && node.type !== "assignment_expression" && node.type !== "pair") {
      node = node.parent;
    }
    if (!node || node === root) return undefined;
    const value = node.childForFieldName(node.type === "pair" ? "value" : "right");
    if (!value) return undefined;
    const headerEnd = value.childForFieldName("body")?.startIndex ?? value.endIndex;
    // A native function export points into this RHS header, not at an earlier same-named local.
    return exports.find((entry): entry is Extract<ExportEntry, { type: "local" }> => {
      if (entry.type !== "local" || entry.exportedAs !== exportedAs || entry.target.file !== file) return false;
      if (entry.target.kind !== SymbolKind.Function) return false;
      const start = entry.target.range.start.index;
      return start !== undefined && start >= value.startIndex && start < headerEnd;
    });
  };

  const appendCommonJsFunction = (exportedAs: string, propertyIndex: number, moduleValue = false): void => {
    const docstring = leadingDocstringAt(propertyIndex);
    const existing = capturedCommonJsFunctionAt(exportedAs, propertyIndex);
    if (existing) {
      if (docstring && !existing.target.docstring) existing.target.docstring = docstring;
      return;
    }
    if (moduleValue && exports.some((entry) => entry.type === "local" && entry.mechanism === "cjs-module-value")) {
      return;
    }
    let line = 1;
    let lineStart = 0;
    for (let offset = 0; offset < propertyIndex; offset++) {
      if (source.charCodeAt(offset) === 10) {
        line++;
        lineStart = offset + 1;
      }
    }
    const start = { line, column: propertyIndex - lineStart + 1, index: propertyIndex };
    const end = { ...start, column: start.column + exportedAs.length, index: propertyIndex + exportedAs.length };
    const target: SymbolDef = { file, localName: exportedAs, kind: SymbolKind.Function, range: { start, end } };
    if (docstring) target.docstring = docstring;
    locals.push(target);
    if (moduleValue) {
      exports.push({ type: "local", exportedAs, target, mechanism: "cjs-module-value" });
    } else {
      exports.push({ type: "local", exportedAs, target });
    }
  };
  let match: RegExpExecArray | null;

  while ((match = reDecl.exec(maskedSource))) {
    const name = match[1]!;
    if (!exports.some((entry) => entry.type === "local" && entry.exportedAs === name)) {
      const local = locals.find((def) => def.localName === name);
      if (local) exports.push({ type: "local", exportedAs: name, target: local });
    }
  }

  while ((match = reDefault.exec(maskedSource))) {
    const name = match[1]!;
    if (!exports.some((entry) => entry.type === "local" && entry.exportedAs === "default")) {
      const local = locals.find((def) => def.localName === name);
      if (local) {
        exports.push({
          type: "local",
          exportedAs: "default",
          target: { ...local, kind: SymbolKind.Default },
        });
      }
    }
  }

  while ((match = reExportAssign.exec(maskedSource))) {
    const name = match[1]!;
    if (!exports.some((entry) => entry.type === "local" && entry.exportedAs === "default")) {
      const local = locals.find((def) => def.localName === name);
      if (local) {
        exports.push({
          type: "local",
          exportedAs: "default",
          target: { ...local, kind: SymbolKind.Default },
          mechanism: "ts-export-assignment",
        });
      }
    }
  }

  while ((match = reReexport.exec(maskedSource))) {
    const statementTypeOnly = Boolean(match[1]);
    const list = match[2]!
      .split(",")
      .map((item) => item.trim())
      .filter(Boolean);
    const from = source.slice(match.index, reReexport.lastIndex).match(/from\s*("|')([^"']+)\1/)?.[2];
    if (!from) continue;
    for (const spec of list) {
      const entryMatch = JS_FALLBACK_REEXPORT_SPECIFIER_PATTERN.exec(spec);
      if (!entryMatch) continue;
      const srcName = entryMatch[1]!;
      const alias = entryMatch[2] ?? srcName;
      const typeOnly = statementTypeOnly || JS_FALLBACK_REEXPORT_TYPE_SPECIFIER_PATTERN.test(spec);
      if (
        !exports.some((entry) => entry.type === "reexport" && entry.exportedAs === alias && entry.fromModule === from)
      ) {
        exports.push({
          type: "reexport",
          exportedAs: alias,
          fromModule: from,
          sourceSpecifier: srcName,
          typeOnly,
        });
      }
    }
  }

  while ((match = reReexportNs.exec(maskedSource))) {
    const typeOnly = !!match[1];
    const alias = match[2]!;
    const from = source.slice(match.index, reReexportNs.lastIndex).match(/from\s*("|')([^"']+)\1/)?.[2];
    if (!from) continue;
    if (
      !exports.some(
        (entry) =>
          (entry.type === "reexport" || entry.type === "namespaceReexport") &&
          entry.exportedAs === alias &&
          entry.fromModule === from,
      )
    ) {
      exports.push({
        type: "namespaceReexport",
        exportedAs: alias,
        fromModule: from,
        ...(typeOnly && { typeOnly }),
      });
    }
  }

  while ((match = reStar.exec(maskedSource))) {
    const from = source.slice(match.index, reStar.lastIndex).match(/("|')([^"']+)\1/)?.[2];
    if (!from) continue;
    if (!exports.some((entry) => entry.type === "exportStar" && entry.fromModule === from)) {
      exports.push({
        type: "exportStar",
        fromModule: from,
        sourceSpecifier: from,
      });
    }
  }

  // Every CommonJS form below spells the literal `exports` (`exports.name =`, `module.exports =`). The patterns are
  // case-sensitive and read the comment- and string-masked text, which only blanks characters, so a file without the
  // word there has no match, and the four scans would cost a pass over the source each for nothing.
  if (!maskedSource.includes("exports")) return;

  while ((match = reCjsFn.exec(maskedSource))) {
    const exportedAs = match[1]!;
    const propertyIndex = match.index + match[0].indexOf(exportedAs);
    appendCommonJsFunction(exportedAs, propertyIndex);
  }

  while ((match = reCjsModuleFn.exec(maskedSource))) {
    const propertyIndex = match.index + match[0].indexOf("exports");
    appendCommonJsFunction("exports", propertyIndex, true);
  }

  let identifierMatch = reCjsModuleIdentifier.exec(maskedSource);
  if (identifierMatch && !exports.some((entry) => entry.type === "local" && entry.exportedAs === "default")) {
    const identifierAssignments = [identifierMatch];
    while ((identifierMatch = reCjsModuleIdentifier.exec(maskedSource))) identifierAssignments.push(identifierMatch);
    // Only a single module-scope declaration can prove the value behind module.exports.
    // The comments/strings/regex mask preserves offsets while keeping nested declarations out.
    const scopeSource = maskJsLikeCommentsStringsAndRegex(source);
    let scanIndex = 0;
    let scanLine = 1;
    let lastLineBreak = -1;
    let scopeDepth = 0;
    const depthAt = (index: number): number => {
      while (scanIndex < index) {
        const ch = scopeSource[scanIndex++];
        if (ch === "{") scopeDepth++;
        if (ch === "\n") {
          scanLine++;
          lastLineBreak = scanIndex - 1;
        }
        if (ch === "}") scopeDepth--;
      }
      return scopeDepth;
    };
    const declarations = new Map<string, SymbolDef[]>();
    const valueNames = new Set(identifierAssignments.map((assignment) => assignment[1]!));
    let declarationMatch: RegExpExecArray | null;
    while ((declarationMatch = reTopLevelLocal.exec(scopeSource))) {
      const name = declarationMatch[2]!;
      if (!valueNames.has(name)) continue;
      const startIndex = declarationMatch.index + declarationMatch[0].lastIndexOf(name);
      if (depthAt(startIndex)) continue;
      const declaration = declarationMatch[1]!;
      let kind = SymbolKind.Variable;
      if (declaration.endsWith("function")) kind = SymbolKind.Function;
      if (declaration.endsWith("class")) kind = SymbolKind.Class;
      const start = { line: scanLine, column: startIndex - lastLineBreak, index: startIndex };
      const local = locals.find((def) => def.localName === name && def.range.start.index === startIndex) ?? {
        file,
        localName: name,
        kind,
        range: { start, end: { ...start, column: start.column + name.length, index: startIndex + name.length } },
      };
      const namedDeclarations = declarations.get(name) ?? [];
      const docstring = leadingDocstringAt(startIndex);
      if (docstring && !local.docstring) local.docstring = docstring;
      namedDeclarations.push(local);
      declarations.set(name, namedDeclarations);
    }
    scanIndex = 0;
    scopeDepth = 0;
    const provenValue = (assignment: RegExpExecArray): SymbolDef | undefined => {
      const name = assignment[1]!;
      const rhsIndex = assignment.index + assignment[0].lastIndexOf(name);
      if (depthAt(rhsIndex)) return undefined;
      // A line break before .method, [key] or a call still belongs to the RHS.
      let afterRhs = rhsIndex + name.length;
      while (/\s/u.test(maskedSource[afterRhs] ?? "")) afterRhs++;
      if (maskedSource[afterRhs] === "." || maskedSource[afterRhs] === "[" || maskedSource[afterRhs] === "(") {
        return undefined;
      }
      const candidates = declarations.get(name);
      return candidates?.length === 1 ? candidates[0] : undefined;
    };
    // As in the native path, a reassigned module.exports has no single proven value.
    const selected = identifierAssignments.length === 1 ? provenValue(identifierAssignments[0]!) : undefined;
    if (selected) {
      if (!locals.includes(selected)) locals.push(selected);
      exports.push({
        type: "local",
        exportedAs: "default",
        target: { ...selected, kind: SymbolKind.Default },
        mechanism: "cjs-module-value",
      });
    }
  }

  const moduleExportsObjMatch = moduleExportsObject.exec(maskedSource);
  if (!moduleExportsObjMatch || moduleExportsObjMatch.index === undefined) {
    return;
  }

  const objContent = moduleExportsObjMatch[1]!;
  const objectStart = moduleExportsObjMatch.index + moduleExportsObjMatch[0].indexOf("{") + 1;
  let objectMatch: RegExpExecArray | null;
  while ((objectMatch = reCjsObjFn.exec(objContent))) {
    const exportedAs = objectMatch[1]!;
    const propertyIndex = objectStart + objectMatch.index + objectMatch[0].indexOf(exportedAs);
    appendCommonJsFunction(exportedAs, propertyIndex);
  }
}

export function collectLocalsAndExportsFromSource(
  file: string,
  source: string,
  support: LanguageSupport,
  imports: ImportBinding[] = [],
  opts?: {
    tree?: SyntaxTreeLike;
    nativeQueries?: NativeQueryResults | null;
    logLevel?: LogLevel;
  },
): ModuleIndex {
  if (isGraphOnlyLanguage(support.id)) {
    return { file, exports: [], imports, locals: [] };
  }
  assertNativeRequiredAvailable();

  const nativeQueries =
    opts?.nativeQueries === undefined ? getNativeQueryExecution(source, support).results : opts.nativeQueries;
  if (!nativeQueries) return { file, exports: [], imports, locals: [] };
  const callableIdentityPolicy = callableIdentityPolicyFor(support.id);
  const scopeRow = scopeNodesFor(support.id);
  const acceptLocalCapture = scopeRow.acceptLocalCapture;
  const declarationPolicy = indexLanguagePolicyFor(support.id).declarations;
  const recoverDeclaratorPrefix = declarationPolicy?.recoverPointerDeclaratorPrefix;
  const acceptCandidateName = declarationPolicy?.acceptCandidateName;
  const ownerFacts = declarationPolicy?.ownerFacts;
  const inheritedMethods = declarationPolicy?.inheritedMethods
    ? new InheritedMethodFactCollector(declarationPolicy.inheritedMethods, support)
    : undefined;
  const qualifyExport = declarationPolicy?.qualifyExport;
  const alternateExportName = declarationPolicy?.alternateExportName;
  const normalizeDocstringLine = (line: string) => line.replace(/^\s*(?:\/\/\/?\s?|#\s?)/, "").replace(/^\s*\*\s?/, "");

  const extractLeadingDocstring = (node: SyntaxNodeLike | null): string | undefined => {
    if (!node) return undefined;
    // If we're looking at an identifier, look at its parent (the declaration)
    let target = node;
    if (target.type === "identifier" || target.type === "type_identifier" || target.type === "property_identifier") {
      if (target.parent) target = target.parent;
    }
    // Handle variable declarators - climb to declaration statement
    if (target.type === "variable_declarator" && target.parent) {
      target = target.parent;
    }
    // Handle export statements wrapping the declaration
    if (target.parent && target.parent.type === "export_statement") {
      target = target.parent;
    }

    // The run of comments directly before the declaration, nearest first.
    const run: SyntaxNodeLike[] = [];
    let prev = target.previousNamedSibling;
    while (prev && isCommentNode(prev)) {
      run.push(prev);
      prev = prev.previousNamedSibling;
    }
    // A comment that starts on the line where the preceding code ends and stops before the declaration's own line
    // belongs to that code (`a(); // about a`), not to the declaration below it. A comment that runs up to the
    // declaration on that line (`{ /** doc */ m() {} }`) documents it. Rows only grow along the run, so the
    // trailing comments are its earliest ones.
    const precedingCodeRow = run.at(-1)?.previousSibling?.endPosition.row;
    const comments: string[] = [];
    for (const comment of run) {
      const trailsPrecedingCode =
        comment.startPosition.row === precedingCodeRow && comment.endPosition.row < target.startPosition.row;
      if (trailsPrecedingCode) continue;
      const text = sliceText(comment, source);
      // Clean up comment syntax
      const clean = text
        .replace(/^\s*\/\*\*?/, "") // /** or /*
        .replace(/\*\/\s*$/, "") // */
        .replace(/^\s*\/\/\/?/, "") // // or ///
        .replace(/^\s*#/, "") // #
        .split("\n")
        .map((l) => normalizeDocstringLine(l))
        .join("\n");
      comments.unshift(clean.trim());
    }
    return comments.length ? comments.join("\n").trim() : undefined;
  };

  const countMatches = (text: string, re: RegExp): number => {
    const matches = text.match(re);
    return matches ? matches.length : 0;
  };

  const estimateComplexity = (range: Range): number | undefined => {
    const startIdx = range.start.index;
    const endIdx = range.end.index;
    if (startIdx === undefined || endIdx === undefined || endIdx <= startIdx) return undefined;
    const snippet = source.slice(startIdx, endIdx);
    if (!snippet.trim()) return undefined;
    const keywordPatterns = [/\bif\b/g, /\bfor\b/g, /\bwhile\b/g, /\bcase\b/g, /\bcatch\b/g, /\belse\s+if\b/g];
    if (declarationPolicy?.complexityKeywords) keywordPatterns.push(...declarationPolicy.complexityKeywords);
    const operatorPatterns = [/&&/g, /\|\|/g, /\?\s*[^:]/g];
    let count = 0;
    for (const re of keywordPatterns) count += countMatches(snippet, re);
    for (const re of operatorPatterns) count += countMatches(snippet, re);
    return 1 + count;
  };

  const positionForIndex = (index: number): { line: number; column: number; index: number } => {
    let line = 1;
    let lineStart = 0;
    for (let offset = 0; offset < index && offset < source.length; offset += 1) {
      if (source.charCodeAt(offset) === 10) {
        line += 1;
        lineStart = offset + 1;
      }
    }
    return { line, column: index - lineStart + 1, index };
  };

  const rangeFromOffsets = (start: number, end: number): Range => ({
    start: positionForIndex(start),
    end: positionForIndex(end),
  });

  const declarationOutsideScope = scopeNodesFor(support.id).declarationOutsideScope;

  const buildSymbolDef = (
    localName: string,
    kind: SymbolKind,
    range: Range,
    node?: SyntaxNodeLike,
    callable?: CallableIdentity,
    structuralProperty = false,
  ): SymbolDef => {
    let lineSpan: number | undefined;
    if (
      typeof range.start.line === "number" &&
      typeof range.end.line === "number" &&
      range.end.line >= range.start.line
    ) {
      lineSpan = Math.max(1, range.end.line - range.start.line + 1);
    }
    let docstring: string | undefined;
    if (node) {
      docstring = extractLeadingDocstring(node);
    }
    const shouldEstimateComplexity = kind === SymbolKind.Function || kind === SymbolKind.Class;
    const complexity = shouldEstimateComplexity ? estimateComplexity(range) : undefined;
    const base: SymbolDef = {
      file,
      localName,
      kind,
      range,
      ...(kind === SymbolKind.Function
        ? {
            callable:
              callable ??
              callableIdentityForDeclaration(
                {
                  file,
                  name: localName,
                  range,
                  languageId: support.id,
                  source,
                  ...(node ? { node } : {}),
                },
                callableIdentityPolicy,
              ),
          }
        : {}),
    };
    // Only split-method recovery indexes a property-signature name as a function.
    // Persist membership so type-literal references need no query-time syntax recovery.
    const splitMethod =
      kind === SymbolKind.Function &&
      (node?.parent?.type === "property_signature" || node?.parent?.type === "public_field_definition");
    if (
      structuralProperty ||
      splitMethod ||
      (node && isTypeMemberDeclaration(node, declarationPolicy?.promotedProperties?.variable))
    ) {
      base.isMember = true;
    }
    if (structuralProperty) base.structuralProperty = true;
    if (declarationPolicy?.nominalArity && node) {
      const nominalType = kind === SymbolKind.Class || kind === SymbolKind.Interface || kind === SymbolKind.TypeAlias;
      if (nominalType) {
        const arity = node.parent ? declarationPolicy.nominalArity(node.parent) : 0;
        if (arity) base.csharpGenericArity = arity;
      }
    }
    const hasOwnerFacts =
      ownerFacts && node && (ownerFacts.declarationKinds.has(kind) || (ownerFacts.includeMembers && base.isMember));
    if (hasOwnerFacts) {
      let current = node.parent?.parent ?? null;
      while (current && !ownerFacts.ownerTypes.has(current.type)) current = current.parent;
      const owner = current ?? undefined;
      const ownerStartIndex = owner?.childForFieldName("name")?.startIndex;
      if (ownerStartIndex !== undefined) base.jvmTypeOwnerStartIndex = ownerStartIndex;
      ownerFacts.complete?.(node, base, owner);
    }
    if (node && declarationPolicy?.tagRole) {
      const tagRole = declarationPolicy.tagRole(node);
      if (tagRole) base.cTag = tagRole;
    }
    if (node && declarationPolicy?.extensionOwner?.(node)) base.swiftExtensionOwner = true;
    if (kind === SymbolKind.TypeAlias && node && isTypeParameterName(support.id, node)) base.typeParameter = true;
    if (node && isFunctionScopedDeclaration(support, node, declarationOutsideScope)) base.functionScoped = true;
    if (docstring) base.docstring = docstring;
    if (lineSpan) base.lineSpan = lineSpan;
    if (typeof complexity === "number") base.complexity = complexity;
    if (node) inheritedMethods?.definition(node, base);
    return base;
  };

  let tree: SyntaxTreeLike | null = opts?.tree ?? null;
  let treeAttempted = !!tree;

  // Syntax trees enrich successful native captures with declaration context and docstrings.
  const ensureTree = (): SyntaxTreeLike | null => {
    if (tree || treeAttempted) return tree;
    treeAttempted = true;
    const nativeTreeExecution = getNativeSyntaxTreeExecution(source, support);
    if (nativeTreeExecution.tree) tree = new ProjectedSyntaxTree(source, nativeTreeExecution.tree);
    return tree;
  };

  // A file too large or deep to project has no tree to check candidate names in, so exact queries replace both kinds.
  let queriesWithoutTree: NativeQueryResults | null | undefined;
  const declarationMatches = (kind: "exports" | "locals", enrichmentTree: SyntaxTreeLike | null) => {
    if (enrichmentTree || !acceptCandidateName) return nativeQueries[kind];
    queriesWithoutTree ??= getNativeQueryExecution(source, support, "withoutTree").results;
    return (queriesWithoutTree ?? nativeQueries)[kind];
  };

  const leadingDocstringAt = (index: number): string | undefined => {
    const root = ensureTree()?.rootNode;
    if (!root || index < 0 || index >= source.length) return undefined;
    let node: SyntaxNodeLike = root.descendantForIndex(index, index + 1);
    if (node === root) return undefined;
    // Comments attach to the assignment statement or object member, not its function expression.
    while (
      node.parent &&
      node.parent.type !== "program" &&
      node.parent.type !== "statement_block" &&
      node.parent.type !== "object"
    ) {
      node = node.parent;
    }
    return extractLeadingDocstring(node);
  };

  // Lazily build once: converts every native capture's UTF-8 byte offsets to UTF-16
  // string indexes in O(1) per capture instead of rescanning the source per offset.
  // `ensureTree()` builds the same map internally when native mode is active, so route
  // through it first and reuse that map instead of scanning the source a second time.
  let byteIndexMap: ByteToStringIndexMap | null = null;
  const ensureByteIndexMap = (): ByteToStringIndexMap => {
    if (byteIndexMap) return byteIndexMap;
    const enrichmentTree = ensureTree();
    byteIndexMap =
      enrichmentTree instanceof ProjectedSyntaxTree ? enrichmentTree.byteIndexMap : buildByteToStringIndexMap(source);
    return byteIndexMap;
  };

  const locals: SymbolDef[] = [];
  const seenLocals = new Map<string, number>();
  let moduleNames: Set<string> | undefined;
  const toKind = (s: string): SymbolKind => {
    if (s === "function") return SymbolKind.Function;
    if (s === "method") return SymbolKind.Function;
    if (s === "class") return SymbolKind.Class;
    if (s === "interface") return SymbolKind.Interface;
    if (s === "type") return SymbolKind.TypeAlias;
    if (s === "resource") return SymbolKind.Resource;
    if (s === "data") return SymbolKind.DataSource;
    if (s === "module") return SymbolKind.Module;
    if (s === "output") return SymbolKind.Output;
    return SymbolKind.Variable;
  };

  const pushLocal = (
    localName: string,
    kind: SymbolKind,
    range: Range,
    node?: SyntaxNodeLike,
    callable?: CallableIdentity,
    structuralProperty = false,
  ) => {
    if (!localName) return;
    if (range.start.index !== undefined && range.start.index === range.end.index) return;
    const key = `${localName}:${range.start.index ?? 0}:${range.end.index ?? 0}`;
    const previous = seenLocals.get(key);
    if (previous !== undefined) {
      // A split class method's name was first captured as a field. Replace that
      // extraction-time placeholder with the adjacent signature's callable facts.
      if (callable && kind === SymbolKind.Function && locals[previous]?.kind === SymbolKind.Variable) {
        locals[previous] = buildSymbolDef(localName, kind, range, node, callable);
      }
      return;
    }
    seenLocals.set(key, locals.length);
    const def = buildSymbolDef(localName, kind, range, node, callable, structuralProperty);
    locals.push(def);
    if (moduleNames && !def.functionScoped && !def.isMember) {
      moduleNames.add(support.normalizeIdentifier(localName));
    }
  };

  const symbolKindForDeclarationNode = (node: SyntaxNodeLike): SymbolKind => {
    if (
      node.type === "function_declaration" ||
      node.type === "generator_function_declaration" ||
      node.type === "function"
    )
      return SymbolKind.Function;
    if (node.type === "class_declaration" || node.type === "abstract_class_declaration") return SymbolKind.Class;
    return SymbolKind.Variable;
  };

  const classifyLocalCapture = (node?: SyntaxNodeLike): SymbolKind => {
    if (node) return toKind(support.classifyDefinition(node));
    return SymbolKind.Variable;
  };

  /**
   * The methods that the call owning a captured name token defines without a `def` (Ruby `attr_reader :name`), each at
   * its argument token. Whether any were defined says whether the capture really was such a call.
   */
  const pushGeneratedMembers = (call: SyntaxNodeLike | null | undefined): boolean => {
    if (!call) return false;
    const members = support.generatedMembers?.(call) ?? [];
    for (const member of members) {
      const range = toRange(member.node);
      pushLocal(
        member.name,
        SymbolKind.Function,
        range,
        call,
        callableIdentityForGeneratedMember({ file, name: member.name, range, arity: member.arity }),
      );
    }
    return members.length > 0;
  };

  // Declarator captures name the declared entity, never parameter or array-bound types.

  const extractLocalsFromNativeQueries = (): boolean => {
    if (!nativeQueries) return false;
    if (!support.usesQueryDrivenLocals) return false;
    let capturedLocals = false;
    const moduleDirective = scopeRow.bindingRules?.moduleNameDirective;
    const patternBinder = scopeRow.patternBinder;
    try {
      // Lazily get the tree only for enrichment (classification + docstrings).
      // If the tree was already provided or the language benefits from it, use
      // it. Otherwise native captures still succeed without tree enrichment.
      const enrichmentTree = ensureTree();
      if (moduleDirective && enrichmentTree) {
        const mayHaveDirective =
          !(enrichmentTree instanceof ProjectedSyntaxTree) ||
          enrichmentTree.columns.kinds.includes(moduleDirective.statementType);
        if (mayHaveDirective) {
          moduleNames = new Set<string>();
          for (const binding of imports) {
            // A star import can provide the name even inside a module-level suite. Leave that decision to lookup.
            if (binding.kind === "star") {
              moduleNames = undefined;
              break;
            }
            if (!binding.moduleLevel) continue;
            const name = binding.kind === "namespace" ? binding.localNS : binding.local;
            moduleNames.add(support.normalizeIdentifier(name));
          }
        }
      }
      // Keep at most one provisional anchor for each name assigned only through a module directive.
      let directedWrites: Map<string, { spelling: string; range: Range; node: SyntaxNodeLike }> | undefined;
      for (const match of declarationMatches("locals", enrichmentTree)) {
        for (const capture of match.captures) {
          if (inheritedMethods && capture.name === "anonymous_member_bases") {
            const range = rangeFromNativeCapture(capture, ensureByteIndexMap());
            const owner = enrichmentTree?.rootNode.descendantForIndex(range.start.index!, range.end.index!).parent;
            if (owner) inheritedMethods.anonymous(owner);
            continue;
          }
          if (capture.name === "accessor") {
            const nativeRange = rangeFromNativeCapture(capture, ensureByteIndexMap());
            // The capture is the name token of the call that generates the members.
            const nameToken = enrichmentTree?.rootNode.descendantForIndex(
              nativeRange.start.index ?? 0,
              nativeRange.end.index ?? 0,
            );
            if (pushGeneratedMembers(nameToken?.parent)) capturedLocals = true;
            continue;
          }
          if (capture.name === "binding_pattern" && enrichmentTree && patternBinder) {
            const range = rangeFromNativeCapture(capture, ensureByteIndexMap());
            let pattern: SyntaxNodeLike | null = enrichmentTree.rootNode.descendantForIndex(
              range.start.index!,
              range.end.index!,
            );
            // A guardless match_pattern and its only child can have the same range.
            while (
              pattern &&
              pattern.type !== capture.nodeType &&
              pattern.startIndex === range.start.index &&
              pattern.endIndex === range.end.index
            ) {
              pattern = pattern.parent;
            }
            if (pattern?.type === capture.nodeType) {
              patternBinder(pattern)?.((name) => {
                pushLocal(name.text, classifyLocalCapture(name), toRange(name), name);
                capturedLocals = true;
              });
            }
            continue;
          }
          const candidate = capture.name === "candidate_name";
          const wrappedField = capture.name === "field_declarator";
          if (capture.name !== "name" && capture.name !== "declarator" && !wrappedField && !candidate) continue;
          const nativeRange = rangeFromNativeCapture(capture, ensureByteIndexMap());
          const node =
            enrichmentTree?.rootNode.descendantForIndex(nativeRange.start.index ?? 0, nativeRange.end.index ?? 0) ??
            undefined;
          if (candidate && (!node || !acceptCandidateName?.(node))) continue;
          if (node && acceptLocalCapture && !acceptLocalCapture(node)) {
            if (moduleNames && moduleDirective?.writesName(node)) {
              const name = support.normalizeIdentifier(capture.text);
              if (!moduleNames.has(name)) {
                directedWrites ??= new Map();
                const earlier = directedWrites.get(name);
                if (!earlier || nativeRange.start.index! < earlier.range.start.index!) {
                  directedWrites.set(name, { spelling: capture.text, range: nativeRange, node });
                }
              }
            }
            continue;
          }
          if (capture.name === "declarator" || wrappedField) {
            const namedNode = declaratorNameNode(node, recoverDeclaratorPrefix);
            if (namedNode) {
              pushLocal(namedNode.text, classifyLocalCapture(namedNode), toRange(namedNode), namedNode);
            } else if (!wrappedField) {
              const extracted = cDeclaratorDeclaredName(capture.text);
              if (!extracted) continue;
              if (capture.nodeType === "identifier" || capture.nodeType === "type_identifier") {
                pushLocal(capture.text, SymbolKind.TypeAlias, nativeRange);
              } else {
                pushLocal(
                  extracted.name,
                  SymbolKind.TypeAlias,
                  rangeFromOffsets(
                    (nativeRange.start.index ?? 0) + extracted.start,
                    (nativeRange.start.index ?? 0) + extracted.end,
                  ),
                );
              }
            }
          } else if (node && declarationPolicy?.promotedProperties?.parameter?.(node)) {
            const promoted = declarationPolicy.promotedProperties.variable(node, source);
            if (promoted) {
              pushLocal(sliceText(promoted, source), SymbolKind.Variable, toRange(promoted), promoted);
              capturedLocals = true;
            }
          } else {
            pushLocal(capture.text, classifyLocalCapture(node), nativeRange, node);
          }
          capturedLocals = true;
        }
      }
      if (directedWrites) {
        for (const [name, write] of directedWrites) {
          if (moduleNames?.has(name)) continue;
          // Keep external visibility unchanged; lexical scope reconstruction installs this anchor in the module.
          pushLocal(write.spelling, SymbolKind.Variable, write.range, write.node);
          capturedLocals = true;
        }
      }
      return capturedLocals;
    } catch (error) {
      if (isNativeRequiredUnavailableError(error)) throw error;
      return false;
    }
  };

  let scopeIndexForExports: ReturnType<typeof buildScopeIndexFromSource> | undefined;
  const usedQueryLocals = extractLocalsFromNativeQueries();
  if (!usedQueryLocals) {
    const scopeTree = ensureTree();
    if (scopeTree) {
      scopeIndexForExports = buildScopeIndexFromSource(file, source, support, imports, { tree: scopeTree });
      for (const b of scopeIndexForExports.all) {
        // A type parameter names no symbol of the module; only type syntax inside its declaration reads it.
        if (!b.def || isTypeParameterBinding(scopeRow, b)) continue;
        const kind = bindingKindToSymbolKind(b.kind);
        pushLocal(b.name, kind, b.def, b.node, b.callable);
      }
    }
  }

  const splitMethodName = declarationPolicy?.splitMethodName;
  const isJsLike = isJsTsLanguage(support.id);
  if (isJsLike) {
    const methodSupplementTree = ensureTree();
    if (methodSupplementTree) {
      supplementMethodLocalsFromSyntaxTree(methodSupplementTree.rootNode);
    }
  }

  function supplementMethodLocalsFromSyntaxTree(node: SyntaxNodeLike): void {
    const methodLike = METHOD_LIKE_BINDING_NODE_TYPES.has(node.type);
    const methodName = methodLike ? node.childForFieldName("name") : undefined;
    const missingName = methodName && methodName.startIndex === methodName.endIndex;
    const splitCandidate = missingName || node.type === "call_signature";
    const splitName = splitCandidate ? splitMethodName?.(node) : undefined;
    if (splitName) {
      const localName = sliceText(splitName, source);
      const range = toRange(splitName);
      const callable = callableIdentityForDeclaration(
        {
          file,
          name: localName,
          range,
          languageId: support.id,
          source,
          node,
        },
        callableIdentityPolicy,
      );
      // Type-body modifiers are syntactic only in TypeScript; even `static m`
      // remains an instance MethodSignature. Class modifiers retain their scope.
      callable.kind = "instance-method";
      const property = splitName.parent;
      if (property?.type === "public_field_definition") {
        for (let index = 0; ; index += 1) {
          const token = property.child(index);
          if (!token) break;
          if (token.type === "static") {
            callable.kind = "static-method";
            break;
          }
        }
      }
      pushLocal(localName, SymbolKind.Function, range, splitName, callable);
    } else if (methodLike) {
      if (methodName) {
        pushLocal(sliceText(methodName, source), SymbolKind.Function, toRange(methodName), methodName);
      }
    } else if (FIELD_LIKE_BINDING_NODE_TYPES.has(node.type)) {
      // TypeScript exposes the field name via the "name" field; JavaScript exposes
      // the same position via "property". Both cover `#private` and public names.
      const name = node.childForFieldName("name") ?? node.childForFieldName("property");
      if (name) {
        pushLocal(sliceText(name, source), SymbolKind.Variable, toRange(name), name);
      }
    }
    if (node.type === "pair") inheritedMethods?.objectMethod(node);
    for (const child of node.namedChildren) {
      supplementMethodLocalsFromSyntaxTree(child);
    }
  }

  const mergedLocals = declarationPolicy?.mergeLocals?.(locals) ?? locals;

  const exports: ExportEntry[] = [];
  const explicitExportList = declarationPolicy?.explicitExportList;
  const explicitExportNames = new Set<string>();
  let hasExplicitExportList = false;
  let starNames: ModuleIndex["pythonStarNames"];

  const appendExportsFromMatches = (
    matches: NativeQueryResults["exports"],
    treeForEnrichment?: SyntaxTreeLike,
  ): void => {
    const nodeForCapture = (capture: NativeCapture | undefined): SyntaxNodeLike | undefined => {
      if (!capture || !treeForEnrichment) return undefined;
      const range = rangeFromNativeCapture(capture, ensureByteIndexMap());
      return treeForEnrichment.rootNode.descendantForIndex(range.start.index ?? 0, range.end.index ?? 0) ?? undefined;
    };

    const localVisibleAtCapture = (capture: NativeCapture): SymbolDef | undefined => {
      const node = nodeForCapture(capture);
      if (!node || !treeForEnrichment) return undefined;
      scopeIndexForExports ??= buildScopeIndexFromSource(file, source, support, imports, { tree: treeForEnrichment });
      const binding = findClosestScopeBinding(scopeIndexForExports, capture.text, node, support);
      const definition = binding?.def;
      if (!definition) return undefined;
      return locals.find(
        (local) =>
          local.localName === binding.name &&
          local.range.start.index === definition.start.index &&
          local.range.end.index === definition.end.index,
      );
    };

    /** The import that binds `name` at module scope, or undefined when a declaration or nothing does. */
    const moduleImportBinding = (name: string, tree: SyntaxTreeLike | undefined): ImportBinding | undefined => {
      if (!tree) return undefined;
      scopeIndexForExports ??= buildScopeIndexFromSource(file, source, support, imports, { tree });
      return scopeIndexForExports.allScopes[0]?.map.get(support.normalizeIdentifier(name))?.import;
    };

    const defaultDeclarationNameNode = (node: SyntaxNodeLike | undefined): SyntaxNodeLike | undefined => {
      if (!node) return undefined;
      return (
        node.childForFieldName("name") ?? node.childForFieldName("declaration")?.childForFieldName("name") ?? undefined
      );
    };

    const hasDefaultExport = (): boolean =>
      exports.some((entry) => entry.type === "local" && entry.exportedAs === "default");
    // A second `module.exports = X` makes the required value depend on control flow.
    let cjsModuleValueSeen = false;
    let capturedExportTargets: Map<SymbolDef, SymbolDef> | undefined;

    const excludedCaptures: NativeCapture[] = [];
    for (const match of matches) {
      for (const capture of match.captures) {
        if (capture.name === "export_scope" || capture.name === "private_declaration") excludedCaptures.push(capture);
      }
    }

    const isInBlockedExportScope = (name: SyntaxNodeLike | null | undefined): boolean => {
      for (let current = name?.parent; current; current = current.parent) {
        const ancestor = current;
        if (support.exportScopeBlockers.some((blocker) => matchesExportScopeBlocker(ancestor, blocker))) return true;
      }
      return false;
    };

    // Native scope captures preserve C/C++ exclusions without an enrichment tree.
    const isOutsideModuleScope = (capture: NativeCapture | undefined): boolean => {
      if (!capture || !support.exportScopeBlockers.length) return false;
      if (isInBlockedExportScope(nodeForCapture(capture))) return true;
      return excludedCaptures.some(
        (scope) => capture.start.index >= scope.start.index && capture.end.index <= scope.end.index,
      );
    };

    for (const match of matches) {
      const map = capturesByName(match);
      const stmtText = map["stmt"]?.text ?? "";
      if (map["using_export"]) {
        const node = nodeForCapture(map["using_export"]);
        if (node) declarationPolicy?.capturedUsingExport?.(node, source, imports, exports, support);
        continue;
      }

      if (isOutsideModuleScope(map["name"] ?? map["src"])) continue;
      const exportNameNode = nodeForCapture(map["name"] ?? map["src"]);
      if (exportNameNode && !isExportedDeclaration(support.id, exportNameNode)) continue;
      const isTypeOnly = support.isTypeOnly(stmtText);

      if (explicitExportList) {
        if (map["star_list_name"]) {
          const node = nodeForCapture(map["star_list_name"]);
          starNames = node ? explicitExportList.updateStarNames?.(starNames, node) : "dynamic";
          continue;
        }
        const leftText = map[explicitExportList.targetCapture]?.text ?? "";
        const methodText = map[explicitExportList.methodCapture]?.text ?? "";
        const isListAssignment = leftText === explicitExportList.targetName && !methodText;
        const isListMethod =
          leftText === explicitExportList.targetName && explicitExportList.additiveMethods.has(methodText);

        if (isListAssignment || isListMethod) {
          hasExplicitExportList = true;
          const items = capturesNamed(match, explicitExportList.itemCapture);
          for (const item of items) {
            const name = unquote(item.text);
            explicitExportNames.add(name);
            const local = mergedLocals.find((def) => def.localName === name);
            if (
              local &&
              !exports.some(
                (entry) => entry.type !== "exportStar" && "exportedAs" in entry && entry.exportedAs === name,
              )
            ) {
              exports.push({
                type: "local",
                exportedAs: name,
                target: local,
              });
            }
          }
          continue;
        }
        const declarationCapture = map[explicitExportList.declarationCapture];
        if (declarationCapture) {
          const nameText = declarationCapture.text;
          const local = locals.find((def) => def.localName === nameText);
          if (!local || nameText.startsWith(explicitExportList.privatePrefix)) continue;
          if (exportNameNode && treeForEnrichment && local.range.start.index !== exportNameNode.startIndex) {
            const previous = capturedExportTargets?.get(local);
            if (previous || explicitExportList.preferCapturedDeclaration?.(exportNameNode)) {
              const { start, end } = local.range;
              const blocked =
                previous ||
                local.isMember ||
                (start.index !== undefined &&
                  end.index !== undefined &&
                  isInBlockedExportScope(treeForEnrichment.rootNode.descendantForIndex(start.index, end.index)));
              if (blocked) {
                const exactIndex = seenLocals.get(
                  `${nameText}:${exportNameNode.startIndex}:${exportNameNode.endIndex}`,
                );
                const captured = exactIndex === undefined ? undefined : locals[exactIndex];
                // Repeated direct bindings replace one another, including an implementation after overload stubs.
                if (
                  captured &&
                  !captured.isMember &&
                  (!previous || exportNameNode.startIndex > previous.range.start.index!)
                ) {
                  (capturedExportTargets ??= new Map()).set(local, captured);
                }
              }
            }
          }
          exports.push({
            type: "local",
            exportedAs: nameText,
            target: local,
          });
          continue;
        }
      }

      if (map["from"]) {
        const from = unquote(map["from"].text);
        if (map["src"]) {
          const srcName = map["src"].text;
          const alias = map["alias"]?.text ?? srcName;
          exports.push({
            type: "reexport",
            exportedAs: alias,
            fromModule: from,
            moduleSpecifier: from,
            sourceSpecifier: srcName,
            typeOnly: Boolean(map["type_kw"]) || isTypeOnly,
          });
        } else if (importCapture(map, "wild")) {
          exports.push({
            type: "exportStar",
            fromModule: from,
            moduleSpecifier: from,
            sourceSpecifier: from,
            typeOnly: isTypeOnly,
          });
        }
        continue;
      }
      if (map["cjs_spread"]) {
        const spreadName = map["cjs_spread"].text;
        const imported = imports.find(
          (binding) =>
            (binding.kind === "default" && binding.local === spreadName) ||
            (binding.kind === "namespace" && binding.localNS === spreadName),
        );
        if (imported) {
          const fromModule = resolvedImportFile(imported) ?? imported.from;
          if (!exports.some((entry) => entry.type === "exportStar" && entry.fromModule === fromModule)) {
            exports.push({
              type: "exportStar",
              fromModule,
              moduleSpecifier: imported.from,
              sourceSpecifier: imported.from,
            });
          }
          continue;
        }

        const findLocalObject = (node: SyntaxNodeLike): SyntaxNodeLike | undefined => {
          if (node.type === "variable_declarator") {
            const name = node.childForFieldName("name");
            const value = node.childForFieldName("value");
            if (sliceText(name, source) === spreadName && value?.type === "object") return value;
          }
          for (const child of node.namedChildren) {
            const value = findLocalObject(child);
            if (value) return value;
          }
          return undefined;
        };
        const localObject = treeForEnrichment ? findLocalObject(treeForEnrichment.rootNode) : undefined;
        if (localObject) {
          const addObjectMember = (exportedAs: string, value: SyntaxNodeLike, member: SyntaxNodeLike): void => {
            let local: SymbolDef | undefined;
            if (value.type === "identifier" || value.type === "shorthand_property_identifier") {
              local = locals.find((definition) => definition.localName === sliceText(value, source));
            } else if (value.type === "function" || value.type === "arrow_function") {
              local = buildSymbolDef(exportedAs, SymbolKind.Function, toRange(value), member);
              locals.push(local);
            }
            if (local && !exports.some((entry) => entry.type === "local" && entry.exportedAs === exportedAs)) {
              exports.push({ type: "local", exportedAs, target: local });
            }
          };

          for (const member of localObject.namedChildren) {
            if (member.type === "shorthand_property_identifier") {
              addObjectMember(member.text, member, member);
              continue;
            }
            if (member.type === "pair") {
              const key = member.childForFieldName("key");
              const value = member.childForFieldName("value");
              if (
                key &&
                value &&
                (key.type === "identifier" || key.type === "property_identifier" || key.type === "string")
              ) {
                addObjectMember(key.type === "string" ? unquote(key.text) : key.text, value, member);
              }
              continue;
            }
            if (member.type === "method_definition") {
              const name = member.childForFieldName("name");
              if (name) {
                const local = locals.find(
                  (definition) =>
                    definition.localName === name.text && definition.range.start.index === name.startIndex,
                );
                if (local && !exports.some((entry) => entry.type === "local" && entry.exportedAs === name.text)) {
                  exports.push({ type: "local", exportedAs: name.text, target: local });
                }
              }
            }
          }
          continue;
        }

        // The source exists syntactically but cannot be resolved without executing
        // user code. Keep an explicit API marker instead of silently losing it.
        const unresolvedMarker = `<unresolved cjs spread: ${spreadName}>`;
        exports.push({
          type: "namespaceReexport",
          exportedAs: unresolvedMarker,
          fromModule: unresolvedMarker,
        });
        continue;
      }
      if (map["cjs_module_value"]) {
        if (cjsModuleValueSeen) {
          const previous = exports.findIndex(
            (entry) =>
              entry.type === "local" && entry.exportedAs === "default" && entry.mechanism === "cjs-module-value",
          );
          if (previous >= 0) exports.splice(previous, 1);
          continue;
        }
        cjsModuleValueSeen = true;
        const local = localVisibleAtCapture(map["cjs_module_value"]);
        if (local && !hasDefaultExport()) {
          exports.push({
            type: "local",
            exportedAs: "default",
            target: { ...local, kind: SymbolKind.Default },
            mechanism: "cjs-module-value",
          });
        }
        continue;
      }
      if (map["cjs_shorthand"]) {
        const nameText = map["cjs_shorthand"].text;
        const local = locals.find((def) => def.localName === nameText);
        if (local) {
          exports.push({
            type: "local",
            exportedAs: nameText,
            target: local,
          });
        }
        continue;
      }
      if (map["cjs_export_name"] && map["cjs_local"]) {
        const exportedAs = map["cjs_export_name"].text;
        const localName = map["cjs_local"].text;
        const local = locals.find((def) => def.localName === localName);
        if (local) exports.push({ type: "local", exportedAs, target: local });
        continue;
      }
      if (map["cjs_export_name"] && map["cjs_fn"]) {
        const exportedAs = map["cjs_export_name"].text;
        const fnNode = nodeForCapture(map["cjs_fn"]);
        const nameNode = fnNode?.childForFieldName("name");
        const range = nameNode ? toRange(nameNode) : rangeFromNativeCapture(map["cjs_fn"], ensureByteIndexMap());
        const existing = locals.find(
          (def) => def.localName === exportedAs && def.range.start.index === range.start.index,
        );
        const sym = existing ?? buildSymbolDef(exportedAs, SymbolKind.Function, range, nameNode ?? fnNode);
        if (!existing) locals.push(sym);
        const directModuleValue = exportedAs === "exports" && !!map["mod"] && !map["prop"];
        exports.push({
          type: "local",
          exportedAs,
          target: sym,
          ...(directModuleValue ? { mechanism: "cjs-module-value" as const } : {}),
        });
        continue;
      }
      if (map["default"]) {
        const nameText = map["default"].text;
        const local = locals.find((def) => def.localName === nameText);
        if (local) {
          exports.push({
            type: "local",
            exportedAs: "default",
            target: { ...local, kind: SymbolKind.Default },
          });
        }
        continue;
      }
      if (map["anon_default"]) {
        if (!/^\s*export\s+default\b/.test(stmtText)) continue;
        if (hasDefaultExport()) continue;
        const defaultNode = nodeForCapture(map["anon_default"]);
        const declaredName = defaultDeclarationNameNode(defaultNode);
        const declaredNameText = declaredName ? sliceText(declaredName, source) : null;
        let declaredLocal = declaredNameText ? locals.find((def) => def.localName === declaredNameText) : undefined;
        if (declaredName && declaredNameText && !declaredLocal && defaultNode) {
          declaredLocal = buildSymbolDef(
            declaredNameText,
            symbolKindForDeclarationNode(defaultNode),
            toRange(declaredName),
            declaredName,
          );
          locals.push(declaredLocal);
        }
        if (declaredLocal) {
          exports.push({
            type: "local",
            exportedAs: "default",
            target: { ...declaredLocal, kind: SymbolKind.Default },
          });
        } else {
          const sym = buildSymbolDef(
            "__default_export__",
            SymbolKind.Default,
            rangeFromNativeCapture(map["anon_default"], ensureByteIndexMap()),
            defaultNode,
          );
          locals.push(sym);
          exports.push({ type: "local", exportedAs: "default", target: sym });
        }
        continue;
      }
      if (map["ts_export_assign"]) {
        const ident = map["ts_export_assign"].text;
        const local = locals.find((def) => def.localName === ident);
        if (local) {
          exports.push({
            type: "local",
            exportedAs: "default",
            target: { ...local, kind: SymbolKind.Default },
            mechanism: "ts-export-assignment",
          });
        }
        continue;
      }
      const candidate = map["candidate_name"];
      const nameCapture = map["name"] ?? map["declarator"] ?? candidate;
      if (nameCapture) {
        if (isOutsideModuleScope(nameCapture)) continue;
        const visibilityNameNode = nodeForCapture(nameCapture);
        if (candidate && (!visibilityNameNode || !acceptCandidateName?.(visibilityNameNode))) continue;
        if (visibilityNameNode && !isExportedDeclaration(support.id, visibilityNameNode)) continue;
        let nameText = nameCapture.text;
        let nameRange = rangeFromNativeCapture(nameCapture, ensureByteIndexMap());
        if (map["declarator"]) {
          const namedNode = declaratorNameNode(visibilityNameNode, recoverDeclaratorPrefix);
          if (namedNode) {
            nameText = namedNode.text;
            nameRange = toRange(namedNode);
          } else {
            const extracted = cDeclaratorDeclaredName(nameCapture.text);
            if (!extracted) continue;
            nameText = extracted.name;
            const captureStart = nameRange.start.index ?? 0;
            nameRange = rangeFromOffsets(captureStart + extracted.start, captureStart + extracted.end);
          }
        }
        if (!nameText) continue;
        let local = locals.find(
          (def) =>
            def.localName === nameText &&
            def.range.start.index === nameRange.start.index &&
            def.range.end.index === nameRange.end.index,
        );
        if (!local) {
          // A rejected declaration capture cannot export a different local with the same name.
          if (visibilityNameNode && acceptLocalCapture && !acceptLocalCapture(visibilityNameNode)) continue;
          local = locals.find((def) => def.localName === nameText);
        }
        if (local) {
          const isDefaultExport = /^\s*export\s+default\b/.test(stmtText);
          if (!isDefaultExport) {
            const entry: ExportEntry = { type: "local", exportedAs: nameText, target: local };
            if (visibilityNameNode) qualifyExport?.(visibilityNameNode, source, entry);
            exports.push(entry);
            const exportedName = entry.exportedAs;
            if (alternateExportName && visibilityNameNode && exportedName !== nameText) {
              const visibleAs = alternateExportName(visibilityNameNode, source, nameText);
              if (visibleAs !== exportedName) {
                exports.push({
                  type: "local",
                  exportedAs: visibleAs,
                  target: local,
                });
              }
            }
          }
          if (isDefaultExport && !hasDefaultExport()) {
            exports.push({
              type: "local",
              exportedAs: "default",
              target: { ...local, kind: SymbolKind.Default },
            });
          }
        }
        continue;
      }
      if (map["src"]) {
        const srcName = map["src"].text;
        const alias = map["alias"]?.text ?? srcName;
        // A bare `export { X }` of an import publishes that import under the exported name, as `export { X } from "./x"`
        // does. An export clause with a source names that module's export instead, and its own match records it. A
        // same-named local deeper in the file cannot be the exported name.
        const exportStatement = nodeForCapture(map["src"])?.parent?.parent?.parent;
        const exportsFromModule = !!exportStatement?.childForFieldName("source");
        const forwarded = exportsFromModule ? undefined : moduleImportBinding(srcName, treeForEnrichment);
        if (forwarded) {
          const typeOnly = Boolean(map["type_kw"]) || isTypeOnly || forwarded.typeOnly === true;
          if (forwarded.kind === "namespace") {
            exports.push({
              type: "namespaceReexport",
              exportedAs: alias,
              fromModule: forwarded.from,
              moduleSpecifier: forwarded.from,
              typeOnly,
              forwardsImportBinding: true,
            });
          } else if (forwarded.kind === "named" || forwarded.kind === "default") {
            exports.push({
              type: "reexport",
              exportedAs: alias,
              fromModule: forwarded.from,
              moduleSpecifier: forwarded.from,
              sourceSpecifier: forwarded.kind === "named" ? forwarded.imported : "default",
              typeOnly,
              forwardsImportBinding: true,
            });
          }
          continue;
        }
        const local = locals.find((def) => def.localName === srcName);
        if (local) {
          exports.push({
            type: "local",
            exportedAs: alias,
            target: local,
          });
        }
        continue;
      }
    }
    if (capturedExportTargets) {
      // Replace every copy of a displaced binding, including any earlier explicit export-list entry.
      for (const entry of exports) {
        if (entry.type !== "local") continue;
        const captured = capturedExportTargets.get(entry.target);
        if (captured) entry.target = captured;
      }
    }
    if (explicitExportList) {
      // A function-scoped local that no declaration of the module displaced names no export, and neither does a class
      // member an export list names. The first module-level local of that name is the export, and there is none when
      // the module declares the name nowhere else.
      const isNoModuleDeclaration = (def: SymbolDef): boolean => !!def.functionScoped || !!def.isMember;
      for (let at = exports.length - 1; at >= 0; at -= 1) {
        const entry = exports[at]!;
        if (entry.type !== "local") continue;
        const displaced = entry.target.functionScoped || (hasExplicitExportList && entry.target.isMember);
        if (!displaced) continue;
        const exported = locals.find((def) => def.localName === entry.exportedAs && !isNoModuleDeclaration(def));
        if (exported) entry.target = exported;
        else exports.splice(at, 1);
      }
    }
  };

  if (support.queries.exports.trim() && nativeQueries) {
    try {
      const enrichmentTree = ensureTree();
      appendExportsFromMatches(declarationMatches("exports", enrichmentTree), enrichmentTree ?? undefined);
      if (!exports.some((entry) => entry.type === "local" && entry.exportedAs === "default")) {
        const mDefFn = JS_DEFAULT_FUNCTION_PATTERN.exec(source);
        const mDefCls = JS_DEFAULT_CLASS_PATTERN.exec(source);
        const name = mDefFn?.[1] ?? mDefCls?.[1];
        if (name) {
          const local = locals.find((def) => def.localName === name);
          if (local) {
            exports.push({
              type: "local",
              exportedAs: "default",
              target: { ...local, kind: SymbolKind.Default },
            });
          }
        }
      }
    } catch (error) {
      if (isNativeRequiredUnavailableError(error)) throw error;
    }
  }

  const completeUsingExports = declarationPolicy?.completeUsingExports;
  if (completeUsingExports) {
    completeUsingExports(ensureTree(), source, imports, exports, support, matchesExportScopeBlocker);
  }

  // The native query does not cover CommonJS member assignments and some
  // re-export forms. Always run the deduplicating fallback for JS-like files:
  // source-form probes are too error-prone to risk silently dropping exports.
  // Comment- and string-masked JS-like source, shared by the export fallbacks below.
  let jsMaskedSource: string | undefined;
  const maskedJsSource = (): string => (jsMaskedSource ??= maskJsLikeCommentsAndStrings(source));
  if (isJsLike) {
    appendJsLikeRegexFallbackExports(file, source, locals, exports, leadingDocstringAt, ensureTree(), maskedJsSource());
  }

  declarationPolicy?.completeExports?.(imports, exports, locals, explicitExportNames, hasExplicitExportList, starNames);

  if (isJsLike && !exports.some((e) => e.type === "local" && e.exportedAs === "default")) {
    const maskedSource = maskedJsSource();
    const defFn = JS_DEFAULT_FUNCTION_PATTERN.exec(maskedSource);
    const defCls = JS_DEFAULT_CLASS_PATTERN.exec(maskedSource);
    const defIdent = JS_DEFAULT_IDENTIFIER_PATTERN.exec(maskedSource);
    const ignoredDefaultIdentifiers = new Set(["abstract", "async", "class", "function"]);
    const identName = defIdent && defIdent[1] && !ignoredDefaultIdentifiers.has(defIdent[1]) ? defIdent[1] : undefined;
    const name = defFn?.[1] ?? defCls?.[1] ?? identName;
    if (name) {
      const local = locals.find((d) => d.localName === name);
      if (local)
        exports.push({
          type: "local",
          exportedAs: "default",
          target: { ...local, kind: SymbolKind.Default },
        });
    } else {
      const anon = maskedSource.match(/\bexport\s+default\s+(?:async\s+)?(?:function\b\s*\*?|(?:abstract\s+)?class\b)/);
      if (anon && anon.index !== undefined) {
        const startIndex = anon.index;
        const endIndex = startIndex + anon[0].length;
        const treeNode = ensureTree()?.rootNode.descendantForIndex(startIndex, endIndex) ?? undefined;
        const sym = buildSymbolDef(
          "__default_export__",
          SymbolKind.Default,
          treeNode ? toRange(treeNode) : rangeFromOffsets(startIndex, endIndex),
        );
        locals.push(sym);
        exports.push({ type: "local", exportedAs: "default", target: sym });
      }
    }
  }

  // Type-body names are native captures, not lexical declarations or independent exports.
  // Collect them after export binding and method recovery have selected their own names.
  const memberName = declarationPolicy?.memberName;
  if (memberName && nativeQueries) {
    const root = ensureTree()?.rootNode;
    if (root) {
      for (const match of nativeQueries.locals) {
        for (const capture of match.captures) {
          if (capture.name !== "member_name") continue;
          const range = rangeFromNativeCapture(capture, ensureByteIndexMap());
          const key = root.descendantForIndex(range.start.index!, range.end.index!);
          if (memberName(key)) pushLocal(capture.text, SymbolKind.Variable, range, key, undefined, true);
        }
      }
    }
  }

  // Complete CommonJS callables discovered after native local collection.
  if (isJsLike) {
    for (const local of locals) {
      if (local.kind !== SymbolKind.Function || local.callable) continue;
      const start = local.range.start.index;
      const node =
        start === undefined ? undefined : tree?.rootNode.descendantForIndex(start, local.range.end.index ?? start);
      local.callable = callableIdentityForDeclaration(
        {
          file,
          name: local.localName,
          range: local.range,
          languageId: support.id,
          source,
          ...(node ? { node } : {}),
        },
        callableIdentityPolicy,
      );
    }
  }
  callableIdentityPolicy.completeLocals?.(file, locals);
  const inheritedMethodOwners = inheritedMethods?.finish(locals, tree);
  return {
    file,
    exports: dedupeExportEntries(callableIdentityPolicy.completeExports?.(exports) ?? exports, declarationPolicy),
    imports,
    locals,
    ...(starNames === undefined ? {} : { pythonStarNames: starNames }),
    ...(inheritedMethodOwners ? { inheritedMethodOwners } : {}),
    ...(tree && support.capturesDocstrings ? { docstringsChecked: true } : {}),
  };
}
