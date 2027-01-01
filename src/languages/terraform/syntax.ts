import type { SyntaxNodeLike } from "../types.js";
import type { Range } from "../../types.js";
import { containsNode, toRange } from "../../util/ast.js";

/**
 * Terraform declarations and references proven from HCL syntax.
 *
 * A Terraform module is a directory, so declarations here are keyed by kind, name, and (for
 * resources and data sources) type within that directory. References name their target through
 * a fixed address form: `var.<name>`, `local.<name>`, `module.<name>[.<output>]`,
 * `data.<type>.<name>`, and `<type>.<name>` for a managed resource. Module call arguments name an
 * input variable of the called module. Nothing here reads another file; `./resolution.ts` owns
 * every cross-file decision.
 */

export type TerraformDeclarationKind =
  | "variable"
  | "local"
  | "output"
  | "module"
  | "resource"
  | "data"
  | "ephemeral"
  | "action";

export type TerraformDeclaration = {
  kind: TerraformDeclarationKind;
  /** Resource or data source type label, such as `aws_instance`. */
  type?: string;
  name: string;
  /** Range of the declared name: the label text or the `locals` attribute name. */
  range: Range;
  /** Literal `source` of a module call; absent when missing or not a plain string. */
  source?: string;
  /** How a module call is instanced: `count` and `for_each` calls need one index per instance. */
  instancing?: TerraformModuleInstancing;
};

export type TerraformModuleInstancing = "single" | "count" | "for_each";

/** How `module.<module>...<output>` reaches its output: indexes before it, or a splat. */
export type TerraformOutputSelection = { indexes: number; splat: boolean };

/**
 * True when `selection` reads an output of a call with `instancing`. A splat reads each instance
 * of a `count` list or the one single instance; a `for_each` value is a map, which a splat wraps as
 * one element, so `module.m[*].key.out` selects instance `key`. Otherwise a `count` or `for_each`
 * call needs exactly one instance index (`module.m["key"].out`), and a single call needs none:
 * there, `module.m["key"].out` reads field `out` of output `key`.
 */
export function terraformOutputSelectionReadsOutput(
  selection: TerraformOutputSelection,
  instancing: TerraformModuleInstancing,
): boolean {
  if (selection.splat) return !selection.indexes && instancing !== "for_each";
  return selection.indexes === (instancing === "single" ? 0 : 1);
}

export type TerraformReferenceTarget =
  | { kind: "variable" | "local" | "module"; name: string }
  | { kind: "resource" | "data"; type: string; name: string }
  /**
   * `module.<module>.<name>`: an output of the called module when `selection` matches the call's
   * instancing (see `terraformOutputSelectionReadsOutput`).
   */
  | { kind: "output"; module: string; name: string; selection: TerraformOutputSelection }
  /** An argument in `module "<module>" { <name> = ... }`: an input variable of the called module. */
  | { kind: "input"; module: string; name: string };

export type TerraformReferenceSite = {
  /** Range of the identifier that spells the target's name. */
  range: Range;
  target: TerraformReferenceTarget;
};

/**
 * A module call value that may read any of its outputs: a whole value (`module.net`) has no
 * `selection`; an output site carries its `selection`, which reads something other than the named
 * output when it does not match the call's instancing. An `addressChain` use is a resource address
 * in `import`, `moved`, or `removed`, such as `module.parent.module.child.aws_instance.web`; the
 * chain lists its module call names (`["parent", "child"]`), and the address names those nested
 * calls and a resource or data source of the last called module rather than an output.
 */
export type TerraformModuleObjectUse = {
  module: string;
  range: Range;
  selection?: TerraformOutputSelection;
  addressChain?: string[];
};

/** Blocks whose `from` and `to` hold resource addresses, not expressions. */
const ADDRESS_BLOCKS = new Set(["import", "moved", "removed"]);

/** Blocks whose `depends_on` lists dependencies to order, not values to read. */
const DEPENDS_ON_BLOCKS = new Set(["resource", "data", "module", "output"]);

