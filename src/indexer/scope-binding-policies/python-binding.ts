import type { SyntaxNodeLike } from "../../languages/types.js";
import { PYTHON_COMPREHENSION_TYPES } from "../../util/python-comprehension.js";
import {
  enclosingFunctionBody,
  normalizePythonIdentifier,
  pythonScopeDirective,
  pythonStatementBinding,
  pythonTargetDirective,
} from "../../util/python-targets.js";
import type { ImportBinding } from "../import-types.js";
import type { Binding, BindingBeforeDeclaration, DeferredBindings, Scope, ScopeBindingRules } from "../scope-types.js";

const FUNCTION_DEFINITION = "function_definition";
const CLASS_DEFINITION = "class_definition";
const GLOBAL_STATEMENT = "global_statement";
const NONLOCAL_STATEMENT = "nonlocal_statement";

function markUnproven(binding: Binding | undefined, includeImports = true): void {
  for (let candidate = binding; candidate; candidate = candidate.earlierSameScope) {
    if (includeImports || !candidate.import) candidate.occurrencesComplete = false;
  }
}

/** Marks the existing bindings in the function and its statement blocks, without changing the fallback lookup. */
function markClosureCompetitors(
  scopes: readonly Scope[],
  owner: Scope,
  name: string,
  directive: string | undefined,
): void {
  for (const scope of scopes) {
    const binding = scope.map.get(name);
    if (!binding) continue;
    let enclosing: Scope | undefined = scope;
    while (enclosing && enclosing !== owner) {
      if (enclosing.kind !== "block" || enclosing.node.parent?.type === CLASS_DEFINITION) break;
      enclosing = enclosing.parent;
    }
    if (enclosing === owner) markUnproven(binding);
  }
  if (directive === GLOBAL_STATEMENT) markUnproven(scopes[0]?.map.get(name));
  if (directive === NONLOCAL_STATEMENT) {
    for (let scope = owner.parent; scope && scope.kind !== "module"; scope = scope.parent) {
      if (scope.node.parent?.type === CLASS_DEFINITION) continue;
      const binding = scope.map.get(name);
      if (!binding) continue;
      markUnproven(binding);
      break;
    }
  }
}

/** A nested function body reads the enclosing cell when called, not when its `def` executes. */
function readsEnclosingCell(use: SyntaxNodeLike, enclosing: SyntaxNodeLike, name: string): boolean {
  let deferred = false;
  for (let node = use.parent; node && node.startIndex > enclosing.startIndex; node = node.parent) {
    if (node.type !== FUNCTION_DEFINITION && node.type !== "lambda" && node.type !== CLASS_DEFINITION) continue;
    const body = node.childForFieldName("body");
    if (!body || use.startIndex < body.startIndex || use.endIndex > body.endIndex) continue;
    if (node.type === CLASS_DEFINITION) {
      if (!deferred) return false;
      continue;
    }
    if (node.type === FUNCTION_DEFINITION) {
      // A global or a name bound by a nearer function does not read the enclosing cell.
      if (pythonScopeDirective(body, name)?.parent?.type === GLOBAL_STATEMENT) return false;
      if (pythonStatementBinding(body, name) !== undefined) return false;
    }
    deferred = true;
  }
  return deferred;
}

/** A direct suite holds its defs separately from the function's variables and parameters. */
function directFunctionBodyOwner(scope: Scope): Scope | undefined {
  if (scope.kind === "block" && scope.parent?.node.type === FUNCTION_DEFINITION) return scope.parent;
}

function hasSingleDirectDef(suite: SyntaxNodeLike, name: string, declaration: SyntaxNodeLike): boolean {
  const statement = pythonStatementBinding(suite, name);
  return !!statement && statement !== "unproven-def" && statement.startIndex === declaration.startIndex;
}

