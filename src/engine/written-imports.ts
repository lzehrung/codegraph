/**
 * The imports of a text as somebody wrote them, for the functions of the library that take one text and no index. The
 * Rust engine knows what a file depends on and where that is. Its index has no place for the form: an alias, a static
 * import, `#[path]`, or `@cImport`, which leads to no file. That stands in the syntax tree and is read here.
 */
import { appendUniqueSpecifiers, makeSeenSet } from "../graphs/specifiers/collection-utils.js";
import type { ImportBinding } from "../indexer/import-types.js";
import type { SyntaxNodeLike, SyntaxTreeLike } from "../languages/types.js";
import type { Range } from "../types.js";
import { toRange, unquote } from "../util/ast.js";
import { normalizeCsharpIdentifier } from "../util/identifiers.js";
import { cFamilyImportFormFromText, isRubyLoadForm, type ModuleSpecifier } from "../util/specifiers.js";

export type WrittenImport = {
  /** How it is listed as a dependency. Nothing for one that names no file, such as `extern alias`. */
  specifier?: ModuleSpecifier;
  /** What it binds. The engine says where that is, unless no file can be behind it. */
  binding?: ImportBinding;
  isOutside?: true;
  /** The name that leads to the target, where the engine lists no import of the same form. */
  name?: SyntaxNodeLike;
  /** The name of a C# alias. Only its target tells whether it stands for a type or for a namespace. */
  alias?: string;
};

type ImportReader = (tree: SyntaxTreeLike, source: string) => WrittenImport[];

/** A name of several parts and its last one. */
type NamePath = { value: string; leaf: SyntaxNodeLike };

function childrenOf(node: SyntaxNodeLike): SyntaxNodeLike[] {
  const children: SyntaxNodeLike[] = [];
  for (let child = node.child(0); child; child = node.child(children.length)) children.push(child);
  return children;
}

const CSHARP_NAMES: Readonly<Record<string, true>> = {
  identifier: true,
  qualified_name: true,
  alias_qualified_name: true,
  predefined_type: true,
};

/** Types that are made of other ones, which no `using` takes names from. */
const CSHARP_MADE_TYPES: Readonly<Record<string, true>> = {
  array_type: true,
  nullable_type: true,
  pointer_type: true,
  ref_type: true,
  generic_name: true,
};

/** What can hold a `using`. The grammar puts those that it could not place into `ERROR`. */
const CSHARP_CONTAINERS: Readonly<Record<string, true>> = {
  compilation_unit: true,
  namespace_declaration: true,
  declaration_list: true,
  preproc_if: true,
  preproc_elif: true,
  preproc_else: true,
  ERROR: true,
};

function csharpPath(node: SyntaxNodeLike | null | undefined): NamePath | null {
  if (!node || CSHARP_MADE_TYPES[node.type]) return null;
  if (node.type === "identifier" || node.type === "predefined_type") return { value: node.text, leaf: node };
  const isAliased = node.type === "alias_qualified_name";
  if (!isAliased && node.type !== "qualified_name") {
    return csharpPath(node.namedChildren.find((child) => CSHARP_NAMES[child.type]));
  }
  const before = node.childForFieldName(isAliased ? "alias" : "qualifier");
  const space = csharpPath(before);
  const name = csharpPath(node.childForFieldName("name"));
  const isBroken = before ? !space : isAliased;
  if (!name || isBroken) return null;
  const separator = isAliased ? "::" : ".";
  return { value: space ? space.value + separator + name.value : name.value, leaf: name.leaf };
}

/** `List` of `Kit.List<int>`. */
function csharpLeaf(node: SyntaxNodeLike): SyntaxNodeLike | undefined {
  if (node.type === "identifier" || node.type === "predefined_type") return node;
  if (node.type === "generic_name") return node.namedChildren.find((child) => child.type === "identifier");
  const name = node.childForFieldName("name");
  const leaf = name ? csharpLeaf(name) : undefined;
  return leaf ?? node.namedChildren.toReversed().map(csharpLeaf).find(Boolean);
}

function csharpDirectives(node: SyntaxNodeLike): SyntaxNodeLike[] {
  if (node.type === "using_directive" || node.type === "extern_alias_directive") return [node];
  return CSHARP_CONTAINERS[node.type] ? node.namedChildren.flatMap(csharpDirectives) : [];
}