/**
 * True when `variable` sits in a meta-argument named one of `attributeNames` of a top-level block
 * whose type is in `blockTypes`. The nearest enclosing attribute decides, so a nested attribute
 * that reuses the name does not match.
 */
function isBlockMetaArgument(
  variable: SyntaxNodeLike,
  attributeNames: readonly string[],
  blockTypes: ReadonlySet<string>,
): boolean {
  for (let node = variable.parent; node; node = node.parent) {
    if (node.type !== "attribute") continue;
    const name = attributeNameNode(node)?.text;
    const block = node.parent?.parent;
    return (
      name !== undefined &&
      attributeNames.includes(name) &&
      block?.type === "block" &&
      isTopLevelBlock(block) &&
      blockTypes.has(blockTypeName(block) ?? "")
    );
  }
  return false;
}

function isResourceAddress(variable: SyntaxNodeLike): boolean {
  return isBlockMetaArgument(variable, ["to", "from"], ADDRESS_BLOCKS);
}

/** A `check` block and the `<type>.<name>` addresses of the data sources it declares for itself. */
export type TerraformCheckScope = { range: Range; dataSources: string[] };

export type TerraformFileFacts = {
  declarations: TerraformDeclaration[];
  references: TerraformReferenceSite[];
  moduleObjectUses: TerraformModuleObjectUse[];
  checkScopes: TerraformCheckScope[];
};

/** Module block arguments that configure the call instead of passing an input variable. */
const MODULE_META_ARGUMENTS = new Set(["source", "version", "providers", "count", "for_each", "depends_on"]);

/**
 * Reference roots that are Terraform built-ins or iteration values. `ephemeral.<type>.<name>`
 * names an ephemeral resource, which is not indexed.
 */
const BUILT_IN_ROOTS = new Set(["path", "terraform", "self", "count", "each", "ephemeral"]);

/** An HCL identifier: a letter or `_`, then letters, digits, `_`, or `-` (`my-server`). */
export const TERRAFORM_IDENTIFIER_PATTERN = /^[_\p{ID_Start}][_\p{ID_Continue}-]*$/u;

/** Comments are named nodes that can sit between any two children; facts ignore them. */
function isSyntaxNode(node: SyntaxNodeLike): boolean {
  return node.type !== "comment";
}

function sameNode(left: SyntaxNodeLike | null | undefined, right: SyntaxNodeLike | null | undefined): boolean {
  return (
    !!left &&
    !!right &&
    left.type === right.type &&
    left.startIndex === right.startIndex &&
    left.endIndex === right.endIndex
  );
}

function blockTypeName(block: SyntaxNodeLike): string | undefined {
  const first = block.namedChildren.filter(isSyntaxNode)[0];
  return first?.type === "identifier" ? first.text : undefined;
}

/** Labels between the block type and `{`. */
function blockLabels(block: SyntaxNodeLike): SyntaxNodeLike[] {
  const labels: SyntaxNodeLike[] = [];
  for (const child of block.namedChildren.filter(isSyntaxNode).slice(1)) {
    if (child.type === "block_start") break;
    labels.push(child);
  }
  return labels;
}

function blockBody(block: SyntaxNodeLike): SyntaxNodeLike | undefined {
  return block.namedChildren.filter(isSyntaxNode).find((child) => child.type === "body");
}

function isTopLevelBlock(block: SyntaxNodeLike): boolean {
  return block.parent?.type === "body" && block.parent.parent?.type === "config_file";
}

/** The text node of a quoted string with no interpolation, such as a block label. */
function literalStringText(stringLit: SyntaxNodeLike | undefined): SyntaxNodeLike | null {
  if (stringLit?.type !== "string_lit") return null;
  const parts = stringLit.namedChildren
    .filter(isSyntaxNode)
    .filter((child) => child.type !== "quoted_template_start" && child.type !== "quoted_template_end");
  const text = parts.length === 1 ? parts[0] : undefined;
  return text?.type === "template_literal" ? text : null;
}

function attributeNameNode(attribute: SyntaxNodeLike): SyntaxNodeLike | undefined {
  const name = attribute.namedChildren.filter(isSyntaxNode)[0];
  return name?.type === "identifier" ? name : undefined;
}

