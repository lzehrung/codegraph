/**
 * Single texts in the Rust engine, for the functions of the library that take a source and no index. They return what
 * they returned before the engine read these languages: a module, its imports, or an index of its scopes.
 */
import fsp from "node:fs/promises";
import path from "node:path";
import { collectModuleSpecifiersFromSource } from "../graphs/specifiers.js";
import type { CollectModuleSpecifiersOptions } from "../graphs/specifiers/types.js";
import type { GraphBuildOptions } from "../graphs/types.js";
import type { ImportBinding } from "../indexer/import-types.js";
import type { Binding, BindingKind, Scope, ScopeIndex } from "../indexer/scope-types.js";
import { SymbolKind, type ExportEntry, type ModuleIndex, type SymbolDef } from "../indexer/types.js";
import { supportForFileWithoutHeaderSample, type LanguageSupport } from "../languages.js";
import type { SyntaxNodeLike, SyntaxTreeLike } from "../languages/types.js";
import type { NativeFallbackReason } from "../native/contracts.js";
import { recordNativeExecutionOutcome, recordParserBackendDegradation } from "../native/native-backend-report.js";
import { DEFAULT_NATIVE_SOURCE_MAX_BYTES } from "../native/source-limits.js";
import type { Range } from "../types.js";
import { toRange } from "../util/ast.js";
import { fileIdentityKey, normalizePath } from "../util/paths.js";
import { resolveImportSpecifier } from "../util/resolution.js";
import { resolveGoImportPath } from "../util/resolution/go.js";
import { resolvePythonModule } from "../util/resolution/python.js";
import { isJsTsTypeOnlySpecifierStatement, type ModuleSpecifier } from "../util/specifiers.js";
import { parseSyntaxTree, type SyntaxTreeResult } from "../util/syntax-tree.js";
import { loadWorkspaceConfig } from "../util/workspace.js";
import { readWithEngine } from "./build.js";
import { scriptOf, scriptsOf } from "./components.js";
import type { EngineScopeColumns } from "./contracts.js";
import { familyAround, signatureOfText, type LanguageFamily } from "./families.js";
import {
  decodeDeclarations,
  decodeModules,
  FLAG,
  readListsFrom,
  readRange,
  type EngineDeclarations,
} from "./modules.js";
import type { EngineModule } from "./modules.js";
import { engineOfText, isOnlyInRust } from "./selection.js";
import { definitionOf } from "./navigation.js";
import { declarationAt, type EngineView } from "./view.js";
import { WRITTEN_IMPORTS, type WrittenImport } from "./written-imports.js";

type EngineText = { row: EngineModule; declarations: EngineDeclarations; scopes: EngineScopeColumns | null };

const SCOPE_WORDS = 4;
const BOUND_WORDS = 2;
const USE_WORDS = 8;
/** In place of whether a use means an import: nothing in the text binds the name. */
const UNBOUND = 2;

/** Standalone ECMAScript APIs distinguish a lexical declaration from a published property or load. */
const SOURCE_RULES: Readonly<
  Record<string, { mergeNamedCommonJs?: true; checkTypeScriptClause?: true; clauseNamesImport?: true }>
> = {
  // The name in the clause counts as the first use of an import.
  java: { clauseNamesImport: true },
  kotlin: { clauseNamesImport: true },
  js: { mergeNamedCommonJs: true },
  ts: { checkTypeScriptClause: true },
  tsx: { checkTypeScriptClause: true },
};

/** By the number of a `ScopeKind`: a file, a namespace, a function, a block, the head of a type, and its body. */
const SCOPE_KINDS: readonly Scope["kind"][] = ["module", "block", "function", "block", "type", "member"];

