import { C_SUPPORT, supportForFileWithoutHeaderSample, type LanguageSupport } from "../languages.js";
import { cppMemberInitializerName, cppUsingQualifiedName } from "../languages/definitions/cpp.js";
import type { SyntaxNodeLike, SyntaxTreeLike } from "../languages/types.js";
import { ProjectedSyntaxTree } from "../native/projected-tree.js";
import { receiverSyntaxDeps, cppQualifiedNameSegments } from "../graphs/symbol-graph-detailed/receiver-calls.js";
import { cppOutOfLineDeclaratorName, cppOutOfLineOwnerPath } from "./member-lookup-policies/cpp-receiver.js";
import { sliceText } from "../util/ast.js";
import { buildBloomFilterFromSource, isBloomIdentifierToken, type BloomFilter } from "../util/bloom-filter.js";
import { fileIdentityKey } from "../util/paths.js";
import type { FileId } from "../types.js";
import {
  createLoadingParsedFileProvider,
  ensureParsedContextForIndex,
  rethrowStaleQuerySource,
  tryEnsureParsedContextForIndex,
  withParsedFiles,
} from "./parsed-cache.js";
import {
  cppCallableOwnerPath,
  cppEquivalentCallableBindings,
  cppSelectCallableByCallArity,
  cppSelectCallableBinding,
} from "./cpp-callables.js";
import { getOrBuildScopeIndex } from "./navigation-local.js";
import { moduleLocalDefinitionsNamed } from "./navigation-resolve.js";
import type { ParsedFileContext } from "./parse-context.js";
import { closestContainingScope, fileScopeDefinitionCoversUse } from "./scope-nodes.js";
import { findClosestScopeBinding } from "./scope-lookup.js";
import type { Binding, ScopeIndex } from "./scope-types.js";
import {
  cppUsingDirectiveIsFileOrNamespaceScope,
  cppUsingDirectiveTarget,
  visitCppNamespaceUsingDeclarations,
} from "./scope-binding-policies/cpp-binding.js";
import type { BareNameUse, CppIncludeOffsetMemo } from "./name-resolution-types.js";
import { definitionIdentityKey } from "./reference-context.js";
import { localExportsNamed, reverseReachableModules } from "./reference-query-index.js";
import { SymbolKind, type ModuleIndex, type ProjectIndex, type SymbolDef } from "./types.js";
import { toTreeSitterPosition } from "./shared.js";

const CPP_MEMBER_CONTAINER_TYPES = new Set(["class_specifier", "struct_specifier", "union_specifier"]);
const CPP_FUNCTION_SCOPES: Readonly<Record<string, true>> = {
  function_definition: true,
  lambda_expression: true,
};

function cppTypeIsFunctionLocal(container: SyntaxNodeLike): boolean {
  for (let scope = container.parent; scope; scope = scope.parent) {
    if (CPP_FUNCTION_SCOPES[scope.type]) return true;
  }
  return false;
}

/**
 * Error recovery can drop the namespace and class nodes around a use: inside an `ERROR` subtree, or after a macro
 * that opens a namespace, which turns the namespace into a block that holds function or namespace definitions.
 */
function cppInsideRecoveredSyntax(node: SyntaxNodeLike): boolean {
  for (let current = node.parent; current; current = current.parent) {
    if (current.type === "ERROR") return true;
    const scope = current.type === "function_definition" || current.type === "namespace_definition";
    if (scope && current.parent?.type === "compound_statement") return true;
  }
  return false;
}

export type CppParsedFile = { source: string; tree: SyntaxTreeLike; sup?: LanguageSupport };
type CppParsedFileLoader = (file: string) => Promise<CppParsedFile | null>;

type CppOwnerUse = {
  node: SyntaxNodeLike;
  parsed: ParsedFileContext;
  scope: ScopeIndex;
  report: { ambiguous: boolean } | undefined;
};

type CppResolutionCache = {
  exact: Map<string, Promise<SymbolDef | null>>;
  /** The owner each out-of-line member function definition names, keyed by file and definition offset. */
  memberFunctionOwners: Map<string, Promise<SymbolDef | null>>;
  includeOffsets: CppIncludeOffsetMemo;
  macroSpellings?: WeakMap<ProjectedSyntaxTree, BloomFilter | null>;
};
const resolutionCache = new WeakMap<ProjectIndex, CppResolutionCache>();

function cppResolutionCacheFor(index: ProjectIndex): CppResolutionCache {
  let cache = resolutionCache.get(index);
  if (!cache) {
    cache = { exact: new Map(), memberFunctionOwners: new Map(), includeOffsets: new WeakMap() };
    resolutionCache.set(index, cache);
  }
  return cache;
}

function cppBindingDefinition(file: FileId, binding: Binding): SymbolDef | null {
  if (!binding.def) return null;
  return {
    file,
    localName: binding.name,
    kind: SymbolKind.Function,
    range: binding.def,
    ...(binding.callable ? { callable: binding.callable } : {}),
  };
}

export function resolveCppCallableBindings(
  file: FileId,
  bindings: readonly Binding[],
  node: SyntaxNodeLike,
  source: string,
): SymbolDef | null {
  const target = cppSelectCallableBinding(bindings, node, source, file, file);
  return target ? cppBindingDefinition(file, target) : null;
}

/**
 * Undefined means the lexical binding is not a C++ callable that needs arity
 * selection. Null means no unique target after declaration-site and known-call-arity checks.
 */
export function resolveCppCollidingBinding(
  file: FileId,
  binding: Binding,
  node: SyntaxNodeLike,
  source: string,
): SymbolDef | null | undefined {
  if (binding.kind !== "function") return undefined;
  const collisions = binding.sameScopeFunctionBindings ?? [binding];
  if (collisions.length < 2 && !binding.callable?.signature) return undefined;
  return resolveCppCallableBindings(file, collisions, node, source);
}

/** A using-declaration introduces its target, not a new local definition. */
export function cppUsingDeclarationTarget(binding: Binding, source: string): string | undefined {
  const qualified = binding.node && cppUsingQualifiedName(binding.node);
  return qualified ? cppQualifiedNameSegments(qualified, source).join("::") || undefined : undefined;
}

function addCppFunctionExportTargets(
  index: ProjectIndex,
  moduleEntry: ModuleIndex,
  name: string,
  defs: SymbolDef[],
  seen: Set<string>,
): void {
  const moduleKey = `${fileIdentityKey(moduleEntry.file)}\0${name}`;
  if (seen.has(moduleKey)) return;
  seen.add(moduleKey);
  for (const entry of moduleEntry.exports) {
    if (entry.type === "exportStar" || entry.exportedAs !== name) continue;
    if (entry.type === "local" && entry.target.kind === SymbolKind.Function) {
      const key = definitionIdentityKey(entry.target);
      if (seen.has(key)) continue;
      seen.add(key);
      defs.push(entry.target);
    } else if (entry.type === "reexport") {
      const target = index.byFile.get(fileIdentityKey(entry.fromModule));
      if (target) addCppFunctionExportTargets(index, target, entry.sourceSpecifier, defs, seen);
    }
  }
  for (const imp of moduleEntry.imports) {
    if (imp.kind !== "star" || typeof imp.resolved !== "string") continue;
    const target = index.byFile.get(fileIdentityKey(imp.resolved));
    if (target) addCppFunctionExportTargets(index, target, name, defs, seen);
  }
}

/** Function exports visible as `name` in this module, including include and using-alias targets. */
export function collectVisibleCppFunctionExports(
  index: ProjectIndex,
  sourceModule: ModuleIndex,
  name: string,
): SymbolDef[] {
  const defs: SymbolDef[] = [];
  const seen = new Set<string>();
  addCppFunctionExportTargets(index, sourceModule, name, defs, seen);
  for (const imp of sourceModule.imports) {
    const targetFile = typeof imp.resolved === "string" ? imp.resolved : undefined;
    if (!targetFile) continue;
    const targetModule = index.byFile.get(fileIdentityKey(targetFile));
    if (!targetModule) continue;
    if (imp.kind === "named") {
      if (imp.local === name || imp.imported === name) {
        addCppFunctionExportTargets(index, targetModule, imp.imported, defs, seen);
      }
    }
  }
  return defs;
}

/** A same-file overload enters the visible set at its first declaration, not its definition. */
function visibleCppFunctionExportsAt(
  index: ProjectIndex,
  sourceModule: ModuleIndex,
  defs: SymbolDef[],
  node: SyntaxNodeLike,
  loadParsedFile: (file: string) => CppParsedFile | null,
): SymbolDef[] {
  const sourceKey = fileIdentityKey(sourceModule.file);
  const useStart = node.startIndex;
  const laterInFile = (def: SymbolDef): boolean =>
    fileIdentityKey(def.file) === sourceKey && !fileScopeDefinitionCoversUse("cpp", def.range, useStart);
  if (!defs.some(laterInFile)) return defs;

  const parsed = loadParsedFile(sourceModule.file);
  const support = parsed?.sup ?? supportForFileWithoutHeaderSample(sourceModule.file, index.languageExtensions);
  const scopeIndex =
    parsed && support
      ? getOrBuildScopeIndex(index, sourceModule.file, parsed.source, support, sourceModule, parsed.tree)
      : null;
  return defs.filter((def) => {
    if (!laterInFile(def)) return true;
    const binding = scopeIndex?.all.find(
      (candidate) =>
        candidate.kind === "function" &&
        candidate.def?.start.index === def.range.start.index &&
        candidate.def?.end.index === def.range.end.index,
    );
    return (
      !!binding &&
      cppEquivalentCallableBindings(binding).some(
        (equivalent) => !!equivalent.def && fileScopeDefinitionCoversUse("cpp", equivalent.def, useStart),
      )
    );
  });
}

function localDefForBinding(index: ProjectIndex, file: FileId, binding: Binding): SymbolDef | null {
  const synthesized = cppBindingDefinition(file, binding);
  if (!synthesized) return null;
  const moduleEntry = index.byFile.get(fileIdentityKey(file));
  return (
    moduleEntry?.locals.find(
      (candidate) =>
        candidate.kind === SymbolKind.Function &&
        candidate.range.start.index === binding.def?.start.index &&
        candidate.range.end.index === binding.def?.end.index,
    ) ?? synthesized
  );
}

/**
 * Selects among already-collected C++ function definitions by known call arity,
 * without treating a consumer's source position as a declaration site.
 */
export function resolveCppExportedCallables(
  index: ProjectIndex,
  defs: readonly SymbolDef[],
  node: SyntaxNodeLike,
  source: string,
  loadParsedFile: (file: string) => CppParsedFile | null,
  canonicalNameForDef?: (def: SymbolDef) => string | undefined,
): SymbolDef | null {
  const ownedBindings: Array<{ file: FileId; binding: Binding }> = [];
  const handled = new Set<Binding>();
  const canonicalNames = new Map<Binding, string>();
  const defsByFile = new Map<string, { file: FileId; defs: SymbolDef[] }>();
  for (const def of defs) {
    const fileKey = fileIdentityKey(def.file);
    const group = defsByFile.get(fileKey);
    if (group) group.defs.push(def);
    else defsByFile.set(fileKey, { file: def.file, defs: [def] });
  }
  for (const { file, defs: fileDefs } of defsByFile.values()) {
    const moduleEntry = index.byFile.get(fileIdentityKey(file));
    const parsed = loadParsedFile(file);
    const support = parsed?.sup ?? supportForFileWithoutHeaderSample(file, index.languageExtensions);
    if (!moduleEntry || !parsed || !support) return null;
    const scopeIndex = getOrBuildScopeIndex(index, file, parsed.source, support, moduleEntry, parsed.tree);
    for (const def of fileDefs) {
      const binding = scopeIndex.all.find(
        (candidate) =>
          candidate.kind === "function" &&
          candidate.def?.start.index === def.range.start.index &&
          candidate.def?.end.index === def.range.end.index,
      );
      if (!binding) return null;
      const explicitName = canonicalNameForDef?.(def);
      let canonicalName = explicitName ?? binding.canonicalName;
      if (!explicitName) {
        for (const [qualifiedName, bindings] of scopeIndex.cppQualifiedFunctionBindings) {
          if (!bindings.includes(binding)) continue;
          canonicalName = qualifiedName;
          break;
        }
      }
      for (const equivalent of cppEquivalentCallableBindings(binding)) {
        if (handled.has(equivalent)) continue;
        handled.add(equivalent);
        canonicalNames.set(equivalent, canonicalName);
        ownedBindings.push({ file, binding: equivalent });
      }
    }
  }
  if (!ownedBindings.length) return null;
  // Bindings may come from included headers; the query node is in the consumer.
  // Skip the declaration-site shortcut so coincident offsets cannot bypass arity.
  const selected = cppSelectCallableByCallArity(
    ownedBindings.map((entry) => entry.binding),
    node,
    source,
    canonicalNames,
  );
  if (!selected) return null;
  const owner = ownedBindings.find((entry) => entry.binding === selected);
  return owner ? localDefForBinding(index, owner.file, selected) : null;
}

