import type { SyntaxNodeLike, SyntaxTreeLike } from "../languages/types.js";
import type { Range } from "../types.js";
import type { ImportBinding } from "./import-types.js";
import { containsNode, sliceText } from "../util/ast.js";
import { foldPhpIdentifierCase } from "../util/identifiers.js";
import { fileIdentityKey } from "../util/paths.js";
import { SymbolKind, type ProjectIndex } from "./types.js";

/** A trait-use adaptation may rename or select a member, so plain composition is not proof. */
export function phpTraitUseIsAdapted(node: SyntaxNodeLike): boolean {
  return node.type === "use_declaration" && node.namedChildren.some((child) => child.type === "use_list");
}

/** The `use_declaration`s of a class-like body: each names the traits composed into it. */
export function phpTraitUseDeclarations(container: SyntaxNodeLike): SyntaxNodeLike[] {
  const body = container.childForFieldName("body");
  return (body?.namedChildren ?? []).filter((child) => child.type === "use_declaration");
}

/** The trait names one `use` declaration lists, without the adaptation block that follows them. */
export function phpTraitUseNames(use: SyntaxNodeLike): SyntaxNodeLike[] {
  return use.namedChildren.filter(
    (child) => child.type === "name" || child.type === "qualified_name" || child.type === "relative_name",
  );
}

const phpAdaptedMemberCache = new WeakMap<ProjectIndex, Map<string, ReadonlySet<string>>>();

/** Precompute each composing class's uncertain names once per index, not once per call. */
export function phpUnresolvedTraitMemberNames(
  index: ProjectIndex,
  file: string,
  container: SyntaxNodeLike,
  source: string,
): ReadonlySet<string> {
  let cache = phpAdaptedMemberCache.get(index);
  const key = `${fileIdentityKey(file)}:${container.startIndex}`;
  const cached = cache?.get(key);
  if (cached) return cached;
  if (!cache) {
    cache = new Map();
    phpAdaptedMemberCache.set(index, cache);
  }
  const names = new Set<string>();
  const body = container.childForFieldName("body");
  for (const use of body?.namedChildren ?? []) {
    if (use.type !== "use_declaration") continue;
    const adaptations = use.namedChildren.find((child) => child.type === "use_list");
    for (const clause of adaptations?.namedChildren ?? []) {
      const access = clause.namedChildren.find((child) => child.type === "class_constant_access_expression");
      if (clause.type === "use_instead_of_clause") {
        const method = access?.childForFieldName("name") ?? access?.namedChildren[1];
        if (method) names.add(foldPhpIdentifierCase(sliceText(method, source)));
      } else if (clause.type === "use_as_clause") {
        // `as` retains the original method; only a new alias needs adaptation-aware lookup.
        const directNames = clause.namedChildren.filter((child) => child.type === "name");
        const alias = directNames.at(-1);
        if (alias && (access || directNames.length > 1)) {
          names.add(foldPhpIdentifierCase(sliceText(alias, source)));
        }
      }
    }
  }
  cache.set(key, names);
  return names;
}

/** A composed abstract trait method requires an implementation; trait-body calls still name its declaration. */
export function phpTraitMethodIsAbstract(node: SyntaxNodeLike): boolean {
  return node.type === "method_declaration" && node.namedChildren.some((child) => child.type === "abstract_modifier");
}

/** Promotion parameter that contains `node`, or null once a method or class boundary is crossed. */
export function phpPropertyPromotionParameter(node: SyntaxNodeLike): SyntaxNodeLike | null {
  let current: SyntaxNodeLike | null = node;
  while (current) {
    if (current.type === "property_promotion_parameter") return current;
    if (
      current.type === "method_declaration" ||
      current.type === "function_definition" ||
      current.type === "class_declaration"
    ) {
      return null;
    }
    current = current.parent;
  }
  return null;
}

/**
 * Variable declared by a visibility-modified `__construct` parameter.
 * The same syntax on any other method is a parameter, not a class property.
 */
