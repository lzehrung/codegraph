/**
 * Go declarations of which a build constraint picks one. The Rust engine reads the files; the graph of the index only
 * needs to know which of two declarations stands for both.
 */
import type { LanguageSupport } from "../../languages.js";
import { fileIdentityKey } from "../../util/paths.js";
import { getCompilationUnitPeers, type CompilationUnitPeers } from "../compilation-units.js";
import { goBuildTagsOppose, goBuildTagPair, isGoPackageFunction, isGoPackageVariable } from "../go-build-tags.js";
import { moduleLocalDefinitionsNamed } from "../navigation-resolve.js";
import { type ProjectIndex, type SymbolDef } from "../types.js";
import type { MemberLookupPolicy } from "./types.js";

/** The package owns free functions; a concrete Go method belongs to its named receiver instead. */
function goCallableOwner(definition: SymbolDef): string | undefined {
  if (isGoPackageFunction(definition)) return "";
  if (definition.callable?.kind === "instance-method" && definition.callable.owner) return definition.callable.owner;
}

/**
 * Two files can declare one package variable or constant only when a build constraint picks one of them. The uses then
 * belong to both, so the uses of one declaration are never complete.
 */
function goVariableCounterpart(index: ProjectIndex, definition: SymbolDef): { unprovenFile: string } | undefined {
  if (!isGoPackageVariable(definition)) return;
  const ownKey = fileIdentityKey(definition.file);
  for (const file of getCompilationUnitPeers(index, definition.file).files) {
    if (fileIdentityKey(file) === ownKey) continue;
    if (moduleLocalDefinitionsNamed(index, file, definition.localName).some(isGoPackageVariable)) {
      return { unprovenFile: file };
    }
  }
}

function goCallableCounterpart(
  index: ProjectIndex,
  definition: SymbolDef,
  normalize: LanguageSupport["normalizeIdentifier"],
  knownPeers?: CompilationUnitPeers,
): { definition?: SymbolDef; unprovenFile?: string } | undefined {
  const declaringOwner = goCallableOwner(definition);
  if (declaringOwner === undefined) return goVariableCounterpart(index, definition);
  const peers = knownPeers ?? getCompilationUnitPeers(index, definition.file);
  const owner = normalize(declaringOwner);
  const ownKey = fileIdentityKey(definition.file);
  let other: SymbolDef | undefined;
  let unreadable: string | undefined;
  for (const file of peers.files) {
    const fileKey = fileIdentityKey(file);
    if (index.byFile.get(fileKey)?.syntaxTreeUnavailableReason) unreadable ??= file;
    for (const candidate of moduleLocalDefinitionsNamed(index, file, definition.localName)) {
      if (fileKey === ownKey && candidate.range.start.index === definition.range.start.index) continue;
      const candidateOwner = goCallableOwner(candidate);
      if (candidateOwner === undefined || normalize(candidateOwner) !== owner) continue;
      if (other) return { unprovenFile: other.file };
      other = candidate;
    }
  }
  if (!other) return;
  if (!peers.complete || unreadable || !goBuildTagPair(index, [definition, other])) {
    return { unprovenFile: unreadable ?? other.file };
  }
  return { definition: other };
}

export const goCallableDeclarationPairs: NonNullable<MemberLookupPolicy["callableDeclarationPairs"]> = (
  index,
  module,
  support,
) => {
  const tag = module.goBuildTag;
  if (!tag) return;
  const peers = getCompilationUnitPeers(index, module.file);
  if (!peers.complete) return;
  let hasOpposite = false;
  for (const file of peers.files) {
    const candidate = index.byFile.get(fileIdentityKey(file));
    if (candidate?.syntaxTreeUnavailableReason) return;
    hasOpposite ||= goBuildTagsOppose(tag, candidate?.goBuildTag);
  }
  if (!hasOpposite) return;
  let pairs: Array<readonly [SymbolDef, SymbolDef]> | undefined;
  for (const definition of module.locals) {
    const counterpart = goCallableCounterpart(index, definition, support.normalizeIdentifier, peers)?.definition;
    if (!counterpart) continue;
    const pair = goBuildTagPair(index, [definition, counterpart]);
    if (pair?.[0] === definition) (pairs ??= []).push(pair);
  }
  return pairs;
};