/** What the engine says about a text by itself, or undefined if other rules read the language. */
function readText(file: string, source: string, language: string, writtenSpecifiers = false): EngineText | undefined {
  const engine = engineOfText(language);
  if (!engine) return undefined;
  const script = scriptOf({ file, language }, source);
  const update = engine.EngineGeneration.empty(path.dirname(file), false).update([
    { path: file, language: script?.language ?? language },
  ]);
  const scripts = script ? [script] : scriptsOf(update, [{ file, language }], [source], 1);
  const generation = update.finish([source], scripts, [false], [true], [], 1);
  const files = generation.files();
  let row: EngineModule | undefined;
  decodeModules(
    generation.modules(files, "", true),
    () => file,
    (_, decoded) => (row = decoded),
    writtenSpecifiers,
  );
  let declarations: EngineDeclarations | undefined;
  const text: EngineText = {
    row: row!,
    get declarations() {
      if (!declarations) {
        decodeDeclarations(
          generation.declarations(files),
          () => file,
          (_, declared) => (declarations = declared),
        );
      }
      return declarations!;
    },
    get scopes() {
      return generation.scopes(files[0]!);
    },
  };
  readListsFrom(text.row.module, () => text.declarations);
  return text;
}

/** What a text declares and exports, with the imports of the caller. */
export function moduleOfText(
  file: string,
  source: string,
  language: string,
  imports: ImportBinding[],
  withFunctionLocals = true,
): ModuleIndex | undefined {
  const text = readText(file, source, language);
  if (!text) return undefined;
  const { row, declarations } = text;
  let locals = withFunctionLocals ? row.module.locals : declarations.withoutFunctionLocals();
  let { exports } = row.module;
  if (row.isPython) exports = pythonExports(exports, row.module.pythonStarNames, imports);
  if (SOURCE_RULES[language]?.mergeNamedCommonJs) {
    let duplicates: Set<SymbolDef> | undefined;
    let updated: ExportEntry[] | undefined;
    let tree: SyntaxTreeLike | null | undefined;
    for (const [at, entry] of exports.entries()) {
      if (entry.type !== "local" || !entry.target.isMember || entry.target.kind !== SymbolKind.Function) continue;
      const start = entry.target.range.start.index!;
      tree ??= parseSyntaxTree(source, supportForFileWithoutHeaderSample("text.js")!).tree;
      let node = tree?.rootNode.descendantForIndex(start, start) ?? null;
      while (node && node.type !== "assignment_expression") node = node.parent;
      const right = node?.childForFieldName("right");
      if (right?.type !== "function_expression" && right?.type !== "generator_function") continue;
      const name = right.childForFieldName("name");
      if (name?.text !== entry.target.localName) continue;
      const declared = locals.find((local) => local.range.start.index === name.startIndex);
      if (!declared) continue;
      (duplicates ??= new Set()).add(entry.target);
      (updated ??= exports.slice())[at] = { ...entry, target: declared };
    }
    if (updated && duplicates) {
      exports = updated;
      locals = locals.filter((local) => !duplicates.has(local));
    }
  }
  return { ...row.module, imports, exports, locals };
}

/** A Python module hands on what it imports. An index knows the files behind it, and for a text only the caller does. */
function pythonExports(
  exports: readonly ExportEntry[],
  publicNames: ModuleIndex["pythonStarNames"],
  imports: readonly ImportBinding[],
): ExportEntry[] {
  const listed = Array.isArray(publicNames) ? new Set(publicNames) : undefined;
  const entries = new Map<string, ExportEntry>();
  const stars: ExportEntry[] = [];
  for (const entry of exports) {
    if (entry.type === "exportStar") {
      if (!listed) stars.push(entry);
    } else if (!listed || listed.has(entry.exportedAs)) {
      entries.set(entry.exportedAs, entry);
    }
  }
  for (const imp of imports) {
    if (
      imp.moduleLevel === false ||
      typeof imp.resolved !== "string" ||
      imp.kind === "star" ||
      imp.kind === "default"
    ) {
      continue;
    }
    const exportedAs = imp.kind === "namespace" ? imp.localNS : imp.local;
    if ((listed && !listed.has(exportedAs)) || entries.get(exportedAs)?.type === "local") continue;
    const passed = { fromModule: imp.resolved, moduleSpecifier: imp.from, forwardsImportBinding: true as const };
    entries.set(
      exportedAs,
      imp.kind === "namespace"
        ? { type: "namespaceReexport", exportedAs, ...passed }
        : { type: "reexport", exportedAs, sourceSpecifier: imp.imported, ...passed },
    );
  }
  return [...stars, ...entries.values()];
}

