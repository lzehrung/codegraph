import { computeMemoEntryAsync, dependencyRecording, linkMemoEntry } from "../dependency-recorder.js";
import type { SyntaxNodeLike } from "../../languages/types.js";
import { isPythonReceiverAttributeAssignmentName } from "../../languages/definitions/python.js";
import { collectMemberAccessChain, isReceiverNameNode } from "../../util/member-access.js";
import { fileIdentityKey } from "../../util/paths.js";
import type { ParsedFileContext } from "../parse-context.js";
import { ensureParsedContextForIndex } from "../parsed-cache.js";
import { isPythonDottedImportBinding, pythonDottedImportPackageFile } from "../python-dotted-imports.js";
import { definitionIdentityKey } from "../reference-context.js";
import type { ModuleIndex, ProjectIndex, SymbolDef } from "../types.js";
import type { MemberLookupPolicy, OwnerHooks, ReceiverClassRef, ReceiverResolutionCache } from "./types.js";

type ParsedFileLoader = (file: string) => Promise<ParsedFileContext | null>;

/** The class body of the Python class `def`, read from its file. A file of another language holds no Python class. */
async function readPythonClassRef(
  index: ProjectIndex,
  def: SymbolDef,
  loadParsedFile: ParsedFileLoader | undefined,
): Promise<ReceiverClassRef | null> {
  const module = index.byFile.get(fileIdentityKey(def.file));
  if (!module) return null;
  const context = loadParsedFile ? await loadParsedFile(def.file) : await ensureParsedContextForIndex(index, def.file);
  if (!context || context.sup.id !== "python") return null;
  const start = def.range.start;
  const position = {
    row: start.line - 1,
    column: start.column - 1,
  };
  let current: SyntaxNodeLike | null = context.tree.rootNode.descendantForPosition(position, position);
  while (current && current.type !== "class_definition") {
    current = current.parent;
  }
  if (!current) return null;
  return { def, container: current, context, module };
}

/** The class body of the Python class `def`, read once per receiver walk that owns `cache`. */
export async function pythonClassRefFromDef(
  index: ProjectIndex,
  def: SymbolDef,
  loadParsedFile?: ParsedFileLoader,
  cache?: ReceiverResolutionCache,
): Promise<ReceiverClassRef | null> {
  const key = definitionIdentityKey(def);
  const cached = cache?.classRefs.get(key);
  if (cached) {
    if (dependencyRecording.enabled && cache) linkMemoEntry(index, cache.classRefs, key);
    return cached;
  }
  const pending =
    dependencyRecording.enabled && cache
      ? computeMemoEntryAsync(index, cache.classRefs, key, () => readPythonClassRef(index, def, loadParsedFile))
      : readPythonClassRef(index, def, loadParsedFile);
  cache?.classRefs.set(key, pending);
  return pending;
}

export const pythonQualifiedOwner: NonNullable<OwnerHooks["qualified"]> = (
  index,
  mod,
  baseName,
  path,
  _normalize,
  sup,
  use,
  deps,
) => {
  if (!use) return null;
  const chain = collectMemberAccessChain({ sup, source: use.source, chainNode: use.node });
  if (!chain || !isReceiverNameNode(sup, chain.base.type)) return null;
  return pythonQualifiedPath(index, mod, chain.base, [baseName, ...path], use, sup, deps);
};

export function pythonQualifiedPath(
  index: ProjectIndex,
  mod: ModuleIndex,
  root: SyntaxNodeLike,
  names: readonly string[],
  use: NonNullable<Parameters<NonNullable<OwnerHooks["qualified"]>>[6]>,
  sup: Parameters<NonNullable<OwnerHooks["qualified"]>>[5],
  deps: Parameters<NonNullable<OwnerHooks["qualified"]>>[7],
): SymbolDef | null {
  const scope = use.scopeIndex ?? deps.getScopeIndex(index, mod, use.source, sup, use.tree);
  const rootName = names[0]!;
  const binding = deps.pythonImportAtUse(mod, root, use.source, use.tree, sup, scope, rootName);
  if (!binding || binding.kind !== "namespace") return null;
  for (let count = names.length - 1; count >= 1; count -= 1) {
    const moduleFile = deps.pythonDottedPhraseAtUse(
      index,
      mod,
      root,
      names.slice(0, count).join("."),
      use.source,
      use.tree,
      sup,
      scope,
      rootName,
    );
    if (moduleFile === undefined) continue;
    return moduleFile ? (deps.resolveExportPath(index, moduleFile, names.slice(count), sup) ?? null) : null;
  }
  const file = isPythonDottedImportBinding(binding) ? pythonDottedImportPackageFile(index, binding) : binding.resolved;
  return typeof file === "string" ? (deps.resolveExportPath(index, file, names.slice(1), sup) ?? null) : null;
}

