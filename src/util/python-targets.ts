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
export function enclosingFunctionBody(node: SyntaxNodeLike): SyntaxNodeLike | null {
  for (let child = node, current = node.parent; current; child = current, current = current.parent) {
    const type = current.type;
    if (type !== "function_definition" && type !== "lambda" && type !== "class_definition") continue;
    const body = current.childForFieldName("body");
    if (body?.id === child.id) return type === "function_definition" ? body : null;
  }
  return null;
}

/** One direct def's name, a def that does not prove a unique target, or another kind of binding. */
type StatementBinding = SyntaxNodeLike | "unproven-def" | null;

type BodyStatements = {
  directives?: Map<string, SyntaxNodeLike>;
  /** Ordinary locals already have scope bindings. */
  bindings?: Map<string, StatementBinding>;
};

function addStatementBinding(
  statements: BodyStatements,
  name: SyntaxNodeLike | null,
  def?: "direct" | "conditional",
): void {
  if (name?.type !== "identifier") return;
  const bindings = (statements.bindings ??= new Map());
  const key = normalizePythonIdentifier(name.text);
  const previous = bindings.get(key);
  if (def === "direct" && previous === undefined) {
    bindings.set(key, name);
  } else {
    bindings.set(key, def || previous ? "unproven-def" : null);
  }
}

function addTargetBindings(statements: BodyStatements, target: SyntaxNodeLike): void {
  if (target.type === "identifier") {
    addStatementBinding(statements, target);
  } else if (
    target.type === "expression_list" ||
    target.type === "parenthesized_expression" ||
    target.type === "tuple" ||
    target.type === "list"
  ) {
    for (const child of target.namedChildren) addTargetBindings(statements, child);
  }
}

/** One statement walk for directives and bindings that the ordinary scope maps do not fully model. */
function collectBodyStatements(holder: SyntaxNodeLike, statements: BodyStatements, direct: boolean): void {
  for (const child of holder.namedChildren) {
    const type = child.type;
    if (SCOPE_DIRECTIVE_TYPES.has(type)) {
      for (const name of child.namedChildren) {
        if (name.type !== "identifier") continue;
        const canonicalName = normalizePythonIdentifier(name.text);
        const directives = (statements.directives ??= new Map());
        if (!directives.has(canonicalName)) directives.set(canonicalName, name);
      }
    } else if (STATEMENT_HOLDER_TYPES.has(type)) {
      collectBodyStatements(child, statements, false);
    } else if (type === "import_statement" || type === "import_from_statement") {
      const source = child.childForFieldName("module_name");
      for (const entry of child.namedChildren) {
        if (entry.startIndex === source?.startIndex) continue;
        const name =
          entry.type === "aliased_import" ? entry.childForFieldName("alias") : (entry.namedChildren[0] ?? null);
        addStatementBinding(statements, name);
      }
    } else if (type === "delete_statement") {
      for (const target of child.namedChildren) addTargetBindings(statements, target);
    } else if (type === "expression_statement") {
      const expression = child.child(0);
      if (expression?.type === "augmented_assignment") {
        const target = expression.childForFieldName("left");
        if (target) addTargetBindings(statements, target);
      }
    } else if (type === "type_alias_statement") {
      const left = child.childForFieldName("left")?.child(0);
      addStatementBinding(statements, left?.type === "generic_type" ? left.child(0) : (left ?? null));
    } else {
      const declaration = type === "decorated_definition" ? child.childForFieldName("definition") : child;
      if (declaration?.type === "function_definition") {
        addStatementBinding(statements, declaration.childForFieldName("name"), direct ? "direct" : "conditional");
      } else if (declaration?.type === "class_definition") {
        addStatementBinding(statements, declaration.childForFieldName("name"));
      }
    }
  }
}

const statementsByBody = new WeakMap<SyntaxNodeLike, BodyStatements>();

function scopeStatements(body: SyntaxNodeLike): BodyStatements {
  let statements = statementsByBody.get(body);
  if (!statements) {
    statements = {};
    collectBodyStatements(body, statements, true);
    statementsByBody.set(body, statements);
  }
  return statements;
}

/** A directive controls a name throughout its own body, including a containing statement's nested blocks. */
export function pythonScopeDirective(body: SyntaxNodeLike, canonicalName: string): SyntaxNodeLike | undefined {
  return scopeStatements(body).directives?.get(canonicalName);
}

/** Undefined for no recorded statement binding. */
export function pythonStatementBinding(body: SyntaxNodeLike, canonicalName: string): StatementBinding | undefined {
  return scopeStatements(body).bindings?.get(canonicalName);
}

/**
 * A captured declaration target listed by `global` or `nonlocal` writes the outer variable and declares no local.
 * Comprehension loop targets have a separate scope, unlike assignment expressions inside a comprehension.
 */
export function pythonTargetDirective(name: SyntaxNodeLike): SyntaxNodeLike | undefined {
  const owner = targetOwner(name);
  if (!owner || !DIRECTIVE_TARGET_OWNERS[owner.type]) return undefined;
  const body = enclosingFunctionBody(owner);
  const listed = body && pythonScopeDirective(body, normalizePythonIdentifier(name.text));
  if (listed && listed.startIndex < name.startIndex) return listed.parent ?? undefined;
}
