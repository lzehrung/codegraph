import type { SyntaxNodeLike } from "../../languages/types.js";
import { fieldIncludesNode, isCommentNode } from "../../util/ast.js";
import { hasNonAsciiCodePoint } from "../../util/identifiers.js";

const RUST_PATTERN_ITEMS: Readonly<Record<string, true>> = { const_item: true, static_item: true };
const RUST_PATTERN_LISTS: Readonly<Record<string, true>> = { block: true, declaration_list: true, source_file: true };
const RUST_PRELUDE_PATTERNS: Readonly<Record<string, true>> = { None: true, Some: true, Ok: true, Err: true };
const RUST_UPPERCASE_START = /^\p{Lu}/u;
const NESTED_PATTERNS: Readonly<Record<string, true>> = {
  reference_pattern: true,
  tuple_pattern: true,
  tuple_struct_pattern: true,
  struct_pattern: true,
  slice_pattern: true,
  closure_parameters: true,
};
const PATTERN_WRAPPERS: Readonly<Record<string, true>> = {
  ...NESTED_PATTERNS,
  captured_pattern: true,
  field_pattern: true,
  match_pattern: true,
  mut_pattern: true,
  or_pattern: true,
  parameter: true,
  ref_pattern: true,
};

type PatternRole = "binding" | "item" | "unproven";
type PatternName = (node: SyntaxNodeLike, role: PatternRole, alternatives?: readonly SyntaxNodeLike[]) => void;
type PatternBinding = { name: SyntaxNodeLike; alternatives?: readonly SyntaxNodeLike[]; incomplete?: true };
type PatternFacts = {
  owner: SyntaxNodeLike;
  bindings?: PatternBinding[];
  unproven?: Map<string, SyntaxNodeLike>;
};
type PatternItemScope = {
  items?: Map<string, "item" | "unproven">;
  imports?: Set<string>;
  hasGlob?: true;
  letElse?: SyntaxNodeLike[];
};

const patternFacts = new WeakMap<SyntaxNodeLike, PatternFacts>();
const itemScopes = new WeakMap<SyntaxNodeLike, PatternItemScope>();
const EMPTY_ITEM_SCOPE: PatternItemScope = {};
const irrefutablePatternName = (): PatternRole => "binding";

export function normalizeRustIdentifier(name: string): string {
  return hasNonAsciiCodePoint(name) ? name.normalize("NFC") : name;
}

export function rustPatternName(name: string): string {
  return normalizeRustIdentifier(name.startsWith("r#") ? name.slice(2) : name);
}

/** The patterns a statement introduces, in declaration order. */
export function rustStatementPatterns(node: SyntaxNodeLike, type = node.type): readonly SyntaxNodeLike[] | undefined {
  let pattern: SyntaxNodeLike | null = null;
  if (type === "match_arm" || type === "for_expression") pattern = node.childForFieldName("pattern");
  else if (type === "let_declaration" && node.childForFieldName("alternative")) {
    pattern = node.childForFieldName("pattern");
  } else if (type === "if_expression" || type === "while_expression") {
    const condition = node.childForFieldName("condition");
    if (condition?.type === "let_chain") {
      const patterns: SyntaxNodeLike[] = [];
      for (const operand of condition.namedChildren) {
        if (operand.type !== "let_condition") continue;
        const pattern = operand.childForFieldName("pattern");
        if (pattern) patterns.push(pattern);
      }
      return patterns;
    }
    if (condition?.type === "let_condition") pattern = condition.childForFieldName("pattern");
  }
  return pattern ? [pattern] : undefined;
}

export function rustCreatesBlockScope(node: SyntaxNodeLike): boolean {
  const type = node.type;
  switch (type) {
    case "block":
    case "match_arm":
    case "for_expression":
      return true;
    case "declaration_list":
      return node.parent?.type === "mod_item";
    case "if_expression":
    case "while_expression": {
      const condition = node.childForFieldName("condition");
      return condition?.type === "let_condition" || condition?.type === "let_chain";
    }
    default:
      return false;
  }
}