function attributeValue(attribute: SyntaxNodeLike): SyntaxNodeLike | undefined {
  return attribute.namedChildren.filter(isSyntaxNode).find((child) => child.type === "expression");
}

function bodyAttributes(block: SyntaxNodeLike): SyntaxNodeLike[] {
  return (
    blockBody(block)
      ?.namedChildren.filter(isSyntaxNode)
      .filter((child) => child.type === "attribute") ?? []
  );
}

/** A plain string attribute value, such as a module `source`. */
function literalStringValue(attribute: SyntaxNodeLike): string | undefined {
  const value = attributeValue(attribute);
  if (value?.namedChildren.filter(isSyntaxNode).length !== 1) return undefined;
  const literal = value.namedChildren.filter(isSyntaxNode)[0];
  if (literal?.type !== "literal_value" || literal.namedChildren.filter(isSyntaxNode).length !== 1) return undefined;
  return literalStringText(literal.namedChildren.filter(isSyntaxNode)[0])?.text;
}

/** A bare identifier attribute value, such as a `dynamic` block `iterator`. */
function bareIdentifierValue(attribute: SyntaxNodeLike): string | undefined {
  const value = attributeValue(attribute);
  if (value?.namedChildren.filter(isSyntaxNode).length !== 1) return undefined;
  const variable = value.namedChildren.filter(isSyntaxNode)[0];
  if (variable?.type !== "variable_expr") return undefined;
  const identifier = variable.namedChildren.filter(isSyntaxNode)[0];
  return identifier?.type === "identifier" ? identifier.text : undefined;
}

/** The name node of a bare or uninterpolated quoted block label. Escaped labels are not indexed. */
function blockLabelName(label: SyntaxNodeLike | undefined): SyntaxNodeLike | null {
  if (label?.type === "identifier") return label;
  const text = literalStringText(label);
  return text && !text.text.includes("\\") ? text : null;
}

/** The Terraform declaration a name node declares, or null. */
export function terraformDeclarationForNameNode(
  node: SyntaxNodeLike,
): { kind: TerraformDeclarationKind; type?: string } | null {
  const attribute = node.parent;
  if (node.type === "identifier" && attribute?.type === "attribute") {
    if (!sameNode(attributeNameNode(attribute), node)) return null;
    const block = attribute.parent?.parent;
    if (block?.type !== "block" || !isTopLevelBlock(block)) return null;
    if (blockTypeName(block) !== "locals" || blockLabels(block).length) return null;
    return { kind: "local" };
  }
  const label = node.type === "identifier" ? node : node.parent;
  const block = label?.parent;
  if (block?.type !== "block" || !isTopLevelBlock(block)) return null;
  const labels = blockLabels(block);
  if (!sameNode(blockLabelName(labels.at(-1)), node)) return null;
  const kind = blockTypeName(block);
  if ((kind === "variable" || kind === "output" || kind === "module") && labels.length === 1) return { kind };
  // Rename also needs the block kind of a resource that Terraform does not store in state.
  const typed = kind === "resource" || kind === "data" || kind === "ephemeral" || kind === "action";
  if (typed && labels.length === 2) {
    const type = blockLabelName(labels[0]);
    return type ? { kind, type: type.text } : null;
  }
  return null;
}

/** Symbol classification for `LanguageDefinition.classifyDefinition`. */
export function classifyTerraformDefinition(node: SyntaxNodeLike): string {
  const declaration = terraformDeclarationForNameNode(node);
  if (!declaration || declaration.kind === "local") return "variable";
  return declaration.kind;
}

function declarationNameNodes(block: SyntaxNodeLike): SyntaxNodeLike[] {
  if (blockTypeName(block) === "locals") {
    return bodyAttributes(block).flatMap((attribute) => {
      const name = attributeNameNode(attribute);
      return name ? [name] : [];
    });
  }
  const name = blockLabelName(blockLabels(block).at(-1));
  return name ? [name] : [];
}