/** The grammar leaves the `@` of `@class` out of the name. */
function csharpRange(node: SyntaxNodeLike, source: string): Range {
  const range = toRange(node);
  if (source[node.startIndex - 1] !== "@") return range;
  const { line, column } = range.start;
  return { ...range, start: { line, column: column - 1, index: node.startIndex - 1 } };
}

function csharpImports(tree: SyntaxTreeLike, source: string): WrittenImport[] {
  return csharpDirectives(tree.rootNode).flatMap((directive): WrittenImport[] => {
    const alias = directive.childForFieldName("name");
    if (directive.type === "extern_alias_directive") {
      return alias ? [{ binding: { kind: "namespace", localNS: alias.text, from: alias.text }, isOutside: true }] : [];
    }
    const written = directive.namedChildren.find((child) => child !== alias && child.type !== "comment");
    if (!written) return [];
    const path = csharpPath(written);
    const words = childrenOf(directive);
    const isStatic = words.some((word) => word.type === "static");
    const isGlobal = words.some((word) => word.type === "global");
    const given = alias ? { alias: normalizeCsharpIdentifier(alias.text) } : {};
    const global = path && isGlobal ? { csharpGlobal: { from: path.value, isStatic, ...given } } : {};
    if (!alias) {
      if (!path) return [];
      const binding: ImportBinding = {
        kind: "star",
        from: path.value,
        typeOnly: false,
        csharpDirectiveStartIndex: directive.startIndex,
        ...(isStatic ? { staticMembersOf: path.value.replace(/^global::/u, "") } : {}),
        ...global,
      };
      return [{ specifier: { spec: path.value }, binding, name: path.leaf }];
    }
    const localRange = csharpRange(alias, source);
    const local = source.slice(localRange.start.index, alias.endIndex);
    const aliased = { kind: "named", local, explicitAlias: true, localRange, typeOnly: false } as const;
    if (!path) {
      // `using Rows = List<int>;` gives a type a name and takes none from a file.
      const from = written.text;
      const imported = (csharpLeaf(written) ?? written).text;
      return [{ binding: { ...aliased, imported, from, resolved: { external: from } }, isOutside: true }];
    }
    const importedRange = csharpRange(path.leaf, source);
    const imported = source.slice(importedRange.start.index, path.leaf.endIndex);
    const binding: ImportBinding = { ...aliased, imported, from: path.value, importedRange, ...global };
    const name = normalizeCsharpIdentifier(alias.text);
    return [{ specifier: { spec: path.value }, binding, name: path.leaf, alias: name }];
  });
}

const JVM_NAMES: Readonly<Record<string, true>> = {
  identifier: true,
  scoped_identifier: true,
  qualified_identifier: true,
};

const JVM_IMPORTS: Readonly<Record<string, true>> = {
  import_declaration: true,
  import: true,
};

/** The parts of a dotted name. A comment can stand between them. */
function jvmParts(node: SyntaxNodeLike): SyntaxNodeLike[] {
  if (node.type === "identifier") return [node];
  return node.namedChildren.filter((child) => JVM_NAMES[child.type]).flatMap(jvmParts);
}

/** The nodes at the top of a file. Around an error, the grammar leaves those that it has read in `ERROR`. */
function topLevelNodes(parent: SyntaxNodeLike): SyntaxNodeLike[] {
  let depth = 0;
  return childrenOf(parent).flatMap((node) => {
    if (node.type === "{") depth += 1;
    else if (node.type === "}") depth = Math.max(0, depth - 1);
    else if (!depth) return node.type === "ERROR" ? topLevelNodes(node) : [node];
    return [];
  });
}