/**
 * Undefined means this name has no visible C++ function exports. Null means no
 * unique target remains after known-call-arity checks.
 */
export function resolveVisibleCppCallableName(
  index: ProjectIndex,
  sourceModule: ModuleIndex,
  name: string,
  node: SyntaxNodeLike,
  source: string,
  loadParsedFile: (file: string) => CppParsedFile | null,
): SymbolDef | null | undefined {
  const defs = collectVisibleCppFunctionExports(index, sourceModule, name);
  if (!defs.length) return undefined;
  const visibleDefs = visibleCppFunctionExportsAt(index, sourceModule, defs, node, loadParsedFile);
  if (!visibleDefs.length) return undefined;
  return resolveCppExportedCallables(index, visibleDefs, node, source, loadParsedFile);
}

type CppUsingDirective = {
  fileKey: string;
  startIndex: number;
  namespacePath: string[];
  enclosing: string[];
  absolute: boolean;
};

type CachedCppUsingDirectives = { fileKey: string; directives: readonly CppUsingDirective[] };

/**
 * Directives belong to the parsed tree. The star-import closure belongs to the
 * index and module. Bare-name lookup filters those lists per use. Both maps
 * disappear with their key, the same way the per-index WeakMaps in
 * navigation-references.ts do.
 */
const cppUsingDirectivesByTree = new WeakMap<SyntaxTreeLike, CachedCppUsingDirectives>();

const cppStarImportClosureCache = new WeakMap<ProjectIndex, Map<string, readonly ModuleIndex[]>>();

export function cppStarImportClosure(index: ProjectIndex, sourceModule: ModuleIndex): readonly ModuleIndex[] {
  let byModule = cppStarImportClosureCache.get(index);
  if (!byModule) {
    byModule = new Map();
    cppStarImportClosureCache.set(index, byModule);
  }
  const moduleKey = fileIdentityKey(sourceModule.file);
  const cached = byModule.get(moduleKey);
  if (cached) return cached;
  const modules: ModuleIndex[] = [];
  const pending: ModuleIndex[] = [sourceModule];
  const seen = new Set<string>();
  while (pending.length) {
    const current = pending.pop()!;
    const key = fileIdentityKey(current.file);
    if (seen.has(key)) continue;
    seen.add(key);
    modules.push(current);
    for (const imp of current.imports) {
      if (imp.kind !== "star" || typeof imp.resolved !== "string") continue;
      const target = index.byFile.get(fileIdentityKey(imp.resolved));
      if (target) pending.push(target);
    }
  }
  byModule.set(moduleKey, modules);
  return modules;
}

function cppEnclosingNamespace(node: SyntaxNodeLike, source: string, fileKey: string): string[] {
  const nested: string[][] = [];
  let current: SyntaxNodeLike | null = node.parent;
  while (current) {
    if (current.type === "namespace_definition") {
      const name = current.childForFieldName("name");
      if (name) {
        const segments = cppQualifiedNameSegments(name, source);
        if (segments.length) nested.push(segments);
      } else {
        nested.push([`\0anon:${fileKey}:${current.startIndex}`]);
      }
    }
    current = current.parent;
  }
  const path: string[] = [];
  for (let index = nested.length - 1; index >= 0; index -= 1) path.push(...nested[index]!);
  return path;
}

function cppSpelledTypePath(name: string, source: string, outer: SyntaxNodeLike | null | undefined): string {
  if (outer?.type === "template_type") outer = outer.parent;
  for (; outer?.type === "qualified_identifier"; outer = outer.parent) {
    const scope = outer.childForFieldName("scope");
    if (!scope) return `::${name}`;
    name = `${cppQualifiedNameSegments(scope, source).join("::")}::${name}`;
  }
  return name;
}

/**
 * Each export name that a type name or qualifier at `node` can spell, the nearest enclosing namespace first. A path
 * that starts with `::` spells one name.
 */
function* cppSpelledTypeNames(
  module: ModuleIndex,
  node: SyntaxNodeLike,
  source: string,
  name: string,
  typeScope?: SyntaxNodeLike,
): Iterable<string> {
  if (!typeScope && node.type !== "type_identifier") return;
  name = cppSpelledTypePath(name, source, typeScope ? typeScope.parent : node.parent);
  if (name.startsWith("::")) {
    yield name.slice(2);
    return;
  }
  let qualifier = cppEnclosingNamespace(node, source, fileIdentityKey(module.file)).join("::");
  while (qualifier) {
    yield `${qualifier}::${name}`;
    qualifier = qualifier.slice(0, Math.max(0, qualifier.lastIndexOf("::")));
  }
  yield name;
}

/** An opaque replacement list can spell a reference, but cannot prove its binding. */
export function cppMacroMayName(index: ProjectIndex, { tree, sup }: ParsedFileContext, name: string): boolean {
  if (!(tree instanceof ProjectedSyntaxTree)) return false;
  const spellings = (cppResolutionCacheFor(index).macroSpellings ??= new WeakMap());
  let filter = spellings.get(tree);
  if (filter === undefined) {
    const { kindIds, kinds, parentIds } = tree.columns;
    const argumentKind = kinds.indexOf("preproc_arg");
    let bodies: string[] | undefined;
    for (
      let id = argumentKind < 0 ? -1 : kindIds.indexOf(argumentKind);
      id >= 0;
      id = kindIds.indexOf(argumentKind, id + 1)
    ) {
      const parent = kinds[kindIds[parentIds[id]!]!];
      if (parent === "preproc_def" || parent === "preproc_function_def") (bodies ??= []).push(tree.nodeById(id)!.text);
    }
    filter = bodies ? buildBloomFilterFromSource(bodies.join("\n"), sup) : null;
    spellings.set(tree, filter);
  }
  return !!filter?.mightContain(name);
}

/** A recovered callable can also have a namespace_identifier token; only a namespace declares this name. */
export function cppIsNamespaceDeclarationName(node: SyntaxNodeLike): boolean {
  if (node.type !== "namespace_identifier") return false;
  let name = node;
  while (name.parent?.type === "nested_namespace_specifier") name = name.parent;
  const declaration = name.parent;
  return declaration?.type === "namespace_definition" && declaration.childForFieldName("name")?.id === name.id;
}

/** A type name or qualifier may name an export even when positioned lookup does not prove it. */
export function cppTypeMayNameVisibleExport(
  index: ProjectIndex,
  module: ModuleIndex,
  node: SyntaxNodeLike,
  source: string,
  name: string,
  matches: (definition: SymbolDef) => boolean,
  typeScope?: SyntaxNodeLike,
): boolean {
  for (const spelled of cppSpelledTypeNames(module, node, source, name, typeScope)) {
    if (collectVisibleCppExportTargets(index, module, spelled).some(matches)) return true;
  }
  return false;
}

/**
 * Whether an unqualified name at `node` can find a member type through a class before any namespace-scope name: inside a
 * class body, or in a member function defined outside its class.
 */
function cppNameSeesClassScope(node: SyntaxNodeLike, source: string, support: LanguageSupport): boolean {
  for (let current = node.parent; current; current = current.parent) {
    if (CPP_MEMBER_CONTAINER_TYPES.has(current.type)) return true;
  }
  return !!cppOutOfLineOwnerPath(node, source, support, receiverSyntaxDeps);
}

/** Whether a qualified path has no scope before the type name, as in `Inner::make()` against `A::Inner::make()`. */
function cppTypeScopeIsBare(typeScope: SyntaxNodeLike): boolean {
  let outer = typeScope.parent;
  if (outer?.type === "template_type") outer = outer.parent;
  return outer?.type !== "qualified_identifier";
}

/**
 * Whether the qualifier `name` that `typeScope` spells names an indexed export. Callers ask this after the renamed type
 * failed to match, so the export is another entity. A bare name inside a class scope can find a member type first, so
 * it names no export here.
 */
export function cppQualifierNamesVisibleExport(
  index: ProjectIndex,
  module: ModuleIndex,
  node: SyntaxNodeLike,
  source: string,
  name: string,
  support: LanguageSupport,
  typeScope: SyntaxNodeLike,
): boolean {
  if (cppTypeScopeIsBare(typeScope) && cppNameSeesClassScope(node, source, support)) return false;
  for (const spelled of cppSpelledTypeNames(module, node, source, name, typeScope)) {
    if (collectVisibleCppExportTargets(index, module, spelled).length) return true;
  }
  return false;
}

const CPP_TYPE_SPECIFIERS = new Set([...CPP_MEMBER_CONTAINER_TYPES, "enum_specifier"]);

/** Whether `item`, a declaration in a class or namespace body, declares a type named `name`. */
function cppItemDeclaresType(item: SyntaxNodeLike, name: string): boolean {
  if (item.type === "alias_declaration") return item.childForFieldName("name")?.text === name;
  const holdsSpecifier = item.type === "field_declaration" || item.type === "declaration";
  const specifier = holdsSpecifier ? item.childForFieldName("type") : item;
  return !!specifier && CPP_TYPE_SPECIFIERS.has(specifier.type) && specifier.childForFieldName("name")?.text === name;
}

/** The class, struct, union or namespace that `def` names, found from its name position. */
function cppScopeNodeForDefinition(tree: SyntaxTreeLike, def: SymbolDef): SyntaxNodeLike | null {
  const position = toTreeSitterPosition(def.range.start);
  let current: SyntaxNodeLike | null = tree.rootNode.descendantForPosition(position, position);
  for (; current; current = current.parent) {
    if (!CPP_MEMBER_CONTAINER_TYPES.has(current.type) && current.type !== "namespace_definition") continue;
    const nameNode = current.childForFieldName("name");
    if (nameNode?.startPosition.row === position.row && nameNode.startPosition.column === position.column) {
      return current;
    }
  }
  return null;
}

/** The scope that declares a type: its `::` path, and where the name of the enclosing class sits when a class declares it. */
export type CppDeclaringScope = { path: string; className?: { row: number; column: number } };

export function cppDeclaringScope(declarationName: SyntaxNodeLike): CppDeclaringScope {
  const path = cppCallableOwnerPath(declarationName);
  let current: SyntaxNodeLike | null = declarationName.parent;
  const introducesClass = !!current && CPP_MEMBER_CONTAINER_TYPES.has(current.type);
  const scopePath = introducesClass ? path.slice(0, Math.max(0, path.lastIndexOf("::"))) : path;
  if (introducesClass) current = current?.parent ?? null;
  for (; current && current.type !== "namespace_definition"; current = current.parent) {
    if (!CPP_MEMBER_CONTAINER_TYPES.has(current.type)) continue;
    const className = current.childForFieldName("name")?.startPosition;
    return className ? { path: scopePath, className } : { path: scopePath };
  }
  return { path: scopePath };
}

/** The nearest named class owns the member, even if a field is in an anonymous aggregate. */
export function cppNamedMemberOwner(name: SyntaxNodeLike): SyntaxNodeLike | null {
  for (let owner = name.parent; owner && owner.type !== "namespace_definition"; owner = owner.parent) {
    if (CPP_MEMBER_CONTAINER_TYPES.has(owner.type) && owner.childForFieldName("name")) return owner;
  }
  return null;
}