/** The modules that a text depends on. Only languages with the older reader use supplied query captures. */
export function specifiersOfText(
  support: LanguageSupport,
  source: string,
  opts?: CollectModuleSpecifiersOptions,
): ModuleSpecifier[] {
  if (!isOnlyInRust(support.id)) return collectModuleSpecifiersFromSource(support, source, opts);
  const failed = (fallbackReason: NativeFallbackReason, error?: string): ModuleSpecifier[] => {
    opts?.onDegraded?.();
    recordNativeExecutionOutcome(opts?.report, {
      ...(opts?.file ? { file: opts.file } : {}),
      support,
      results: null,
      fallbackReason,
      ...(error ? { error } : {}),
    });
    return [];
  };
  if (Buffer.byteLength(source, "utf8") > DEFAULT_NATIVE_SOURCE_MAX_BYTES) return failed("sourceTooLarge");
  const readWritten = WRITTEN_IMPORTS[support.id];
  if (readWritten) {
    const parsed: SyntaxTreeResult = opts?.tree ? { tree: opts.tree } : parseSyntaxTree(source, support);
    if (!parsed.tree) {
      const { fallbackReason = "queryFailure", error } = parsed;
      if (opts?.file) {
        const failure = { nativeFallbackReason: fallbackReason, ...(error ? { nativeError: error } : {}) };
        recordParserBackendDegradation(opts.report, { file: opts.file, languageId: support.id, ...failure });
      }
      return failed(fallbackReason, error);
    }
    return readWritten(parsed.tree, source).flatMap(({ specifier }) => specifier ?? []);
  }
  const row = readText("text", source, support.id, true)?.row;
  if (!row) return failed("unavailable");
  if (row.fallbackReason) return failed(row.fallbackReason, row.degraded);
  if (!row.specifiers) return row.edges.map(({ raw: spec, typeOnly }) => (typeOnly ? { spec, typeOnly } : { spec }));

  const result: ModuleSpecifier[] = [];
  const seen = new Set<string>();
  let tree = opts?.tree;
  const checkClause = SOURCE_RULES[support.id]?.checkTypeScriptClause;
  for (const { spec, byRequire, binding, typeOnly: isType } of row.specifiers) {
    let typeOnly = isType;
    if (checkClause && (byRequire || (isType && binding))) {
      const start = binding && binding.kind !== "star" ? binding.localRange?.start.index : undefined;
      tree ??= parseSyntaxTree(source, support).tree ?? undefined;
      let node = start === undefined ? null : (tree?.rootNode.descendantForIndex(start, start) ?? null);
      while (node && node.type !== "import_statement" && node.type !== "variable_declarator") node = node.parent;
      // TypeScript's file dependency API includes import-equals, not an ordinary require call.
      if (byRequire && !node?.namedChildren.some((part) => part.type === "import_require_clause")) continue;
      if (isType && node?.type === "import_statement") typeOnly = isJsTsTypeOnlySpecifierStatement(node.text);
    }
    const key = `${spec}\0${typeOnly}\0${byRequire}`;
    if (seen.has(key)) continue;
    seen.add(key);
    result.push({ spec, ...(typeOnly ? { typeOnly } : {}), ...(byRequire ? { exportCondition: "require" } : {}) });
  }
  return result;
}

