import type { SyntaxNodeLike } from "../../languages/types.js";
import { PYTHON_COMPREHENSION_TYPES } from "../../util/python-comprehension.js";
import { pythonScopeDirective, pythonStatementBinding, pythonTargetDirective } from "../../util/python-targets.js";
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

export const pythonDeferredBindings: DeferredBindings = {
  canGain(scope) {
    // A direct suite holds its defs separately from the function's variables and parameters.
    return scope.kind === "block" && scope.parent?.node.type === FUNCTION_DEFINITION;
  },
  unprovenAt(scope, name, use) {
    if (scope.kind !== "function" || scope.node.type !== FUNCTION_DEFINITION) return false;
    const body = scope.node.childForFieldName("body");
    // A compound suite can bind the cell even when none of its block scopes contains the read.
    if (!body || use.startIndex < body.startIndex || use.endIndex > body.endIndex) return false;
    if (pythonStatementBinding(body, name) !== "unproven-def") return false;
    return !pythonScopeDirective(body, name) && readsEnclosingCell(use, scope.node, name);
  },
  markUnproven(scopes, owner, name) {
    markClosureCompetitors(scopes, owner, name, undefined);
    for (let scope = owner.parent; scope; scope = scope.parent) {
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
  if (onlyBinding) {
    const statement = pythonStatementBinding(outerBody, name);
    if (statement && statement !== "unproven-def" && statement.startIndex === binding.node.startIndex) return true;
  }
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