/**
 * `class API W;` parses like an object declaration. Only its bare, single declarator makes
 * the token ambiguous: an initializer, pointer, array, or additional declarator proves a variable.
 */
function cppPossibleDecoratedForward(name: SyntaxNodeLike, normalize: LanguageSupport["normalizeIdentifier"]): boolean {
  if (name.type !== "identifier") return false;
  const declaration = name.parent;
  if (declaration?.type !== "declaration" || declaration.childForFieldName("declarator")?.id !== name.id) return false;
  const specifier = declaration.childForFieldName("type");
  if (!specifier || !CPP_MEMBER_CONTAINER_TYPES.has(specifier.type) || specifier.childForFieldName("body"))
    return false;
  const tag = specifier.childForFieldName("name");
  if (tag?.type !== "type_identifier" || normalize(tag.text) === normalize(name.text)) return false;
  for (let index = 0; ; index += 1) {
    const child = declaration.child(index);
    if (!child) return true;
    if (child.type === ",") return false;
  }
}

function cppClassSpecifier(name: SyntaxNodeLike): SyntaxNodeLike | null {
  const head = name.parent?.type === "template_type" ? name.parent : name;
  const specifier = head.parent;
  if (!specifier || !CPP_MEMBER_CONTAINER_TYPES.has(specifier.type)) return null;
  return specifier.childForFieldName("name")?.id === head.id ? specifier : null;
}

/** A separately indexed declaration that may name the same C++ type or namespace. */
export async function cppUnprovenDeclarationCounterpart(
  index: ProjectIndex,
  definition: SymbolDef,
  name: SyntaxNodeLike,
  parsed: ParsedFileContext,
  mode?: "tagged-only",
): Promise<{ unprovenFile: FileId } | undefined> {
  if (mode) return;
  const normalize = parsed.sup.normalizeIdentifier;
  const fromVariable = definition.kind === SymbolKind.Variable && cppPossibleDecoratedForward(name, normalize);
  const specifier = definition.kind === SymbolKind.Class ? cppClassSpecifier(name) : null;
  const namespace = cppIsNamespaceDeclarationName(name);
  if (!fromVariable && !specifier && !namespace) return;
  const ownIsForward = !!specifier && !specifier.childForFieldName("body");
  const mayMatch = (other: SymbolDef, node: SyntaxNodeLike): boolean => {
    if (other.kind === SymbolKind.Variable) return !fromVariable && cppPossibleDecoratedForward(node, normalize);
    if (other.kind !== SymbolKind.Class) return false;
    const tag = cppClassSpecifier(node);
    return !!tag && (fromVariable || ownIsForward || !tag.childForFieldName("body"));
  };
  const file = definition.file;
  const key = fileIdentityKey(file);
  const module = index.byFile.get(key);
  if (!module) return;
  if (namespace) {
    // Use the index's qualified spelling to exclude same-named namespaces in another scope.
    const own = module.exports.find((exp) => exp.type === "local" && exp.target.range.start.index === name.startIndex);
    if (own?.type !== "local") return { unprovenFile: file };
    const other = localExportsNamed(index, own.exportedAs).find(
      ({ entry }) => entry !== own && entry.target.kind === SymbolKind.Class,
    );
    return other && { unprovenFile: other.module.file };
  }
  const owner = normalize(cppDeclaringScope(name).path);
  let ownNamespace: string | undefined;
  for (const candidate of moduleLocalDefinitionsNamed(index, file, definition.localName)) {
    if (candidate.range.start.index === definition.range.start.index) continue;
    if (candidate.kind !== SymbolKind.Class && candidate.kind !== SymbolKind.Variable) continue;
    const position = toTreeSitterPosition(candidate.range.start);
    const other = parsed.tree.rootNode.descendantForPosition(position, position);
    if (!mayMatch(candidate, other) || normalize(cppDeclaringScope(other).path) !== owner) continue;
    ownNamespace ??= normalize(cppEnclosingNamespace(name, parsed.source, key).join("::"));
    if (normalize(cppEnclosingNamespace(other, parsed.source, key).join("::")) !== ownNamespace) continue;
    if (!definition.functionScoped && !definition.isMember && !candidate.functionScoped && !candidate.isMember)
      return { unprovenFile: file };
    const scope = getOrBuildScopeIndex(index, file, parsed.source, parsed.sup, module, parsed.tree);
    let own = closestContainingScope(scope, name);
    let peer = closestContainingScope(scope, other);
    while (own?.kind === "type") own = own.parent;
    while (peer?.kind === "type") peer = peer.parent;
    if (own === peer) return { unprovenFile: file };
  }
  if (definition.functionScoped || definition.isMember) return;

  const qualified = owner ? `${owner}::${definition.localName}` : definition.localName;
  for (const { module: candidateModule, entry } of localExportsNamed(index, normalize(qualified))) {
    if (
      candidateModule === module ||
      (entry.target.kind !== SymbolKind.Class && entry.target.kind !== SymbolKind.Variable)
    )
      continue;
    // Either inclusion direction puts both declarations in the same translation unit.
    const sameTranslationUnit =
      cppStarImportClosure(index, module).includes(candidateModule) ||
      cppStarImportClosure(index, candidateModule).includes(module);
    if (!sameTranslationUnit) continue;
    const candidate = await tryEnsureParsedContextForIndex(index, candidateModule.file);
    if (!candidate || candidate.sup.id !== parsed.sup.id) continue;
    const position = toTreeSitterPosition(entry.target.range.start);
    const other = candidate.tree.rootNode.descendantForPosition(position, position);
    if (!mayMatch(entry.target, other) || normalize(cppDeclaringScope(other).path) !== owner) continue;
    ownNamespace ??= normalize(cppEnclosingNamespace(name, parsed.source, key).join("::"));
    const candidateNamespace = cppEnclosingNamespace(other, candidate.source, fileIdentityKey(candidateModule.file));
    if (normalize(candidateNamespace.join("::")) === ownNamespace) return { unprovenFile: candidateModule.file };
  }
}

/** Whether `def` is the class that `declaring` names, however the path to it was spelled. */
function cppDefinitionIsDeclaringClass(def: SymbolDef, declaringFile: FileId, declaring: CppDeclaringScope): boolean {
  if (!declaring.className || fileIdentityKey(def.file) !== fileIdentityKey(declaringFile)) return false;
  const at = toTreeSitterPosition(def.range.start);
  return at.row === declaring.className.row && at.column === declaring.className.column;
}

/**
 * Whether the owner that a qualified type path spells is an indexed class or namespace that declares a member type
 * named `name` itself. A class finds its own member before an inherited one and a namespace its own before one it
 * nominates, so the path names that member, unless the owner is the scope that declares the renamed type. A using
 * declaration or an alias can reach that scope under another spelling, so each owner definition is compared too.
 */
export async function cppQualifierOwnerDeclaresType(
  index: ProjectIndex,
  module: ModuleIndex,
  node: SyntaxNodeLike,
  source: string,
  name: string,
  typeScope: SyntaxNodeLike,
  declaring: CppDeclaringScope,
  declaringFile: FileId,
): Promise<boolean> {
  if (cppTypeScopeIsBare(typeScope)) return false;
  for (const spelled of cppSpelledTypeNames(module, node, source, name, typeScope)) {
    const separator = spelled.lastIndexOf("::");
    if (separator < 0) continue;
    const owner = spelled.slice(0, separator);
    if (owner === declaring.path) return false;
    const owners = collectVisibleCppExportTargets(index, module, owner);
    if (!owners.length) continue;
    for (const def of owners) {
      if (cppDefinitionIsDeclaringClass(def, declaringFile, declaring)) return false;
      const parsed = await ensureParsedContextForIndex(index, def.file).catch((error: unknown) => {
        rethrowStaleQuerySource(error);
        return null;
      });
      const body = parsed ? cppScopeNodeForDefinition(parsed.tree, def)?.childForFieldName("body") : null;
      if (!body?.namedChildren.some((item) => cppItemDeclaresType(item, name))) return false;
    }
    return true;
  }
  return false;
}

/** The `::` path of the class, struct or union that a declaration name introduces. Its member functions carry it as owner. */
export function cppClassOwnerPath(declarationName: SyntaxNodeLike): string | undefined {
  const specifier = declarationName.parent;
  if (!specifier || !CPP_MEMBER_CONTAINER_TYPES.has(specifier.type)) return undefined;
  return cppCallableOwnerPath(declarationName);
}

/** The function that a qualified path calls when the whole path is the callee of a call: `make` in `A::B::make()`. */
export function cppQualifiedCalleeName(typeScope: SyntaxNodeLike): SyntaxNodeLike | null {
  let path = typeScope;
  while (path.parent?.type === "qualified_identifier") path = path.parent;
  const call = path.parent;
  if (call?.type !== "call_expression" || call.childForFieldName("function")?.id !== path.id) return null;
  let name: SyntaxNodeLike | null = path;
  while (name?.type === "qualified_identifier") name = name.childForFieldName("name");
  return name?.type === "identifier" ? name : null;
}

/**
 * A type that the index records but does not export can share a qualifier's spelling with a namespace type.
 * A failed qualified lookup does not prove which type that spelling names.
 */
export function cppIncludesDeclareUnexportedType(
  index: ProjectIndex,
  module: ModuleIndex,
  name: string,
  support: LanguageSupport,
): boolean {
  const canonical = support.normalizeIdentifier(name);
  return cppStarImportClosure(index, module).some((entry) =>
    entry.locals.some(
      (local) =>
        !local.isMember &&
        (local.kind === SymbolKind.Class || local.kind === SymbolKind.TypeAlias) &&
        support.normalizeIdentifier(local.localName) === canonical &&
        !entry.exports.some(
          (published) =>
            published.type === "local" && definitionIdentityKey(published.target) === definitionIdentityKey(local),
        ),
    ),
  );
}

/** Unscanned indirect includers can mention the type even when indexed imports cannot bind it. */
export function* cppUnscannedTypeUseFiles(
  index: ProjectIndex,
  definitionFile: FileId,
  scannedKeys: ReadonlySet<string>,
  name: string,
  languageId: string,
): Iterable<FileId> {
  if (!index.referenceCandidates) return;
  const canProbeName = isBloomIdentifierToken(name);
  for (const { file } of reverseReachableModules(index, [definitionFile], { throughImports: true }).modules) {
    const key = fileIdentityKey(file);
    if (scannedKeys.has(key)) continue;
    const filter = index.bloomFilters?.get(key);
    if (filter && canProbeName && !filter.mightContain(name)) continue;
    const candidateLanguage = supportForFileWithoutHeaderSample(file, index.languageExtensions)?.id;
    // An unmapped .h may be C++; do not sample its text just to report a possibility.
    if (candidateLanguage === languageId || (candidateLanguage === C_SUPPORT.id && /\.h$/iu.test(file))) yield file;
  }
}

function cppNamespaceIsPrefix(prefix: readonly string[], path: readonly string[]): boolean {
  if (prefix.length > path.length) return false;
  for (let index = 0; index < prefix.length; index += 1) {
    if (prefix[index] !== path[index]) return false;
  }
  return true;
}

function cppUsingDirectiveFromNode(node: SyntaxNodeLike, source: string, fileKey: string): CppUsingDirective | null {
  const target = cppUsingDirectiveTarget(node);
  if (!target) return null;
  const namespacePath =
    target.type === "identifier" || target.type === "namespace_identifier" || target.type === "type_identifier"
      ? [target.text.trim()]
      : cppQualifiedNameSegments(target, source);
  if (!namespacePath.length || namespacePath.some((segment) => segment.length === 0)) return null;
  return {
    fileKey,
    startIndex: node.startIndex,
    namespacePath,
    enclosing: cppEnclosingNamespace(node, source, fileKey),
    absolute: target.child(0)?.type === "::",
  };
}