/** `type Name;` in a trait and `type Name = T;` in an impl declare a member, not a name of the module. */
export function rustMemberType(node: SyntaxNodeLike | null | undefined): boolean {
  return node?.type === "associated_type" || (node?.type === "type_item" && node.parent?.parent?.type === "impl_item");
}

/** Named fields belong to a struct, not the surrounding lexical scope or an enum's variant. */
export function rustStructFieldOwner(node: SyntaxNodeLike): SyntaxNodeLike | null {
  const owner = node.parent?.parent?.parent;
  return node.type === "field_identifier" && node.parent?.type === "field_declaration" && owner?.type === "struct_item"
    ? owner
    : null;
}

/** The ordinary identifier captures do not decide whether an identifier in these patterns binds. */
export function rustAcceptsOrdinaryLocal(node: SyntaxNodeLike): boolean {
  // Shorthand names always go through the specialized binder.
  if (node.type === "shorthand_field_identifier") return false;
  if (node.type === "field_identifier") return !!rustStructFieldOwner(node);
  const owner = node.parent;
  if (owner?.type === "parameter") return owner.parent?.type !== "closure_parameters";
  return owner?.type !== "let_declaration" || !owner.childForFieldName("alternative");
}

/** Ordinary lets and function parameters already register non-shorthand names through the general walk. */
function irrefutableShorthandOwner(name: SyntaxNodeLike): SyntaxNodeLike | null {
  for (let node = name, parent = node.parent; parent; node = parent, parent = node.parent) {
    if (parent.type === "let_declaration") {
      return !parent.childForFieldName("alternative") && fieldIncludesNode(parent, "pattern", node) ? parent : null;
    }
    if (parent.type === "parameter") {
      const parameters = parent.parent;
      const owner = parameters?.parent;
      if (parameters?.type !== "parameters" || owner?.type !== "function_item") return null;
      return fieldIncludesNode(parent, "pattern", node) ? owner : null;
    }
    if (!PATTERN_WRAPPERS[parent.type]) break;
  }
  return null;
}

function rustPatternOwner(pattern: SyntaxNodeLike): SyntaxNodeLike | null {
  const type = pattern.type;
  const parent = pattern.parent;
  if (type === "match_pattern" || type === "closure_parameters") return parent;
  if (!parent) return null;
  if (parent.type === "let_declaration") {
    return parent.childForFieldName("alternative") && fieldIncludesNode(parent, "pattern", pattern) ? parent : null;
  }
  if (parent.type === "for_expression") return fieldIncludesNode(parent, "pattern", pattern) ? parent : null;
  if (parent.type !== "let_condition") return null;
  const condition = parent.parent;
  const owner = condition?.type === "let_chain" ? condition.parent : condition;
  if (!owner || (owner.type !== "if_expression" && owner.type !== "while_expression")) return null;
  return fieldIncludesNode(parent, "pattern", pattern) ? owner : null;
}

function rustImportLeaf(node: SyntaxNodeLike | null | undefined): SyntaxNodeLike | null | undefined {
  return node?.type === "scoped_identifier" ? node.childForFieldName("name") : node;
}

/** Imports can name items of unknown kind; only their local spellings and glob scopes matter. */
function collectPatternImports(node: SyntaxNodeLike, scope: PatternItemScope, groupPath?: SyntaxNodeLike): void {
  switch (node.type) {
    case "use_wildcard":
      scope.hasGlob = true;
      return;
    case "use_list":
      for (const child of node.namedChildren) collectPatternImports(child, scope, groupPath);
      return;
    case "scoped_use_list": {
      const list = node.childForFieldName("list");
      const prefix = node.childForFieldName("path");
      if (list) collectPatternImports(list, scope, prefix ?? groupPath);
      return;
    }
  }
  let name = node.type === "use_as_clause" ? node.childForFieldName("alias") : rustImportLeaf(node);
  if (name?.type === "self") name = rustImportLeaf(groupPath ?? node.childForFieldName("path"));
  if (name?.type === "identifier") (scope.imports ??= new Set()).add(rustPatternName(name.text));
}