/** A direct assignment is finished only after its RHS, and dominates later eager reads in its suite. */
function eagerAssignment(
  target: SyntaxNodeLike,
  use: SyntaxNodeLike,
  defStart: number,
): "ordered" | "unproven" | undefined {
  const assignment = target.parent;
  if (assignment?.type !== "assignment") return;
  if (assignment.childForFieldName("left")?.startIndex !== target.startIndex) return;
  if (target.startIndex === use.startIndex) return "ordered";
  if (target.startIndex <= defStart || use.startIndex < assignment.endIndex) return;
  if (!assignment.childForFieldName("right")) return;
  const statement = assignment.parent;
  const suite = statement?.type === "expression_statement" ? statement.parent : null;
  if (suite?.type === "block") {
    for (let current = use.parent; current && current.startIndex >= suite.startIndex; current = current.parent) {
      if (current.type === "block" && current.startIndex === suite.startIndex) return "ordered";
      // The generator may run after another write. This does not prove its call-time value.
      if (current.type === "generator_expression") break;
    }
  }
  return "unproven";
}

/** The first local and its merged writes are existing anchors for the same variable. */
function eagerRebinding(
  suite: SyntaxNodeLike,
  local: Binding,
  use: SyntaxNodeLike,
  defStart: number,
): Binding | "binding" | undefined {
  if (!local.node || enclosingFunctionBody(use)?.startIndex !== suite.startIndex) return;
  const first = eagerAssignment(local.node, use, defStart);
  if (first === "ordered") return local;
  let unproven = first === "unproven";
  for (const range of local.mergedDeclarations ?? []) {
    const start = range.start.index;
    const end = range.end.index;
    if (start === undefined || end === undefined || start <= defStart || start > use.startIndex) continue;
    const target = suite.descendantForIndex?.(start, end);
    if (!target) return "binding";
    const order = eagerAssignment(target, use, defStart);
    if (order === "ordered") return local;
    if (order === "unproven") unproven = true;
  }
  if (unproven) return "binding";
}

export const pythonDeferredBindings: DeferredBindings = {
  canGain(scope, declaration) {
    if (!directFunctionBodyOwner(scope)) return false;
    if (!declaration) return true;
    // Leave competing definitions and names bound outside this suite on the existing lookup path.
    const name = normalizePythonIdentifier(declaration.text);
    return hasSingleDirectDef(scope.node, name, declaration) && !pythonScopeDirective(scope.node, name);
  },
  unprovenAt(scope, name, use, hasBinding) {
    const owner = directFunctionBodyOwner(scope);
    if (owner) {
      const def = scope.map.get(name);
      if (def?.kind !== "function" || !def.node) return;
      const local = owner.map.get(name);
      if (local?.kind !== "local") return;
      if (pythonScopeDirective(scope.node, name)) return;
      // Source order cannot select the value a closure reads. An eager read can use an already executed write.
      if (readsEnclosingCell(use, owner.node, name)) return "binding";
      // An import, deletion, or another def can also intervene; keep the existing answer in those cases.
      if (!hasSingleDirectDef(scope.node, name, def.node)) return;
      return eagerRebinding(scope.node, local, use, def.node.startIndex);
    }
    if (hasBinding || scope.kind !== "function" || scope.node.type !== FUNCTION_DEFINITION) return;
    const body = scope.node.childForFieldName("body");
    // A compound suite can bind the cell even when none of its block scopes contains the read.
    if (!body || use.startIndex < body.startIndex || use.endIndex > body.endIndex) return;
    if (pythonStatementBinding(body, name) !== "unproven-def") return;
    if (!pythonScopeDirective(body, name) && readsEnclosingCell(use, scope.node, name)) return "fallback";
  },
  markUnproven(scopes, at, name) {
    const owner = directFunctionBodyOwner(at);
    markClosureCompetitors(scopes, owner ?? at, name, undefined);
    // The competing direct bindings prove that the read has no module or enclosing-function fallback.
    if (owner) return;
    for (let scope = at.parent; scope; scope = scope.parent) {
      if (scope.node.parent?.type === CLASS_DEFINITION) continue;
      const binding = scope.map.get(name);
      if (!binding) continue;
      // Import entries share one synthetic scope. The reference policy checks their lexical owners.
      markUnproven(binding, false);
      break;
    }
  },
};