/** A block using-directive may nominate a name even when positioned lookup does not place it. */
export function cppBlockUsingMayName(
  index: ProjectIndex,
  module: ModuleIndex,
  node: SyntaxNodeLike,
  source: string,
  name: string,
  matches: (definition: SymbolDef) => boolean,
  typeScope?: SyntaxNodeLike,
): boolean {
  if (typeScope) {
    name = cppSpelledTypePath(name, source, typeScope.parent);
    if (name.startsWith("::")) return false;
  } else {
    const spelling = node.parent?.type === "template_type" ? node.parent : node;
    if (spelling.parent?.type === "qualified_identifier") return false;
  }
  for (let scope = node.parent; scope; scope = scope.parent) {
    if (scope.type !== "compound_statement") continue;
    for (const directive of scope.namedChildren) {
      if (directive.startIndex >= node.startIndex) break;
      const target = cppUsingDirectiveTarget(directive);
      if (!target) continue;
      const nominated = cppQualifiedNameSegments(target, source);
      if (!nominated.length) continue;
      const qualifiedName = `${nominated.join("::")}::${name}`;
      if (collectVisibleCppExportTargets(index, module, qualifiedName).some(matches)) return true;
      if (target.child(0)?.type === "::") continue;
      const enclosing = cppEnclosingNamespace(directive, source, fileIdentityKey(module.file));
      while (enclosing.length) {
        if (collectVisibleCppExportTargets(index, module, `${enclosing.join("::")}::${qualifiedName}`).some(matches)) {
          return true;
        }
        enclosing.pop();
      }
    }
  }
  return false;
}

/** `using Base::f` in a class can name an instance member that positioned static lookup does not place. */
export function cppClassUsingMayNameMember(
  module: ModuleIndex,
  node: SyntaxNodeLike,
  source: string,
  owner: string,
): boolean {
  const path = node.parent;
  if (path?.type !== "qualified_identifier" || path.childForFieldName("name")?.id !== node.id) return false;
  const scope = path.childForFieldName("scope");
  if (!scope) return false;
  let qualified = path;
  while (qualified.parent?.type === "qualified_identifier") qualified = qualified.parent;
  const directive = qualified.parent;
  if (directive?.type !== "using_declaration" || directive.parent?.type !== "field_declaration_list") return false;
  const name = cppQualifiedNameSegments(scope, source).join("::");
  for (const spelled of cppSpelledTypeNames(module, scope, source, name, path)) {
    if (spelled === owner) return true;
  }
  return false;
}

function cppUsingDirectivesForFile(
  tree: SyntaxTreeLike,
  source: string,
  fileKey: string,
): readonly CppUsingDirective[] {
  const cached = cppUsingDirectivesByTree.get(tree);
  if (cached?.fileKey === fileKey) return cached.directives;
  const directives: CppUsingDirective[] = [];
  visitCppNamespaceUsingDeclarations(tree.rootNode, (node) => {
    const directive = cppUsingDirectiveFromNode(node, source, fileKey);
    if (directive) directives.push(directive);
    return false;
  });
  cppUsingDirectivesByTree.set(tree, { fileKey, directives });
  return directives;
}

function addCppNamedExportTargets(
  index: ProjectIndex,
  moduleEntry: ModuleIndex,
  name: string,
  defs: SymbolDef[],
  seen: Set<string>,
  omitReexportsIn?: ModuleIndex,
): void {
  const moduleKey = `${fileIdentityKey(moduleEntry.file)}\0${name}`;
  if (seen.has(moduleKey)) return;
  seen.add(moduleKey);
  for (const entry of moduleEntry.exports) {
    if (entry.type === "exportStar" || entry.exportedAs !== name) continue;
    if (entry.type === "local") {
      const key = definitionIdentityKey(entry.target);
      if (seen.has(key)) continue;
      seen.add(key);
      defs.push(entry.target);
    } else if (entry.type === "reexport" && moduleEntry !== omitReexportsIn) {
      const target = index.byFile.get(fileIdentityKey(entry.fromModule));
      if (target) addCppNamedExportTargets(index, target, entry.sourceSpecifier, defs, seen, omitReexportsIn);
    }
  }
  for (const imp of moduleEntry.imports) {
    if (imp.kind !== "star" || typeof imp.resolved !== "string") continue;
    const target = index.byFile.get(fileIdentityKey(imp.resolved));
    if (target) addCppNamedExportTargets(index, target, name, defs, seen, omitReexportsIn);
  }
}

function collectVisibleCppExportTargets(
  index: ProjectIndex,
  sourceModule: ModuleIndex,
  name: string,
  ignorePositionlessLocalReexports = false,
): SymbolDef[] {
  const defs: SymbolDef[] = [];
  const seen = new Set<string>();
  const omitReexportsIn = ignorePositionlessLocalReexports ? sourceModule : undefined;
  addCppNamedExportTargets(index, sourceModule, name, defs, seen, omitReexportsIn);
  for (const imp of sourceModule.imports) {
    if (imp.kind !== "named" || typeof imp.resolved !== "string") continue;
    if (imp.local !== name && imp.imported !== name) continue;
    const targetModule = index.byFile.get(fileIdentityKey(imp.resolved));
    if (targetModule) addCppNamedExportTargets(index, targetModule, imp.imported, defs, seen, omitReexportsIn);
  }
  return defs;
}

function cppIncludeSpec(pathNode: SyntaxNodeLike): { text: string; form: "literal" | "angle" } | undefined {
  const raw = pathNode.text.trim();
  if (pathNode.type === "string_literal" && raw.length >= 2) return { text: raw.slice(1, -1), form: "literal" };
  if (pathNode.type === "system_lib_string" && raw.length >= 2) return { text: raw.slice(1, -1), form: "angle" };
  return undefined;
}

/**
 * The earliest offset in the use file at which each file enters the translation unit through
 * an `#include`, directly or transitively. A file reached only through an include whose target
 * cannot be read from the source (a macro include) is absent.
 */
export function cFamilyIncludeEntryOffsets(
  index: ProjectIndex,
  sourceModule: ModuleIndex,
  tree: SyntaxTreeLike,
  memo = cppResolutionCacheFor(index).includeOffsets,
): ReadonlyMap<string, number> {
  const cached = memo.get(tree);
  if (cached) return cached;
  const offsets = new Map<string, number>();
  const visit = (current: SyntaxNodeLike): void => {
    if (current.type === "preproc_include") {
      const pathNode = current.childForFieldName("path");
      const spec = pathNode ? cppIncludeSpec(pathNode) : undefined;
      if (!spec) return;
      for (const imp of sourceModule.imports) {
        if (imp.kind !== "star" || imp.from !== spec.text || typeof imp.resolved !== "string") continue;
        if (imp.includeForm && imp.includeForm !== spec.form) continue;
        const target = index.byFile.get(fileIdentityKey(imp.resolved));
        if (!target) continue;
        // Document order: the first include to reach a file is its earliest entry.
        for (const reached of cppStarImportClosure(index, target)) {
          const key = fileIdentityKey(reached.file);
          if (!offsets.has(key)) offsets.set(key, current.startIndex);
        }
      }
      return;
    }
    for (const child of current.namedChildren) visit(child);
  };
  visit(tree.rootNode);
  memo.set(tree, offsets);
  return offsets;
}

type CppNamespaceAlias = {
  startIndex: number;
  name: string;
  target: readonly string[];
  enclosing: readonly string[];
  /** False inside a function or class: those aliases are block-scope, not namespace members. */
  namespaceScope: boolean;
};

type CachedCppNamespaceAliases = { fileKey: string; aliases: readonly CppNamespaceAlias[] };

const cppNamespaceAliasesByTree = new WeakMap<SyntaxTreeLike, CachedCppNamespaceAliases>();

function cppNamespaceAliasTargetSegments(node: SyntaxNodeLike, source: string): string[] | null {
  const name = node.childForFieldName("name");
  for (const child of node.namedChildren) {
    if (name && child.startIndex === name.startIndex && child.endIndex === name.endIndex) continue;
    if (
      child.type !== "namespace_identifier" &&
      child.type !== "nested_namespace_specifier" &&
      child.type !== "splice_specifier"
    ) {
      continue;
    }
    const segments = cppQualifiedNameSegments(child, source);
    if (segments.length) return segments;
  }
  return null;
}

function collectCppNamespaceAliases(root: SyntaxNodeLike, source: string, fileKey: string): CppNamespaceAlias[] {
  const aliases: CppNamespaceAlias[] = [];
  const visit = (node: SyntaxNodeLike): void => {
    if (node.type === "namespace_alias_definition") {
      const nameNode = node.childForFieldName("name");
      const name = nameNode ? sliceText(nameNode, source) : "";
      const target = cppNamespaceAliasTargetSegments(node, source);
      if (name && target) {
        aliases.push({
          startIndex: node.startIndex,
          name,
          target,
          enclosing: cppEnclosingNamespace(node, source, fileKey),
          namespaceScope: cppUsingDirectiveIsFileOrNamespaceScope(node),
        });
      }
    }
    for (const child of node.namedChildren) visit(child);
  };
  visit(root);
  return aliases;
}

function cppNamespaceAliasesForTree(
  tree: SyntaxTreeLike,
  source: string,
  fileKey: string,
): readonly CppNamespaceAlias[] {
  const cached = cppNamespaceAliasesByTree.get(tree);
  if (cached?.fileKey === fileKey) return cached.aliases;
  const aliases = collectCppNamespaceAliases(tree.rootNode, source, fileKey);
  cppNamespaceAliasesByTree.set(tree, { fileKey, aliases });
  return aliases;
}

function sameNamespacePath(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((segment, index) => segment === right[index]);
}

/** A block-scope alias hides namespace aliases. The innermost preceding alias wins. */
function cppBlockNamespaceAliasTarget(
  node: SyntaxNodeLike,
  source: string,
  name: string,
  useStart: number,
): readonly string[] | undefined {
  for (let current = node.parent; current; current = current.parent) {
    if (current.type !== "compound_statement") continue;
    let found: readonly string[] | undefined;
    for (const child of current.namedChildren) {
      if (child.type !== "namespace_alias_definition" || child.startIndex >= useStart) continue;
      const nameNode = child.childForFieldName("name");
      if (!nameNode || sliceText(nameNode, source) !== name) continue;
      const target = cppNamespaceAliasTargetSegments(child, source);
      if (target) found = target;
    }
    if (found) return found;
  }
  return undefined;
}

type CppAliasFile = {
  module: ModuleIndex;
  aliases: readonly CppNamespaceAlias[];
  /** Position in the use file, or undefined when a declaration is not yet visible. */
  positionOf: (startIndex: number) => number | undefined;
};

/**
 * Latest visible namespace-scope alias of `name` in `enclosing`. A later declaration in the
 * translation unit wins; two aliases at the same position with different targets are ambiguous.
 */
function cppNamespaceScopeAliasTarget(
  files: readonly CppAliasFile[],
  enclosing: readonly string[],
  name: string,
): readonly string[] | null | undefined {
  let best: { position: number; tie: number; target: readonly string[] } | undefined;
  let ambiguous = false;
  for (const file of files) {
    for (const alias of file.aliases) {
      if (!alias.namespaceScope || alias.name !== name || !sameNamespacePath(alias.enclosing, enclosing)) continue;
      const position = file.positionOf(alias.startIndex);
      if (position === undefined) continue;
      if (!best || position > best.position || (position === best.position && alias.startIndex > best.tie)) {
        best = { position, tie: alias.startIndex, target: alias.target };
        ambiguous = false;
      } else if (
        position === best.position &&
        alias.startIndex === best.tie &&
        alias.target.join("::") !== best.target.join("::")
      ) {
        ambiguous = true;
      }
    }
  }
  if (ambiguous) return null;
  return best?.target;
}

