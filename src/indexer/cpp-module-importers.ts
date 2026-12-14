import {
  normalizeLanguageExtensions,
  supportForFileWithoutHeaderSample,
  type LanguageExtensionMap,
} from "../languages.js";
import { isUnmappedCHeader } from "../languages/extension-mapping.js";
import type { SyntaxNodeLike } from "../languages/types.js";
import type { FileId } from "../types.js";
import { isMissingPathError } from "../util/errors.js";
import { fileIdentityKey } from "../util/paths.js";
import { isSyntaxProjectionLimitError, type ParsedFileContext } from "./parse-context.js";
import { ensureParsedContextForIndex } from "./parsed-cache.js";
import type { ProjectIndex, SymbolDef } from "./types.js";

/**
 * The files whose star import of a module the index left unbound although two or more indexed files declare it, by module
 * name. Several declarers bind for no importer, so each such import may name a declaration of any of them. A module with
 * one indexed declarer is not listed: an import of it that binds nothing is hidden from the resolver (an ignored file that
 * a session retains), not ambiguous. A header unit (`import "M";`, `import <M>;`) names a file and carries an include
 * form, so it is not listed either. An import that a preprocessor conditional guards is listed, whichever branch holds it.
 * The binding is the same shape in several languages, so `importersOfLanguageOf` keeps only the files that can import it.
 *
 * Derived from each file's own `declaredContainers` and `imports`, per index and on the first query that needs it, so a
 * build computes and stores nothing for it and a query reads no importer.
 */
const unboundImportersByModule = new WeakMap<ProjectIndex, ReadonlyMap<string, readonly FileId[]>>();

function unboundModuleImporters(index: ProjectIndex): ReadonlyMap<string, readonly FileId[]> {
  const cached = unboundImportersByModule.get(index);
  if (cached) return cached;
  const declarers = new Map<string, number>();
  for (const moduleEntry of index.byFile.values()) {
    for (const name of moduleEntry.declaredContainers ?? []) declarers.set(name, (declarers.get(name) ?? 0) + 1);
  }
  const importers = new Map<string, FileId[]>();
  for (const moduleEntry of index.byFile.values()) {
    for (const imp of moduleEntry.imports) {
      // An include names a file, never a module, and a resolved import binds its declarer.
      if (imp.kind !== "star" || imp.includeForm || typeof imp.resolved === "string") continue;
      if ((declarers.get(imp.from) ?? 0) < 2) continue;
      const files = importers.get(imp.from);
      if (!files) importers.set(imp.from, [moduleEntry.file]);
      else if (files[files.length - 1] !== moduleEntry.file) files.push(moduleEntry.file);
    }
  }
  unboundImportersByModule.set(index, importers);
  return importers;
}

/**
 * The language that declares a module: the language its file parsed as. An unmapped `.h` header classifies as C without
 * a source sample, yet only a C++ parse reads `export module`, so its extension cannot say. A tree that cannot be read
 * leaves a file classified by its extension as it is, and an unmapped header without proof.
 */
function declaringLanguageOf(
  declarer: FileId,
  parsedLanguage: string | undefined,
  languageExtensions: LanguageExtensionMap | undefined,
): string | undefined {
  if (parsedLanguage !== undefined) return parsedLanguage;
  if (isUnmappedCHeader(declarer, normalizeLanguageExtensions(languageExtensions))) return undefined;
  return supportForFileWithoutHeaderSample(declarer, languageExtensions)?.id;
}

/**
 * Whether a file can import the module that `declarer` declares: only a file of the declaring language can. A Swift, Go,
 * Java, Kotlin, Ruby, C# or Python file binds the same star shape for its own packages and modules, whatever extension
 * the declarer has. An unmapped `.h` header classifies as C without a source sample, yet only a C++ parse binds a star
 * import without an include form, so such a header as an importer was indexed as the declaring language. When nothing
 * proves the declaring language, any file may import.
 */
function importersOfLanguageOf(
  declarer: FileId,
  parsedLanguage: string | undefined,
  languageExtensions: LanguageExtensionMap | undefined,
): (importer: FileId) => boolean {
  const extensions = normalizeLanguageExtensions(languageExtensions);
  const declaringLanguage = declaringLanguageOf(declarer, parsedLanguage, languageExtensions);
  if (declaringLanguage === undefined) return () => true;
  return (importer) =>
    isUnmappedCHeader(importer, extensions) ||
    supportForFileWithoutHeaderSample(importer, languageExtensions)?.id === declaringLanguage;
}

/**
 * The parsed file, or null when the index cannot read its tree (over the projection limit, or gone from disk since it
 * was indexed), so nothing proves what its syntax holds.
 */
async function parsedOrNull(index: ProjectIndex, file: FileId): Promise<ParsedFileContext | null> {
  try {
    return await ensureParsedContextForIndex(index, file);
  } catch (error) {
    if (isSyntaxProjectionLimitError(error) || isMissingPathError(error)) return null;
    throw error;
  }
}

