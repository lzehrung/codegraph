import type { SyntaxNodeLike } from "../languages/types.js";
import { hasNonAsciiCodePoint } from "./identifiers.js";

const TARGET_LIST_TYPES: ReadonlySet<string> = new Set(["pattern_list", "tuple_pattern", "list_pattern"]);

const SCOPE_DIRECTIVE_TYPES: ReadonlySet<string> = new Set(["global_statement", "nonlocal_statement"]);

/** Statements that hold other statements of one function body. A nested `def` or class opens a scope of its own. */
const STATEMENT_HOLDER_TYPES: ReadonlySet<string> = new Set([
  "block",
  "if_statement",
  "elif_clause",
  "else_clause",
  "for_statement",
  "while_statement",
  "try_statement",
  "except_clause",
  "except_group_clause",
  "finally_clause",
  "with_statement",
  "match_statement",
  "case_clause",
]);

export function normalizePythonIdentifier(name: string): string {
  return hasNonAsciiCodePoint(name) ? name.normalize("NFKC") : name;
}

/** A bare loop variable: `for item in rows` and the `for item in rows` clause of a comprehension. */
function isBareLoopTarget(node: SyntaxNodeLike): boolean {
  const parent = node.parent;
  if (parent?.type !== "for_statement" && parent?.type !== "for_in_clause") return false;
  return parent.childForFieldName("left")?.id === node.id;
}

/** The starred name of a target list (`head, *tail = items`); a `*args` parameter has no target list around it. */
function isStarredTargetName(node: SyntaxNodeLike): boolean {
  const splat = node.parent;
  if (splat?.type !== "list_splat_pattern") return false;
  const list = splat.parent;
  return !!list && TARGET_LIST_TYPES.has(list.type);
}

/** A name that a loop (`for item in rows`), a starred target (`head, *tail = items`) or a list target binds. */
export function isLoopStarredOrListTarget(node: SyntaxNodeLike): boolean {
  return isBareLoopTarget(node) || isStarredTargetName(node) || node.parent?.type === "list_pattern";
}

/** The statement or clause a target, or the target lists around it, belongs to. */
function targetOwner(name: SyntaxNodeLike): SyntaxNodeLike | null {
  let current = name.parent;
  if (current?.type === "list_splat_pattern") current = current.parent;
  while (current && TARGET_LIST_TYPES.has(current.type)) current = current.parent;
  return current;
}

/** The function whose body holds `node`, or null where a class body or the module does. */
function enclosingFunction(node: SyntaxNodeLike): SyntaxNodeLike | null {
  for (let current = node.parent; current; current = current.parent) {
    if (current.type === "function_definition") return current;
    if (current.type === "class_definition") return null;
  }
  return null;
}

/** The statements of one body, excluding nested declarations and expressions. */
function collectScopeDirectives(
  holder: SyntaxNodeLike,
  names?: Map<string, SyntaxNodeLike>,
): Map<string, SyntaxNodeLike> | undefined {
  for (const child of holder.namedChildren) {
    const type = child.type;
    if (SCOPE_DIRECTIVE_TYPES.has(type)) {
      for (const name of child.namedChildren) {
        if (name.type !== "identifier") continue;
        const canonicalName = normalizePythonIdentifier(name.text);
        names ??= new Map();
        if (!names.has(canonicalName)) names.set(canonicalName, name);
      }
    } else if (STATEMENT_HOLDER_TYPES.has(type)) {
      names = collectScopeDirectives(child, names);
    }
  }
  return names;
}

const directivesByBody = new WeakMap<SyntaxNodeLike, ReadonlyMap<string, SyntaxNodeLike> | null>();

/** A directive controls a name throughout its own body, including a containing statement's nested blocks. */
export function pythonScopeDirective(body: SyntaxNodeLike, canonicalName: string): SyntaxNodeLike | undefined {
  let directives = directivesByBody.get(body);
  if (directives === undefined) {
    directives = collectScopeDirectives(body) ?? null;
    directivesByBody.set(body, directives);
  }
  return directives?.get(canonicalName);
}

/**
 * Whether the function around a target lists its name in a `global` or `nonlocal` statement before it. The target then
 * assigns the variable outside the function and declares no local. A comprehension variable is local to its
 * comprehension, whatever the function around it lists.
 */
export function isListedByScopeDirective(name: SyntaxNodeLike): boolean {
  const owner = targetOwner(name);
  if (!owner || owner.type === "for_in_clause") return false;
  const body = enclosingFunction(owner)?.childForFieldName("body");
  const listed = body && pythonScopeDirective(body, normalizePythonIdentifier(name.text));
  return !!listed && listed.startIndex < name.startIndex;
}