function collectDeclarations(root: SyntaxNodeLike, facts: TerraformFileFacts): void {
  const body = root.namedChildren.filter(isSyntaxNode).find((child) => child.type === "body");
  for (const block of body?.namedChildren.filter(isSyntaxNode) ?? []) {
    if (block.type !== "block") continue;
    if (blockTypeName(block) === "check") {
      facts.checkScopes.push({ range: toRange(block), dataSources: checkScopedDataSources(block) });
    }
    for (const nameNode of declarationNameNodes(block)) {
      const declaration = terraformDeclarationForNameNode(nameNode);
      if (!declaration) continue;
      const entry: TerraformDeclaration = {
        kind: declaration.kind,
        ...(declaration.type ? { type: declaration.type } : {}),
        name: nameNode.text,
        range: toRange(nameNode),
      };
      if (declaration.kind === "module") collectModuleCall(block, entry, facts);
      facts.declarations.push(entry);
    }
  }
}

function collectModuleCall(block: SyntaxNodeLike, declaration: TerraformDeclaration, facts: TerraformFileFacts): void {
  for (const attribute of bodyAttributes(block)) {
    const nameNode = attributeNameNode(attribute);
    if (!nameNode) continue;
    if (nameNode.text === "source") {
      const source = literalStringValue(attribute);
      if (source !== undefined) declaration.source = source;
      continue;
    }
    if (nameNode.text === "for_each" || nameNode.text === "count") declaration.instancing = nameNode.text;
    if (MODULE_META_ARGUMENTS.has(nameNode.text)) continue;
    facts.references.push({
      range: toRange(nameNode),
      target: { kind: "input", module: declaration.name, name: nameNode.text },
    });
  }
}

type TraversalStep = { kind: "attr"; name: SyntaxNodeLike } | { kind: "index" };

/**
 * tree-sitter-hcl attaches a traversal that follows an operand to the operator node instead:
 * `var.a + var.b` parses as `(operation (binary_operation var get_attr(a) var)) get_attr(b)`, and
 * `!var.f` as `(operation (unary_operation var)) get_attr(f)`. HCL binds traversals tighter than
 * operators, so a root that ends one of these wrappers continues after the wrapper.
 */
const OPERATOR_WRAPPERS = new Set(["binary_operation", "unary_operation", "operation"]);

/** Named nodes after `node` in document order, climbing out of operator wrappers that it ends. */
function* followingNodes(node: SyntaxNodeLike): Generator<SyntaxNodeLike> {
  let current = node;
  for (let parent = current.parent; parent; parent = current.parent) {
    const children = parent.namedChildren.filter(isSyntaxNode);
    yield* children.slice(children.findIndex((child) => sameNode(child, current)) + 1);
    if (!OPERATOR_WRAPPERS.has(parent.type)) return;
    current = parent;
  }
}

/**
 * `get_attr` and index steps after the root. A splat or any other node ends the traversal and is
 * returned as `end`.
 */
function traversalSteps(variable: SyntaxNodeLike): { steps: TraversalStep[]; end: SyntaxNodeLike | undefined } {
  const steps: TraversalStep[] = [];
  for (const child of followingNodes(variable)) {
    if (child.type === "get_attr") {
      const name = child.namedChildren.filter(isSyntaxNode)[0];
      if (name?.type !== "identifier") return { steps, end: child };
      steps.push({ kind: "attr", name });
    } else if (child.type === "index") {
      steps.push({ kind: "index" });
    } else {
      return { steps, end: child };
    }
  }
  return { steps, end: undefined };
}

/** The first attribute name inside a `[*].name` or `.*.name` splat. */
function splatAttribute(splat: SyntaxNodeLike | undefined): SyntaxNodeLike | undefined {
  if (splat?.type !== "splat") return undefined;
  const form = splat.namedChildren.filter(isSyntaxNode)[0];
  const first = form?.namedChildren.filter(isSyntaxNode)[0];
  const name = first?.type === "get_attr" ? first.namedChildren.filter(isSyntaxNode)[0] : undefined;
  return name?.type === "identifier" ? name : undefined;
}

function isObjectKey(expression: SyntaxNodeLike): boolean {
  const element = expression.parent;
  return element?.type === "object_elem" && sameNode(element.childForFieldName("key"), expression);
}