export function phpConstructorPromotedVariable(node: SyntaxNodeLike, source?: string): SyntaxNodeLike | null {
  const parameter = node.type === "property_promotion_parameter" ? node : phpPropertyPromotionParameter(node);
  if (!parameter) return null;
  const variable = parameter.childForFieldName("name");
  if (!variable || variable.type !== "variable_name") return null;
  const namesTheVariable =
    node === parameter || (node.startIndex >= variable.startIndex && node.endIndex <= variable.endIndex);
  if (!namesTheVariable) return null;
  let method: SyntaxNodeLike | null = parameter.parent;
  while (method && method.type !== "method_declaration") {
    if (method.type === "class_declaration" || method.type === "function_definition") return null;
    method = method.parent;
  }
  if (!method) return null;
  const methodName = method.childForFieldName("name");
  if (!methodName) return null;
  const text = source ? sliceText(methodName, source) : methodName.text;
  if (text !== "__construct") return null;
  return variable;
}

export function readPhpNamespaceName(namespaceNode: SyntaxNodeLike, source: string): string | null {
  const namespaceName =
    namespaceNode.childForFieldName?.("name") ??
    namespaceNode.namedChildren.find((child) => child.type === "namespace_name");
  return namespaceName ? sliceText(namespaceName, source).trim() : null;
}

const phpNamespaceDefinitions = new WeakMap<SyntaxNodeLike, readonly SyntaxNodeLike[]>();

function phpNamespaceDeclarations(root: SyntaxNodeLike): readonly SyntaxNodeLike[] {
  let declarations = phpNamespaceDefinitions.get(root);
  if (!declarations) {
    declarations = root.namedChildren.filter((node) => node.type === "namespace_definition");
    phpNamespaceDefinitions.set(root, declarations);
  }
  return declarations;
}

function phpNamespaceDeclarationIndex(namespaces: readonly SyntaxNodeLike[], targetIndex: number): number {
  // Semicolon namespaces are siblings of their declarations. Index them once per
  // immutable tree instead of revisiting every preceding statement at each use.
  let low = 0;
  let high = namespaces.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if (namespaces[middle]!.startIndex <= targetIndex) low = middle + 1;
    else high = middle;
  }
  return low - 1;
}

function readPhpNamespaceFromNode(tree: SyntaxTreeLike, node: SyntaxNodeLike | null, source: string): string | null {
  if (!node) return null;
  const namespaces = phpNamespaceDeclarations(tree.rootNode);
  const namespace = namespaces[phpNamespaceDeclarationIndex(namespaces, node.startIndex)];
  if (!namespace || (node.startIndex >= namespace.endIndex && namespace.childForFieldName("body"))) return null;
  return readPhpNamespaceName(namespace, source);
}

export function readPhpNamespaceFromRange(tree: SyntaxTreeLike, source: string, range: Range): string | null {
  const row = Math.max(0, range.start.line - 1);
  const column = Math.max(0, range.start.column - 1);
  const position = { row, column };
  const node = tree.rootNode.descendantForPosition(position, position);
  return readPhpNamespaceFromNode(tree, node, source);
}

/**
 * Symbol kinds whose PHP names are case-insensitive. Keyed by `SymbolKind`, which is what
 * `SymbolDef.kind` carries: PHP's richer classifier vocabulary (`trait`, `method`, `namespace`,
 * `constant`) never reaches here, because `toKind` in `locals-and-exports.ts` maps it down.
 * PHP resolves class, interface, trait, enum, and function/method names ASCII-case-insensitively;
 * a trait is classified as `class` and an enum as `type` so both land here.
 */
const PHP_CASE_INSENSITIVE_SYMBOL_KINDS: Record<string, true> = {
  [SymbolKind.Class]: true,
  [SymbolKind.Interface]: true,
  [SymbolKind.TypeAlias]: true,
  [SymbolKind.Function]: true,
};