/** Hoisted items and uses, and point-of-declaration let-else patterns, are direct children of their scope. */
function rustItemScope(scope: SyntaxNodeLike): PatternItemScope {
  const cached = itemScopes.get(scope);
  if (cached) return cached;
  let result: PatternItemScope | undefined;
  let conditional = false;
  for (const child of scope.namedChildren) {
    const type = child.type;
    if (type === "attribute_item") {
      const attribute = child.namedChildren[0]?.namedChildren[0]?.text;
      conditional ||= attribute === "cfg" || attribute === "cfg_attr";
      continue;
    }
    if (isCommentNode(child)) continue;
    if (type === "use_declaration") {
      const argument = child.childForFieldName("argument");
      if (argument) collectPatternImports(argument, (result ??= {}));
    } else if (RUST_PATTERN_ITEMS[type] || (type === "struct_item" && !child.childForFieldName("body"))) {
      const name = child.childForFieldName("name");
      if (name)
        ((result ??= {}).items ??= new Map()).set(rustPatternName(name.text), conditional ? "unproven" : "item");
    } else if (type === "let_declaration" && child.childForFieldName("alternative")) {
      const pattern = child.childForFieldName("pattern");
      if (pattern) ((result ??= {}).letElse ??= []).push(pattern);
    }
    conditional = false;
  }
  const facts = result ?? EMPTY_ITEM_SCOPE;
  itemScopes.set(scope, facts);
  return facts;
}

export function rustLetElsePatterns(scope: SyntaxNodeLike): readonly SyntaxNodeLike[] | undefined {
  return rustItemScope(scope).letElse;
}

function rustPatternRole(node: SyntaxNodeLike, refutable = true): PatternRole {
  const name = rustPatternName(node.text);
  let mayBeItem = false;
  for (let current = node.parent; current; current = current.parent) {
    const type = current.type;
    if (type === "mod_item") break;
    if (!RUST_PATTERN_LISTS[type]) continue;
    // Associated constants require a path, even inside their impl or trait.
    if (type === "declaration_list" && current.parent?.type !== "mod_item") continue;
    const scope = rustItemScope(current);
    const item = scope.items?.get(name);
    if (item) return !refutable && mayBeItem ? "unproven" : item;
    // Uppercase spelling can only withhold a loop binding, never select an imported target.
    mayBeItem ||= (!!scope.hasGlob || !!scope.imports?.has(name)) && (refutable || RUST_UPPERCASE_START.test(name));
  }
  if (mayBeItem) return "unproven";
  if (!refutable) return "binding";
  return Object.hasOwn(RUST_PRELUDE_PATTERNS, name) ? "item" : "binding";
}

const forPatternName = (name: SyntaxNodeLike): PatternRole => rustPatternRole(name, false);

function visitPattern(
  pattern: SyntaxNodeLike,
  roleFor: (node: SyntaxNodeLike) => PatternRole,
  visit: PatternName,
  bindingMode = false,
): void {
  const type = pattern.type;
  if (type === "identifier" || type === "shorthand_field_identifier") {
    visit(pattern, bindingMode || type === "shorthand_field_identifier" ? "binding" : roleFor(pattern));
    return;
  }
  if (type === "field_pattern" || type === "parameter") {
    const child = pattern.childForFieldName("pattern") ?? pattern.childForFieldName("name");
    if (child) visitPattern(child, roleFor, visit);
    return;
  }
  if (type === "or_pattern") {
    visitAlternatives(pattern, roleFor, visit);
    return;
  }
  const modified = type === "mut_pattern" || type === "ref_pattern";
  const captured = type === "captured_pattern";
  if (!modified && !captured && type !== "match_pattern" && !NESTED_PATTERNS[type]) return;
  const excluded = pattern.childForFieldName(type === "match_pattern" ? "condition" : "type");
  let capturesName = captured;
  for (const child of pattern.namedChildren) {
    if (child === excluded || isCommentNode(child)) continue;
    visitPattern(child, roleFor, visit, modified || capturesName);
    capturesName = false;
  }
}

