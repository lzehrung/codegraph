import { cCallingConvention, cFieldSelector, cTagRole } from "../../languages/definitions/c.js";
import type { SyntaxNodeLike } from "../../languages/types.js";
import { fileIdentityKey } from "../../util/paths.js";
import { cFamilyIncludeEntryOffsets } from "../navigation-cpp.js";
import { okGoToResult } from "../navigation-provenance.js";
import { moduleLocalDefinitionsNamed } from "../navigation-resolve.js";
import type { ParsedFileContext } from "../parse-context.js";
import { tryEnsureParsedContextForIndex } from "../parsed-cache.js";
import { findClosestScopeBinding } from "../scope-lookup.js";
import { closestContainingScope } from "../scope-nodes.js";
import { SymbolKind, type ModuleIndex, type SymbolDef } from "../types.js";
import type { ReceiverHooks } from "./types.js";

type CFile = { mod: ModuleIndex; parsed: ParsedFileContext };
type CRecord = { file: CFile; record: SyntaxNodeLike };
type CWrittenType = CRecord & { depth: number };
const RECORDS: Readonly<Record<string, true>> = { struct_specifier: true, union_specifier: true };
const DECLARATIONS: Readonly<Record<string, true>> = {
  declaration: true,
  field_declaration: true,
  parameter_declaration: true,
  type_definition: true,
};
const MAX_TYPEDEF_CHAIN = 16;
const UNPROVEN_FIELD = { status: "not_found", reason: "No proven C field declaration for this receiver" } as const;