/** A namespace or type declared in this scope hides names in every outer namespace. */
function cppNamespaceScopeOwnerPath(
  files: readonly CppAliasFile[],
  enclosing: readonly string[],
  name: string,
): readonly string[] | undefined {
  const path = [...enclosing, name];
  const qualified = path.join("::");
  for (const file of files) {
    for (const entry of file.module.exports) {
      if (entry.type !== "local" || entry.exportedAs !== qualified) continue;
      if (entry.target.kind !== SymbolKind.Class && entry.target.kind !== SymbolKind.TypeAlias) continue;
      const start = entry.target.range.start.index;
      if (start !== undefined && file.positionOf(start) !== undefined) return path;
    }
  }
  return undefined;
}

/**
 * Find the first qualifier where it is used: a block alias, then namespace aliases,
 * nested namespaces, and type names in the enclosing namespaces, innermost first.
 * Undefined means no binding was found; null means an ambiguous or cyclic alias.
 */
export function cppQualifiedNameThroughVisiblePrefix(
  index: ProjectIndex,
  sourceModule: ModuleIndex,
  name: string,
  node: SyntaxNodeLike,
  source: string,
  tree: SyntaxTreeLike,
  loadParsedFile: (file: string) => CppParsedFile | null,
  includeOffsets?: CppIncludeOffsetMemo,
): string | null | undefined {
  if (!name.includes("::")) return undefined;
  let qualifiedNode = node;
  while (qualifiedNode.parent?.type === "qualified_identifier") qualifiedNode = qualifiedNode.parent;
  const absolute =
    name.startsWith("::") ||
    (qualifiedNode.type === "qualified_identifier" && source.startsWith("::", qualifiedNode.startIndex));
  const segments = name.split("::").filter(Boolean);
  if (segments.length < 2) return undefined;
  // Do not read visible headers for a standard-library member path.
  if (segments[0] === "std") return segments.join("::");

  const useFileKey = fileIdentityKey(sourceModule.file);
  const useStart = node.startIndex;
  const useNamespace = cppEnclosingNamespace(node, source, useFileKey);
  const files: CppAliasFile[] = [
    {
      module: sourceModule,
      aliases: cppNamespaceAliasesForTree(tree, source, useFileKey),
      positionOf: (startIndex) => (startIndex < useStart ? startIndex : undefined),
    },
  ];
  let entryOffsets: ReadonlyMap<string, number> | undefined;
  for (const moduleEntry of cppStarImportClosure(index, sourceModule)) {
    const fileKey = fileIdentityKey(moduleEntry.file);
    if (fileKey === useFileKey) continue;
    const parsed = loadParsedFile(moduleEntry.file);
    if (!parsed?.tree) continue;
    entryOffsets ??= cFamilyIncludeEntryOffsets(index, sourceModule, tree, includeOffsets);
    const entry = entryOffsets.get(fileKey);
    files.push({
      module: moduleEntry,
      aliases: cppNamespaceAliasesForTree(parsed.tree, parsed.source, fileKey),
      positionOf: () => (entry !== undefined && entry < useStart ? entry : undefined),
    });
  }

  const firstBinding = (segment: string): { path: readonly string[]; alias: boolean } | null | undefined => {
    if (!absolute) {
      const block = cppBlockNamespaceAliasTarget(node, source, segment, useStart);
      if (block) return { path: block, alias: true };
    }
    for (let length = absolute ? 0 : useNamespace.length; length >= 0; length -= 1) {
      const enclosing = useNamespace.slice(0, length);
      const alias = cppNamespaceScopeAliasTarget(files, enclosing, segment);
      if (alias === null) return null;
      if (alias) return { path: alias, alias: true };
      const owner = cppNamespaceScopeOwnerPath(files, enclosing, segment);
      if (owner) return { path: owner, alias: false };
    }
    return undefined;
  };

  const expandPrefix = (prefix: readonly string[], seen: Set<string>): readonly string[] | null | undefined => {
    let resolved: string[] = [];
    let bound = false;
    for (const segment of prefix) {
      let alias: readonly string[] | null | undefined;
      if (!resolved.length) {
        const first = firstBinding(segment);
        if (first === null) return null;
        if (first && !first.alias) {
          resolved = [...first.path];
          bound = true;
          continue;
        }
        alias = first?.path;
      } else {
        alias = cppNamespaceScopeAliasTarget(files, resolved, segment);
      }
      if (alias === null) return null;
      if (!alias) {
        resolved.push(segment);
        continue;
      }
      const key = `${resolved.join("::")}\0${segment}`;
      if (seen.has(key)) return null;
      seen.add(key);
      bound = true;
      const nested = expandPrefix(alias, seen);
      if (nested === null) return null;
      resolved = [...(nested ?? alias)];
    }
    return bound ? resolved : undefined;
  };

  const expanded = expandPrefix(segments.slice(0, -1), new Set());
  if (expanded === null) return null;
  if (!expanded) return undefined;
  return [...expanded, segments[segments.length - 1]!].join("::");
}

/**
 * Bare lookup through `using namespace`. Undefined means no directive nominates
 * this name. Null means more than one viable candidate, or the candidate could
 * not be proved unique. Positioned receiver types also read block-scope directives.
 */
export function resolveCppUsingDirectiveName(
  index: ProjectIndex,
  sourceModule: ModuleIndex,
  name: string,
  node: SyntaxNodeLike,
  { source, tree }: CppParsedFile,
  loadParsedFile: (file: string) => CppParsedFile | null,
  includeOffsets?: CppIncludeOffsetMemo,
  typeVisible?: (def: SymbolDef) => boolean,
  minimumNamespaceDepth = 0,
): SymbolDef | null | undefined {
  if (!name || name.includes("::")) return undefined;
  const useFileKey = fileIdentityKey(sourceModule.file);
  const useNamespace = cppEnclosingNamespace(node, source, useFileKey);
  const directives: CppUsingDirective[] = [];
  let entryOffsets: ReadonlyMap<string, number> | undefined;
  for (const moduleEntry of cppStarImportClosure(index, sourceModule)) {
    if (moduleEntry.cppNamespaceUsingDirectiveAbsent) continue;
    const fileKey = fileIdentityKey(moduleEntry.file);
    if (fileKey !== useFileKey) {
      entryOffsets ??= cFamilyIncludeEntryOffsets(index, sourceModule, tree, includeOffsets);
      const entry = entryOffsets.get(fileKey);
      // Do not load an indexed header whose first visible include is after this use.
      if (entry !== undefined && entry >= node.startIndex) continue;
    }
    const parsed = loadParsedFile(moduleEntry.file);
    if (!parsed?.tree) continue;
    directives.push(...cppUsingDirectivesForFile(parsed.tree, parsed.source, fileKey));
  }
  if (typeVisible) {
    for (let scope = node.parent; scope; scope = scope.parent) {
      if (scope.type !== "compound_statement") continue;
      for (const child of scope.namedChildren) {
        if (child.startIndex >= node.startIndex) break;
        const directive = cppUsingDirectiveFromNode(child, source, useFileKey);
        if (directive) directives.push(directive);
      }
    }
  }
  const unordered: CppUsingDirective[] = [];
  const applicable = directives.filter((directive) => {
    if (!cppNamespaceIsPrefix(directive.enclosing, useNamespace)) return false;
    if (directive.fileKey === useFileKey) return directive.startIndex < node.startIndex;
    if (entryOffsets && entryOffsets.get(directive.fileKey) !== undefined) return true;
    unordered.push(directive);
    return false;
  });
  // A directive whose include position cannot be read (a macro include) may or may not be
  // in scope. When it would nominate this name, the use stays unresolved.
  const unorderedNominates = unordered.some(
    (directive) =>
      collectVisibleCppExportTargets(index, sourceModule, `${directive.namespacePath.join("::")}::${name}`).length,
  );
  if (unorderedNominates) return null;
  if (!applicable.length) return undefined;

  const functionDefs: SymbolDef[] = [];
  const otherDefs: SymbolDef[] = [];
  const seen = new Set<string>();
  const qualifiedByDef = new Map<string, string>();
  for (const directive of applicable) {
    let nominated = directive.namespacePath;
    let depth = 0;
    if (typeVisible) {
      if (!directive.absolute) {
        for (let length = directive.enclosing.length; length > 0; length -= 1) {
          const path = [...directive.enclosing.slice(0, length), ...nominated];
          if (!collectVisibleCppExportTargets(index, sourceModule, path.join("::")).some(typeVisible)) continue;
          nominated = path;
          break;
        }
      }
      // Unqualified lookup sees nominations at the common enclosing namespace, not the
      // block or namespace that wrote the directive.
      while (depth < nominated.length && nominated[depth] === directive.enclosing[depth]) depth += 1;
      if (depth < minimumNamespaceDepth) continue;
    }
    const qualified = `${nominated.join("::")}::${name}`;
    for (const def of collectVisibleCppExportTargets(index, sourceModule, qualified)) {
      const type = def.kind === SymbolKind.Class || def.kind === SymbolKind.TypeAlias;
      if (typeVisible && (!type || !typeVisible(def))) continue;
      if (typeVisible && depth > minimumNamespaceDepth) {
        minimumNamespaceDepth = depth;
        otherDefs.length = 0;
        seen.clear();
      }
      const key = definitionIdentityKey(def);
      if (seen.has(key)) continue;
      seen.add(key);
      qualifiedByDef.set(key, qualified);
      if (def.kind === SymbolKind.Function) functionDefs.push(def);
      else otherDefs.push(def);
    }
  }
  if (!functionDefs.length && !otherDefs.length) return undefined;
  if (functionDefs.length) {
    return resolveCppExportedCallables(index, functionDefs, node, source, loadParsedFile, (def) =>
      qualifiedByDef.get(definitionIdentityKey(def)),
    );
  }
  preferCppMemberDefinitions(otherDefs, loadParsedFile);
  if (otherDefs.length === 1) return otherDefs[0]!;
  return null;
}

/** Whether `def` is declared in this file before `node` or in a header that an include before `node` reaches. */
function cppDeclaredBefore(
  index: ProjectIndex,
  sourceModule: ModuleIndex,
  tree: SyntaxTreeLike,
  node: SyntaxNodeLike,
  includeOffsets?: CppIncludeOffsetMemo,
  skipFallbackBranches = false,
): (def: SymbolDef) => boolean {
  const useFileKey = fileIdentityKey(sourceModule.file);
  return (def) => {
    const key = fileIdentityKey(def.file);
    if (key !== useFileKey) {
      const offset = cFamilyIncludeEntryOffsets(index, sourceModule, tree, includeOffsets).get(key);
      return offset !== undefined && offset < node.startIndex;
    }
    const offset = def.range.start.index;
    if (offset === undefined || offset >= node.startIndex) return false;
    if (!skipFallbackBranches) return true;
    // A fallback branch cannot prove a type outside that branch. Do not evaluate macro conditions.
    for (let scope = tree.rootNode.descendantForIndex(offset, offset).parent; scope; scope = scope.parent) {
      if ((scope.type === "preproc_else" || scope.type === "preproc_elif") && node.endIndex > scope.endIndex) {
        return false;
      }
    }
    return true;
  };
}

