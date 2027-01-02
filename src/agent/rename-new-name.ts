import path from "node:path";
import { engineFileOf } from "../engine/view.js";
import { nearestMemberContainer } from "../graphs/symbol-graph-detailed/receiver-calls.js";
import { getCompilationUnitPeers } from "../indexer/compilation-units.js";
import { getCachedScope, visitNamedNodeSpellings } from "../indexer/navigation-references.js";
import { resolveExport } from "../indexer/navigation-resolve.js";
import { ensureParsedContextForIndex, readQuerySourceForIndexSync } from "../indexer/parsed-cache.js";
import { isMemberDefinition } from "../indexer/reference-context.js";
import { exportEdgeIndex } from "../indexer/reference-query-index.js";
import { findClosestScopeBinding } from "../indexer/scope-lookup.js";
import {
  closestContainingScope,
  isDeclaredNameNode,
  isNonLexicalValueUse,
  scopeAllowsUse,
  scopeNodesFor,
} from "../indexer/scope-nodes.js";
import type { Scope } from "../indexer/scope-types.js";
import { SymbolKind, type ModuleIndex, type ProjectIndex, type SymbolDef } from "../indexer/types.js";
import { supportForFileWithoutHeaderSample, type LanguageSupport } from "../languages.js";
import type { SyntaxNodeLike } from "../languages/types.js";
import type { Range } from "../types.js";
import { containsNode, toRange } from "../util/ast.js";
import { bloomFilterMayContainName } from "../util/bloom-filter.js";
import { isMemberAccessNode } from "../util/member-access.js";
import { fileIdentityKey } from "../util/paths.js";
import { normalizeAgentFilePath } from "./normalize.js";
import type { AgentProjectSnapshot } from "./session.js";

/** Whether a receiver, a path, a label or a sigil answers for `node`, so that no declaration in scope does. */
function isMemberPosition(sup: LanguageSupport, node: SyntaxNodeLike): boolean {
  const row = scopeNodesFor(sup.id);
  const { parent, type } = node;
  if (type === "field_identifier" || parent?.type === "variable_name" || isNonLexicalValueUse(row, node)) return true;
  if (row.nonLexicalUse?.(node) || row.bindingRules?.nonLexicalUse?.(node)) return true;
  return !!parent && parent.startIndex < node.startIndex && isMemberAccessNode(sup, parent);
}

/** Whether `node` declares the member `name` of the type `owner`; an assignment can do that too (`this.size = 1`). */
function declaresMember(owner: SyntaxNodeLike, node: SyntaxNodeLike, name: string, { locals }: ModuleIndex): boolean {
  if (nearestMemberContainer(node)?.id !== owner.id) return false;
  if (node.parent?.childForFieldName("object")?.type === "this") return true;
  return locals.some((def) => def.isMember && def.localName === name && def.range.start.index === node.startIndex);
}

/** The word that the language keeps for itself, if a rename takes or gives up one. A member has a dot in front. */
function keptWord(sup: LanguageSupport, { kind, localName }: SymbolDef, newName: string, dot: string) {
  const { reservedNames, reservedTypeNames, fixedNames, fixedCallableNames } = sup.identifierValidation ?? {};
  const isType = kind === SymbolKind.Class || kind === SymbolKind.Interface || kind === SymbolKind.TypeAlias;
  if (reservedNames?.test(dot + newName) || (isType && reservedTypeNames?.test(newName))) return newName;
  const callableNames = kind === SymbolKind.Function ? fixedCallableNames : undefined;
  return [newName, localName].find((name) => fixedNames?.test(dot + name) || callableNames?.test(dot + name));
}

/** The runner sees prefixes and exact hook names, not references to their declarations. */
function changesTestDiscovery(sup: LanguageSupport, file: string, target: SymbolDef, newName: string): boolean {
  const rules = sup.identifierValidation?.discoveredTestNames;
  if (!rules || target.functionScoped) return false;
  for (const rule of rules) {
    if (!rule.files.test(file)) continue;
    let pattern: RegExp | undefined;
    if (target.kind === SymbolKind.Class) pattern = rule.classes;
    if (target.kind === SymbolKind.Function) pattern = isMemberDefinition(target) ? rule.methods : rule.functions;
    if (!pattern) continue;
    const before = pattern.exec(sup.normalizeIdentifier(target.localName))?.[0];
    const after = pattern.exec(sup.normalizeIdentifier(newName))?.[0];
    if (before !== after) return true;
  }
  return false;
}