/** Class defaults and writes of `self.name` belong to the nearest class, not an enclosing or nested class. */
function pythonAttributeOwner(name: SyntaxNodeLike, instance: boolean): SyntaxNodeLike | undefined {
  const holder = name.parent;
  if (instance) {
    if (!isPythonReceiverAttributeAssignmentName(name) || holder?.childForFieldName("object")?.text !== "self") {
      return undefined;
    }
  } else if (
    holder?.type !== "assignment" ||
    holder.childForFieldName("left")?.id !== name.id ||
    !holder.childForFieldName("right")
  ) {
    return undefined;
  }
  let inMethod = false;
  for (let parent = holder?.parent; parent; parent = parent.parent) {
    if (parent.type === "class_definition") return inMethod === instance ? parent : undefined;
    if (parent.type === "function_definition") inMethod = true;
  }
  return undefined;
}

function containsPythonInitializerExit(node: SyntaxNodeLike): boolean {
  if (node.type === "return_statement" || node.type === "raise_statement" || node.type === "yield") return true;
  return node.namedChildren.some(containsPythonInitializerExit);
}

/** A direct initializer write before any early exit makes the class default unnecessary for instances. */
function pythonInitializerAlwaysWrites(name: SyntaxNodeLike, owner: SyntaxNodeLike): boolean {
  const statement = name.parent?.parent?.parent;
  if (statement?.type !== "expression_statement") return false;
  const body = statement.parent;
  const method = body?.parent;
  if (!body || method?.type !== "function_definition" || method.childForFieldName("name")?.text !== "__init__") {
    return false;
  }
  if (method.childForFieldName("body")?.id !== body.id) return false;
  const declaration = method.parent?.type === "decorated_definition" ? method.parent : method;
  if (declaration.parent?.id !== owner.childForFieldName("body")?.id) return false;
  for (const earlier of body.namedChildren) {
    if (earlier.id === statement.id) return true;
    if (containsPythonInitializerExit(earlier)) return false;
  }
  return false;
}

/** Without an unconditional initializer write, either of the same-owner declarations can supply an instance read. */
export const pythonAttributeFamilyUnproven: NonNullable<MemberLookupPolicy["referenceFamilyUnproven"]> = (
  name,
  module,
  { sup, tree },
) => {
  const instance = name.parent?.type === "attribute";
  const owner = pythonAttributeOwner(name, instance);
  if (!owner) return false;
  const normalize = sup.normalizeIdentifier;
  const wanted = normalize(name.text);
  // Slot declarations contain string names that a reference-based rename cannot update.
  if (
    instance &&
    owner.childForFieldName("body")?.namedChildren.some((statement) => {
      const left = statement.namedChildren[0]?.childForFieldName("left");
      return !!left && normalize(left.text) === "__slots__";
    })
  )
    return true;
  const ownerStart = owner.startIndex;
  const ownerEnd = owner.endIndex;
  let hasDefault = !instance;
  let hasWrite = instance;
  for (const local of module.locals) {
    const start = local.range.start.index;
    const end = local.range.end.index;
    if (start === undefined || end === undefined || start < ownerStart || end > ownerEnd) continue;
    if (normalize(local.localName) !== wanted) continue;
    const candidate = tree.rootNode.descendantForIndex(start, end);
    const candidateIsWrite = candidate.parent?.type === "attribute";
    if (pythonAttributeOwner(candidate, candidateIsWrite)?.id !== owner.id) continue;
    if (!candidateIsWrite) {
      hasDefault = true;
      continue;
    }
    if (pythonInitializerAlwaysWrites(candidate, owner)) return false;
    hasWrite = true;
  }
  return hasDefault && hasWrite;
};