function cppMayUndefineMacro(parsed: ParsedFileContext, name: string, before: number): boolean {
  if (!(parsed.tree instanceof ProjectedSyntaxTree)) return true;
  const { kindIds, kinds } = parsed.tree.columns;
  const kind = kinds.indexOf("preproc_call");
  if (kind < 0) return false;
  for (let id = kindIds.indexOf(kind); id >= 0; id = kindIds.indexOf(kind, id + 1)) {
    const node = parsed.tree.nodeById(id)!;
    if (node.startIndex >= before) break;
    if (!/^#\s*undef$/.test(node.childForFieldName("directive")?.text ?? "")) continue;
    const argument = node.childForFieldName("argument")?.text.trimStart();
    if (argument?.startsWith(name) && /^(?:$|\s|\/)/.test(argument.slice(name.length))) return true;
  }
  return false;
}

function* cppMacroFiles(use: BareNameUse, offsets: ReadonlyMap<string, number>): Iterable<FileId> {
  yield use.file;
  for (const [key, offset] of offsets) {
    if (offset >= use.node.startIndex) continue;
    // path-identity: file-key -- Include entry offsets are already keyed by indexed file identity.
    const module = use.index.byFile.get(key);
    if (module) yield module.file;
  }
}

/** A bare macro statement reads only a visible object-like macro, not a C++ lexical binding. */
export function resolveCppMacroStatement(use: BareNameUse): SymbolDef | undefined {
  const { index, mod, files, name, node, parsed } = use;
  const offsets = cFamilyIncludeEntryOffsets(index, mod, parsed.tree, use.cppIncludeOffsets);
  const visible = cppDeclaredBefore(index, mod, parsed.tree, node, use.cppIncludeOffsets);
  let target: SymbolDef | undefined;
  // Scope-local declarations can also be preprocessor definitions.
  for (const file of cppMacroFiles(use, offsets)) {
    for (const def of moduleLocalDefinitionsNamed(index, file, name)) {
      const start = def.range.start.index;
      if (start === undefined || !visible(def)) continue;
      const context = files.get(def.file);
      const declaration = context?.tree.rootNode.descendantForIndex(start, start).parent;
      if (declaration?.type !== "preproc_def") {
        if (declaration?.type === "preproc_function_def") return undefined;
        continue;
      }
      if (target) return undefined;
      for (let parent = declaration.parent; parent; parent = parent.parent) {
        if (parent.type.startsWith("preproc_if") || parent.type === "preproc_else" || parent.type === "preproc_elif") {
          return undefined;
        }
      }
      target = def;
    }
  }
  if (!target) return undefined;
  for (const file of cppMacroFiles(use, offsets)) {
    const context = files.get(file);
    if (!context || cppMayUndefineMacro(context, name, file === use.file ? node.startIndex : Infinity))
      return undefined;
  }
  return target;
}

/** An object-like macro can replace a base name before the compiler performs type lookup. */
export function cppBaseNameMayExpand(use: BareNameUse): boolean {
  const { index, mod, name, node, parsed, files } = use;
  if (node.type !== "type_identifier") return false;
  const parent = node.parent;
  const clause = parent?.type === "template_type" ? parent.parent : parent;
  if (clause?.type !== "base_class_clause") return false;
  const visible = cppDeclaredBefore(index, mod, parsed.tree, node, use.cppIncludeOffsets);
  return collectVisibleCppExportTargets(index, mod, name).some((def) => {
    const start = def.range.start.index;
    return (
      def.kind === SymbolKind.Variable &&
      start !== undefined &&
      visible(def) &&
      files.get(def.file)?.tree.rootNode.descendantForIndex(start, start).parent?.type === "preproc_def"
    );
  });
}

/** Find an unscoped enumerator in a surrounding namespace reopened after an include. */
export function resolveCppEnclosingEnumerator(use: BareNameUse): SymbolDef | undefined {
  const { index, mod, node, parsed, files } = use;
  const namespaces = cppEnclosingNamespace(node, parsed.source, fileIdentityKey(mod.file));
  if (!namespaces.length) return undefined;
  const visible = cppDeclaredBefore(index, mod, parsed.tree, node, use.cppIncludeOffsets, true);
  const name = parsed.sup.normalizeIdentifier(use.name);
  for (; namespaces.length; namespaces.pop()) {
    const candidates = collectVisibleCppExportTargets(index, mod, `${namespaces.join("::")}::${name}`).filter(visible);
    if (!candidates.length) continue;
    // Any other visible declaration at this depth, including a non-enumerator, stops the search.
    const candidate = candidates.length === 1 ? candidates[0] : undefined;
    const start = candidate?.range.start.index;
    if (candidate?.kind !== SymbolKind.Variable || start === undefined) return undefined;
    const declaration = files.get(candidate.file)?.tree.rootNode.descendantForIndex(start, start).parent;
    if (declaration?.type !== "enumerator") return undefined;
    const enumKeyword = declaration.parent?.parent?.child(1)?.type;
    return enumKeyword === "class" || enumKeyword === "struct" ? undefined : candidate;
  }
  return undefined;
}

/**
 * The class, enum, alias or namespace exported as `spelled` from this file before `node` or from a header included
 * before it. A forward declaration and its definition are one type. Undefined means none; null means two different ones.
 */
export function resolveCppVisibleExportedType(
  index: ProjectIndex,
  sourceModule: ModuleIndex,
  spelled: string,
  node: SyntaxNodeLike,
  tree: SyntaxTreeLike,
  loadParsedFile: (file: string) => CppParsedFile | null,
  includeOffsets?: CppIncludeOffsetMemo,
): SymbolDef | null | undefined {
  const visible = cppDeclaredBefore(index, sourceModule, tree, node, includeOffsets);
  const types = collectVisibleCppExportTargets(index, sourceModule, spelled).filter(
    (def) => (def.kind === SymbolKind.Class || def.kind === SymbolKind.TypeAlias) && visible(def),
  );
  preferCppMemberDefinitions(types, loadParsedFile);
  if (types.length > 1) return null;
  return types[0];
}

/**
 * A type name or first qualifier without a lexical binding: the type or namespace that a namespace around the use
 * declares in another file (innermost first), or that a using-directive in scope nominates; the two must agree.
 * Undefined means neither names one; null means no unique one.
 */
export function resolveCppTypeName(
  index: ProjectIndex,
  sourceModule: ModuleIndex,
  name: string,
  node: SyntaxNodeLike,
  parsed: CppParsedFile,
  loadParsedFile: (file: string) => CppParsedFile | null,
  includeOffsets?: CppIncludeOffsetMemo,
): SymbolDef | null | undefined {
  const { source, tree } = parsed;
  const namespaces = cppEnclosingNamespace(node, source, fileIdentityKey(sourceModule.file));
  let owner: SymbolDef | undefined;
  let ownerDepth = 0;
  for (let depth = namespaces.length; depth > 0; depth -= 1) {
    const spelled = [...namespaces.slice(0, depth), name].join("::");
    const type = resolveCppVisibleExportedType(
      index,
      sourceModule,
      spelled,
      node,
      tree,
      loadParsedFile,
      includeOffsets,
    );
    if (type === null) return null;
    if (!type) continue;
    owner = type;
    ownerDepth = depth;
    break;
  }
  const visible = cppDeclaredBefore(index, sourceModule, tree, node, includeOffsets, true);
  const directed = resolveCppUsingDirectiveName(
    index,
    sourceModule,
    name,
    node,
    parsed,
    loadParsedFile,
    includeOffsets,
    visible,
    ownerDepth,
  );
  if (directed === null) return null;
  if (owner && directed && definitionIdentityKey(owner) !== definitionIdentityKey(directed)) return null;
  return owner ?? directed;
}

function cppMemberContainerForDefinition(tree: SyntaxTreeLike, def: SymbolDef): SyntaxNodeLike | null {
  const position = toTreeSitterPosition(def.range.start);
  let current: SyntaxNodeLike | null = tree.rootNode.descendantForPosition(position, position);
  while (current) {
    if (CPP_MEMBER_CONTAINER_TYPES.has(current.type)) {
      const name = current.childForFieldName("name");
      if (name && name.startPosition.row === position.row && name.startPosition.column === position.column) {
        return current;
      }
    }
    current = current.parent;
  }
  return null;
}

/** Only forward declarations of the same owner stop competing with its visible definition. */
function preferCppMemberDefinitions(
  candidates: SymbolDef[],
  loadParsedFile: (file: string) => CppParsedFile | null,
): void {
  if (candidates.length < 2) return;
  const forwards = new Map<SymbolDef, string>();
  const definitions = new Set<string>();
  for (const def of candidates) {
    if (def.kind !== SymbolKind.Class) continue;
    const parsed = loadParsedFile(def.file);
    if (!parsed) continue;
    const container = cppMemberContainerForDefinition(parsed.tree, def);
    if (!container || container.childForFieldName("name")?.type !== "type_identifier") continue;
    // Keep distinct internal owners separate even when they export the same spelling.
    const namespace = cppEnclosingNamespace(container, parsed.source, fileIdentityKey(def.file)).join("::");
    const path = `${namespace}\0${cppMemberContainerPath(container, parsed.source).join("::")}`;
    if (container.childForFieldName("body")) definitions.add(path);
    else forwards.set(def, path);
  }
  if (!definitions.size || !forwards.size) return;
  let kept = 0;
  for (const def of candidates) {
    const path = forwards.get(def);
    if (path === undefined || !definitions.has(path)) candidates[kept++] = def;
  }
  candidates.length = kept;
}

/** With no path, select the lexical root itself. Null means that root hides any file-wide path. */
export function cppLocalQualifiedMemberContainer(
  module: ModuleIndex,
  qualified: SyntaxNodeLike,
  ownerPath: readonly string[] | undefined,
  scope: ScopeIndex,
  { source, tree, sup }: { source: string; tree: SyntaxTreeLike; sup: LanguageSupport },
): SymbolDef | null | undefined {
  const qualifier = qualified.childForFieldName("scope");
  if (!qualifier) return undefined;
  const binding = findClosestScopeBinding(scope, qualifier.text, qualifier, sup);
  const container = binding?.node?.parent;
  if (binding?.kind !== "class" || !container || !CPP_MEMBER_CONTAINER_TYPES.has(container.type)) return undefined;
  if (!cppTypeIsFunctionLocal(container)) return undefined;
  if (!ownerPath || ownerPath.length === 1) {
    const start = binding.def?.start.index;
    return (
      module.locals.find((candidate) => candidate.kind === SymbolKind.Class && candidate.range.start.index === start) ??
      null
    );
  }
  const name = ownerPath.at(-1);
  let match: SymbolDef | null = null;
  for (const candidate of module.locals) {
    if (candidate.kind !== SymbolKind.Class || candidate.localName !== name) continue;
    const start = candidate.range.start.index;
    if (start === undefined || start <= container.startIndex || start >= container.endIndex) continue;
    const nested = cppMemberContainerForDefinition(tree, candidate);
    if (!nested?.childForFieldName("body")) continue;
    if (!sameCppPath(cppMemberContainerPath(nested, source, container), ownerPath)) continue;
    if (match) return null;
    match = candidate;
  }
  return match;
}

function cppMemberContainerPath(
  container: SyntaxNodeLike,
  source: string,
  root?: SyntaxNodeLike,
  omitInlineNamespaces = false,
): string[] {
  const nested: string[][] = [];
  let current: SyntaxNodeLike | null = container;
  while (current) {
    if (root && CPP_FUNCTION_SCOPES[current.type]) return [];
    const namespace = current.type === "namespace_definition";
    const visibleNamespace = namespace && (!omitInlineNamespaces || current.child(0)?.type !== "inline");
    if (CPP_MEMBER_CONTAINER_TYPES.has(current.type) || visibleNamespace) {
      const name = current.childForFieldName("name");
      if (name) {
        const segments = cppQualifiedNameSegments(name, source);
        if (segments.length) nested.push(segments);
      }
    }
    if (root && receiverSyntaxDeps.sameSyntaxNode(current, root)) break;
    current = current.parent;
  }
  const path: string[] = [];
  for (let index = nested.length - 1; index >= 0; index -= 1) path.push(...nested[index]!);
  return path;
}

function sameCppPath(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((segment, index) => segment === right[index]);
}

/** An out-of-line body can name a member type without a lexical binding for it. */
export function cppTypeMayNameOutOfLineOwnerMember(
  use: SyntaxNodeLike,
  declaration: SyntaxNodeLike,
  source: string,
  support: LanguageSupport,
): boolean {
  const ownerPath = cppOutOfLineOwnerPath(use, source, support, receiverSyntaxDeps);
  if (!ownerPath) return false;
  let body = declaration.parent;
  while (body && body.type !== "field_declaration_list") body = body.parent;
  const owner = body?.parent;
  return (
    !!owner &&
    CPP_MEMBER_CONTAINER_TYPES.has(owner.type) &&
    sameCppPath(cppMemberContainerPath(owner, source), ownerPath)
  );
}

/** Whether an unverified bare or `this->` name may read a member of the enclosing method's class. */
export function cppMethodMayReadMember(
  use: SyntaxNodeLike,
  parsed: ParsedFileContext,
  candidate: ModuleIndex,
  resolved: SymbolDef | undefined,
): boolean {
  const initializer = cppMemberInitializerName(use);
  if (!initializer) {
    const ownReceiver =
      use.parent?.type === "field_expression" && use.parent.childForFieldName("argument")?.type === "this";
    if (!ownReceiver && (use.type !== "identifier" || use.parent?.type === "qualified_identifier")) return false;
    if (parsed.sup.isDeclarationName?.(use)) return false;
  }
  const method = cppEnclosingFunctionDefinition(use);
  if (!method) return false;
  // Another member that the implicit `this` lookup found hides the field, as a parameter, local, or init-capture does.
  let shadowed = !!resolved?.isMember;
  if (!initializer) {
    const body = method.childForFieldName("body");
    if (!body || use.startIndex < body.startIndex || use.endIndex > body.endIndex) return false;
    const start = resolved?.range.start.index;
    const resolvesToMethodLocal =
      !!resolved &&
      start !== undefined &&
      start >= method.startIndex &&
      start < use.startIndex &&
      fileIdentityKey(resolved.file) === fileIdentityKey(candidate.file);
    shadowed ||= resolvesToMethodLocal || cppLambdaCaptureBinds(use, parsed);
  }
  // Recovery in the method can change which scope or declaration owns this spelling.
  const recovered = candidate.parseErrorRanges?.some(
    (error) => error.startIndex < method.endIndex && error.endIndex > method.startIndex,
  );
  if (shadowed && !recovered) return false;
  return !!(cppOutOfLineDeclaratorName(method) || cppInClassOwner(method));
}

async function resolveCppQualifiedMemberContainerUncached(
  index: ProjectIndex,
  sourceModule: ModuleIndex,
  ownerPath: readonly string[],
  loadParsedFile: CppParsedFileLoader | undefined,
  includeOffsets: CppIncludeOffsetMemo,
  use?: CppOwnerUse,
): Promise<SymbolDef | null> {
  const ownerName = ownerPath.at(-1);
  if (!ownerName) return null;

  if (use) {
    const { node, parsed, scope } = use;
    const { source, sup, tree } = parsed;
    const fileKey = fileIdentityKey(sourceModule.file);
    const files = createLoadingParsedFileProvider(index, { file: sourceModule.file, parsed });
    const loadParsed = (file: string): ParsedFileContext | null => files.get(file);
    if (CPP_MEMBER_CONTAINER_TYPES.has(node.type) && node.childForFieldName("body")) {
      const name = node.childForFieldName("name");
      return name ? (sourceModule.locals.find((def) => def.range.start.index === name.startIndex) ?? null) : null;
    }
    const visible = cppDeclaredBefore(index, sourceModule, tree, node, includeOffsets);
    const type = sup.normalizeIdentifier(ownerName);
    const bare = ownerPath.length === 1 && node.child(0)?.type !== "::";
    // Inside a class, its own name (the injected-class-name) names the class, never one of its constructors.
    for (let current = bare ? node.parent : null; current; current = current.parent) {
      const name = CPP_MEMBER_CONTAINER_TYPES.has(current.type) ? current.childForFieldName("name") : null;
      if (!name || sup.normalizeIdentifier(cppQualifiedNameSegments(name, source).at(-1) ?? "") !== type) continue;
      return (
        sourceModule.locals.find((def) => def.kind === SymbolKind.Class && def.range.start.index === name.startIndex) ??
        null
      );
    }
    const binding = bare ? findClosestScopeBinding(scope, type, node, sup) : null;
    const boundName = binding?.node;
    const boundContainer = boundName?.parent;
    // A nested class is the type of a member declaration in the class body (`struct Item { ... };`).
    const member = boundContainer?.parent?.type === "field_declaration" ? boundContainer.parent : boundContainer;
    if (
      boundName &&
      boundContainer &&
      CPP_MEMBER_CONTAINER_TYPES.has(boundContainer.type) &&
      (cppTypeIsFunctionLocal(boundContainer) || member?.parent?.type === "field_declaration_list")
    ) {
      return sourceModule.locals.find((def) => def.range.start.index === boundName.startIndex) ?? null;
    }
    const usingTarget = binding && cppUsingDeclarationTarget(binding, source);
    const spelling = usingTarget ?? ownerPath.join("::");
    const answer = await withParsedFiles<SymbolDef | "ambiguous" | null>(files, () => {
      const qualified = spelling.includes("::")
        ? cppQualifiedNameThroughVisiblePrefix(
            index,
            sourceModule,
            spelling,
            usingTarget && boundName ? boundName : node,
            source,
            tree,
            loadParsed,
            includeOffsets,
          )
        : undefined;
      if (qualified === null) return "ambiguous";
      const names =
        qualified || !bare || usingTarget
          ? [qualified ?? spelling]
          : cppSpelledTypeNames(sourceModule, node, source, spelling, node);
      let owner: SymbolDef | undefined;
      let depth = 0;
      for (const candidateName of names) {
        const matches = collectVisibleCppExportTargets(index, sourceModule, candidateName, true).filter((def) => {
          if (def.kind !== SymbolKind.Class && def.kind !== SymbolKind.TypeAlias) return false;
          if (!visible(def)) return false;
          if (def.kind !== SymbolKind.Class || fileIdentityKey(def.file) !== fileKey) return true;
          const container = cppMemberContainerForDefinition(tree, def);
          // Same-file using-declarations may be published without the position of the using token.
          // A lexical using binding was already expanded above; an export alone proves no such reach.
          return (
            !!container &&
            (cppMemberContainerPath(container, source).join("::") === candidateName ||
              cppMemberContainerPath(container, source, undefined, true).join("::") === candidateName)
          );
        });
        preferCppMemberDefinitions(matches, loadParsed);
        if (matches.length > 1) return "ambiguous";
        owner = matches[0];
        if (!owner) continue;
        depth = candidateName.split("::").length - 1;
        break;
      }
      if (!owner && bare && !usingTarget && cppInsideRecoveredSyntax(node)) {
        // The namespaces around this use are unknown; only a unique visible class of this file can own it.
        const local = sourceModule.locals.filter(
          (def) =>
            def.kind === SymbolKind.Class &&
            sup.normalizeIdentifier(def.localName) === type &&
            visible(def) &&
            !!cppMemberContainerForDefinition(tree, def),
        );
        preferCppMemberDefinitions(local, loadParsed);
        if (local.length > 1) return "ambiguous";
        owner = local[0];
      }
      if (bare && !usingTarget && (owner || !binding)) {
        const directed = resolveCppUsingDirectiveName(
          index,
          sourceModule,
          spelling,
          node,
          parsed,
          loadParsed,
          includeOffsets,
          visible,
          depth,
        );
        if (
          directed === null ||
          (owner && directed && definitionIdentityKey(directed) !== definitionIdentityKey(owner))
        ) {
          return "ambiguous";
        }
        owner ??= directed;
      }
      const target = owner && loadParsed(owner.file);
      return owner && target && cppMemberContainerForDefinition(target.tree, owner) ? owner : null;
    });
    if (answer !== "ambiguous") return answer;
    if (use.report) use.report.ambiguous = true;
    return null;
  }

  const reachable: ModuleIndex[] = [];
  const pending: ModuleIndex[] = [sourceModule];
  const visited = new Set<string>();
  while (pending.length) {
    const module = pending.pop()!;
    const moduleKey = fileIdentityKey(module.file);
    if (visited.has(moduleKey)) continue;
    visited.add(moduleKey);
    reachable.push(module);
    for (const imp of module.imports) {
      if (typeof imp.resolved !== "string") continue;
      const imported = index.byFile.get(fileIdentityKey(imp.resolved));
      if (imported) pending.push(imported);
    }
  }

  const matches: Array<{ def: SymbolDef; complete: boolean }> = [];
  const seen = new Set<string>();
  for (const module of reachable) {
    for (const candidate of module.locals) {
      if (candidate.localName !== ownerName) continue;
      const key = `${fileIdentityKey(candidate.file)}:${candidate.range.start.index ?? ""}:${candidate.range.end.index ?? ""}`;
      if (seen.has(key)) continue;
      seen.add(key);
      let parsed: CppParsedFile | null;
      if (loadParsedFile) {
        parsed = await loadParsedFile(candidate.file);
      } else {
        parsed = await ensureParsedContextForIndex(index, candidate.file).catch((error: unknown) => {
          rethrowStaleQuerySource(error);
          return null;
        });
      }
      if (!parsed) continue;
      const container = cppMemberContainerForDefinition(parsed.tree, candidate);
      if (!container || cppTypeIsFunctionLocal(container)) continue;
      if (!sameCppPath(cppMemberContainerPath(container, parsed.source), ownerPath)) continue;
      matches.push({ def: candidate, complete: !!container.childForFieldName("body") });
    }
  }
  const completeMatches = matches.filter((match) => match.complete);
  if (completeMatches.length === 1) return completeMatches[0]!.def;
  return matches.length === 1 ? matches[0]!.def : null;
}

/** Resolves a C++ class/struct/union by exact path, or from a written receiver type's lookup position. */
export function resolveCppQualifiedMemberContainer(
  index: ProjectIndex,
  sourceModule: ModuleIndex,
  ownerPath: readonly string[],
  loadParsedFile?: CppParsedFileLoader,
  use?: CppOwnerUse,
): Promise<SymbolDef | null> {
  const { exact, includeOffsets } = cppResolutionCacheFor(index);
  const key = use ? null : `${fileIdentityKey(sourceModule.file)}\0${ownerPath.join("::")}`;
  const cached = key ? exact.get(key) : undefined;
  if (cached) return cached;
  const pending = resolveCppQualifiedMemberContainerUncached(
    index,
    sourceModule,
    ownerPath,
    loadParsedFile,
    includeOffsets,
    use,
  );
  if (key) exact.set(key, pending);
  return pending;
}

/**
 * The class definition that a C++ class declaration names. A data member's type may be a class declared before the
 * member (`class XMLDocument;`) and defined later; a use that reads its members sees the definition with that exact
 * path through its own includes.
 */
export async function cppCompleteClass(
  index: ProjectIndex,
  use: ModuleIndex,
  owner: SymbolDef,
): Promise<SymbolDef | null> {
  const parsed = await ensureParsedContextForIndex(index, owner.file);
  const container = cppMemberContainerForDefinition(parsed.tree, owner);
  return !container || container.childForFieldName("body") ? owner : cppNestedClass(index, use, owner, []);
}

/** The class that `path` names inside the class `outer`, or the definition of `outer` itself for an empty path. */
export async function cppNestedClass(
  index: ProjectIndex,
  use: ModuleIndex,
  outer: SymbolDef,
  path: readonly string[],
): Promise<SymbolDef | null> {
  const { tree, source } = await ensureParsedContextForIndex(index, outer.file);
  const container = cppMemberContainerForDefinition(tree, outer);
  if (!container || cppTypeIsFunctionLocal(container)) return null;
  return resolveCppQualifiedMemberContainer(index, use, [...cppMemberContainerPath(container, source), ...path]);
}

/** The function definition around `node`, if any. */
export function cppEnclosingFunctionDefinition(node: SyntaxNodeLike): SyntaxNodeLike | null {
  let definition = node.parent;
  while (definition && definition.type !== "function_definition") definition = definition.parent;
  return definition;
}

/** The class whose body declares an in-class member function definition. */
function cppInClassOwner(definition: SyntaxNodeLike): SyntaxNodeLike | null {
  let body = definition.parent;
  while (body?.type === "template_declaration") body = body.parent;
  const container = body?.type === "field_declaration_list" ? body.parent : null;
  return container && CPP_MEMBER_CONTAINER_TYPES.has(container.type) ? container : null;
}

/** Whether a lambda init-capture declares `node`, or binds its name in the body of a lambda around it. */
export function cppLambdaCaptureBinds(node: SyntaxNodeLike, { source, sup }: ParsedFileContext): boolean {
  let child = node;
  for (
    let parent = node.parent;
    parent && parent.type !== "function_definition";
    child = parent, parent = parent.parent
  ) {
    if (parent.type === "lambda_capture_initializer" && parent.childForFieldName("left")?.id === child.id) return true;
    if (parent.type !== "lambda_expression" || parent.childForFieldName("body")?.id !== child.id) continue;
    const captures = parent.childForFieldName("captures");
    if (!captures) continue;
    const name = sup.normalizeIdentifier(sliceText(node, source));
    for (const capture of captures.namedChildren) {
      const left = capture.type === "lambda_capture_initializer" ? capture.childForFieldName("left") : null;
      if (left && sup.normalizeIdentifier(sliceText(left, source)) === name) return true;
    }
  }
  return false;
}

/**
 * Whether a bare name inside a C++ member function may name a member of its class through the implicit `this`: in an
 * out-of-line body, or in a class body with bases, whose own members bind lexically. The last segment of a qualified
 * name (`base::check`) is looked up in its qualifier, never through `this`.
 */
export function cppNameMayNameImplicitMember(node: SyntaxNodeLike, parsed: ParsedFileContext): boolean {
  const bare = node.type === "identifier" && node.parent?.type !== "qualified_identifier";
  const definition = bare ? cppEnclosingFunctionDefinition(node) : null;
  if (!definition) return false;
  const hasMemberLookup =
    cppOutOfLineDeclaratorName(definition) ||
    cppInClassOwner(definition)?.namedChildren.some((part) => part.type === "base_class_clause");
  return !!hasMemberLookup && !cppLambdaCaptureBinds(node, parsed);
}

/**
 * The class whose member function body encloses `node`: the class around an in-class definition, or the class that an
 * out-of-line definition's qualified declarator names, resolved at its position like a written type.
 */
export function cppMemberFunctionOwner(
  index: ProjectIndex,
  module: ModuleIndex,
  node: SyntaxNodeLike,
  parsed: ParsedFileContext,
  scope: ScopeIndex,
): Promise<SymbolDef | null> {
  const definition = cppEnclosingFunctionDefinition(node);
  const declarator = definition && cppOutOfLineDeclaratorName(definition);
  if (!definition || !declarator) {
    const name = definition && cppInClassOwner(definition)?.childForFieldName("name");
    const owner =
      name && module.locals.find((def) => def.kind === SymbolKind.Class && def.range.start.index === name.startIndex);
    return Promise.resolve(owner ?? null);
  }
  const { memberFunctionOwners } = cppResolutionCacheFor(index);
  const key = `${fileIdentityKey(module.file)}\0${definition.startIndex}`;
  let owner = memberFunctionOwners.get(key);
  if (!owner) {
    const path = cppQualifiedNameSegments(declarator, parsed.source).slice(0, -1);
    const use = { node: declarator, parsed, scope, report: undefined };
    owner = path.length
      ? resolveCppQualifiedMemberContainer(index, module, path, undefined, use)
      : Promise.resolve(null);
    memberFunctionOwners.set(key, owner);
  }
  return owner;
}

/** The name a type alias declares: `base` in `using base = P;` or `typedef P base;`. */
function cppTypeAliasName(declaration: SyntaxNodeLike): SyntaxNodeLike | null {
  if (declaration.type === "alias_declaration") return declaration.childForFieldName("name");
  if (declaration.type === "type_definition") return declaration.childForFieldName("declarator");
  return null;
}

/**
 * Whether the one-segment qualifier of `base::f` names a type alias: a `using base = P;` or `typedef P base;` that
 * binds it in scope or, inside an out-of-line member function, a member alias of that function's class. The alias's
 * written type is not followed, so the qualified name stays unresolved instead of falling back to its last segment.
 */
export async function cppQualifierNamesTypeAlias(
  index: ProjectIndex,
  module: ModuleIndex,
  qualifier: SyntaxNodeLike,
  binding: Binding | null,
  parsed: ParsedFileContext,
  scope: ScopeIndex,
): Promise<boolean> {
  const bound = binding?.node;
  if (bound?.parent && cppTypeAliasName(bound.parent)?.id === bound.id) return true;
  const definition = cppEnclosingFunctionDefinition(qualifier);
  if (!definition || !cppOutOfLineDeclaratorName(definition)) return false;
  const owner = await cppMemberFunctionOwner(index, module, qualifier, parsed, scope);
  if (!owner) return false;
  const context = await ensureParsedContextForIndex(index, owner.file);
  const body = cppMemberContainerForDefinition(context.tree, owner)?.childForFieldName("body");
  const name = parsed.sup.normalizeIdentifier(sliceText(qualifier, parsed.source));
  return !!body?.namedChildren.some((member) => {
    const declared = cppTypeAliasName(member);
    return !!declared && parsed.sup.normalizeIdentifier(sliceText(declared, context.source)) === name;
  });
}

/** Whether a call node sits in a function body; a recovered initializer outside one can still parse as a call. */
export function cppCallIsInFunctionBody(site: SyntaxNodeLike): boolean {
  const body = cppEnclosingFunctionDefinition(site)?.childForFieldName("body");
  return !!body && body.startIndex <= site.startIndex && site.endIndex <= body.endIndex;
}

const CPP_PARAMETER_DECLARATIONS: Readonly<Record<string, true>> = {
  parameter_declaration: true,
  optional_parameter_declaration: true,
};

/** Whether `name` is the name a function parameter declares, through pointer and reference declarators. */
export function cppParameterDeclarationName(name: SyntaxNodeLike): boolean {
  let declarator = name;
  while (declarator.parent?.type === "pointer_declarator" || declarator.parent?.type === "reference_declarator") {
    declarator = declarator.parent;
  }
  const declaration = declarator.parent;
  if (!declaration || !CPP_PARAMETER_DECLARATIONS[declaration.type]) return false;
  return declaration.childForFieldName("declarator")?.id === declarator.id;
}

function hasStaticStorageClass(node: SyntaxNodeLike): boolean {
  return node.namedChildren.some((child) => child.type === "storage_class_specifier" && child.text === "static");
}

/** Select a proven static class member named through a namespace-qualified type. */
export function resolveCppVisibleStaticCallableName(
  index: ProjectIndex,
  sourceModule: ModuleIndex,
  qualifiedName: string,
  node: SyntaxNodeLike,
  { source, tree }: CppParsedFile,
  loadParsedFile: (file: string) => CppParsedFile | null,
  includeOffsets?: CppIncludeOffsetMemo,
): SymbolDef | null | undefined {
  const separator = qualifiedName.lastIndexOf("::");
  if (separator < 0) return undefined;
  const owner = qualifiedName.slice(0, separator);
  const member = qualifiedName.slice(separator + 2);
  const ownerPath = owner.split("::");
  const useFileKey = fileIdentityKey(sourceModule.file);
  let entryOffsets: ReadonlyMap<string, number> | undefined;
  const defs: SymbolDef[] = [];
  for (const moduleEntry of cppStarImportClosure(index, sourceModule)) {
    const fileKey = fileIdentityKey(moduleEntry.file);
    let parsed: CppParsedFile | null | undefined;
    let includeVisible: boolean | undefined;
    for (const def of moduleEntry.locals) {
      if (def.kind !== SymbolKind.Function || def.localName !== member || def.callable?.owner !== owner) continue;
      if (fileKey !== useFileKey) {
        if (includeVisible === undefined) {
          entryOffsets ??= cFamilyIncludeEntryOffsets(index, sourceModule, tree, includeOffsets);
          const entry = entryOffsets.get(fileKey);
          includeVisible = entry !== undefined && entry < node.startIndex;
        }
        if (!includeVisible) break;
      }
      const start = def.range.start.index;
      if (start === undefined || (fileKey === useFileKey && start >= node.startIndex)) continue;
      if (parsed === undefined) parsed = loadParsedFile(moduleEntry.file);
      if (!parsed) break;
      const position = toTreeSitterPosition(def.range.start);
      let current: SyntaxNodeLike | null = parsed.tree.rootNode.descendantForPosition(position, position);
      let staticMember = false;
      while (current && !CPP_MEMBER_CONTAINER_TYPES.has(current.type)) {
        if (current.type === "function_definition" || current.type === "declaration") {
          staticMember = hasStaticStorageClass(current);
          break;
        }
        current = current.parent;
      }
      if (!staticMember) continue;
      while (current && !CPP_MEMBER_CONTAINER_TYPES.has(current.type)) current = current.parent;
      if (!current || cppTypeIsFunctionLocal(current)) continue;
      if (sameCppPath(cppMemberContainerPath(current, parsed.source), ownerPath)) defs.push(def);
    }
  }
  if (!defs.length) return undefined;
  return resolveCppExportedCallables(index, defs, node, source, loadParsedFile, () => qualifiedName);
}

/** The name a member declarator declares: `f` in `int f(int)`, `int A::f(int)`, or `int* f()`. */
function cppDeclaredMemberName(declaration: SyntaxNodeLike, source: string): string | null {
  let declarator = declaration.childForFieldName("declarator");
  while (declarator && declarator.type !== "function_declarator") {
    declarator = declarator.childForFieldName("declarator");
  }
  const name = declarator?.childForFieldName("declarator");
  if (!name) return null;
  return cppQualifiedNameSegments(name, source).at(-1) ?? null;
}

/** Constructors and destructors are separate callables, not class-name reference edits. */
export function cppClassDeclaresSpecialMember(
  definition: SymbolDef,
  tree: SyntaxTreeLike,
  source: string,
  support: LanguageSupport,
  constructorsOnly = false,
): boolean {
  const body = cppMemberContainerForDefinition(tree, definition)?.childForFieldName("body");
  if (!body) return false;
  const className = support.normalizeIdentifier(definition.localName);
  const destructorName = constructorsOnly ? className : `~${className}`;
  for (const declaration of body.namedChildren) {
    const declared = cppDeclaredMemberName(declaration, source);
    if (!declared) continue;
    const name = support.normalizeIdentifier(declared);
    if (name === className || name === destructorName) return true;
  }
  return false;
}

/**
 * Whether code inside a C++ function definition has an implicit `this`: the function is a
 * non-static member function, defined in its class body or out of line as `Owner::f`. A free
 * function (including a namespace-qualified one) and a static member function have none, so an
 * instance member cannot be named without an object there. Mixed static and non-static
 * declarations of the same name are not proven either way and count as static. `knownOwner` is the class that an
 * out-of-line definition's position already proved.
 */
export async function cppFunctionHasImplicitThis(
  index: ProjectIndex,
  sourceModule: ModuleIndex,
  definition: SyntaxNodeLike,
  source: string,
  sup: LanguageSupport,
  loadParsedFile?: CppParsedFileLoader,
  knownOwner?: SymbolDef,
): Promise<boolean> {
  if (sup.id !== "cpp" || definition.type !== "function_definition") return false;
  if (hasStaticStorageClass(definition)) return false;
  const ownerPath = cppOutOfLineOwnerPath(definition, source, sup, receiverSyntaxDeps);
  if (!ownerPath) {
    for (let current = definition.parent; current; current = current.parent) {
      if (CPP_MEMBER_CONTAINER_TYPES.has(current.type)) return true;
    }
    return false;
  }
  const owner =
    knownOwner ?? (await resolveCppQualifiedMemberContainer(index, sourceModule, ownerPath, loadParsedFile));
  if (!owner) return false;
  const parsed = loadParsedFile
    ? await loadParsedFile(owner.file)
    : await ensureParsedContextForIndex(index, owner.file);
  const body = parsed ? cppMemberContainerForDefinition(parsed.tree, owner)?.childForFieldName("body") : null;
  const memberName = cppDeclaredMemberName(definition, source);
  if (!body || !parsed || !memberName) return false;
  const declarations = body.namedChildren.filter((child) => cppDeclaredMemberName(child, parsed.source) === memberName);
  return declarations.length > 0 && declarations.every((declaration) => !hasStaticStorageClass(declaration));
}
