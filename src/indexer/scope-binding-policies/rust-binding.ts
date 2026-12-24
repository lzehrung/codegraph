import type { SyntaxNodeLike } from "../../languages/types.js";
import { containsNode, isCommentNode } from "../../util/ast.js";
import { rustTokenTreeNameFollowsSeparator } from "../../util/member-access.js";
import { isRustRelativeSpecifier } from "../../util/resolution/rust.js";
import type { Binding, ScopeLookup, ScopeNameReadWalk } from "../scope-types.js";
import {
  rustLetElsePatterns,
  rustPatternFacts,
  rustPatternName,
  rustPatternOwnerOfBinding,
  rustStatementPatterns,
} from "./rust-pattern-syntax.js";

const RUST_STRING_LITERAL_TYPES: Readonly<Record<string, true>> = { string_literal: true, raw_string_literal: true };

function rustConditionalItem(node: SyntaxNodeLike): boolean {
  for (let sibling = node.previousNamedSibling; sibling; sibling = sibling.previousNamedSibling) {
    if (isCommentNode(sibling)) continue;
    if (sibling.type !== "attribute_item") break;
    const name = sibling.namedChildren[0]?.namedChildren[0]?.text;
    if (name === "cfg" || name === "cfg_attr") return true;
  }
  return false;
}

/** No single same-scope callable owns a name with conditional alternatives. */
export function rustConditionalCallableFamily(
  declaration: SyntaxNodeLike,
  normalize: (name: string) => string,
): boolean {
  const item = declaration.parent;
  if (!item?.parent || (item.type !== "macro_definition" && item.type !== "function_item")) return false;
  const conditional = rustConditionalItem(item);
  if (!conditional && item.type === "function_item") return false;
  const name = normalize(declaration.text);
  return item.parent.namedChildren.some((sibling) => {
    if (sibling.type !== item.type || sibling.id === item.id) return false;
    const other = sibling.childForFieldName("name");
    return !!other && normalize(other.text) === name && (conditional || rustConditionalItem(sibling));
  });
}

/** `value.field` and `(value.field)()` read fields; `value.method::<T>()` calls a method. */
export function rustFieldReadSelector(node: SyntaxNodeLike): boolean {
  const access = node.parent;
  if (access?.type !== "field_expression" || access.childForFieldName("field")?.id !== node.id) return false;
  const generic = access.parent;
  const callee =
    generic?.type === "generic_function" && generic.childForFieldName("function")?.id === access.id ? generic : access;
  const call = callee.parent;
  return call?.type !== "call_expression" || call.childForFieldName("function")?.id !== callee.id;
}

/** A named qualifier of a use outside an import; relative keywords have their own lookup. */
export function rustQualifiedNameRoot(node: SyntaxNodeLike): SyntaxNodeLike | undefined {
  const path = node.parent;
  if (
    (path?.type !== "scoped_identifier" && path?.type !== "scoped_type_identifier") ||
    path.childForFieldName("name")?.id !== node.id
  )
    return undefined;
  let root = path.childForFieldName("path");
  while (root?.type === "scoped_identifier") root = root.childForFieldName("path");
  if (root?.type !== "identifier" || root.text === "Self") return undefined;
  for (let ancestor = path.parent; ancestor; ancestor = ancestor.parent) {
    if (ancestor.type === "use_declaration") return undefined;
    if (ancestor.type === "block" || ancestor.type === "source_file" || ancestor.type === "declaration_list") break;
  }
  return root;
}

/** A named path with an unplaced root cannot fall back to the suffix's bare binding. */
export function rustQualifiedAliasBlocker(
  node: SyntaxNodeLike,
  bindingAt: (qualifier: SyntaxNodeLike) => Binding | null,
): "unplaced" | "external" | undefined {
  const qualifier = rustQualifiedNameRoot(node);
  if (!qualifier) return undefined;
  const binding = bindingAt(qualifier);
  // The members of an aliased type are not looked up.
  if (!binding || binding.node?.parent?.type === "type_item") return "unplaced";
  const imp = binding.import;
  if (!imp || typeof imp.resolved === "string") return undefined;
  return isRustRelativeSpecifier(imp.from) ? "unplaced" : "external";
}