/** Why the language or its test runners refuse the new name, whatever else is declared. A member has a dot in front. */
function wordConflict(sup: LanguageSupport, file: string, target: SymbolDef, newName: string, dot: string) {
  const kept = keptWord(sup, target, newName, dot);
  let message = kept && `The language keeps "${kept}" for itself.`;
  if (!kept && changesTestDiscovery(sup, file, target, newName)) {
    message = `Renaming "${target.localName}" to "${newName}" changes test runner discovery.`;
  }
  return message && { file, location: { file, range: target.range }, reason: "invalid_identifier" as const, message };
}

/** What the language or a declaration in `module` already means by `newName`; `target` is one of its own. */
async function* conflictsInFile(
  index: ProjectIndex,
  module: ModuleIndex,
  target: SymbolDef | undefined,
  newName: string,
  edits: readonly { file: string; range: Range; kind: string }[],
) {
  const { file } = edits[0]!;
  const parsed = await ensureParsedContextForIndex(index, module.file);
  const { sup, tree } = parsed;
  const row = scopeNodesFor(sup.id);
  const scopes = getCachedScope(index, module.file, module, parsed);
  const types = new Set([...sup.nodeTypes.identifier, ...(sup.nodeTypes.shorthandPropertyIdentifier ?? [])]);
  const nodeAt = ({ start }: Range): SyntaxNodeLike => tree.rootNode.descendantForIndex(start.index!, start.index!);
  // The scope that holds what `name` means at a token: the file's for a name from elsewhere, none for a member or label.
  const holderOf = (node: SyntaxNodeLike, name = node.text): Scope | undefined => {
    if (!types.has(node.type) || isMemberPosition(sup, node)) return undefined;
    const binding = findClosestScopeBinding(scopes, name, node, sup);
    if (!binding && isDeclaredNameNode(sup, row, node)) return undefined;
    for (let scope = closestContainingScope(scopes, node); scope && binding; scope = scope.parent) {
      let held = scope.map.get(binding.canonicalName);
      while (held && held !== binding) held = held.earlierSameScope;
      if (held) return scope;
    }
    return scopes.allScopes[0];
  };
  // A function's parameters and the names of its body count as one scope.
  const functionOf = (scope: Scope): Scope | undefined =>
    scope.parent?.node.childForFieldName("body")?.id === scope.node.id ? scope.parent : scope;
  if (target) {
    // A word that no variable can have may name a member.
    const refused = wordConflict(sup, file, target, newName, holderOf(nodeAt(target.range)) ? "" : ".");
    if (refused) yield refused;
  }
  const uses = edits.map((edit) => nodeAt(edit.range));
  const areas = [...new Set(uses.flatMap((use) => holderOf(use) ?? []))];
  const captors = new Set(
    uses.map((use, at) => (edits[at]!.kind === "definition" ? undefined : holderOf(use, newName))),
  );
  const owner = target && isMemberDefinition(target) ? nearestMemberContainer(nodeAt(target.range)) : null;
  const isTaken = (node: SyntaxNodeLike): boolean => {
    if (owner && declaresMember(owner, node, newName, module)) return true;
    const holder = node.text.startsWith("$") === newName.startsWith("$") ? holderOf(node) : undefined;
    return areas.some((area) => {
      if (!holder || functionOf(holder) === functionOf(area)) return !!holder;
      // An inner declaration is harmless unless an edited use, which the renamed declaration itself is not, would mean it.
      const isHarmless = containsNode(area.node, holder.node) && !captors.has(holder);
      return !isHarmless && containsNode(area.node, node) && scopeAllowsUse(row, area, node);
    });
  };
  const tokens: SyntaxNodeLike[] = [];
  const spelling = sup.normalizeIdentifier(newName);
  const probe = sup.referenceSpelling?.(spelling) ?? spelling;
  const positions = owner ? undefined : "nonmember";
  visitNamedNodeSpellings(index, module.file, parsed, probe, undefined, (node) => tokens.push(node), positions);
  const taken = tokens.find(isTaken);
  const reason = owner ? ("name_collision" as const) : ("shadowing" as const);
  const message = `"${newName}" already has a meaning here.`;
  if (taken) yield { file, location: { file, range: toRange(taken) }, reason, message };
}