/**
 * Symbol kinds that PHP resolves case-sensitively, so a case variant is never the same symbol.
 * Constants and enum cases collapse into `variable` alongside `$variables`, and all three are
 * case-sensitive in PHP, so the single bucket is correct rather than merely convenient.
 */
const PHP_CASE_SENSITIVE_SYMBOL_KINDS: Record<string, true> = {
  [SymbolKind.Variable]: true,
  [SymbolKind.Default]: true,
};

/**
 * Whether PHP resolves this symbol kind's name case-insensitively. Bloom-filter narrowing
 * uses this classification to fold the probe for class-like and function names while
 * variables, properties, and constants keep their exact spelling.
 */
export function isPhpCaseInsensitiveSymbolKind(kind: string): boolean {
  return !!PHP_CASE_INSENSITIVE_SYMBOL_KINDS[kind];
}

export type PhpNameComparison = "equivalent" | "different" | "unverified";

/**
 * PHP reference-name comparator. Folds class, function, and namespace spelling
 * ASCII-case-insensitively while keeping variables and constants exact. Stored names,
 * ranges, and edit text always keep their source spelling; only comparisons fold.
 *
 * `caseSensitiveForm` marks a comparison the grammar already proves case-sensitive
 * (a `variable_name` or `constant` node). `symbolKind` is the referenced symbol's
 * `SymbolKind`; a kind outside both sets cannot be classified, so a case variant
 * reports `"unverified"` instead of guessing.
 */
export function comparePhpReferenceNames(
  reference: string,
  symbol: string,
  options?: { caseSensitiveForm?: boolean; symbolKind?: string },
): PhpNameComparison {
  if (reference === symbol) return "equivalent";
  if (options?.caseSensitiveForm) return "different";
  if (foldPhpIdentifierCase(reference) !== foldPhpIdentifierCase(symbol)) return "different";
  if (options?.symbolKind && PHP_CASE_SENSITIVE_SYMBOL_KINDS[options.symbolKind]) return "different";
  if (options?.symbolKind && PHP_CASE_INSENSITIVE_SYMBOL_KINDS[options.symbolKind]) return "equivalent";
  return "unverified";
}

export function phpLastIdentifierSegment(name: string): string {
  const trimmed = name.trim().replace(/^\\+/, "");
  const suffix = trimmed.startsWith("namespace\\") ? trimmed.slice("namespace\\".length) : trimmed;
  const parts = suffix.split("\\");
  return parts[parts.length - 1] ?? suffix;
}

export type PhpCanonicalNameOptions = {
  imports?: readonly ImportBinding[];
  role?: "class" | "function" | "const";
};

function phpUseAliasTarget(
  firstSegment: string,
  imports: readonly ImportBinding[] | undefined,
  role: "class" | "function" | undefined,
): string | null {
  if (!imports) return null;
  const folded = foldPhpIdentifierCase(firstSegment);
  for (const imp of imports) {
    if (imp.kind !== "named" || imp.mechanism !== "php") continue;
    if (role === "function") {
      if (imp.phpImportType !== "function") continue;
    } else if (imp.phpImportType && imp.phpImportType !== "class") {
      continue;
    }
    if (foldPhpIdentifierCase(imp.local) !== folded) continue;
    return imp.from.replace(/^\\+/, "");
  }
  return null;
}

/** Finds one PHP import alias in its language-defined symbol namespace. */
export function findPhpImportAlias(
  imports: readonly ImportBinding[],
  localName: string,
  importType: "class" | "function" | "const",
): Extract<ImportBinding, { kind: "named" }> | null {
  const normalize = importType === "const" ? (name: string) => name : foldPhpIdentifierCase;
  const comparableName = normalize(localName);
  let match: Extract<ImportBinding, { kind: "named" }> | null = null;
  for (const binding of imports) {
    if (binding.kind !== "named" || binding.mechanism !== "php") continue;
    if ((binding.phpImportType ?? "class") !== importType || normalize(binding.local) !== comparableName) continue;
    if (match) return null;
    match = binding;
  }
  return match;
}

