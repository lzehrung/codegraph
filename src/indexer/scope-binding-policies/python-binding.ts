import type { SyntaxNodeLike } from "../../languages/types.js";
import { PYTHON_COMPREHENSION_TYPES } from "../../util/python-comprehension.js";
import { pythonScopeDirective, pythonTargetDirective } from "../../util/python-targets.js";
import type { ImportBinding } from "../import-types.js";
import type { Binding, ScopeBindingRules } from "../scope-types.js";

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

const GLOBAL_STATEMENT = "global_statement";

export const pythonGlobalDirective: NonNullable<ScopeBindingRules["moduleNameDirective"]> = {
  statementType: GLOBAL_STATEMENT,
  body(scope, name) {
    if (scope.node.type !== "function_definition") return undefined;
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