/** Declarations whose names are not variables: a constant, a static, a struct field, an enum variant. */
const RUST_NON_VARIABLE_DECLARATIONS: Readonly<Record<string, true>> = {
  const_item: true,
  static_item: true,
  field_declaration: true,
  enum_variant: true,
};
const RUST_LET_READ_FIELDS = ["value", "alternative"] as const;
const RUST_NAME_READ_SCOPES: Readonly<Record<string, true>> = {
  block: true,
  for_expression: true,
  function_item: true,
  if_expression: true,
  let_declaration: true,
  match_arm: true,
  while_expression: true,
};
/** The statements whose pattern binds only after the expressions they read first, and the fields that hold those. */
const RUST_PATTERN_STATEMENT_READS: Readonly<Record<string, readonly string[]>> = {
  let_declaration: RUST_LET_READ_FIELDS,
  let_condition: ["value"],
  for_expression: ["value"],
};
/** A pattern ends at these nodes; a binding found past one belongs to no statement's pattern. */
const RUST_PATTERN_ENDS: Readonly<Record<string, true>> = {
  block: true,
  function_item: true,
  closure_expression: true,
  closure_parameters: true,
  parameters: true,
  match_arm: true,
};
const IDENTIFIER = String.raw`(?:r#)?[\p{L}_][\p{L}\p{N}_]*`;
const FORMAT_ARGUMENT = new RegExp(String.raw`^\s*(${IDENTIFIER})\s*$`, "u");
const FORMAT_PARAMETER = new RegExp(String.raw`(${IDENTIFIER})\$`, "gu");

type PatternNames = string | Set<string> | null;
type PendingLet = { statement: SyntaxNodeLike; names: PatternNames; outer?: PendingLet | null };
type PossiblePattern = { scope: SyntaxNodeLike; owner: SyntaxNodeLike; name: SyntaxNodeLike };
type UnprovenNames = ReadonlyMap<string, SyntaxNodeLike>;

// These facts live only as long as their syntax nodes. Adjacent reads share the nearest let and its pattern names.
const enclosingLets = new WeakMap<SyntaxNodeLike, PendingLet | null>();
const scopedPatternNames = new WeakMap<SyntaxNodeLike, PatternNames>();
const bindingStatements = new WeakMap<SyntaxNodeLike, SyntaxNodeLike | null>();

/** Whether a token tree belongs to a macro invocation; the body of a `macro_rules!` definition does not. */
function inMacroInvocation(tree: SyntaxNodeLike): boolean {
  let current: SyntaxNodeLike | null = tree;
  while (current?.type === "token_tree") current = current.parent;
  return current?.type === "macro_invocation";
}

/**
 * The names a format string may capture: `{name}`, `{name:?}`, and the `width$` of a format spec. The macro is not
 * expanded, so any string in its tokens may be a template and every name it spells counts. `{{` and `}}` are literal
 * braces.
 */
function formatCaptureNames(literal: SyntaxNodeLike): readonly string[] {
  const names = new Set<string>();
  const text = literal.text.replaceAll("{{", "").replaceAll("}}", "");
  for (const placeholder of text.matchAll(/\{([^{}]*)\}/g)) {
    const body = placeholder[1]!;
    const separator = body.indexOf(":");
    const argument = FORMAT_ARGUMENT.exec(separator < 0 ? body : body.slice(0, separator));
    if (argument) names.add(argument[1]!);
    if (separator < 0) continue;
    for (const parameter of body.slice(separator).matchAll(FORMAT_PARAMETER)) names.add(parameter[1]!);
  }
  return [...names];
}