/** What a file imports, with the targets that an index of the project gives. The source can differ from the file. */
export async function importsOfText(
  file: string,
  projectRoot: string,
  {
    source: given,
    sup,
    graphOptions: graph,
  }: { source?: string; sup?: LanguageSupport; graphOptions?: GraphBuildOptions } = {},
): Promise<ImportBinding[] | undefined> {
  const support = sup ?? supportForFileWithoutHeaderSample(file);
  const engine = support && engineOfText(support.id);
  if (!engine) return undefined;
  const source = given ?? (await fsp.readFile(path.resolve(projectRoot, file), "utf8"));
  const own = normalizePath(path.resolve(projectRoot, file));
  const readWritten = WRITTEN_IMPORTS[support.id];
  const tree = readWritten && parseSyntaxTree(source, support).tree;
  const written = tree ? readWritten(tree, source) : undefined;
  if (written && !written.length) return [];
  const read = async (packages: readonly string[], around?: LanguageFamily): Promise<ImportBinding[]> => {
    const files = [own, ...packages.filter((each) => each !== own)];
    const languages = new Map(files.map((each) => [each, around?.languages.get(each) ?? support.id]));
    const { rows, view } = await readWithEngine({ engine, languages, families: [] }, projectRoot, files, {
      opts: { ...(around ? {} : { threads: 1 }), ...(graph ? { graph } : {}) },
      knownText: (each) => (each === own ? source : around?.texts.get(each)),
      signatureOf: (each) => (around && each === own ? signatureOfText(source) : around?.signatures.get(each)),
      history: around?.history,
    });
    around?.texts.clear();
    const row = rows.get(own)!;
    if (written?.some(({ binding }) => binding)) return withTargets(written, row, view);
    const { module, isPython, nested } = row;
    if (!isPython) return module.imports;
    return module.imports.map((each) => ({ ...each, moduleLevel: !nested?.has(each) }));
  };
  const imports = await read([]);
  // The engine looks for the file behind a path itself. A name leads only to the files that somebody lists.
  const filesBehind = FILES_BEHIND[support.rustEngineManifests!];
  if (!filesBehind) {
    if (!imports.length) return imports;
    const around = await familyAround(projectRoot, support.id);
    return await read([...around.languages.keys()], around);
  }
  const importer = { file: own, projectRoot, language: support.id, graph };
  const packages = await Promise.all(imports.map((imp) => filesBehind(imp, importer)));
  const beside = Array.from(new Set(packages.flat()));
  return beside.length ? await read(beside) : imports;
}

/** The files that declare a part of a C# type or namespace, in the order of their paths. */
function filesOfParts(view: EngineView, { file }: SymbolDef, meant: { file: number; decl: number }): string[] {
  const { twins } = view.generation.references(meant.file, meant.decl);
  const files = [file];
  for (let at = 0; at < twins.length; at += 2) {
    const twin = declarationAt(view, twins[at]!, twins[at + 1]!);
    if (twin && !files.includes(twin.file)) files.push(twin.file);
  }
  return files.sort((left, right) => left.localeCompare(right));
}

/** The imports as the text writes them, each with the target that the engine has found for it. */
function withTargets(written: readonly WrittenImport[], row: EngineModule, view: EngineView): ImportBinding[] {
  const number = view.numbers.get(fileIdentityKey(row.module.file))!;
  return written.flatMap(({ binding, isOutside, name, alias }): ImportBinding[] => {
    if (!binding) return [];
    if (isOutside) return [binding];
    const { from } = binding;
    if (name) {
      const { line, column } = toRange(name).start;
      const meant = view.generation.definition(number, line, column);
      const target = definitionOf(view, meant);
      const resolved = target?.file ?? { external: from };
      if (binding.kind === "star") {
        const [first = resolved, other] = target && !meant.kind ? filesOfParts(view, target, meant) : [];
        const { staticMembersOf, ...plain } = binding;
        if (!staticMembersOf) return [{ ...plain, resolved: first }];
        // The static members of a type come from one file, or from nobody knows which.
        return [target && !other ? { ...binding, resolved } : { ...plain, resolved: { external: from } }];
      }
      const isNamespace = !!target && view.declarationsOf(meant.file).isNamespace(meant.decl);
      if (!alias || binding.kind !== "named" || !isNamespace) return [{ ...binding, resolved }];
      // `using Kit = Some.Kit;` names a whole namespace, which has a file only if nobody else adds to it.
      const isDivided = filesOfParts(view, target, meant).length > 1;
      const { localRange } = binding;
      return [
        {
          kind: "namespace",
          localNS: alias,
          from,
          ...(isDivided ? {} : { resolved }),
          typeOnly: false,
          ...(localRange ? { localRange } : {}),
        },
      ];
    }
    const known = row.module.imports.filter((each) => isSameImport(each, binding));
    // Each file of a package is a target of its own in an index.
    const files = known.map(({ resolved }) => resolved).filter((resolved) => typeof resolved === "string");
    files.sort((left, right) => left.localeCompare(right));
    const edge = row.edges.find(({ raw }) => raw === from)?.to;
    const resolved = files[0] ?? (edge?.type === "file" ? edge.path : { external: from });
    if (binding.kind === "star" && binding.jvmTypeWildcardName && files.length) {
      return [{ ...binding, resolved, jvmPackageFiles: files }];
    }
    const isBeside = binding.kind === "named" && known.some((each) => each.kind === "named" && each.jvmSamePackage);
    return [{ ...binding, resolved, ...(isBeside ? { jvmSamePackage: true } : {}) }];
  });
}