function jvmImports(tree: SyntaxTreeLike): WrittenImport[] {
  const statements = topLevelNodes(tree.rootNode).filter((node) => JVM_IMPORTS[node.type]);
  return statements.flatMap((statement): WrittenImport[] => {
    const words = childrenOf(statement);
    const isStatic = words.some((word) => word.type === "static");
    const isWildcard = words.some((word) => word.type === "asterisk" || word.type === "*");
    const [name, alias] = words.filter((word) => JVM_NAMES[word.type]);
    const parts = name ? jvmParts(name) : [];
    const leaf = parts.at(-1);
    if (!leaf) return [];
    const path = parts.map((part) => part.text).join(".");
    // A static member is found through the type that has it.
    const isMember = isStatic && !isWildcard;
    const from = isMember ? path.slice(0, Math.max(path.lastIndexOf("."), 0)) : path;
    const specifier: ModuleSpecifier = {
      spec: from || path,
      ...(isMember && from ? { raw: path } : {}),
      ...(isWildcard && !isStatic ? { jvmPackageWildcard: true } : {}),
    };
    const last = from.slice(from.lastIndexOf(".") + 1);
    const owner = isStatic ? { jvmStaticWildcardName: last } : {};
    if (isWildcard) {
      const scope = isStatic ? owner : { jvmTypeWildcardName: last };
      return [{ specifier, binding: { kind: "star", from, ...scope, typeOnly: false } }];
    }
    const importedRange = toRange(leaf);
    const binding: ImportBinding = {
      kind: "named",
      local: (alias ?? leaf).text,
      imported: leaf.text,
      from,
      ...owner,
      ...(alias ? { explicitAlias: true } : {}),
      importedRange,
      localRange: alias ? toRange(alias) : importedRange,
      typeOnly: false,
    };
    return [{ specifier, binding }];
  });
}

/** The attributes in front of an item, the nearest first. */
function rustAttributes(item: SyntaxNodeLike): string[] {
  const attributes: string[] = [];
  for (let node = item.previousSibling; node; node = node.previousSibling) {
    if (node.type === "attribute_item") attributes.push(node.text);
    else if (!node.type.endsWith("comment")) break;
  }
  return attributes;
}

const isForTests = (attribute: string): boolean => /^#\s*\[\s*cfg\s*\(\s*test\s*\)\s*\]$/u.test(attribute);

const pathIn = (attribute: string): string | undefined =>
  /^#\s*\[\s*path\s*=\s*(?:r(#*)"([\s\S]*?)"\1|"([^"]*)")\s*\]$/u.exec(attribute)?.slice(2).find(Boolean);

function rustSegments(node: SyntaxNodeLike): string[] {
  if (node.type !== "scoped_identifier") return [node.text];
  const [path, name] = [node.childForFieldName("path"), node.childForFieldName("name")];
  return [...(path ? rustSegments(path) : []), ...(name ? [name.text] : [])];
}

/** The names of a path with the groups around it, the last one of them in the text, and what it is called here. */
type RustPath = { names: string[]; leaf: SyntaxNodeLike; alias?: SyntaxNodeLike };

const lastRustName = (node: SyntaxNodeLike): SyntaxNodeLike =>
  (node.type === "scoped_identifier" && node.childForFieldName("name")) || node;

/** The paths of a `use`: `kit::{self, Box as Lid, tools::*}` has three. */
function rustPaths(node: SyntaxNodeLike, around: readonly string[] = []): RustPath[] {
  const path = node.childForFieldName("path");
  if (node.type === "use_as_clause") {
    const alias = node.childForFieldName("alias");
    return (path ? rustPaths(path, around) : []).map((each) => ({ ...each, ...(alias ? { alias } : {}) }));
  }
  if (node.type === "use_list") return node.namedChildren.flatMap((part) => rustPaths(part, around));
  if (node.type === "scoped_use_list") {
    const list = node.childForFieldName("list");
    return list ? rustPaths(list, path ? [...around, ...rustSegments(path)] : around) : [];
  }
  if (node.type === "use_wildcard") {
    const within = node.namedChildren.find((child) => !child.type.endsWith("comment"));
    // `kit::{*}` takes from the path in front of the group.
    const from = within ?? node.parent?.parent?.childForFieldName("path");
    return [{ names: [...around, ...(within ? rustSegments(within) : []), "*"], leaf: lastRustName(from ?? node) }];
  }
  return node.type.endsWith("comment") ? [] : [{ names: [...around, ...rustSegments(node)], leaf: lastRustName(node) }];
}

