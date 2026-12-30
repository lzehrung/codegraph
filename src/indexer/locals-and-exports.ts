import { moduleOfText } from "../engine/text.js";
import type { LogLevel } from "../logging.js";
import { isGraphOnlyLanguage } from "../document-links.js";
import { capturesByName, rangeFromNativeCapture } from "../native/query-results.js";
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
import { maskJsLikeCommentsAndStrings } from "../util/comments.js";
import { isCommentNode, sliceText, toRange, unquote } from "../util/ast.js";
import { callableIdentityForDeclaration, callableIdentityForGeneratedMember } from "./callable-identity.js";
import { indexLanguagePolicyFor } from "./index-language-policies/index.js";
import type { DeclarationHooks } from "./language-hook-types.js";
import { callableIdentityPolicyFor } from "./callable-identity-policies/index.js";
import { bindingKindToSymbolKind } from "./declarations.js";
import { buildScopeIndexFromSource } from "./scope.js";
import { isTypeParameterName, scopeNodesFor } from "./scope-nodes.js";
import { SymbolKind } from "./types.js";
import type { LanguageSupport } from "../languages.js";
import { isPythonInstanceAttributeDeclaration } from "../languages/definitions/python.js";
import type { SyntaxNodeLike, SyntaxTreeLike } from "../languages/types.js";
import { importCapture } from "../languages/graph-captures.js";
import type { ExportEntry, ImportBinding, ModuleIndex, SymbolDef } from "./types.js";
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

const JS_DEFAULT_FUNCTION_PATTERN = new RegExp(
  String.raw`\bexport\s+default\s+(?:async\s+)?function\b\s*\*?\s*(${ECMASCRIPT_IDENTIFIER_SOURCE})`,
  "u",
);
const JS_DEFAULT_CLASS_PATTERN = new RegExp(
  String.raw`\bexport\s+default\s+(?:abstract\s+)?class\s+(${ECMASCRIPT_IDENTIFIER_SOURCE})`,
  "u",
);

// TypeScript/TSX and JavaScript class field declarations are absent from
// those languages' native `locals` query (only method-like declarations
// are queried there), so `#private` and public class fields resolve to
// zero definitions without this structural supplement.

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
  const read = moduleOfText(file, source, support.id, imports);
  if (read) return read;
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
    const patternBinder = scopeRow.patternBinder;
    try {
      // Lazily get the tree only for enrichment (classification + docstrings).
      // If the tree was already provided or the language benefits from it, use
      // it. Otherwise native captures still succeed without tree enrichment.
      const enrichmentTree = ensureTree();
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
        if (!b.def) continue;
        const kind = bindingKindToSymbolKind(b.kind);
        pushLocal(b.name, kind, b.def, b.node, b.callable);
      }
    }
  }

  const exports: ExportEntry[] = [];

  const appendExportsFromMatches = (
    matches: NativeQueryResults["exports"],
    treeForEnrichment?: SyntaxTreeLike,
  ): void => {
    const nodeForCapture = (capture: NativeCapture | undefined): SyntaxNodeLike | undefined => {
      if (!capture || !treeForEnrichment) return undefined;
      const range = rangeFromNativeCapture(capture, ensureByteIndexMap());
      return treeForEnrichment.rootNode.descendantForIndex(range.start.index ?? 0, range.end.index ?? 0) ?? undefined;
    };

    const hasDefaultExport = (): boolean =>
      exports.some((entry) => entry.type === "local" && entry.exportedAs === "default");
    // A second `module.exports = X` makes the required value depend on control flow.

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

      if (isOutsideModuleScope(map["name"])) continue;
      const exportNameNode = nodeForCapture(map["name"]);
      if (exportNameNode && !isExportedDeclaration(support.id, exportNameNode)) continue;
      const isTypeOnly = support.isTypeOnly(stmtText);

      if (map["from"]) {
        const from = unquote(map["from"].text);
        if (importCapture(map, "wild")) {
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
  callableIdentityPolicy.completeLocals?.(file, locals);
  const inheritedMethodOwners = inheritedMethods?.finish(locals, tree);
  return {
    file,
    exports: dedupeExportEntries(exports, declarationPolicy),
    imports,
    locals,
    ...(inheritedMethodOwners ? { inheritedMethodOwners } : {}),
    ...(tree && support.capturesDocstrings ? { docstringsChecked: true } : {}),
  };
}