function dynamicIteratorName(dynamicBlock: SyntaxNodeLike): string | undefined {
  for (const attribute of bodyAttributes(dynamicBlock)) {
    if (attributeNameNode(attribute)?.text === "iterator") return bareIdentifierValue(attribute);
  }
  return literalStringText(blockLabels(dynamicBlock)[0])?.text;
}

/** True when `root` names a `for` iterator, template `for` iterator, or `dynamic` iterator in scope. */
function isIteratorInScope(variable: SyntaxNodeLike, root: string): boolean {
  for (let node = variable.parent; node; node = node.parent) {
    if (node.type === "for_tuple_expr" || node.type === "for_object_expr") {
      const intro = node.namedChildren.filter(isSyntaxNode).find((child) => child.type === "for_intro");
      if (
        intro &&
        !containsNode(intro, variable) &&
        intro.namedChildren.filter(isSyntaxNode).some((child) => child.type === "identifier" && child.text === root)
      ) {
        return true;
      }
    } else if (node.type === "template_for") {
      const start = node.namedChildren.filter(isSyntaxNode).find((child) => child.type === "template_for_start");
      if (
        start &&
        !containsNode(start, variable) &&
        start.namedChildren.filter(isSyntaxNode).some((child) => child.type === "identifier" && child.text === root)
      ) {
        return true;
      }
    } else if (node.type === "block" && blockTypeName(node) === "content") {
      const dynamicBlock = node.parent?.parent;
      if (
        dynamicBlock?.type === "block" &&
        blockTypeName(dynamicBlock) === "dynamic" &&
        dynamicIteratorName(dynamicBlock) === root
      ) {
        return true;
      }
    } else if (node.type === "attribute" && attributeNameNode(node)?.text === "labels") {
      // A dynamic block's iterator is in scope in its `labels`, but not in its `for_each`.
      const dynamicBlock = node.parent?.parent;
      if (
        dynamicBlock?.type === "block" &&
        blockTypeName(dynamicBlock) === "dynamic" &&
        dynamicIteratorName(dynamicBlock) === root
      ) {
        return true;
      }
    }
  }
  return false;
}

/**
 * True when a `check` block around `variable` declares its own `data "<type>" "<name>"`. That
 * scoped data source is not a module-wide declaration, so the use names no indexed symbol.
 */
function isCheckScopedData(variable: SyntaxNodeLike, type: string, name: string): boolean {
  for (let node = variable.parent; node; node = node.parent) {
    if (node.type !== "block" || blockTypeName(node) !== "check") continue;
    return checkScopedDataSources(node).includes(`${type}.${name}`);
  }
  return false;
}

/** `<type>.<name>` of each data source a `check` block declares for itself. */
function checkScopedDataSources(checkBlock: SyntaxNodeLike): string[] {
  return (blockBody(checkBlock)?.namedChildren.filter(isSyntaxNode) ?? []).flatMap((child) => {
    if (child.type !== "block" || blockTypeName(child) !== "data") return [];
    const [type, name] = blockLabels(child).map((label) => blockLabelName(label)?.text);
    return type && name ? [`${type}.${name}`] : [];
  });
}

function firstAttribute(steps: readonly TraversalStep[], from = 0): SyntaxNodeLike | undefined {
  const step = steps[from];
  return step?.kind === "attr" ? step.name : undefined;
}