function visitAlternatives(
  pattern: SyntaxNodeLike,
  roleFor: (node: SyntaxNodeLike) => PatternRole,
  visit: PatternName,
): void {
  const names = new Map<string, { nodes: SyntaxNodeLike[]; alternatives: number; last: number; proven: boolean }>();
  let alternative = 0;
  for (const child of pattern.namedChildren) {
    if (isCommentNode(child)) continue;
    alternative += 1;
    visitPattern(child, roleFor, (name, role, nested) => {
      if (role === "item") return;
      const key = rustPatternName(name.text);
      let entry = names.get(key);
      if (!entry) names.set(key, (entry = { nodes: [], alternatives: 0, last: 0, proven: true }));
      entry.nodes.push(name);
      if (nested) for (const site of nested) entry.nodes.push(site);
      if (entry.last !== alternative) {
        entry.alternatives += 1;
        entry.last = alternative;
      }
      entry.proven &&= role === "binding";
    });
  }
  for (const { nodes, alternatives, proven } of names.values()) {
    const anchor = nodes[0]!;
    if (alternatives === alternative && proven) visit(anchor, "binding", nodes.slice(1));
    else for (const node of nodes) visit(node, "unproven");
  }
}

function isModifiedShorthand(name: SyntaxNodeLike): boolean {
  return name.type === "shorthand_field_identifier" && name.startIndex !== name.parent?.startIndex;
}

/** The same pure classification serves local extraction, scope registration and fresh syntax consumers. */
export function rustPatternFacts(pattern: SyntaxNodeLike): PatternFacts | undefined {
  const cached = patternFacts.get(pattern);
  if (cached) return cached;
  let owner = rustPatternOwner(pattern);
  if (!owner && pattern.type === "shorthand_field_identifier") owner = irrefutableShorthandOwner(pattern);
  if (!owner) return undefined;
  const facts: PatternFacts = { owner };
  let roleFor = rustPatternRole;
  if (owner.type === "closure_expression") roleFor = irrefutablePatternName;
  else if (owner.type === "for_expression") roleFor = forPatternName;
  visitPattern(pattern, roleFor, (name, role, alternatives) => {
    if (role === "unproven") (facts.unproven ??= new Map()).set(rustPatternName(name.text), name);
    if (role !== "binding") return;
    const binding: PatternBinding = { name };
    if (alternatives?.length) binding.alternatives = alternatives;
    // Expanding `ref field` requires moving the modifier across the new colon.
    if (isModifiedShorthand(name) || alternatives?.some(isModifiedShorthand)) binding.incomplete = true;
    (facts.bindings ??= []).push(binding);
  });
  patternFacts.set(pattern, facts);
  return facts;
}

/** Look up a name in the proven pattern, even when no index has visited this tree. */
export function rustPatternOwnerOfBinding(name: SyntaxNodeLike): SyntaxNodeLike | undefined {
  let type = name.type;
  if (type !== "identifier" && type !== "shorthand_field_identifier") return undefined;
  if (type === "shorthand_field_identifier") {
    const owner = rustPatternFacts(name)?.owner;
    if (owner) return owner;
  }
  let node = name;
  for (let parent = node.parent; parent; parent = node.parent) {
    const parentType = parent.type;
    if (
      type === "match_pattern" ||
      type === "closure_parameters" ||
      parentType === "let_declaration" ||
      parentType === "let_condition" ||
      parentType === "for_expression"
    ) {
      const facts = rustPatternFacts(node);
      if (facts) {
        const atName = (candidate: SyntaxNodeLike) =>
          candidate.startIndex === name.startIndex && candidate.endIndex === name.endIndex;
        if (facts.bindings?.some((binding) => atName(binding.name) || binding.alternatives?.some(atName))) {
          return facts.owner;
        }
        return undefined;
      }
    }
    if (!PATTERN_WRAPPERS[parentType]) return undefined;
    node = parent;
    type = parentType;
  }
  return undefined;
}