/** What a path of a `use` binds. */
function rustBinding({ names, leaf, alias }: RustPath): WrittenImport | undefined {
  const last = names.at(-1)!;
  const before = names.slice(0, -1).join("::");
  if (last === "*") {
    return before ? { binding: { kind: "star", from: `${before}::*`, typeOnly: false }, name: leaf } : undefined;
  }
  const localRange = toRange(alias ?? leaf);
  if (before && last !== "self") {
    const given = alias ? { explicitAlias: true as const } : {};
    const names = { local: (alias ?? leaf).text, imported: last, importedRange: toRange(leaf), localRange };
    return { binding: { kind: "named", ...names, from: before, ...given, typeOnly: false } };
  }
  const from = before || last;
  const localNS = alias?.text ?? names.at(before ? -2 : -1)!;
  return { binding: { kind: "namespace", localNS, from, localRange, typeOnly: false } };
}

function rustUse({ names: path }: RustPath, statementStartIndex: number): ModuleSpecifier | undefined {
  const last = path.at(-1)!;
  const before = path.slice(0, -1).join("::");
  // `use kit::{self}` and `use kit` name the module itself.
  if (!before) return last === "*" ? undefined : { spec: last, statementStartIndex };
  if (last === "self") return { spec: before, statementStartIndex };
  const at = path[0] === "super" ? { statementStartIndex } : {};
  if (last === "*") return { spec: `${before}::*`, ...at };
  const isRelative = /^(?:crate|self|super)$/u.test(path[0]!);
  return { spec: before, ...(isRelative ? { raw: `${before}::${last}` } : {}), ...at };
}

/** What a Rust file takes from others, and what it binds. A file does not depend on what only its tests need. */
function rustImports(tree: SyntaxTreeLike): WrittenImport[] {
  const found: ModuleSpecifier[] = [];
  const add = (specifiers: ModuleSpecifier[]): void => appendUniqueSpecifiers(found, specifiers, makeSeenSet(found));
  const bindings: WrittenImport[] = [];
  const pending: { node: SyntaxNodeLike; modules: readonly string[]; isTest?: boolean }[] = [
    { node: tree.rootNode, modules: [] },
  ];
  for (let next = pending.pop(); next; next = pending.pop()) {
    const { node } = next;
    let { modules, isTest = false } = next;
    const isModule = node.type === "mod_item";
    const nameNode = node.childForFieldName("name");
    const name = nameNode?.text;
    const argument = node.type === "use_declaration" ? node.childForFieldName("argument") : null;
    if (isModule || argument || node.type === "extern_crate_declaration") {
      const attributes = rustAttributes(node);
      const isForTest = attributes.some(isForTests);
      isTest ||= isForTest;
      const { startIndex: statementStartIndex } = node;
      const body = isModule ? node.childForFieldName("body") : null;
      if (argument) {
        if (!isForTest) bindings.push(...rustPaths(argument).flatMap((path) => rustBinding(path) ?? []));
      } else if (name && !isForTest) {
        const alias = node.childForFieldName("alias") ?? nameNode;
        const binding = { kind: "namespace", localNS: alias.text, from: name, typeOnly: false } as const;
        // A module with a body is no file, and its name has always stood here.
        if (body) bindings.push({ binding: { ...binding, resolved: { external: name } }, isOutside: true });
        else bindings.push({ binding: { ...binding, localRange: toRange(alias) } });
      }
      if (isTest) {
        // What follows counts only for the code of a build without tests.
      } else if (argument) {
        add(rustPaths(argument).flatMap((path) => rustUse(path, statementStartIndex) ?? []));
      } else if (name && isModule && !body) {
        const pathAttribute = attributes.map(pathIn).find(Boolean);
        // The directory of such a path depends on the modules around it.
        const spec = pathAttribute ? [...modules, name].join("::") : name;
        add([{ spec, ...(pathAttribute ? { pathAttribute } : {}), statementStartIndex }]);
      } else if (name) {
        found.push({ spec: name });
        if (isModule) modules = [...modules, name];
      }
    }
    for (const child of node.namedChildren.toReversed()) pending.push({ node: child, modules, isTest });
  }
  return [...found.map((specifier) => ({ specifier })), ...bindings];
}