function collectReference(variable: SyntaxNodeLike, facts: TerraformFileFacts): void {
  const parent = variable.parent;
  if (!parent) return;
  if (parent.type === "expression" ? isObjectKey(parent) : !OPERATOR_WRAPPERS.has(parent.type)) return;
  const rootNode = variable.namedChildren.filter(isSyntaxNode)[0];
  if (rootNode?.type !== "identifier") return;
  const root = rootNode.text;
  if (isIteratorInScope(variable, root)) return;
  const { steps, end } = traversalSteps(variable);
  const push = (name: SyntaxNodeLike, target: TerraformReferenceTarget): void => {
    facts.references.push({ range: toRange(name), target });
  };

  if (root === "var" || root === "local") {
    const name = firstAttribute(steps);
    if (name) push(name, { kind: root === "var" ? "variable" : "local", name: name.text });
    return;
  }
  if (root === "module") {
    const moduleName = firstAttribute(steps);
    if (!moduleName) return;
    push(moduleName, { kind: "module", name: moduleName.text });
    if (isResourceAddress(variable)) {
      const addressChain = [moduleName.text];
      let step = 1;
      for (;;) {
        while (steps[step]?.kind === "index") step += 1;
        const nested = firstAttribute(steps, step + 1);
        if (firstAttribute(steps, step)?.text !== "module" || !nested) break;
        addressChain.push(nested.text);
        step += 2;
      }
      facts.moduleObjectUses.push({ module: moduleName.text, range: toRange(moduleName), addressChain });
      return;
    }
    let next = 1;
    while (steps[next]?.kind === "index") next += 1;
    const attribute = firstAttribute(steps, next);
    // `module.m[*].out` reads `out` from each instance through a splat.
    const output = attribute ?? (next === steps.length ? splatAttribute(end) : undefined);
    if (!output) {
      // `depends_on = [module.net]` orders the call; it reads no output.
      if (!isBlockMetaArgument(variable, ["depends_on"], DEPENDS_ON_BLOCKS)) {
        facts.moduleObjectUses.push({ module: moduleName.text, range: toRange(moduleName) });
      }
      return;
    }
    const selection: TerraformOutputSelection = { indexes: next - 1, splat: !attribute };
    push(output, { kind: "output", module: moduleName.text, name: output.text, selection });
    // When `selection` does not fit the call's instancing, the site reads some other output.
    facts.moduleObjectUses.push({ module: moduleName.text, range: toRange(moduleName), selection });
    return;
  }
  // `resource.aws_vpc.main` is the long form of `aws_vpc.main`.
  if (root === "data" || root === "resource") {
    const type = firstAttribute(steps);
    const name = firstAttribute(steps, 1);
    if (type && name && !(root === "data" && isCheckScopedData(variable, type.text, name.text))) {
      push(name, { kind: root, type: type.text, name: name.text });
    }
    return;
  }
  if (BUILT_IN_ROOTS.has(root)) return;
  const name = firstAttribute(steps);
  if (name) push(name, { kind: "resource", type: root, name: name.text });
}

/** `depends_on = ["aws_vpc.main"]`: Terraform still accepts the addresses in quotes that 0.11 asked for. */
function collectQuotedDependency(literal: SyntaxNodeLike, facts: TerraformFileFacts): void {
  const text = literalStringText(literal);
  const address = /^(?:(data|resource)\.)?([^.[]+)\.([^.[]+)$/u.exec(text?.text ?? "");
  if (!text || !address || !isBlockMetaArgument(literal, ["depends_on"], DEPENDS_ON_BLOCKS)) return;
  const [, prefix, type = "", name = ""] = address;
  const { start, end } = toRange(text);
  const shift = text.text.length - name.length;
  const nameStart = { line: start.line, column: start.column + shift, index: (start.index ?? 0) + shift };
  const kind = prefix === "data" ? "data" : "resource";
  const target: TerraformReferenceTarget =
    !prefix && type === "module" ? { kind: "module", name } : { kind, type, name };
  facts.references.push({ range: { start: nameStart, end }, target });
}

/** Extracts declarations and reference sites from one parsed Terraform file. */
export function extractTerraformFacts(root: SyntaxNodeLike): TerraformFileFacts {
  const facts: TerraformFileFacts = { declarations: [], references: [], moduleObjectUses: [], checkScopes: [] };
  collectDeclarations(root, facts);
  const stack: SyntaxNodeLike[] = [root];
  while (stack.length) {
    const node = stack.pop()!;
    if (node.type === "variable_expr") {
      collectReference(node, facts);
      continue;
    }
    if (node.type === "string_lit") collectQuotedDependency(node, facts);
    for (const child of node.namedChildren.filter(isSyntaxNode)) stack.push(child);
  }
  facts.references.sort((left, right) => (left.range.start.index ?? 0) - (right.range.start.index ?? 0));
  return facts;
}