/** The preprocessor conditionals, whose branch no macro expansion here decides. */
const CONDITIONAL_NODES: Readonly<Record<string, true>> = {
  preproc_if: true,
  preproc_ifdef: true,
  preproc_elif: true,
  preproc_elifdef: true,
  preproc_else: true,
};

/**
 * The nodes a declaration's name passes on the way up to its unit: its declarators, the declaration, an enumerator and
 * its list, the namespace or `export` blocks around it, and the preprocessor conditionals around it, whose branch no
 * macro expansion here decides. A body (a function, a class, a parameter list) is not among them, so a local, a
 * parameter and a member are never read as a declaration of the unit, whatever conditional surrounds them.
 */
const NAMESPACE_SCOPE_NODES: Readonly<Record<string, true>> = {
  function_declarator: true,
  init_declarator: true,
  pointer_declarator: true,
  reference_declarator: true,
  array_declarator: true,
  parenthesized_declarator: true,
  attributed_declarator: true,
  qualified_identifier: true,
  nested_namespace_specifier: true,
  module_name: true,
  function_definition: true,
  declaration: true,
  class_specifier: true,
  struct_specifier: true,
  union_specifier: true,
  enum_specifier: true,
  enumerator: true,
  enumerator_list: true,
  alias_declaration: true,
  type_definition: true,
  concept_definition: true,
  template_declaration: true,
  linkage_specification: true,
  declaration_list: true,
  ...CONDITIONAL_NODES,
};

function hasStaticStorage(node: SyntaxNodeLike): boolean {
  return node.namedChildren.some((child) => child.type === "storage_class_specifier" && child.text === "static");
}

/**
 * Whether `nameNode` names a declaration at namespace scope that an `export` covers, written on the declaration or
 * on a block or namespace around it. A module's own name is exported by its `export module`. A declaration the module
 * keeps to itself has no `export` above it, and a static function or one in an unnamed namespace has internal linkage.
 */
function namesExportedDeclaration(nameNode: SyntaxNodeLike): boolean {
  let exported = false;
  for (let node = nameNode.parent; node; node = node.parent) {
    if (node.type === "translation_unit") return exported;
    if (node.type === "module_declaration") return true;
    if (node.type === "export_declaration") {
      exported = true;
    } else if (node.type === "namespace_definition") {
      if (!node.childForFieldName("name")) return false;
    } else if (!Object.hasOwn(NAMESPACE_SCOPE_NODES, node.type)) {
      return false;
    } else if ((node.type === "function_definition" || node.type === "declaration") && hasStaticStorage(node)) {
      return false;
    }
  }
  return false;
}

const CLASS_SPECIFIER_NODES: Readonly<Record<string, true>> = {
  class_specifier: true,
  struct_specifier: true,
  union_specifier: true,
};

/** The name of the outermost class whose body holds `node`, or null when no class body does or that class is unnamed. */
function outermostClassName(node: SyntaxNodeLike): SyntaxNodeLike | null {
  let name: SyntaxNodeLike | null = null;
  for (let current = node.parent; current; current = current.parent) {
    const owner = current.type === "field_declaration_list" ? current.parent : null;
    if (owner && Object.hasOwn(CLASS_SPECIFIER_NODES, owner.type)) name = owner.childForFieldName("name");
  }
  return name;
}

/**
 * The nodes a class member's name passes on the way up to its class body: the ones a namespace declaration has, and the
 * member declaration a class body spells `field_declaration`. A function body or a parameter list is not among them, so
 * a local and a parameter are never read as members.
 */
const MEMBER_SCOPE_NODES: Readonly<Record<string, true>> = { ...NAMESPACE_SCOPE_NODES, field_declaration: true };

/** Whether a preprocessor conditional holds an access specifier, so the access of what follows it is not known. */
function holdsAccessSpecifier(node: SyntaxNodeLike): boolean {
  if (!Object.hasOwn(CONDITIONAL_NODES, node.type)) return false;
  return node.namedChildren.some((child) => child.type === "access_specifier" || holdsAccessSpecifier(child));
}

/** Whether a member is declared `virtual`: a class another module defines can override it, whatever its access. */
function declaresVirtual(node: SyntaxNodeLike): boolean {
  if (node.type === "virtual") return true;
  if (node.type === "compound_statement" || node.type === "field_declaration_list") return false;
  for (let index = 0; ; index += 1) {
    const child = node.child(index);
    if (!child) return false;
    if (declaresVirtual(child)) return true;
  }
}

/**
 * Whether a class body has a friend that code in another module could be: a friend template (every specialization is a
 * friend, one an importer defines among them), or a friend type of a class template (a template argument names it).
 * A friend function or a friend class of a plain class is a name the module itself declares.
 */
function befriendsOutsiders(body: SyntaxNodeLike): boolean {
  let templated = false;
  for (let node = body.parent; node && !templated; node = node.parent) templated = node.type === "template_declaration";
  const visit = (items: SyntaxNodeLike, wrapped: boolean): boolean =>
    items.namedChildren.some((item) => {
      if (item.type === "friend_declaration") {
        const target = item.namedChildren[0];
        const namesType =
          target !== undefined && target.type !== "declaration" && target.type !== "function_definition";
        return wrapped || (templated && namesType);
      }
      if (item.type === "template_declaration") return visit(item, true);
      return Object.hasOwn(CONDITIONAL_NODES, item.type) && visit(item, wrapped);
    });
  return visit(body, false);
}