export const pythonClosureBindingBeforeDeclaration: BindingBeforeDeclaration = (binding, use, scope, collecting) => {
  const enclosing = scope.parent;
  const name = binding.canonicalName;
  if (
    binding.kind !== "function" ||
    !binding.node ||
    name === undefined ||
    scope.kind !== "block" ||
    enclosing?.node.type !== FUNCTION_DEFINITION ||
    !readsEnclosingCell(use, enclosing.node, name)
  ) {
    return false;
  }
  const outerBody = enclosing.node.childForFieldName("body");
  if (!outerBody) return false;
  const directive = pythonScopeDirective(outerBody, name)?.parent?.type;
  const onlyBinding =
    !directive && scope.map.get(name) === binding && !binding.earlierSameScope && !enclosing.map.has(name);
  if (onlyBinding && hasSingleDirectDef(outerBody, name, binding.node)) return true;
  if (collecting) markClosureCompetitors(collecting, enclosing, name, directive);
  return false;
};

/** Python module names follow execution order, or the completed module inside a function body. */
export const effectivePythonModuleScopeBinding: NonNullable<ScopeBindingRules["effectiveModuleBinding"]> = (
  binding,
  useNode,
  moduleLookupAtRuntime,
  pendingInDefault,
  selectExplicitOrLocal,
): Binding | null => {
  const useStartIndex = useNode.startIndex;
  let importBinding: ImportBinding | undefined;
  let importSource: Binding | undefined;
  let localBinding: Binding | undefined;
  let latestLocalStart = -1;
  for (let candidate: Binding | undefined = binding; candidate; candidate = candidate.earlierSameScope) {
    const localStart = candidate.def?.start.index;
    const pendingFunction = candidate.kind === "function" && pendingInDefault(candidate.def?.start.index, useNode);
    if (
      !pendingFunction &&
      localStart !== undefined &&
      (moduleLookupAtRuntime || localStart <= useStartIndex) &&
      localStart > latestLocalStart
    ) {
      localBinding = candidate;
      latestLocalStart = localStart;
    }
    if (!importBinding && candidate.import) {
      importBinding = candidate.import;
      importSource = candidate;
    }
  }
  const imports = importBinding ? [importBinding] : [];
  const effective = selectExplicitOrLocal(
    imports,
    "python",
    () => true,
    localBinding?.def?.start.index,
    useStartIndex,
    moduleLookupAtRuntime,
  );
  if (effective?.kind === "local") return localBinding ?? null;
  if (effective?.kind === "explicit") return importSource ?? null;
  return null;
};

export const pythonGlobalDirective: NonNullable<ScopeBindingRules["moduleNameDirective"]> = {
  statementType: GLOBAL_STATEMENT,
  body(scope, name) {
    if (scope.node.type !== FUNCTION_DEFINITION) return undefined;
    const body = scope.node.childForFieldName("body");
    if (body && pythonScopeDirective(body, name)?.parent?.type === GLOBAL_STATEMENT) return body;
  },
  writesName: (name) => pythonTargetDirective(name)?.type === GLOBAL_STATEMENT,
};

/** An unaliased import binds its first segment; a `from` module specifier does not bind any of its names. */
export function pythonNonBindingImportPathName(name: SyntaxNodeLike): boolean {
  const dotted = name.parent;
  if (dotted?.type !== "dotted_name") return false;
  const parent = dotted.parent;
  if (parent?.type === "import_statement") return name.startIndex !== dotted.startIndex;
  const moduleName = parent?.type === "relative_import" ? parent : dotted;
  const statement = moduleName.parent;
  return (
    statement?.type === "import_from_statement" &&
    statement.childForFieldName("module_name")?.startIndex === moduleName.startIndex
  );
}

/** An assignment expression (`(name := value)`) binds in the function around a comprehension, not in the comprehension. */
export function pythonWalrusDeclarationOutsideComprehension(name: SyntaxNodeLike, scope: SyntaxNodeLike): boolean {
  return name.parent?.type === "named_expression" && PYTHON_COMPREHENSION_TYPES.includes(scope.type);
}