/**
 * The absolute spelling a PHP reference resolves to, using the reference's own file
 * namespace: `\Foo\Bar` is already absolute, `namespace\Foo` prefixes the current
 * namespace, and a bare or partially qualified name is relative to the current namespace.
 * The first segment of a relative name is resolved against `use` aliases ASCII-case-insensitively
 * before the current namespace is prefixed. Unqualified function and constant names keep an ordered list:
 * `CurrentNamespace\name`, then the global `name`. Class names do not fall back. An unqualified constant
 * name is never a namespace alias: its own `use const` binding is the caller's to read first. Consumers
 * must take the first existing candidate; the list is not an unordered set of equivalents.
 */
export function canonicalPhpReferenceNames(
  rawName: string,
  source: string,
  tree: SyntaxTreeLike,
  node: SyntaxNodeLike | null,
  options?: PhpCanonicalNameOptions,
): string[] {
  const trimmed = rawName.trim();
  if (!trimmed) return [];
  if (/^\\+/.test(trimmed)) {
    const absolute = trimmed.replace(/^\\+/, "");
    return absolute ? [absolute] : [];
  }
  const separator = trimmed.indexOf("\\");
  if (separator >= 0) return [qualifyPhpRelativeName(trimmed, separator, source, tree, node, options?.imports)];
  const role = options?.role;
  const aliasTarget = role === "const" ? null : phpUseAliasTarget(trimmed, options?.imports, role);
  if (aliasTarget) return [aliasTarget];
  const currentNamespace = readPhpNamespaceFromNode(tree, node, source);
  const relative = currentNamespace ? `${currentNamespace}\\${trimmed}` : trimmed;
  if ((role === "function" || role === "const") && currentNamespace) {
    return [relative, trimmed];
  }
  return [relative];
}

/**
 * PHP unqualified function lookup is `CurrentNamespace\\name`, then global `name`.
 * Walk `candidates` in that order and return the first name that already exists.
 */
export function selectFirstExistingPhpCanonicalName(
  candidates: readonly string[],
  existingNames: readonly string[],
  symbolKind: string,
): string | null {
  for (const candidate of candidates) {
    for (const existingName of existingNames) {
      if (comparePhpReferenceNames(candidate, existingName, { symbolKind }) === "equivalent") {
        return candidate;
      }
    }
  }
  return null;
}

/**
 * True when a reference node spells a namespace-qualified path (`App\Name`, `\App\Name`, or
 * `namespace\Name`). A bare `name` is not a qualified path, so PHP could resolve it as a
 * same-named constant rather than the class or function.
 */
export function isPhpQualifiedReferenceNode(node: SyntaxNodeLike | null): boolean {
  return node?.type === "qualified_name" || node?.type === "relative_name";
}

/**
 * True when a node sits inside a PHP `use`/`use function`/`use const` declaration. Import
 * declaration tokens are reported by the import-binding path, so the qualified-name scan must
 * not report the declaration's whole `App\Name` specifier as an additional reference site.
 */
export function isInsidePhpUseDeclaration(node: SyntaxNodeLike | null): boolean {
  let current = node?.parent ?? null;
  while (current) {
    if (current.type === "namespace_use_declaration") return true;
    current = current.parent;
  }
  return false;
}

/** Parents whose `name` children are namespace path segments or labels, never constant reads. */
const PHP_NON_READ_NAME_PARENTS: Record<string, true> = {
  variable_name: true,
  namespace_name: true,
  namespace_use_clause: true,
  namespace_use_group_clause: true,
  namespace_aliasing_clause: true,
  class_constant_access_expression: true,
  goto_statement: true,
  named_label_statement: true,
};

/**
 * Whether a `name` node reads a constant: an operand of an expression, bare or qualified by its last segment.
 * A declaration, a member or label name, and a namespace path segment never name a constant.
 */