/** `const kit = @import("kit.zig")`, `const Box = @import("kit.zig").Box` and `const c = @cImport(...)`. */
function zigBinding(call: SyntaxNodeLike, from: string): ImportBinding | undefined {
  const isMember = call.parent?.type === "field_expression";
  const value = isMember ? call.parent! : call;
  const variable = value.parent?.type === "variable_declaration" ? value.parent : undefined;
  const local = variable?.namedChildren.find((child) => child.type === "identifier");
  if (!local || local.text === "_") return undefined;
  const localRange = toRange(local);
  if (!isMember) return { kind: "namespace", localNS: local.text, from, localRange, typeOnly: false };
  const member = value.namedChildren.findLast((child) => child.type === "identifier");
  if (!member) return undefined;
  const names = { local: local.text, imported: member.text, importedRange: toRange(member), localRange };
  return { kind: "named", ...names, from, explicitAlias: true, typeOnly: false };
}

function zigImports(tree: SyntaxTreeLike): WrittenImport[] {
  const found: WrittenImport[] = [];
  const pending = [tree.rootNode as SyntaxNodeLike];
  for (let node = pending.pop(); node; node = pending.pop()) {
    pending.push(...node.namedChildren.toReversed());
    if (node.type !== "builtin_function") continue;
    const name = node.namedChildren.find((child) => child.type === "builtin_identifier")?.text;
    const words = node.namedChildren.find((child) => child.type === "arguments")?.namedChildren ?? [];
    const path = words.find((word) => word.type === "string");
    let from: string | undefined;
    // The headers of `@cImport` stand in code of their own, so its name stands for them.
    if (name === "@cImport") from = name;
    else if (name === "@import" && path) from = unquote(path.text);
    if (!from) continue;
    const binding = zigBinding(node, from);
    found.push({ specifier: { spec: from }, ...(binding ? { binding } : {}) });
  }
  return found;
}

/** What an `#include` or an `import` of C++ names: a text, a macro that stands for one, or a module. */
const C_INCLUDED: Readonly<Record<string, true>> = {
  identifier: true,
  module_name: true,
  string_literal: true,
  system_lib_string: true,
};

function cImports(tree: SyntaxTreeLike): WrittenImport[] {
  const found: WrittenImport[] = [];
  const pending = [tree.rootNode as SyntaxNodeLike];
  for (let node = pending.pop(); node; node = pending.pop()) {
    if (node.type !== "preproc_include" && node.type !== "import_declaration") {
      pending.push(...node.namedChildren.toReversed());
      continue;
    }
    const included = node.namedChildren.find((child) => C_INCLUDED[child.type]);
    if (!included) continue;
    const includeForm = cFamilyImportFormFromText(node.text, included.text);
    const from = unquote(included.text);
    const form = includeForm ? { includeForm } : {};
    found.push({ specifier: { spec: from, ...form }, binding: { kind: "star", from, ...form, typeOnly: false } });
  }
  return found;
}

/** `require "x"` and the like, wherever they stand. Each written part of a path that code puts together counts. */
function rubyImports(tree: SyntaxTreeLike): WrittenImport[] {
  const found: WrittenImport[] = [];
  const pending = [tree.rootNode as SyntaxNodeLike];
  for (let node = pending.pop(); node; node = pending.pop()) {
    pending.push(...node.namedChildren.toReversed());
    const method = node.type === "call" ? node.childForFieldName("method") : null;
    const rubyLoadForm = method?.type === "identifier" ? method.text : undefined;
    if (!isRubyLoadForm(rubyLoadForm)) continue;
    const texts = node.childForFieldName("arguments")?.namedChildren.filter((child) => child.type === "string") ?? [];
    for (const part of texts.flatMap((text) => text.namedChildren)) {
      if (part.type !== "string_content") continue;
      const from = part.text;
      found.push({ specifier: { spec: from, rubyLoadForm }, binding: { kind: "star", from, rubyLoadForm } });
    }
  }
  return found;
}

/** The languages for which the index of the engine does not say all that the library lists for a text. */
export const WRITTEN_IMPORTS: Readonly<Partial<Record<string, ImportReader>>> = {
  c: cImports,
  cpp: cImports,
  csharp: csharpImports,
  java: jvmImports,
  kotlin: jvmImports,
  ruby: rubyImports,
  rust: rustImports,
  zig: zigImports,
};