/** The files that have `target` under its own name through a star (`export *`, a Python star import). */
function starExportersOf(index: ProjectIndex, target: SymbolDef): ReadonlySet<ModuleIndex> {
  const { file, kind, localName } = target;
  const found = new Set<ModuleIndex>();
  const { reexportersByFrom } = exportEdgeIndex(index);
  const work = [fileIdentityKey(file)];
  for (const key of work) {
    for (const module of reexportersByFrom.get(key) ?? []) {
      if (found.has(module)) continue;
      const isStar = module.exports.some(
        (entry) => entry.type === "exportStar" && fileIdentityKey(entry.fromModule) === key,
      );
      if (!isStar) continue;
      const hit = resolveExport(index, module.file, localName, { allowLocalFallback: false });
      if (hit?.kind !== "resolved" || hit.def.kind !== kind || hit.def.localName !== localName) continue;
      if (fileIdentityKey(hit.def.file) !== fileIdentityKey(file)) continue;
      found.add(module);
      work.push(fileIdentityKey(module.file));
    }
  }
  return found;
}

/** Whether a dot, a colon or a quote stands directly before a name, as in `self.size`, `:size` and `"size"`. */
function followsMark(index: ProjectIndex, file: string, { start }: Range): boolean {
  const before = readQuerySourceForIndexSync(index, file)?.[start.index! - 1];
  return !!before && /[.:"']/.test(before);
}

/**
 * Why the program would not mean the same with `newName` at the edited places. `isVariable` says that a member gets the
 * name together with a variable.
 */
export async function* newNameConflicts(
  { index, root }: AgentProjectSnapshot,
  target: SymbolDef,
  newName: string,
  edits: readonly { file: string; range: Range; kind: string }[],
  isVariable: boolean,
) {
  const targetSupport = supportForFileWithoutHeaderSample(target.file, index.languageExtensions);
  // The Rust engine looks at what the new name means where it finds the uses. The words of the languages stand here.
  if (engineFileOf(index, target.file)) {
    const dot = isMemberDefinition(target) && !isVariable ? "." : "";
    const file = normalizeAgentFilePath(root, target.file);
    const refused = targetSupport && wordConflict(targetSupport, file, target, newName, dot);
    if (refused) yield refused;
    const { hasBareCalls, reservedNames } = targetSupport?.identifierValidation ?? {};
    if (refused || !hasBareCalls || !reservedNames?.test(newName)) return;
    const bare = edits.find(
      (edit) => edit.kind === "reference" && !followsMark(index, path.join(root, edit.file), edit.range),
    );
    if (!bare) return;
    const message = `The language reads "${newName}" as a word of its own where nothing stands in front of it.`;
    yield { file: bare.file, location: bare, reason: "invalid_identifier" as const, message };
    return;
  }
  const peers = getCompilationUnitPeers(index, target.file).files;
  const isTopLevel = !target.functionScoped && !isMemberDefinition(target);
  // Files of one package, namespace or module share their top-level names.
  for (const peer of isTopLevel ? peers : []) {
    const shared = resolveExport(index, peer, newName, { allowLocalFallback: false });
    if (shared?.kind !== "resolved" || isMemberDefinition(shared.def)) continue;
    const file = normalizeAgentFilePath(root, shared.def.file);
    const message = `A file that shares its names with this one already declares "${newName}".`;
    yield { file, location: { file, range: shared.def.range }, reason: "name_collision" as const, message };
    return;
  }
  // A star brings names to a file unwritten, so the new one can be among them.
  for (const module of isTopLevel ? starExportersOf(index, target) : []) {
    if (!resolveExport(index, module.file, newName, { allowLocalFallback: false })) continue;
    const file = normalizeAgentFilePath(root, module.file);
    yield { file, reason: "duplicate_export" as const, message: `This file already exports "${newName}".` };
    return;
  }
  for (const [file, inFile] of Map.groupBy(edits, (edit) => edit.file)) {
    const key = fileIdentityKey(path.join(root, file));
    const module = index.byFile.get(key);
    if (!module) continue;
    const own = key === fileIdentityKey(target.file) ? target : undefined;
    const sup = supportForFileWithoutHeaderSample(module.file, index.languageExtensions);
    if (own || bloomFilterMayContainName(index.bloomFilters?.get(key), sup, [newName]))
      yield* conflictsInFile(index, module, own, newName, inFile);
  }
}