/** A variable binds a name a macro token can name: a `let`, pattern, closure, or function parameter binding. */
function isVariable(binding: Binding): boolean {
  if (binding.kind !== "local" && binding.kind !== "param") return false;
  const declaration = binding.node?.parent;
  return !declaration || !RUST_NON_VARIABLE_DECLARATIONS[declaration.type];
}

function readsBeforeBinding(statement: SyntaxNodeLike, use: SyntaxNodeLike, fields: readonly string[]): boolean {
  const start = use.startIndex;
  if (start >= statement.endIndex) return false;
  for (const field of fields) {
    const read = statement.childForFieldName(field);
    if (read && start >= read.startIndex && use.endIndex <= read.endIndex) return true;
  }
  return false;
}

function bindingStatement(declaration: SyntaxNodeLike): SyntaxNodeLike | null {
  const cached = bindingStatements.get(declaration);
  if (cached !== undefined) return cached;
  let statement = declaration.parent;
  while (statement) {
    const type = statement.type;
    if (RUST_PATTERN_ENDS[type]) {
      statement = null;
      break;
    }
    if (RUST_PATTERN_STATEMENT_READS[type]) break;
    statement = statement.parent;
  }
  bindingStatements.set(declaration, statement);
  return statement;
}

/** The token itself can name the binding; expression reads are subject to the arm or body boundary. */
function patternReachesUse(
  owner: SyntaxNodeLike,
  scope: SyntaxNodeLike,
  use: SyntaxNodeLike,
  name: SyntaxNodeLike,
): boolean {
  switch (owner.type) {
    case "let_declaration": {
      const pattern = owner.childForFieldName("pattern");
      return (
        (!!pattern && containsNode(pattern, use)) || (use.startIndex >= owner.endIndex && containsNode(scope, use))
      );
    }
    case "closure_expression":
    case "match_arm":
      return containsNode(owner, use);
    default: {
      if (containsNode(name, use)) return true;
      const statement = bindingStatement(name);
      const pattern = statement?.childForFieldName("pattern");
      if (pattern && containsNode(pattern, use)) return true;
      if (
        statement?.parent?.type === "let_chain" &&
        use.startIndex >= statement.endIndex &&
        containsNode(statement.parent, use)
      ) {
        return true;
      }
      const body = owner.childForFieldName(owner.type === "if_expression" ? "consequence" : "body");
      return !!body && containsNode(body, use);
    }
  }
}

function nonPatternValueUse(use: SyntaxNodeLike): boolean {
  switch (use.parent?.type) {
    case "macro_invocation":
    case "scoped_identifier":
    case "scoped_type_identifier":
    case "use_declaration":
    case "scoped_use_list":
    case "use_as_clause":
    case "use_list":
      return true;
    default:
      return use.type === "type_identifier";
  }
}

function findDoubtfulPatternRead(use: SyntaxNodeLike, normalizedName?: string): PossiblePattern | null {
  if (!isInitializerReadType(use.type) || nonPatternValueUse(use)) return null;
  if (rustMacroFieldSelector(use) || isMacroNameLabel(use)) return null;
  normalizedName ??= rustPatternName(use.text);
  for (let scope = use.parent; scope && scope.type !== "function_item"; scope = scope.parent) {
    const type = scope.type;
    if (type === "block") {
      const preceding = rustLetElsePatterns(scope);
      if (!preceding) continue;
      for (let index = preceding.length - 1; index >= 0; index -= 1) {
        const facts = rustPatternFacts(preceding[index]!)!;
        if (facts.owner.endIndex > use.startIndex) continue;
        const name = facts.unproven?.get(normalizedName);
        if (name) return { scope, owner: facts.owner, name };
      }
      continue;
    }
    const patterns = rustStatementPatterns(scope, type);
    if (!patterns) continue;
    for (let index = patterns.length - 1; index >= 0; index -= 1) {
      const facts = rustPatternFacts(patterns[index]!);
      const name = facts?.unproven?.get(normalizedName);
      if (!name) continue;
      const owner = facts!.owner;
      const containingScope = type === "let_declaration" ? (owner.parent ?? owner) : owner;
      if (patternReachesUse(owner, containingScope, use, name)) return { scope: containingScope, owner, name };
    }
  }
  return null;
}