/** A C selector reads one aggregate body, not the file scope's collection of field spellings. */
export const resolveCFieldAccess: NonNullable<ReceiverHooks["resolveAccess"]> = async (site) => {
  const { index, node, mod, deps } = site;
  if (cCallingConvention(node)) return { status: "not_found", reason: "Calling-convention macros are not resolved" };
  if (node.type !== "field_identifier") return;
  if (!cFieldSelector(node)) {
    const declaration = moduleLocalDefinitionsNamed(index, mod.file, node.text).find(
      (def) => def.isMember && def.range.start.index === node.startIndex,
    );
    return declaration ? okGoToResult(index, declaration, { resolution: "exact", confidence: "high" }) : UNPROVEN_FIELD;
  }
  const here: CFile = { mod, parsed: site };
  const scopes = (file: CFile) => {
    const { source, sup, tree } = file.parsed;
    return (file === here && site.scopeIndex) || deps.getScopeIndex(index, file.mod, source, sup, tree);
  };
  const bindingAt = (file: CFile, name: SyntaxNodeLike) =>
    findClosestScopeBinding(scopes(file), name.text, name, file.parsed.sup);

  async function load(def: SymbolDef): Promise<CFile | undefined> {
    if (fileIdentityKey(def.file) === fileIdentityKey(mod.file)) return here;
    const owner = index.byFile.get(fileIdentityKey(def.file));
    if (!owner) return;
    const parsed = await (site.loadParsedFile
      ? site.loadParsedFile(owner.file)
      : tryEnsureParsedContextForIndex(index, owner.file));
    if (parsed) return { mod: owner, parsed };
  }

  function* included(file: CFile, name: string, before: number): Iterable<SymbolDef> {
    if (!file.mod.imports.length) return;
    for (const [key, offset] of cFamilyIncludeEntryOffsets(index, file.mod, file.parsed.tree)) {
      if (offset >= before) break;
      // path-identity: file-key -- The include entry table already supplies file identity keys.
      const header = index.byFile.get(key);
      if (!header || header === file.mod) continue;
      for (const def of moduleLocalDefinitionsNamed(index, header.file, name)) {
        if (!def.functionScoped && (!def.isMember || def.cTag)) yield def;
      }
    }
  }

  async function complete(file: CFile, record: SyntaxNodeLike): Promise<CRecord | undefined> {
    const tag = record.childForFieldName("name");
    if (!tag) return record.childForFieldName("body") ? { file, record } : undefined;
    const scope = scopes(file);
    const bound = bindingAt(file, tag)?.node;
    const region = bound ? closestContainingScope(scope, bound) : scope.allScopes[0];
    let found: CRecord | undefined;
    // A block-scope tag stays distinct from a file-scope tag with the same name.
    for (const def of moduleLocalDefinitionsNamed(index, file.mod.file, tag.text)) {
      if (def.cTag !== "declaration") continue;
      const name = deps.nameNodeForDef(file.parsed, def);
      if (!name?.parent || closestContainingScope(scope, name) !== region) continue;
      if (file === here && name.startIndex >= node.startIndex) continue;
      if (found || name.parent.type !== record.type) return;
      found = { file, record: name.parent };
    }
    // A reference in a parameter list can introduce a tag if no tag is visible.
    // If an include supplies the earlier tag, a provisional lexical binding does not hide it.
    const provisional = !!bound && cTagRole(bound) === "reference" && !found;
    const fileScope = region?.kind === "module";
    if (!fileScope && (!provisional || file !== here)) return found;
    const before = fileScope ? node.startIndex : tag.startIndex;
    let target: SymbolDef | undefined;
    if (file !== here) {
      for (const def of moduleLocalDefinitionsNamed(index, mod.file, tag.text)) {
        if (def.cTag !== "declaration" || def.functionScoped) continue;
        if ((def.range.start.index ?? Infinity) >= node.startIndex) continue;
        if (found || target) return;
        target = def;
      }
    }
    for (const def of included(here, tag.text, before)) {
      if (def.cTag !== "declaration" || fileIdentityKey(def.file) === fileIdentityKey(file.mod.file)) continue;
      if (found || target) return;
      target = def;
    }
    if (!target) return found;
    const owner = await load(target);
    const declaration = owner && deps.nameNodeForDef(owner.parsed, target)?.parent;
    if (owner && declaration?.type === record.type) return { file: owner, record: declaration };
  }

  async function written(file: CFile, name: SyntaxNodeLike, seen: number): Promise<CWrittenType | undefined> {
    if (!seen) return;
    let depth = 0;
    let declaration = name.parent;
    for (; declaration && !DECLARATIONS[declaration.type]; declaration = declaration.parent) {
      if (declaration.type === "pointer_declarator" || declaration.type === "array_declarator") depth++;
      else if (declaration.type !== "init_declarator" && declaration.type !== "parenthesized_declarator") return;
    }
    return writtenType(file, declaration?.childForFieldName("type"), depth, seen);
  }

  async function writtenType(file: CFile, type: SyntaxNodeLike | null | undefined, depth: number, seen: number) {
    if (!type) return;
    if (RECORDS[type.type]) {
      const owner = await complete(file, type);
      return owner && { ...owner, depth };
    }
    if (type.type !== "type_identifier") return;
    const alias = await declaredName(file, type, SymbolKind.TypeAlias);
    const underlying = alias && (await written(alias.file, alias.name, seen - 1));
    return underlying && { ...underlying, depth: underlying.depth + depth };
  }

  async function declaredName(file: CFile, name: SyntaxNodeLike, kind: SymbolKind) {
    let binding = bindingAt(file, name);
    while (binding?.kind === "param" && outsidePrototype(binding.node, name))
      binding = binding.earlierSameScope ?? null;
    if (binding?.node) {
      const expectedKind = kind === SymbolKind.TypeAlias ? "type" : "local";
      if (binding.kind !== expectedKind && !(kind === SymbolKind.Variable && binding.kind === "param")) return;
      for (let earlier = binding.earlierSameScope; earlier?.node; earlier = earlier.earlierSameScope) {
        if (earlier.kind !== "param" || !outsidePrototype(earlier.node, name)) return;
      }
      return { file, name: binding.node };
    }
    let target: SymbolDef | undefined;
    for (const def of included(file, name.text, name.startIndex)) {
      if (def.kind !== kind || def.cTag) continue;
      if (target) return;
      target = def;
    }
    const owner = target && (await load(target));
    const declaration = owner && target && deps.nameNodeForDef(owner.parsed, target);
    if (owner && declaration) return { file: owner, name: declaration };
  }

  function select(owner: CRecord, spelling: string): { def: SymbolDef; name: SyntaxNodeLike } | undefined {
    let member: { def: SymbolDef; name: SyntaxNodeLike } | undefined;
    for (const def of moduleLocalDefinitionsNamed(index, owner.file.mod.file, spelling)) {
      if (!def.isMember || def.kind !== SymbolKind.Variable) continue;
      const name = deps.nameNodeForDef(owner.file.parsed, def);
      if (!name || !fieldBelongsTo(name, owner.record)) continue;
      if (member) return;
      member = { def, name };
    }
    return member;
  }

  async function receiver(expr: SyntaxNodeLike | null): Promise<CWrittenType | undefined> {
    if (!expr) return;
    if (expr.type === "identifier") {
      const value = await declaredName(here, expr, SymbolKind.Variable);
      return value && written(value.file, value.name, MAX_TYPEDEF_CHAIN);
    }
    if (expr.type === "parenthesized_expression") {
      return receiver(expr.namedChildren.find((n) => n.type !== "comment") ?? null);
    }
    if (expr.type === "cast_expression") {
      const type = expr.childForFieldName("type");
      let depth = 0;
      for (
        let pointer = type?.childForFieldName("declarator");
        pointer;
        pointer = pointer.childForFieldName("declarator")
      ) {
        if (pointer.type !== "abstract_pointer_declarator") return;
        depth++;
      }
      return writtenType(here, type?.childForFieldName("type"), depth, MAX_TYPEDEF_CHAIN);
    }
    const isSubscript = expr.type === "subscript_expression";
    if (expr.type !== "pointer_expression" && !isSubscript && expr.type !== "field_expression") return;
    const base = await receiver(expr.childForFieldName("argument"));
    if (!base) return;
    const op = expr.childForFieldName("operator")?.type;
    if (op === "&") return { ...base, depth: base.depth + 1 };
    if (op === "*" || isSubscript) return base.depth ? { ...base, depth: base.depth - 1 } : undefined;
    const field = expr.childForFieldName("field");
    if (!field || base.depth !== (op === "->" ? 1 : 0)) return;
    const member = select(base, field.text);
    return member && written(base.file, member.name, MAX_TYPEDEF_CHAIN);
  }

  const access = node.parent!;
  let owner: CWrittenType | undefined;
  if (access.type === "field_expression") {
    owner = await receiver(access.childForFieldName("argument"));
  } else if (access.type === "offsetof_expression") {
    const type = access.childForFieldName("type");
    if (!type || type.childForFieldName("declarator")) return UNPROVEN_FIELD;
    owner = await writtenType(here, type.childForFieldName("type"), 0, MAX_TYPEDEF_CHAIN);
  } else {
    const pair = access.parent;
    const initializer = pair?.parent?.parent;
    if (initializer?.type === "init_declarator" && pair?.childForFieldName("designator")?.id === access.id) {
      const declarator = initializer.childForFieldName("declarator");
      if (declarator?.type === "identifier") owner = await written(here, declarator, MAX_TYPEDEF_CHAIN);
    }
  }
  const depth = access.childForFieldName("operator")?.type === "->" ? 1 : 0;
  const member = owner?.depth === depth ? select(owner, node.text) : undefined;
  return member ? okGoToResult(index, member.def, { resolution: "member-access", confidence: "high" }) : UNPROVEN_FIELD;
};

/** A prototype parameter has no binding after the declarator, even in a recovered scope. */
function outsidePrototype(name: SyntaxNodeLike | undefined, use: SyntaxNodeLike): boolean {
  let node = name?.parent;
  while (node && !DECLARATIONS[node.type] && node.type !== "function_definition") node = node.parent;
  if (node?.type !== "parameter_declaration") return false;
  for (node = node.parent; node; node = node.parent) {
    if (node.type === "function_definition") return false;
    if (DECLARATIONS[node.type]) return use.startIndex < node.startIndex || use.endIndex > node.endIndex;
  }
  return false;
}

/** An anonymous aggregate without a declarator promotes its fields into the enclosing body. */
function fieldBelongsTo(name: SyntaxNodeLike, outer: SyntaxNodeLike): boolean {
  for (let scope = name.parent; scope; scope = scope.parent) {
    if (!RECORDS[scope.type]) continue;
    if (scope.id === outer.id) return true;
    const member = scope.parent;
    if (
      scope.childForFieldName("name") ||
      member?.type !== "field_declaration" ||
      member.childForFieldName("declarator")
    ) {
      return false;
    }
  }
  return false;
}