/** Whether two bindings stand for the same import: at the same name, or with the same path where there is no name. */
function isSameImport(one: ImportBinding, other: ImportBinding): boolean {
  if (one.kind === "named" && other.kind === "named") {
    return one.importedRange?.start.index === other.importedRange?.start.index;
  }
  if (one.kind === "namespace" && other.kind === "namespace") {
    return one.localRange?.start.index === other.localRange?.start.index;
  }
  return one.kind === "star" && other.kind === "star" && one.from === other.from;
}

type Importer = { file: string; projectRoot: string; language: string; graph: GraphBuildOptions | undefined };

/**
 * By the manifests of a family: the files that a name in an import could mean, which an index would have listed. Where
 * a path does not tell, as with a namespace, every file of the family could.
 */
const FILES_BEHIND: Readonly<Partial<Record<string, (imp: ImportBinding, importer: Importer) => Promise<string[]>>>> = {
  "go-module": async ({ from }, { file, projectRoot }) => {
    const entry = await resolveGoImportPath(projectRoot, file, from);
    if (!entry) return [];
    const directory = path.dirname(entry);
    const names = (await fsp.readdir(directory)).filter((name) => name.endsWith(".go"));
    return names.map((name) => normalizePath(path.join(directory, name)));
  },
  "node-package": async ({ from }, { file, projectRoot, language, graph }) => {
    if (/^[./]/.test(from)) return [];
    const workspaceConfig = await loadWorkspaceConfig(projectRoot);
    const options = { ...graph, ...(workspaceConfig ? { workspaceConfig } : {}) };
    const target = await resolveImportSpecifier(projectRoot, file, from, language, options);
    return typeof target === "string" ? [normalizePath(target)] : [];
  },
  "python-project": async (imp, { file, projectRoot }) => {
    const dots = /^\.*/.exec(imp.from)![0].length;
    const parts = imp.from.slice(dots).split(".").filter(Boolean);
    if (imp.kind === "named") parts.push(imp.imported);
    const modules: (string | null)[] = parts.map((_, at) => parts.slice(0, at + 1).join("."));
    if (dots) modules.push(null);
    const found = await Promise.all(modules.map((name) => resolvePythonModule(projectRoot, file, name, dots)));
    return found.filter((each) => typeof each === "string").filter((each) => /\.pyi?$/.test(each));
  },
};

function bindingKind(def: SymbolDef, isParameter: boolean): BindingKind {
  if (isParameter) return "param";
  if (def.kind === SymbolKind.Function) return "function";
  if (def.kind === SymbolKind.Class) return "class";
  return def.kind === SymbolKind.Variable ? "local" : "type";
}

