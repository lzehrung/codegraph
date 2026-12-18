import type { SyntaxNodeLike } from "../languages/types.js";
import { hasNonAsciiCodePoint } from "./identifiers.js";

const TARGET_LIST_TYPES: ReadonlySet<string> = new Set(["pattern_list", "tuple_pattern", "list_pattern"]);

/** Owners of write targets that can assign a name declared outside the function. */
const DIRECTIVE_TARGET_OWNERS: Readonly<Record<string, true>> = {
  assignment: true,
  as_pattern_target: true,
  for_statement: true,
  named_expression: true,
};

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

/** The function body that executes the target. A default expression runs outside the function it declares. */
function enclosingFunctionBody(node: SyntaxNodeLike): SyntaxNodeLike | null {
  for (let child = node, current = node.parent; current; child = current, current = current.parent) {
    const type = current.type;
    if (type !== "function_definition" && type !== "lambda" && type !== "class_definition") continue;
    const body = current.childForFieldName("body");
    if (body?.id === child.id) return type === "function_definition" ? body : null;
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

function scopeDirectives(body: SyntaxNodeLike): ReadonlyMap<string, SyntaxNodeLike> | null {
  let directives = directivesByBody.get(body);
  if (directives === undefined) {
    directives = collectScopeDirectives(body) ?? null;
    directivesByBody.set(body, directives);
  }
  return directives;
}

/** A directive controls a name throughout its own body, including a containing statement's nested blocks. */
export function pythonScopeDirective(body: SyntaxNodeLike, canonicalName: string): SyntaxNodeLike | undefined {
  return scopeDirectives(body)?.get(canonicalName);
}

/**
 * A captured declaration target listed by `global` or `nonlocal` writes the outer variable and declares no local.
 * Comprehension loop targets have a separate scope, unlike assignment expressions inside a comprehension.
 */
export function pythonTargetDirective(name: SyntaxNodeLike): SyntaxNodeLike | undefined {
  const owner = targetOwner(name);
  if (!owner || !DIRECTIVE_TARGET_OWNERS[owner.type]) return undefined;
  const body = enclosingFunctionBody(owner);
  const listed = body && scopeDirectives(body)?.get(normalizePythonIdentifier(name.text));
  if (listed && listed.startIndex < name.startIndex) return listed.parent ?? undefined;
}