export function isPhpConstantRead(node: SyntaxNodeLike): boolean {
  if (isPhpQualifiedReferenceNode(node)) {
    const last = node.namedChildren.at(-1);
    return !!last && isPhpConstantRead(last);
  }
  const parent = node.parent;
  if (node.type !== "name" || !parent || PHP_NON_READ_NAME_PARENTS[parent.type]) return false;
  if (isPhpQualifiedReferenceNode(parent)) {
    const context = parent.parent;
    return (
      !PHP_NON_READ_NAME_PARENTS[context?.type ?? ""] && parent.namedChildren.at(-1)?.startIndex === node.startIndex
    );
  }
  // A `name` field is the name a declaration, member access, or named argument introduces.
  if (parent.childForFieldName("name")?.startIndex === node.startIndex) return false;
  if (parent.type === "const_element") return parent.namedChildren[0]?.startIndex !== node.startIndex;
  return true;
}

export function getPhpQualifiedReference(node: SyntaxNodeLike | null, source: string): string | null {
  if (!node) return null;
  if (node.type === "qualified_name" || node.type === "relative_name") {
    return sliceText(node, source);
  }
  const parent = node.parent;
  if (parent && (parent.type === "qualified_name" || parent.type === "relative_name")) {
    return sliceText(parent, source);
  }
  return null;
}

/** Whether a qualified path's immediate grammar context is a namespace `use` clause, not a reference. */
export function isPhpUsePath(node: SyntaxNodeLike): boolean {
  const path = isPhpQualifiedReferenceNode(node) ? node : node.parent;
  const context = path?.parent?.type;
  return context === "namespace_use_clause" || context === "namespace_use_group_clause";
}

/** Expands an ordinary `use` binding in the reference's namespace, never one for a function or constant. */
function expandPhpNamespaceAlias(
  spelling: string,
  separator: number,
  imports: readonly ImportBinding[],
  scope?: { start: number; end: number },
): string | null {
  const prefix = foldPhpIdentifierCase(spelling.slice(0, separator));
  for (const imp of imports) {
    if (imp.kind !== "named" || imp.mechanism !== "php") continue;
    if (imp.phpImportType && imp.phpImportType !== "class") continue;
    if (foldPhpIdentifierCase(imp.local) !== prefix) continue;
    if (scope) {
      const offset = imp.localRange?.start.index ?? imp.importedRange?.start.index;
      if (offset === undefined || offset < scope.start || offset >= scope.end) continue;
    }
    return `${imp.from.replace(/^\\+/, "")}${spelling.slice(separator)}`;
  }
  return null;
}

/** Expands a relative PHP path; only an ordinary class/namespace import can replace its first segment. */
function qualifyPhpRelativeName(
  spelling: string,
  separator: number,
  source: string,
  tree: SyntaxTreeLike,
  node: SyntaxNodeLike | null,
  imports: readonly ImportBinding[] | undefined,
): string {
  const first = spelling.slice(0, separator);
  if (foldPhpIdentifierCase(first) === "namespace") {
    const namespace = readPhpNamespaceFromNode(tree, node, source);
    return namespace ? `${namespace}${spelling.slice(separator)}` : spelling.slice(separator + 1);
  }
  let scope: { start: number; end: number } | undefined;
  if (node && imports?.length) {
    const namespaces = phpNamespaceDeclarations(tree.rootNode);
    if (namespaces.length > 1) {
      const at = phpNamespaceDeclarationIndex(namespaces, node.startIndex);
      scope = {
        start: namespaces[at]?.startIndex ?? 0,
        end: namespaces[at + 1]?.startIndex ?? tree.rootNode.endIndex,
      };
    }
  }
  const aliased = imports?.length ? expandPhpNamespaceAlias(spelling, separator, imports, scope) : null;
  if (aliased) return aliased;
  const namespace = readPhpNamespaceFromNode(tree, node, source);
  return namespace ? `${namespace}\\${spelling}` : spelling;
}

