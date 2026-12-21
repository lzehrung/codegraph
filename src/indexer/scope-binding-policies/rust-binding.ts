import type { SyntaxNodeLike } from "../../languages/types.js";
import type { Binding, ScopeLookup } from "../scope-types.js";

const RUST_COMMENT_TYPES: Readonly<Record<string, true>> = { line_comment: true, block_comment: true };
const RUST_STRING_LITERAL_TYPES: Readonly<Record<string, true>> = { string_literal: true, raw_string_literal: true };
/** Declarations whose names are not variables: a constant, a static, a struct field, an enum variant. */
const RUST_NON_VARIABLE_DECLARATIONS: Readonly<Record<string, true>> = {
  const_item: true,
  static_item: true,
  field_declaration: true,
  enum_variant: true,
};
/** The statements whose pattern binds only after the expressions they read first, and the fields that hold those. */
const RUST_PATTERN_STATEMENT_READS: Readonly<Record<string, readonly string[]>> = {
  let_declaration: ["value", "alternative"],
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

/** A `let`, `if let`, or `for` binds after its own expression: the initializer reads what the binding shadows. */
function isInForce(binding: Binding, use: SyntaxNodeLike): boolean {
  for (let current = binding.node?.parent; current && !RUST_PATTERN_ENDS[current.type]; current = current.parent) {
    const reads = RUST_PATTERN_STATEMENT_READS[current.type];
    if (!reads) continue;
    return !reads.some((field) => {
      const read = current.childForFieldName(field);
      return !!read && use.startIndex >= read.startIndex && use.endIndex <= read.endIndex;
    });
  }
  return true;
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

/**
 * The variables that the tokens of a macro invocation may name without an occurrence that proves the use. The tokens are
 * not parsed, so a `name =` may be a named argument, a field label, or an assignment of the variable, and a string may
 * be a format template that captures `{name}`. The variable in force where the macro stands may be the one named; so may
 * the one an identifier occurrence of the label already attaches to. Each keeps its references partial and its rename
 * unsafe. No reference is added or removed.
 */
export function rustUnprovenNameReads(node: SyntaxNodeLike, lookup: ScopeLookup): readonly Binding[] | undefined {
  if (node.type !== "token_tree" || !inMacroInvocation(node)) return undefined;
  let named: Binding[] | undefined;
  const add = (binding: Binding | undefined): void => {
    if (binding && isVariable(binding)) (named ??= []).push(binding);
  };
  const addNamed = (name: string, use: SyntaxNodeLike, label: boolean): void => {
    add(innermost(name, (spelling) => lookup(spelling, use, (candidate) => isInForce(candidate, use))));
    if (label) add(innermost(name, (spelling) => lookup(spelling, use)));
  };
  let label: SyntaxNodeLike | undefined;
  for (let index = 0; ; index += 1) {
    const child = node.child(index);
    if (!child) break;
    if (RUST_COMMENT_TYPES[child.type]) continue;
    if (label && child.type === "=") addNamed(label.text, label, true);
    label = child.type === "identifier" ? child : undefined;
    if (!RUST_STRING_LITERAL_TYPES[child.type]) continue;
    for (const name of formatCaptureNames(child)) addNamed(name, child, false);
  }
  return named;
}