function doubtfulPatternHidesBinding(
  possibility: PossiblePattern | null,
  declaration: SyntaxNodeLike | undefined,
): boolean {
  if (!possibility) return false;
  if (!declaration) return true;
  const { name, owner, scope } = possibility;
  const start = owner.type === "let_declaration" ? owner.endIndex : name.endIndex;
  return declaration.startIndex < start || !containsNode(scope, declaration);
}

/** Single-node queries use syntax alone, even on trees no scope walk has visited. */
export function rustDoubtfulPatternRead(use: SyntaxNodeLike, declaration?: SyntaxNodeLike): boolean {
  return doubtfulPatternHidesBinding(findDoubtfulPatternRead(use), declaration);
}

/** Inputs and a failure block are evaluated before the pattern binds. */
function isInForce(declaration: SyntaxNodeLike, use: SyntaxNodeLike): boolean {
  const statement = bindingStatement(declaration);
  return !statement || !readsBeforeBinding(statement, use, RUST_PATTERN_STATEMENT_READS[statement.type]!);
}

/** A macro's dot selector is not a bare name read, even when its receiver cannot be resolved. */
export function rustMacroFieldSelector(use: SyntaxNodeLike): boolean {
  return use.type === "identifier" && rustTokenTreeNameFollowsSeparator(use, ".");
}

/** Raw `.name(...)` tokens can be a method call, but do not prove its receiver. */
export function rustMacroMethodCallSelector(use: SyntaxNodeLike): boolean {
  const tree = use.parent;
  if (!tree || !rustMacroFieldSelector(use)) return false;
  const end = use.endIndex;
  for (let index = 0; ; index += 1) {
    const token = tree.child(index);
    if (!token) return false;
    if (token.startIndex < end || isCommentNode(token)) continue;
    return token.type === "token_tree" && token.child(0)?.type === "(";
  }
}

/** A `name =` token is not a parsed read; retain the macro policy's conservative label handling. */
function isMacroNameLabel(use: SyntaxNodeLike): boolean {
  if (use.type !== "identifier") return false;
  const tree = use.parent;
  if (tree?.type !== "token_tree") return false;
  const end = use.endIndex;
  for (let index = 0; ; index += 1) {
    const token = tree.child(index);
    if (!token) return false;
    if (token.startIndex < end || isCommentNode(token)) continue;
    return token.type === "=";
  }
}

/** A constant path, range endpoint, field label, or constructor name does not bind a local. */
function collectPatternNames(pattern: SyntaxNodeLike, names: PatternNames): PatternNames {
  switch (pattern.type) {
    case "identifier":
    case "shorthand_field_identifier": {
      const name = rustPatternName(pattern.text);
      if (names === null || names === name) return name;
      if (typeof names === "string") return new Set([names, name]);
      names.add(name);
      return names;
    }
    case "parameter":
    case "field_pattern": {
      const nested = pattern.childForFieldName("pattern") ?? pattern.childForFieldName("name");
      return nested ? collectPatternNames(nested, names) : names;
    }
    case "match_pattern": {
      const nested = pattern.child(0);
      return nested ? collectPatternNames(nested, names) : names;
    }
    case "range_pattern":
    case "scoped_identifier":
    case "scoped_type_identifier":
    case "macro_invocation":
      return names;
  }
  const constructor = pattern.childForFieldName("type");
  for (const child of pattern.namedChildren) {
    if (constructor && containsNode(constructor, child)) continue;
    names = collectPatternNames(child, names);
  }
  return names;
}