/** The single absolute name a qualified PHP spelling denotes, without its leading backslash. */
export function normalizePhpQualifiedReference(
  rawName: string,
  source: string,
  tree: SyntaxTreeLike,
  node: SyntaxNodeLike | null,
  imports?: readonly ImportBinding[],
): string | null {
  const trimmed = rawName.trim();
  const separator = trimmed.indexOf("\\");
  if (separator < 0) return trimmed || null;
  if (!separator) return trimmed.replace(/^\\+/, "") || null;
  return qualifyPhpRelativeName(trimmed, separator, source, tree, node, imports);
}

const PHP_CLASS_REFERENCE_CONTEXTS = new Set(["named_type", "base_clause", "class_interface_clause"]);
const PHP_CALL_EXPRESSION_TYPES = new Set(["function_call_expression", "call_expression"]);
const PHP_SCOPED_CLASS_EXPRESSION_TYPES = new Set([
  "scoped_call_expression",
  "scoped_property_access_expression",
  "class_constant_access_expression",
]);

function phpArgumentsNode(node: SyntaxNodeLike): SyntaxNodeLike | null {
  return (
    node.childForFieldName("arguments") ??
    node.childForFieldName("argument_list") ??
    node.namedChildren.find((child) => child.type === "arguments") ??
    null
  );
}

function phpScopedClassOperand(node: SyntaxNodeLike): SyntaxNodeLike | null {
  return (
    node.childForFieldName("scope") ??
    node.childForFieldName("object") ??
    node.childForFieldName("class") ??
    node.namedChildren[0] ??
    null
  );
}

function isPhpInstanceofTypeOperand(expression: SyntaxNodeLike, node: SyntaxNodeLike): boolean {
  const operator = expression.childForFieldName("operator");
  if (operator?.text !== "instanceof" && operator?.type !== "instanceof") return false;
  const right = expression.childForFieldName("right");
  return !!right && containsNode(right, node);
}

export function inferPhpQualifiedReferenceImportType(node: SyntaxNodeLike): "class" | "function" | undefined {
  let current: SyntaxNodeLike | null = node;
  while (current) {
    const type = current.type;
    let role: "class" | "function" | undefined;
    if (PHP_CLASS_REFERENCE_CONTEXTS.has(type) || type === "object_creation_expression" || type === "use_declaration") {
      role = "class";
    } else if (PHP_CALL_EXPRESSION_TYPES.has(type)) {
      role = "function";
    } else if (type === "attribute") {
      const attributeName = current.childForFieldName("name") ?? current.namedChildren[0];
      if (attributeName && containsNode(attributeName, node)) role = "class";
    } else if (PHP_SCOPED_CLASS_EXPRESSION_TYPES.has(type)) {
      const object = phpScopedClassOperand(current);
      if (object && containsNode(object, node)) role = "class";
    } else if (type === "catch_clause") {
      const body =
        current.childForFieldName("body") ??
        current.namedChildren.find((child) => child.type === "compound_statement") ??
        null;
      if (body && containsNode(body, node)) {
        current = current.parent;
        continue;
      }
      const variable = current.childForFieldName("name");
      if (variable && containsNode(variable, node)) {
        current = current.parent;
        continue;
      }
      const typeNode = current.childForFieldName("type");
      if (typeNode) {
        if (containsNode(typeNode, node)) role = "class";
      } else if (node.type !== "variable_name") {
        role = "class";
      }
    } else if (type === "binary_expression" && isPhpInstanceofTypeOperand(current, node)) {
      role = "class";
    }
    if (role) {
      // Only a node that would supply a role can mistake one of its arguments
      // for the callee, receiver, or type.
      const args = current === node ? null : phpArgumentsNode(current);
      if (!args || !containsNode(args, node)) return role;
    }
    current = current.parent;
  }
  return undefined;
}