/**
 * Whether a class body keeps `member` (the child of the body that holds the declaration) private, so no code in another
 * module can name it. The access in force at the member is `private` (a `class` starts private, a `struct` public) and
 * nothing lets other modules reach it: an access specifier under a conditional leaves the access unknown, a virtual
 * member can be overridden by a class another module defines (a class with a base may override one without saying so),
 * and a friend can be a class another module defines. A protected member stays reachable by a derived class.
 */
function classKeepsPrivate(body: SyntaxNodeLike, member: SyntaxNodeLike): boolean {
  const owner = body.parent;
  let isPrivate = owner?.type === "class_specifier";
  for (const item of body.namedChildren) {
    if (item.startIndex === member.startIndex) break;
    if (item.type === "access_specifier") isPrivate = item.text === "private";
    else if (holdsAccessSpecifier(item)) isPrivate = false;
  }
  if (!isPrivate || holdsAccessSpecifier(member) || declaresVirtual(member)) return false;
  const derives = owner !== null && owner.namedChildren.some((child) => child.type === "base_class_clause");
  return !derives && !befriendsOutsiders(body);
}

/** Whether `nameNode` names a member that the body of its own class keeps private. */
function keptPrivateByItsClass(nameNode: SyntaxNodeLike): boolean {
  let member = nameNode;
  for (let node = nameNode.parent; node; node = node.parent) {
    if (node.type === "field_declaration_list") return classKeepsPrivate(node, member);
    if (!Object.hasOwn(MEMBER_SCOPE_NODES, node.type)) return false;
    member = node;
  }
  return false;
}

/**
 * What a declaration's own syntax says about it: `exported` when an `export` covers it, `private-member` when it is a
 * member no importer can name (of a class the module does not export, since no importer can name the class and nothing
 * exports a member apart from its class, or one its class keeps private), and `unexported` otherwise. A tree that cannot
 * be read proves nothing, so its declaration stays `exported`. The language is the one the declaring file parsed as,
 * undefined when the tree cannot be read.
 */
type ExportEvidence = "exported" | "unexported" | "private-member";
type DeclarationSyntax = { evidence: ExportEvidence; language: string | undefined };

async function declarationSyntax(index: ProjectIndex, declaration: SymbolDef): Promise<DeclarationSyntax> {
  const parsed = await parsedOrNull(index, declaration.file);
  if (!parsed) return { evidence: "exported", language: undefined };
  const language = parsed.sup.id;
  const start = declaration.range.start.index;
  if (start === undefined) return { evidence: "exported", language };
  const nameNode = parsed.tree.rootNode.descendantForIndex(start, start);
  const owner = outermostClassName(nameNode);
  const keptByUnexportedClass = owner !== null && !namesExportedDeclaration(owner);
  if (keptByUnexportedClass || keptPrivateByItsClass(nameNode)) return { evidence: "private-member", language };
  return { evidence: namesExportedDeclaration(nameNode) ? "exported" : "unexported", language };
}

/**
 * The files whose `import M;` binds nothing while a file that declares `M` exports `definition` or a declaration that
 * answers to its name (a prototype beside its definition), so the module has several declarers. A use such an import
 * names is not provably a use of the declaration, which makes its references partial with `unresolved_import`. A module
 * that no indexed file declares is an unbound name and a module that one file declares binds that file, so neither
 * lists a file here. Only a declaration written exported counts, and only the declaring file's syntax is read for it. The
 * declarations that answer to one name are one entity: when any of them is a member no importer can name (of a class the
 * module keeps to itself, or one its class keeps private), that entity is private, even where the module defines it in
 * an export block.
 */
export async function cppFilesWithUnboundModuleImport(
  index: ProjectIndex,
  definition: SymbolDef,
  _candidateFiles: readonly FileId[],
  equivalentDefinitions: readonly SymbolDef[],
): Promise<readonly FileId[]> {
  const declarations: Array<{ declaration: SymbolDef; modules: string[] }> = [];
  for (const declaration of [definition, ...equivalentDefinitions]) {
    const declared = index.byFile.get(fileIdentityKey(declaration.file))?.declaredContainers;
    if (!declared?.length) continue;
    const importers = unboundModuleImporters(index);
    const modules = declared.filter((name) => importers.has(name));
    if (modules.length) declarations.push({ declaration, modules });
  }
  const files = new Map<string, FileId>();
  for (const { declaration, modules } of declarations) {
    const { evidence, language } = await declarationSyntax(index, declaration);
    if (evidence === "private-member") return [];
    if (evidence === "unexported") continue;
    const importers = unboundModuleImporters(index);
    const canImport = importersOfLanguageOf(declaration.file, language, index.languageExtensions);
    for (const name of modules) {
      for (const file of importers.get(name) ?? []) {
        if (canImport(file)) files.set(fileIdentityKey(file), file);
      }
    }
  }
  return [...files.values()];
}