/** A one-name pattern needs no set. */
function hasPatternName(names: PatternNames, name: string): boolean {
  return typeof names === "string" ? names === name : !!names?.has(name);
}

function pendingLet(statement: SyntaxNodeLike): PendingLet {
  const cached = enclosingLets.get(statement);
  if (cached) return cached;
  const pattern = statement.childForFieldName("pattern");
  const pending = { statement, names: pattern && collectPatternNames(pattern, null) };
  enclosingLets.set(statement, pending);
  return pending;
}

/** Nearest `let`, without crossing a nested function. Its read ranges are checked separately. */
function enclosingLet(node: SyntaxNodeLike): PendingLet | null {
  const cached = enclosingLets.get(node);
  if (cached !== undefined) return cached;
  let pending: PendingLet | null = null;
  for (let current: SyntaxNodeLike | null = node; current; current = current.parent) {
    const type = current.type;
    if (type === "function_item") break;
    if (current !== node) {
      const known = enclosingLets.get(current);
      if (known !== undefined) {
        pending = known;
        break;
      }
    }
    if (type !== "let_declaration") continue;
    pending = pendingLet(current);
    break;
  }
  enclosingLets.set(node, pending);
  return pending;
}

function hasPendingLet(use: SyntaxNodeLike, name: string, pending: PendingLet): boolean {
  let current: PendingLet | null = pending;
  while (current) {
    if (hasPatternName(current.names, name) && readsBeforeBinding(current.statement, use, RUST_LET_READ_FIELDS)) {
      return true;
    }
    if (current.outer === undefined) {
      const outer: SyntaxNodeLike | null = current.statement.parent;
      current.outer = outer && enclosingLet(outer);
    }
    current = current.outer;
  }
  return false;
}

function scopedPattern(scope: SyntaxNodeLike, use: SyntaxNodeLike): SyntaxNodeLike | null {
  switch (scope.type) {
    case "match_arm":
      return scope.childForFieldName("pattern");
    case "closure_expression":
      return scope.childForFieldName("parameters");
    case "for_expression": {
      const pattern = scope.childForFieldName("pattern");
      if (pattern && containsNode(pattern, use)) return pattern;
      const body = scope.childForFieldName("body");
      return body && containsNode(body, use) ? pattern : null;
    }
    case "if_expression":
    case "while_expression": {
      const condition = scope.childForFieldName("condition");
      if (condition?.type !== "let_condition") return null;
      const pattern = condition.childForFieldName("pattern");
      if (pattern && containsNode(pattern, use)) return pattern;
      const body = scope.childForFieldName(scope.type === "if_expression" ? "consequence" : "body");
      return body && containsNode(body, use) ? pattern : null;
    }
    default:
      return null;
  }
}

function isInitializerReadType(type: string): boolean {
  return type === "identifier" || type === "shorthand_field_identifier";
}

function unprovenScopeForRead(
  use: SyntaxNodeLike,
  knownLet?: PendingLet,
  provenOwner?: SyntaxNodeLike,
): SyntaxNodeLike | undefined {
  const parent = use.parent;
  if (!parent || parent.type === "scoped_identifier") return undefined;
  const pending = knownLet ?? enclosingLet(parent);
  if (!pending) return undefined;
  const name = rustPatternName(use.text);
  if (!hasPendingLet(use, name, pending)) return undefined;
  for (let scope: SyntaxNodeLike | null = parent; scope && scope.type !== "function_item"; scope = scope.parent) {
    if (scope === provenOwner) return undefined;
    const pattern = scopedPattern(scope, use);
    if (!pattern) continue;
    let names = scopedPatternNames.get(pattern);
    if (names === undefined) {
      names = collectPatternNames(pattern, null);
      scopedPatternNames.set(pattern, names);
    }
    if (!hasPatternName(names, name)) continue;
    if (rustMacroFieldSelector(use) || isMacroNameLabel(use)) return undefined;
    return scope;
  }
  return undefined;
}

