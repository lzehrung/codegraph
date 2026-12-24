import path from "node:path";
import type { SyntaxNodeLike } from "../../languages/types.js";
import { replaceContents } from "../../util/collections.js";
import { pythonPackagingInputs } from "../../util/resolution/python.js";
import { normalizePythonIdentifier } from "../../util/python-targets.js";
import { resolvedImportFile } from "../imports/context.js";
import type { DeclarationHooks, ModuleIndexHooks } from "../language-hook-types.js";
import type { PublicSurfaceHooks } from "../public-surface-types.js";
import type { ExportEntry, ImportBinding, ModuleIndex, SymbolDef } from "../types.js";

const PACKAGE_INIT = /^__init__\.pyi?$/iu;

function literalStarNames(value: SyntaxNodeLike | null, single = false): string[] | undefined {
  if (!value) return undefined;
  if (!single && value.type === "binary_operator" && value.childForFieldName("operator")?.type === "+") {
    const left = literalStarNames(value.childForFieldName("left"));
    const right = literalStarNames(value.childForFieldName("right"));
    return left && right ? left.concat(right) : undefined;
  }
  if (!single && value.type !== "list" && value.type !== "tuple" && value.type !== "expression_list") return undefined;
  const names: string[] = [];
  for (const item of single ? [value] : value.namedChildren) {
    if (item.type === "comment") continue;
    const [start, content] = item.namedChildren;
    const text = content?.type === "string_content" ? content.text : "";
    if (item.type !== "string" || !start || !/^['"]/u.test(start.text) || text.includes("\\")) return undefined;
    names.push(text);
  }
  return names;
}

/** Only an unconditional sequence of literal writes can exclude a name from a star import. */
function updatePythonStarNames(
  current: ModuleIndex["pythonStarNames"],
  name: SyntaxNodeLike,
): ModuleIndex["pythonStarNames"] {
  const parent = name.parent;
  if (!parent || current === "dynamic") return current;
  if (parent.type === "global_statement") return "dynamic";
  if (parent.type === "attribute" && parent.childForFieldName("attribute")?.id === name.id) return current;
  for (let scope = parent.parent; scope; scope = scope.parent) {
    if (scope.type === "function_definition" || scope.type === "class_definition") return current;
  }
  if (parent.type === "delete_statement" && parent.parent?.type === "module") return undefined;
  const call = parent.type === "attribute" ? parent.parent : null;
  if ((call ?? parent).parent?.parent?.type !== "module") return "dynamic";
  const writesName = parent.childForFieldName("left")?.id === name.id;
  if (writesName && parent.type === "assignment")
    return literalStarNames(parent.childForFieldName("right")) ?? "dynamic";
  if (!current) return "dynamic";
  let addition: string[] | undefined;
  if (writesName && parent.type === "augmented_assignment" && parent.childForFieldName("operator")?.type === "+=") {
    addition = literalStarNames(parent.childForFieldName("right"));
  } else if (call?.type === "call" && call.childForFieldName("function")?.id === parent.id) {
    const method = parent.childForFieldName("attribute")?.text;
    const args = call.childForFieldName("arguments")?.namedChildren.filter((arg) => arg.type !== "comment");
    if (args?.length === 1 && (method === "append" || method === "extend")) {
      addition = literalStarNames(args[0]!, method === "append");
    }
  }
  if (!addition) return "dynamic";
  current.push(...addition);
  return current;
}

export function pythonStarAllowsName(module: ModuleIndex, name: string): boolean {
  const names = module.pythonStarNames;
  const canonical = normalizePythonIdentifier(name);
  if (names === "dynamic" || module.parserDegraded || module.parseErrorRanges?.length) return true;
  return names ? names.includes(canonical) : !canonical.startsWith("_");
}

/** A failed lookup of a loaded child does not prove the name was never bound. */
export function pythonLoadedChildMayBind(module: ModuleIndex | undefined, canonical: string): boolean {
  if (!module || !PACKAGE_INIT.test(path.basename(module.file))) return false;
  return module.imports.some(
    (binding) =>
      binding.kind === "namespace" && binding.pythonStatementStartIndex !== undefined && binding.localNS === canonical,
  );
}

/**
 * Whether an indented import between the load of `child` and `end`, such as one in a `try` suite, can bind the
 * child's name to another module.
 */
export function pythonChildMayBeReplaced(
  imports: readonly ImportBinding[],
  child: Extract<ImportBinding, { kind: "namespace" }>,
  end = Infinity,
): boolean {
  return imports.slice(imports.indexOf(child) + 1).some((other) => {
    if (other.kind === "star" || other.moduleLevel || other.typeOnly || other.resolved === child.resolved) return false;
    const name = other.kind === "namespace" ? other.localNS : other.local;
    if (normalizePythonIdentifier(name) !== child.localNS) return false;
    return (other.localRange?.start.index ?? 0) < end;
  });
}

export const pythonModule: ModuleIndexHooks = {
  // A file edge can remain external while the import's coverage-only alternatives change.
  specifierNeedsSource: (edge, root) => edge.to.type === "external" && !!pythonPackagingInputs(root).layout,
};

function completePythonExports(
  imports: readonly ImportBinding[],
  exports: ExportEntry[],
  locals: readonly SymbolDef[],
  explicitNames: ReadonlySet<string>,
  hasExplicitList: boolean,
  starNames: ModuleIndex["pythonStarNames"],
): void {
  const listed = starNames === "dynamic" ? undefined : starNames;
  for (const binding of imports) {
    if (binding.mechanism !== "python" || !binding.moduleLevel) continue;
    const fromModule = resolvedImportFile(binding);
    if (fromModule === undefined) continue;
    if (binding.kind !== "star" && binding.pythonStatementStartIndex === undefined) {
      const local = binding.kind === "namespace" ? binding.localNS : binding.local;
      if (local.startsWith("_") && !listed?.includes(normalizePythonIdentifier(local))) continue;
    }
    if (binding.kind === "named") {
      exports.push({
        type: "reexport",
        exportedAs: binding.local,
        fromModule,
        moduleSpecifier: binding.from,
        sourceSpecifier: binding.imported,
      });
    } else if (binding.kind === "namespace") {
      const position = binding.pythonStatementStartIndex;
      if (position !== undefined) {
        const sameName = (written: string): boolean => normalizePythonIdentifier(written) === binding.localNS;
        const last = imports.findLast((other) => {
          if (!other.moduleLevel || other.typeOnly || other.kind === "star") return false;
          return sameName(other.kind === "namespace" ? other.localNS : other.local);
        });
        if (last !== binding) continue;
        if (pythonChildMayBeReplaced(imports, binding)) continue;
        // An export may point to the first declaration of a name, but every module write can replace a child.
        const shadowed = locals.some((local) => {
          if (local.isMember || local.functionScoped) return false;
          return (local.range.start.index ?? -1) > position && sameName(local.localName);
        });
        if (shadowed) continue;
        for (let index = exports.length - 1; index >= 0; index--) {
          const entry = exports[index]!;
          if (entry.type === "exportStar" || (entry.type === "local" && entry.target.isMember)) continue;
          if (sameName(entry.exportedAs)) exports.splice(index, 1);
        }
      }
      exports.push({
        type: "namespaceReexport",
        exportedAs: binding.localNS,
        fromModule,
        moduleSpecifier: binding.from,
      });
    } else if (binding.kind === "star") {
      // Every statement matters: importing the same module again restores its later binding.
      exports.push({
        type: "exportStar",
        fromModule,
        moduleSpecifier: binding.from,
        sourceSpecifier: binding.from,
      });
    }
  }
  if (!hasExplicitList || starNames === undefined) return;
  const seen = new Set<string>();
  const filtered = exports.filter((entry) => {
    if (entry.type === "local") {
      if (!explicitNames.has(entry.exportedAs)) return false;
      if (seen.has(entry.exportedAs)) return false;
      seen.add(entry.exportedAs);
      return true;
    }
    if (entry.type === "reexport") return explicitNames.has(entry.exportedAs);
    return true;
  });
  replaceContents(exports, filtered);
}

export const pythonDeclarations: DeclarationHooks = {
  complexityKeywords: [/\belif\b/g, /\bexcept\b/g],
  explicitExportList: {
    updateStarNames: updatePythonStarNames,
    targetCapture: "left",
    methodCapture: "method",
    itemCapture: "all_item",
    declarationCapture: "name",
    preferCapturedDeclaration: (name) => {
      const declaration = name.parent;
      if (declaration?.type !== "function_definition" && declaration?.type !== "class_definition") return false;
      const container = declaration.parent;
      return (
        container?.type === "module" ||
        (container?.type === "decorated_definition" && container.parent?.type === "module")
      );
    },
    targetName: "__all__",
    additiveMethods: new Set(["extend", "append"]),
    privatePrefix: "_",
  },
  completeExports: completePythonExports,
};

export const pythonPublicSurface: PublicSurfaceHooks = {
  kind: (file) => (PACKAGE_INIT.test(path.basename(file)) ? "content" : undefined),
};