function importedBinding(imp: ImportBinding): Pick<Binding, "name" | "kind"> | undefined {
  if (imp.kind === "namespace") return { name: imp.localNS, kind: "namespace" };
  if (imp.kind === "star") return undefined;
  return { name: imp.local, kind: imp.kind === "named" ? "importNamed" : "importDefault" };
}

function emptyScopes(length: number): EngineScopeColumns {
  const none = new Uint32Array();
  return { scopes: Uint32Array.of(0, 0, length, 0), decls: none, loaded: none, uses: none };
}

/** Whether an import has its name from the declaration there. */
function isMadeBy(imp: ImportBinding, { start }: Range): boolean {
  return imp.kind !== "star" && imp.localRange?.start.index === start.index;
}

/** The scopes of a text and what each binds. The syntax nodes are looked up when somebody reads them. */
export function scopesOfText(
  file: string,
  source: string,
  support: LanguageSupport,
  imports: readonly ImportBinding[],
  tree: SyntaxTreeLike | undefined,
): ScopeIndex | undefined {
  const text = readText(file, source, support.id);
  if (!text) return undefined;
  const { row, declarations } = text;
  let known = tree;
  const nodeAt = ({ start, end }: { start: number; end: number }, isScope: boolean): SyntaxNodeLike => {
    known ??= parseSyntaxTree(source, support).tree ?? undefined;
    if (!known) throw new Error(`Native parser unavailable for ${file}; a syntax node requires parser context.`);
    const { rootNode } = known;
    let node = rootNode.descendantForIndex(start, end);
    const isOuter = ({ parent, startIndex, endIndex }: SyntaxNodeLike): boolean =>
      !!parent?.parent && parent.startIndex === startIndex && parent.endIndex === endIndex;
    while (isScope && isOuter(node)) node = node.parent!;
    return node;
  };
  const { scopes, decls, loaded, uses } = text.scopes ?? emptyScopes(source.length);
  const allScopes: Scope[] = [];
  const nativeScopes: Scope[] = [];
  const bodies = new Map<number, { start: number; end: number; scope: Scope }>();
  const scopeAt = (number: number, start: number): Scope | undefined => {
    const body = bodies.get(number);
    return body && start >= body.start && start < body.end ? body.scope : nativeScopes[number];
  };
  for (let at = 0; at < scopes.length; at += SCOPE_WORDS) {
    const [start, end] = [scopes[at + 1]!, scopes[at + 2]!];
    const number = nativeScopes.length;
    const scope: Scope = {
      kind: SCOPE_KINDS[scopes[at]!]!,
      map: new Map(),
      parent: scopeAt(scopes[at + 3]! - 1, start),
      get node() {
        return nodeAt({ start, end }, true);
      },
    };
    nativeScopes.push(scope);
    allScopes.push(scope);
    if (scope.kind !== "function") continue;
    const body = scope.node.childForFieldName("body");
    if (body?.type !== "statement_block" && body?.type !== "block") continue;
    const block: Scope = { kind: "block", map: new Map(), parent: scope, node: body };
    bodies.set(number, { scope: block, start: body.startIndex, end: body.endIndex });
    allScopes.push(block);
  }
  const bindings = new Map<string, Binding[]>();
  const all: Binding[] = [];
  const bind = (scope: Scope, binding: Binding): Binding => {
    const { canonicalName: key } = binding;
    const earlier = scope.map.get(key);
    if (earlier) binding.earlierSameScope = earlier;
    scope.map.set(key, binding);
    const named = bindings.get(key);
    if (named) named.push(binding);
    else bindings.set(key, [binding]);
    all.push(binding);
    return binding;
  };
  const root = allScopes[0]!;
  const loadedScopes = new Map<number, number>();
  for (let at = 0; at < loaded.length; at += BOUND_WORDS) {
    loadedScopes.set(loaded[at]!, loaded[at + 1]!);
  }
  const importKey = (imp: ImportBinding, name: string): string => `${imp.from}\0${name}`;
  const supplied = new Map<string, ImportBinding>();
  for (const imp of imports) {
    const own = importedBinding(imp);
    if (!own || imp.kind === "star") continue;
    const key = importKey(imp, own.name);
    supplied.set(imp.localRange ? `${key}\0${imp.localRange.start.index}` : key, imp);
  }
  const countsClause = row.isPython || !!SOURCE_RULES[support.id]?.clauseNamesImport;
  const imported = new Map<number, Binding>();
  const claimed = new Set<ImportBinding>();
  for (const [number, imp] of row.imports.entries()) {
    if (!imp || imp.kind === "star") continue;
    const own = importedBinding(imp)!;
    const key = importKey(imp, own.name);
    const def = imp.localRange;
    const given = supplied.get(`${key}\0${def?.start.index}`) ?? supplied.get(key);
    const loadedScope = loadedScopes.get(number);
    if (!given && loadedScope === undefined) continue;
    if (given) claimed.add(given);
    const canonicalName = support.normalizeIdentifier(own.name);
    const scope = loadedScope === undefined ? root : scopeAt(loadedScope, def?.start.index ?? 0)!;
    const occurrences = def && (countsClause || loadedScope !== undefined) ? [def] : [];
    const binding: Binding = given
      ? { ...own, canonicalName, occurrences, import: given }
      : { name: own.name, canonicalName, kind: "local", occurrences, ...(def ? { def } : {}) };
    imported.set(number, bind(scope, binding));
  }
  for (const imp of imports) {
    const own = importedBinding(imp);
    if (!own || claimed.has(imp)) continue;
    bind(root, { ...own, canonicalName: support.normalizeIdentifier(own.name), occurrences: [], import: imp });
  }
  const declared = new Map<number, Binding>();
  for (let at = 0; at < decls.length; at += BOUND_WORDS) {
    const number = decls[at]!;
    const def = declarations.at(number);
    const scope = scopeAt(decls[at + 1]!, def?.range.start.index ?? 0)!;
    // A bare name never means a member, but in the body of a Python class it means what stands there. An attribute that
    // a method sets is optional.
    const isInBody = row.isPython && def?.kind !== SymbolKind.Function && !declarations.is(number, FLAG.optional);
    if (!def || (declarations.is(number, FLAG.member) && !isInBody)) continue;
    const { localName: name, range, callable } = def;
    const canonicalName = support.normalizeIdentifier(name);
    const kind = bindingKind(def, declarations.is(number, FLAG.parameter));
    const earlier = scope.map.get(canonicalName);
    // `const { name } = require("./other")` is an import to the caller, and `const all = await import("./other")`.
    const isSame = !!earlier?.import && isMadeBy(earlier.import, range);
    const isRebound = kind === "local" && (earlier?.kind === "local" || earlier?.kind === "param");
    if (earlier && (isSame || isRebound)) {
      if (isRebound) {
        (earlier.mergedDeclarations ??= []).push(range);
        earlier.occurrences.push(range);
      }
      declared.set(number, earlier);
      continue;
    }
    const binding: Binding = {
      name,
      canonicalName,
      kind,
      def: range,
      occurrences: [],
      ...(callable ? { callable } : {}),
      get node() {
        return nodeAt({ start: range.start.index!, end: range.end.index! }, false);
      },
    };
    declared.set(number, bind(scope, binding));
  }
  for (let at = 0; at < uses.length; at += USE_WORDS) {
    const number = uses[at + 1]!;
    const range = readRange(uses, at + 2);
    if (uses[at] === UNBOUND) {
      // The caller knows what a wildcard brings.
      const name = support.normalizeIdentifier(source.slice(range.start.index, range.end.index));
      const known = root.map.get(name);
      if (known?.import) known.occurrences.push(range);
      continue;
    }
    const binding = uses[at] ? imported.get(number) : declared.get(number);
    binding?.occurrences.push(range);
  }
  for (const { mergedDeclarations, occurrences } of all) {
    if (mergedDeclarations) occurrences.sort((left, right) => left.start.index! - right.start.index!);
  }
  return { bindings, all, allScopes, cppQualifiedFunctionBindings: new Map() };
}