/** A same-named pattern on either side of the pending `let` can make a read unproven. */
export function rustUnprovenInitializerScope(
  use: SyntaxNodeLike,
  provenOwner?: SyntaxNodeLike,
): SyntaxNodeLike | undefined {
  if (!isInitializerReadType(use.type)) return undefined;
  return unprovenScopeForRead(use, undefined, provenOwner);
}

export function rustPatternBindingVisibleAt(declaration: SyntaxNodeLike, use: SyntaxNodeLike): boolean {
  const owner = rustPatternOwnerOfBinding(declaration);
  if (owner && nonPatternValueUse(use)) return false;
  if (owner && owner.type !== "let_declaration" && !patternReachesUse(owner, owner, use, declaration)) return false;
  if (!isInForce(declaration, use)) return isMacroNameLabel(use);
  const shadow = rustUnprovenInitializerScope(use, owner);
  return !shadow || containsNode(shadow, declaration);
}

/** `r#name` and `name` are one Rust identifier: the spellings a binding of it can carry. */
function spellingsOf(name: string): readonly string[] {
  const bare = name.startsWith("r#") ? name.slice(2) : name;
  return [bare, `r#${bare}`];
}

/** The binding declared last among the spellings that `find` resolves: the innermost one. */
function innermost(name: string, find: (spelling: string) => Binding | undefined): Binding | undefined {
  let result: Binding | undefined;
  for (const spelling of spellingsOf(name)) {
    const binding = find(spelling);
    if (binding && (!result || (binding.def?.start.index ?? -1) > (result.def?.start.index ?? -1))) result = binding;
  }
  return result;
}

function unprovenPatternBindings(node: SyntaxNodeLike, lookup: ScopeLookup): readonly Binding[] | undefined {
  const name = node.text;
  if (lookup(name, node)) return undefined;

  let candidates: Binding[] | undefined;
  const unseen = (binding: Binding): boolean => binding.occurrencesComplete !== false && !candidates?.includes(binding);
  for (const spelling of spellingsOf(name)) {
    for (let binding = lookup(spelling, undefined, unseen); binding; binding = lookup(spelling, undefined, unseen)) {
      (candidates ??= []).push(binding);
    }
  }
  return candidates;
}

/**
 * An opaque macro token can leave the binding of a name unproven. A macro's `name =` can name
 * either the binding already attached to the label or the variable in force there. A format capture can name
 * that variable even without a lexical occurrence. Each possible declaration keeps partial references.
 */
function unprovenMacroBindings(node: SyntaxNodeLike, lookup: ScopeLookup): readonly Binding[] | undefined {
  if (!inMacroInvocation(node)) return undefined;
  let named: Binding[] | undefined;
  const add = (binding: Binding | undefined): void => {
    if (binding && isVariable(binding)) (named ??= []).push(binding);
  };
  const addNamed = (name: string, use: SyntaxNodeLike, label: boolean): void => {
    if (label) {
      add(
        innermost(name, (spelling) =>
          lookup(spelling, use, (binding) => !binding.node || isInForce(binding.node, use)),
        ),
      );
    }
    add(innermost(name, (spelling) => lookup(spelling, use)));
  };
  let label: SyntaxNodeLike | undefined;
  for (let index = 0; ; index += 1) {
    const child = node.child(index);
    if (!child) break;
    if (isCommentNode(child)) continue;
    if (label && child.type === "=" && !rustMacroFieldSelector(label)) addNamed(label.text, label, true);
    label = child.type === "identifier" ? child : undefined;
    if (!RUST_STRING_LITERAL_TYPES[child.type]) continue;
    for (const name of formatCaptureNames(child)) addNamed(name, child, false);
  }
  return named;
}

/** Carry pending initializers and the names of open unproven patterns through the existing syntax walk. */
export function createRustNameReadWalk(lookup: ScopeLookup): ScopeNameReadWalk {
  let pending: PendingLet | null = null;
  const pendingStack: (PendingLet | null)[] = [];
  let activeNames: Map<string, number> | undefined;
  const enclosingFunctionNames: (Map<string, number> | undefined)[] = [];
  const openPatternNames: (UnprovenNames | undefined)[] = [];
  const precedingLetElseNames: UnprovenNames[] = [];
  const blockStarts: number[] = [];
  let lastUse: SyntaxNodeLike | undefined;
  let lastPattern: PossiblePattern | null = null;

  function addPatterns(patterns: readonly SyntaxNodeLike[] | undefined): void {
    let names: UnprovenNames | undefined;
    let merged: Map<string, SyntaxNodeLike> | undefined;
    if (patterns) {
      for (const pattern of patterns) {
        const next = rustPatternFacts(pattern)?.unproven;
        if (!next) continue;
        if (!names) names = next;
        else {
          merged ??= new Map(names);
          for (const [key, node] of next) merged.set(key, node);
        }
      }
    }
    names = merged ?? names;
    openPatternNames.push(names);
    if (!names) return;
    lastUse = undefined;
    const counts = (activeNames ??= new Map());
    for (const name of names.keys()) counts.set(name, (counts.get(name) ?? 0) + 1);
  }

  function removeNames(names: UnprovenNames): void {
    lastUse = undefined;
    const counts = activeNames!;
    for (const name of names.keys()) {
      const count = counts.get(name)!;
      if (count === 1) counts.delete(name);
      else counts.set(name, count - 1);
    }
  }

  function activePatternAt(use: SyntaxNodeLike): PossiblePattern | null {
    if (!activeNames?.size) return null;
    if (lastUse !== use) {
      lastUse = use;
      lastPattern = null;
      if (isInitializerReadType(use.type)) {
        const spelling = rustPatternName(use.text);
        if (activeNames.has(spelling)) lastPattern = findDoubtfulPatternRead(use, spelling);
      }
    }
    return lastPattern;
  }

  return {
    scopeTypes: RUST_NAME_READ_SCOPES,
    enter(node, type) {
      if (type === "block") {
        blockStarts.push(precedingLetElseNames.length);
        return;
      }
      if (type === "function_item" || type === "let_declaration") {
        pendingStack.push(pending);
        if (type === "function_item") {
          pending = null;
          enclosingFunctionNames.push(activeNames);
          activeNames = undefined;
          lastUse = undefined;
          return;
        }
        const next = pendingLet(node);
        next.outer = pending;
        pending = next;
      }
      addPatterns(rustStatementPatterns(node, type));
    },
    leave(node, type) {
      if (type === "block") {
        const start = blockStarts.pop()!;
        while (precedingLetElseNames.length > start) removeNames(precedingLetElseNames.pop()!);
        return;
      }
      if (type === "function_item" || type === "let_declaration") pending = pendingStack.pop()!;
      if (type === "function_item") {
        activeNames = enclosingFunctionNames.pop();
        lastUse = undefined;
        return;
      }
      const names = openPatternNames.pop();
      if (!names) return;
      // A let-else can shadow later reads in its containing block, never a sibling block.
      if (type === "let_declaration" && node.parent?.type === "block") precedingLetElseNames.push(names);
      else removeNames(names);
    },
    patternMayShadow(use, declaration) {
      return doubtfulPatternHidesBinding(activePatternAt(use), declaration);
    },
    unproven(node, type, alreadyBound) {
      if (type === "token_tree") return unprovenMacroBindings(node, lookup);
      if (alreadyBound || (!pending && !activeNames?.size) || !isInitializerReadType(type)) return undefined;
      if (!activePatternAt(node) && (!pending || !unprovenScopeForRead(node, pending))) return undefined;
      return unprovenPatternBindings(node, lookup);
    },
  };
}
