/**
 * The member a typed implicit receiver, such as a Kotlin lambda's or extension function's, gives a bare call, as Kotlin
 * sees it from the call: a member the receiver type owns or inherits, or an extension in scope at the call (this
 * file's scopes, an explicit or alias import, the package, a star import), that is accessible there. A member the
 * call cannot reach (a `private` member of another class, a `protected` member the call's class cannot reach) and an
 * extension that is not in scope or on another type are no candidates, so the lookup goes on to the next receiver and
 * finally to the enclosing type, as kotlinc does. A member that accepts the call always outranks an extension.
 */
import { kotlinExtensionReceiverType, kotlinPlatformRole } from "../languages/kotlin-graph.js";
import { memberContainerDef, nearestMemberContainer } from "../graphs/symbol-graph-detailed/receiver-calls.js";
import type { SyntaxNodeLike } from "../languages/types.js";
import { normalizeKotlinIdentifier } from "../util/identifiers.js";
import { fileIdentityKey } from "../util/paths.js";
import { getPackageDeclarationName } from "./compilation-units.js";
import { activeDependencyRecorder, withoutDependencyRecordingAsync } from "./dependency-recorder.js";
import { projectCallablesNamed } from "./kotlin-callable-index.js";
import { externalTypeNames, resolveExternalType } from "./kotlin-external-receivers.js";
import type { ExternalBaseOmits, MemberLookupDeps, ReceiverTypeMember } from "./member-lookup-policies/types.js";
import { getOrBuildScopeIndex } from "./navigation-local.js";
import { findClosestScopeBinding } from "./scope-lookup.js";
import { definitionWithoutDeferredSteps, type JvmTypeNameResolver } from "./name-resolution-types.js";
import {
  declarationNodeOf,
  kotlinCallableAcceptsTrailingLambda,
  kotlinHasTrailingLambda,
  unindexedType,
} from "./kotlin-call-compatibility.js";
import { bindsTypeParameter, kotlinSingleUpperBound } from "./type-parameters.js";
import type { ParsedFileContext } from "./parse-context.js";
import type { ScopeIndex } from "./scope.js";
import { type ModuleIndex, type ProjectIndex, type SymbolDef, SymbolKind } from "./types.js";

/** Whether the member can be called at the use: proven either way, or "unproven" when nothing indexed settles it. */
type MemberAccess = "visible" | "hidden" | "unproven";

type Visibility = "public" | "private" | "protected" | "internal";

type ReceiverTypeEvidence = {
  node: SyntaxNodeLike;
  site: { mod: ModuleIndex; parsed: ParsedFileContext; scopeIndex: ScopeIndex };
};

/** Where a receiver member is looked up from. */
type AccessSite = {
  index: ProjectIndex;
  mod: ModuleIndex;
  use: SyntaxNodeLike;
  deps: Pick<MemberLookupDeps, "declarationReaches" | "findReceiverTypeMember">;
  receiver?: SymbolDef;
  externalReceiver?: string;
  unindexedReceiver?: ReceiverTypeEvidence;
};

const OMITTED: ReceiverTypeMember = { status: "omitted" };
const UNPROVEN: ReceiverTypeMember = { status: "unproven" };

const UNPROVEN_SHADOWING: ReceiverTypeMember = { status: "unproven", blocksFallback: true };

type ExtensionApplicability = { applies: "yes" | "no" | "unknown"; target: SymbolDef | null };
type ExtensionProofs = {
  typed?: WeakMap<SymbolDef, ExtensionApplicability>;
  unindexed?: WeakMap<SyntaxNodeLike, ExtensionApplicability>;
  external?: Map<string, ExtensionApplicability>;
};
/** Top-level scope and access are stable for a module; nested extensions still use the call position. */
type ExtensionCandidate = { def: SymbolDef; topLevelRank?: number | null; topLevelAccess?: MemberAccess };
type ExtensionLookup = {
  defs: readonly ExtensionCandidate[];
  receiverAnswers?: WeakMap<object, Map<number, ReceiverTypeMember>>;
  externalAnswers?: Map<string, Map<number, ReceiverTypeMember>>;
};
type ExtensionCandidates = {
  byFile: ProjectIndex["byFile"];
  size: number;
  languageExtensions: ProjectIndex["languageExtensions"];
  byModule: WeakMap<ModuleIndex, Map<string, ExtensionLookup>>;
  nonExtensions: WeakSet<SymbolDef>;
  proofs: WeakMap<SymbolDef, ExtensionProofs>;
};

/** Store only index-local definitions and proofs, never parsed tree nodes held by the bounded syntax cache. */
const extensionCandidates = new WeakMap<ProjectIndex, ExtensionCandidates>();

function cacheForExtensions(index: ProjectIndex): ExtensionCandidates {
  const cache = extensionCandidates.get(index);
  if (cache) {
    const sameSnapshot =
      cache.byFile === index.byFile &&
      cache.size === index.byFile.size &&
      cache.languageExtensions === index.languageExtensions;
    if (sameSnapshot) return cache;
  }
  const created: ExtensionCandidates = {
    byFile: index.byFile,
    size: index.byFile.size,
    languageExtensions: index.languageExtensions,
    byModule: new WeakMap(),
    nonExtensions: new WeakSet(),
    proofs: new WeakMap(),
  };
  extensionCandidates.set(index, created);
  return created;
}

function candidatesForExtension(site: AccessSite, name: string): ExtensionLookup {
  const { index, mod } = site;
  const cache = cacheForExtensions(index);
  let names = cache.byModule.get(mod);
  if (!names) {
    names = new Map();
    cache.byModule.set(mod, names);
  }
  const normalized = normalizeKotlinIdentifier(name);
  let lookup = names.get(normalized);
  if (!lookup) {
    const spellings = new Set([normalized]);
    for (const imp of mod.imports) {
      if (imp.kind === "named" && normalizeKotlinIdentifier(imp.local) === normalized) {
        spellings.add(normalizeKotlinIdentifier(imp.imported));
      }
    }
    const eligible: ExtensionCandidate[] = [];
    const useFile = fileIdentityKey(mod.file);
    for (const spelling of spellings) {
      for (const def of projectCallablesNamed(index, spelling)) {
        if (def.kind !== SymbolKind.Function) continue;
        if (useFile !== fileIdentityKey(def.file)) {
          if (def.isMember || !topLevelDeclarationInScope(index, mod, def)) continue;
        }
        eligible.push({ def });
      }
    }
    lookup = { defs: eligible };
    names.set(normalized, lookup);
  }
  return lookup;
}

/** Return the call-shape answers for a proven receiver, without retaining unindexed receiver nodes. */
function extensionAnswerMap(
  lookup: ExtensionLookup,
  site: AccessSite,
  create = false,
): Map<number, ReceiverTypeMember> | undefined {
  const receiver = site.unindexedReceiver?.node ?? site.receiver;
  if (receiver) {
    let answers = lookup.receiverAnswers?.get(receiver);
    if (!answers && create) {
      answers = new Map();
      (lookup.receiverAnswers ??= new WeakMap()).set(receiver, answers);
    }
    return answers;
  }
  const external = site.externalReceiver;
  if (!external) return undefined;
  let answers = lookup.externalAnswers?.get(external);
  if (!answers && create) {
    answers = new Map();
    (lookup.externalAnswers ??= new Map()).set(external, answers);
  }
  return answers;
}

/** The visibility modifier a declaration spells; a declaration with none is public. */
export function declaredVisibility(declaration: SyntaxNodeLike): Visibility {
  const modifiers = declaration.namedChildren.find((child) => child.type === "modifiers");
  const keyword = modifiers?.namedChildren.find((child) => child.type === "visibility_modifier")?.text.trim();
  if (keyword === "private" || keyword === "protected" || keyword === "internal") return keyword;
  return "public";
}

function usesFile(site: AccessSite, file: string): boolean {
  return fileIdentityKey(site.mod.file) === fileIdentityKey(file);
}

/** Whether the use sits lexically inside `container`, a class declared in `file`. */
function usesInside(site: AccessSite, container: SyntaxNodeLike, file: string): boolean {
  const { use } = site;
  return usesFile(site, file) && container.startIndex <= use.startIndex && use.endIndex <= container.endIndex;
}

/**
 * Whether a top-level declaration of another file is in scope in `mod`: its package is the file's, or it is imported
 * by name or by star.
 */
export function topLevelDeclarationInScope(index: ProjectIndex, mod: ModuleIndex, def: SymbolDef): boolean {
  const packageName = getPackageDeclarationName(index, def.file, "kotlin");
  if (packageName === getPackageDeclarationName(index, mod.file, "kotlin")) return true;
  const name = normalizeKotlinIdentifier(def.localName);
  const qualified = packageName ? `${packageName}.${name}` : name;
  return mod.imports.some((imp) => {
    if (imp.kind === "star") return !!packageName && imp.from === packageName;
    return imp.kind === "named" && imp.from === qualified && normalizeKotlinIdentifier(imp.imported) === name;
  });
}

/**
 * A `protected` member is callable from a class that derives from its declaring class, on a receiver of that class's
 * own kind: kotlinc skips `Base.prot()` called on a `Base` receiver from inside a subclass, and calls the subclass's.
 */
async function protectedAccess(site: AccessSite, member: SymbolDef, declaring: SyntaxNodeLike): Promise<MemberAccess> {
  if (!site.receiver) return "unproven";
  const target = { file: member.file, containerStart: declaring.startIndex };
  for (let using = nearestMemberContainer(site.use); using; using = nearestMemberContainer(using)) {
    const usingDef = memberContainerDef(site.mod, using);
    if (!usingDef) return "unproven";
    const derives = await site.deps.declarationReaches(site.index, usingDef, target);
    if (derives === "unknown") return "unproven";
    if (derives === "no") continue;
    const fits = await site.deps.declarationReaches(site.index, site.receiver, {
      file: site.mod.file,
      containerStart: using.startIndex,
    });
    if (fits !== "no") return fits === "yes" ? "visible" : "unproven";
  }
  return "hidden";
}

function privateAccess(site: AccessSite, member: SymbolDef, container: SyntaxNodeLike | null): MemberAccess {
  if (!container) return usesFile(site, member.file) ? "visible" : "hidden";
  return usesInside(site, container, member.file) ? "visible" : "hidden";
}

async function memberAccess(
  site: AccessSite,
  member: SymbolDef,
  known?: { node: SyntaxNodeLike; parsed: ParsedFileContext },
  inScope = false,
): Promise<MemberAccess> {
  const declared = known ?? (await declarationNodeOf(site.index, member));
  if (!declared) return "unproven";
  const { node } = declared;
  const topLevel = node.parent?.type === "source_file";
  const container = topLevel ? null : nearestMemberContainer(node);
  const extension = !!kotlinExtensionReceiverType(node);
  // A member extension needs the `this` of the class that declares it.
  if (extension && container && !usesInside(site, container, member.file)) return "hidden";
  const visibility = declaredVisibility(node);
  if (visibility === "private") return privateAccess(site, member, container);
  if (visibility === "protected") {
    if (extension && container && usesInside(site, container, member.file)) return "visible";
    return container ? protectedAccess(site, member, container) : "unproven";
  }
  // `internal` is visible within a module, and no module is modeled: only the same file is proven.
  if (visibility === "internal" && !usesFile(site, member.file)) return "unproven";
  if (extension && topLevel && !usesFile(site, member.file)) {
    if (!inScope && !topLevelDeclarationInScope(site.index, site.mod, member)) return "hidden";
  }
  return "visible";
}

/** A supertype outside the project that is a known external type lacking `name` cannot declare it. */
function externalBasesLacking(name: string): ExternalBaseOmits {
  const normalized = normalizeKotlinIdentifier(name);
  return (spelling, module) => {
    const fqn = resolveExternalType(module, spelling);
    const names = fqn ? externalTypeNames(fqn) : undefined;
    return !!names && !names.has(normalized);
  };
}

/** Whether a call with `argumentCount` arguments can be made to `def`: unknown counts and arities accept. */
export function acceptsArgumentCount(def: SymbolDef, argumentCount: number | undefined): boolean {
  const arity = def.callable?.arity;
  if (argumentCount === undefined || !arity) return true;
  return argumentCount >= arity.minArgs && (arity.maxArgs === null || argumentCount <= arity.maxArgs);
}

/** Scope priority for a callable extension, with explicit imports before package peers and star imports. */
function extensionScopeRank(
  site: AccessSite,
  def: SymbolDef,
  declaration: SyntaxNodeLike,
  name: string,
): number | null {
  const sameFile = usesFile(site, def.file);
  const parent = declaration.parent;
  if (!parent) return null;
  if (parent.type !== "source_file") {
    if (!sameFile || parent.startIndex > site.use.startIndex || parent.endIndex < site.use.endIndex) return null;
    return 0;
  }
  const declaredName = normalizeKotlinIdentifier(def.localName);
  const useName = normalizeKotlinIdentifier(name);
  const packageName = getPackageDeclarationName(site.index, def.file, "kotlin");
  const qualified = packageName ? `${packageName}.${declaredName}` : declaredName;
  for (const imp of site.mod.imports) {
    if (imp.kind !== "named" || imp.jvmPackageLanguageId) continue;
    if (imp.from !== qualified || normalizeKotlinIdentifier(imp.local) !== useName) continue;
    if (normalizeKotlinIdentifier(imp.imported) === declaredName) return 1;
  }
  if (useName !== declaredName) return null;
  if (sameFile || packageName === getPackageDeclarationName(site.index, site.mod.file, "kotlin")) return 2;
  return site.mod.imports.some((imp) => imp.kind === "star" && imp.from === packageName) ? 3 : null;
}

/** Identical declared bindings prove an external receiver's identity, but never an external subtype. */
export function sameUnindexedReceiver(receiver: ReceiverTypeEvidence, extension: ReceiverTypeEvidence): boolean {
  const receiverType = unindexedType(receiver.node);
  const extensionType = unindexedType(extension.node);
  if (receiverType.nullable && !extensionType.nullable) return false;
  const receiverName = receiverType.name;
  const extensionName = extensionType.name;
  const name = receiverName.text;
  const { parsed, scopeIndex } = receiver.site;
  if (bindsTypeParameter(name, receiverName, parsed.source, parsed.sup)) return false;
  const target = extension.site;
  if (bindsTypeParameter(extensionName.text, extensionName, target.parsed.source, target.parsed.sup)) return false;
  const receiverBinding = findClosestScopeBinding(scopeIndex, name, receiverName, parsed.sup, true);
  const extensionBinding = findClosestScopeBinding(
    target.scopeIndex,
    extensionName.text,
    extensionName,
    target.parsed.sup,
    true,
  );
  if (fileIdentityKey(receiver.site.mod.file) === fileIdentityKey(target.mod.file)) {
    return name === extensionName.text && receiverBinding === extensionBinding;
  }
  const receiverImport = receiverBinding?.import;
  const extensionImport = extensionBinding?.import;
  if (receiverBinding && !receiverImport) return false;
  if (extensionBinding && !extensionImport) return false;
  if (receiverImport?.kind === "named") {
    return !!resolveExternalType(target.mod, extensionName.text, [receiverImport.from]);
  }
  if (extensionImport?.kind === "named") {
    return !!resolveExternalType(receiver.site.mod, name, [extensionImport.from]);
  }
  return false;
}

/** A fallback extension is a target only when the implicit receiver proves its declared receiver type. */
async function computeExtensionReceiverApplicability(
  site: AccessSite,
  def: SymbolDef,
  declared: { node: SyntaxNodeLike; parsed: ParsedFileContext },
  typeNode: SyntaxNodeLike,
  resolveTypeName: JvmTypeNameResolver,
): Promise<ExtensionApplicability> {
  const mod = site.index.byFile.get(fileIdentityKey(def.file));
  let type = typeNode.type === "nullable_type" ? typeNode.namedChildren[0] : typeNode;
  if (!mod || !type) return { applies: "no", target: null };
  let matchingType = typeNode;
  let lookup = unindexedType(type).name;
  if (bindsTypeParameter(lookup.text, lookup, declared.parsed.source, declared.parsed.sup)) {
    const bound = kotlinSingleUpperBound(lookup, declared.parsed.source, declared.parsed.sup);
    if (!bound) return { applies: "unknown", target: null };
    type = bound;
    matchingType = bound;
    lookup = unindexedType(bound).name;
  }
  const scopeIndex = getOrBuildScopeIndex(
    site.index,
    def.file,
    declared.parsed.source,
    declared.parsed.sup,
    mod,
    declared.parsed.tree,
  );
  const target = definitionWithoutDeferredSteps(
    await resolveTypeName(site.index, mod, declared.parsed, scopeIndex, lookup),
  );
  if (!target && resolveExternalType(mod, type.text, ["kotlin.Any"])) {
    const nullableReceiver = site.unindexedReceiver && unindexedType(site.unindexedReceiver.node).nullable;
    const acceptsNullable = typeNode.type === "nullable_type";
    return { applies: nullableReceiver && !acceptsNullable ? "no" : "yes", target: null };
  }
  if (site.unindexedReceiver) {
    const matches = sameUnindexedReceiver(site.unindexedReceiver, {
      node: matchingType,
      site: { mod, parsed: declared.parsed, scopeIndex },
    });
    return { applies: matches ? "yes" : "no", target: null };
  }
  if (target && (target.kind === SymbolKind.Class || target.kind === SymbolKind.Interface)) {
    if (!site.receiver) return { applies: "no", target };
    const sameReceiver =
      fileIdentityKey(target.file) === fileIdentityKey(site.receiver.file) &&
      target.range.start.index === site.receiver.range.start.index;
    if (sameReceiver) return { applies: "yes", target };
    const owner = await declarationNodeOf(site.index, target);
    const applies = owner
      ? await site.deps.declarationReaches(site.index, site.receiver, {
          file: target.file,
          containerStart: owner.node.startIndex,
        })
      : "unknown";
    return { applies, target };
  }
  if (!target && site.receiver) {
    const owner = await declarationNodeOf(site.index, site.receiver);
    const packageName = getPackageDeclarationName(site.index, site.receiver.file, "kotlin");
    const qualified = packageName ? `${packageName}.${site.receiver.localName}` : site.receiver.localName;
    const importedReceiver =
      owner?.node.parent?.type === "source_file" && resolveExternalType(mod, type.text, [qualified]);
    if (importedReceiver) return { applies: "yes", target: site.receiver };
  }
  if (!target && site.externalReceiver && resolveExternalType(mod, type.text, [site.externalReceiver])) {
    return { applies: "yes", target: null };
  }
  return { applies: "unknown", target };
}

/** Reuse receiver/type proofs across calls, without retaining parsed tree nodes after query-cache eviction. */
export async function extensionReceiverApplies(
  site: AccessSite,
  def: SymbolDef,
  declared: { node: SyntaxNodeLike; parsed: ParsedFileContext },
  typeNode: SyntaxNodeLike,
  resolveTypeName: JvmTypeNameResolver,
): Promise<ExtensionApplicability> {
  const cache = cacheForExtensions(site.index);
  let proofs = cache.proofs.get(def);
  if (!proofs) {
    proofs = {};
    cache.proofs.set(def, proofs);
  }
  if (site.unindexedReceiver) {
    const receiver = site.unindexedReceiver.node;
    const cached = proofs.unindexed?.get(receiver);
    if (cached) return cached;
    const result = await computeExtensionReceiverApplicability(site, def, declared, typeNode, resolveTypeName);
    (proofs.unindexed ??= new WeakMap()).set(receiver, result);
    return result;
  }
  if (site.receiver) {
    const cached = proofs.typed?.get(site.receiver);
    if (cached) return cached;
    const result = await computeExtensionReceiverApplicability(site, def, declared, typeNode, resolveTypeName);
    (proofs.typed ??= new WeakMap()).set(site.receiver, result);
    return result;
  }
  if (site.externalReceiver) {
    const cached = proofs.external?.get(site.externalReceiver);
    if (cached) return cached;
    const result = await computeExtensionReceiverApplicability(site, def, declared, typeNode, resolveTypeName);
    (proofs.external ??= new Map()).set(site.externalReceiver, result);
    return result;
  }
  return computeExtensionReceiverApplicability(site, def, declared, typeNode, resolveTypeName);
}

async function compareExtensionOwnerSpecificity(
  { index, deps }: AccessSite,
  candidate: SymbolDef,
  previous: SymbolDef,
): Promise<"more-specific" | "less-specific" | "ambiguous"> {
  const previousOwner = await declarationNodeOf(index, previous);
  const candidateOwner = await declarationNodeOf(index, candidate);
  if (!previousOwner || !candidateOwner) return "ambiguous";
  const candidateReachesPrevious = await deps.declarationReaches(index, candidate, {
    file: previous.file,
    containerStart: previousOwner.node.startIndex,
  });
  const previousReachesCandidate = await deps.declarationReaches(index, previous, {
    file: candidate.file,
    containerStart: candidateOwner.node.startIndex,
  });
  if (candidateReachesPrevious === "yes" && previousReachesCandidate === "no") return "more-specific";
  if (previousReachesCandidate === "yes" && candidateReachesPrevious === "no") return "less-specific";
  return "ambiguous";
}

/** Search callable extensions in the use site's scopes, proving their receiver identity instead of comparing names. */
async function inScopeExtension(
  site: AccessSite,
  name: string,
  argumentCount: number | undefined,
  resolveTypeName: JvmTypeNameResolver,
  receiverNullable = false,
): Promise<ReceiverTypeMember> {
  // The JVM unit key covers candidate scope, syntax, and ancestry. Do not let
  // the memo's hit order change the unit's more granular dependency keys.
  if (activeDependencyRecorder(site.index)) {
    return withoutDependencyRecordingAsync(() =>
      inScopeExtension(site, name, argumentCount, resolveTypeName, receiverNullable),
    );
  }
  const lookup = candidatesForExtension(site, name);
  const { defs } = lookup;
  if (!defs.length) return OMITTED;
  let bestRank = Infinity;
  let selected: SymbolDef | null = null;
  let selectedType: SymbolDef | null = null;
  let uncertain = false;
  let platformKey: string | null | undefined;
  let expected: SymbolDef | undefined;
  let hasActual = false;
  const trailingLambda = kotlinHasTrailingLambda(site.use);
  const callKey = (argumentCount ?? -1) * 4 + (trailingLambda ? 2 : 0) + (receiverNullable ? 1 : 0);
  const cached = extensionAnswerMap(lookup, site)?.get(callKey);
  if (cached) return cached;
  let siteDependent = false;
  const nonExtensions = extensionCandidates.get(site.index)!.nonExtensions;
  for (const candidate of defs) {
    const { def } = candidate;
    if (!acceptsArgumentCount(def, argumentCount) || nonExtensions.has(def)) continue;
    if (candidate.topLevelRank === null) continue;
    if (candidate.topLevelRank !== undefined && candidate.topLevelRank > bestRank) continue;
    const declared = await declarationNodeOf(site.index, def);
    if (!declared) {
      siteDependent = true;
      continue;
    }
    const typeNode = kotlinExtensionReceiverType(declared.node);
    if (!typeNode) {
      nonExtensions.add(def);
      continue;
    }
    if (declared.node.parent?.type !== "source_file" && usesFile(site, def.file)) siteDependent = true;
    if (receiverNullable && typeNode.type !== "nullable_type") continue;
    let rank: number | null | undefined = candidate.topLevelRank;
    if (rank === undefined) {
      rank = extensionScopeRank(site, def, declared.node, name);
      if (declared.node.parent?.type === "source_file") candidate.topLevelRank = rank;
    }
    if (rank === null || rank > bestRank) continue;
    if (trailingLambda && !(await kotlinCallableAcceptsTrailingLambda(site.index, def, declared))) continue;
    let access = candidate.topLevelAccess;
    if (!access) {
      access = await memberAccess(site, def, declared, true);
      if (declared.node.parent?.type === "source_file") candidate.topLevelAccess = access;
    }
    if (access === "hidden") continue;
    const { applies, target } = await extensionReceiverApplies(site, def, declared, typeNode, resolveTypeName);
    if (applies === "no") continue;
    if (rank < bestRank) {
      bestRank = rank;
      selected = null;
      selectedType = null;
      uncertain = false;
      platformKey = undefined;
      expected = undefined;
      hasActual = false;
    }
    if (platformKey !== null) {
      const role = kotlinPlatformRole(declared.node);
      const parameters =
        role && declared.node.namedChildren.find((child) => child.type === "function_value_parameters");
      if (!parameters) platformKey = null;
      else {
        const pkg = getPackageDeclarationName(site.index, def.file, "kotlin");
        const count = parameters.namedChildren.reduce((n, child) => n + Number(child.type === "parameter"), 0);
        const key = `${pkg}\0${def.localName}\0${typeNode.text}\0${count}`;
        platformKey ??= key;
        if (key !== platformKey) platformKey = null;
        else if (role === "actual") hasActual = true;
        else if (expected || applies !== "yes" || access !== "visible") platformKey = null;
        else expected = def;
      }
    }
    if (applies === "unknown" || access === "unproven") {
      uncertain = true;
      continue;
    }
    if (!selected) {
      selected = def;
      selectedType = target;
      continue;
    }
    if (!selectedType || !target) {
      uncertain = true;
      continue;
    }
    const specificity = await compareExtensionOwnerSpecificity(site, target, selectedType);
    if (specificity === "more-specific") {
      selected = def;
      selectedType = target;
    } else if (specificity === "ambiguous") {
      uncertain = true;
    }
  }
  // Actuals can name platform types that differ from the written common receiver.
  const common = !siteDependent && platformKey && hasActual ? expected : undefined;
  let result: ReceiverTypeMember = OMITTED;
  if (common) result = { status: "member", member: common };
  else if (uncertain) result = UNPROVEN_SHADOWING;
  else if (selected) result = { status: "member", member: selected };
  if (!siteDependent) extensionAnswerMap(lookup, site, true)?.set(callKey, result);
  return result;
}

/** Project extensions visible on a known external receiver whose own name list omits the requested name. */
export function lookupExternalReceiverExtension(
  index: ProjectIndex,
  mod: ModuleIndex,
  use: SyntaxNodeLike,
  receiver: string,
  member: string,
  argumentCount: number | undefined,
  resolveTypeName: JvmTypeNameResolver,
  deps: AccessSite["deps"],
): Promise<ReceiverTypeMember> {
  return inScopeExtension(
    { index, mod, use, deps, externalReceiver: receiver },
    member,
    argumentCount,
    resolveTypeName,
  );
}

/** A unique exact-type extension may bind an external receiver, but never bypass an indexed project member. */
export async function lookupUnindexedReceiverExtension(
  index: ProjectIndex,
  mod: ModuleIndex,
  use: SyntaxNodeLike,
  receiver: ReceiverTypeEvidence,
  member: string,
  argumentCount: number | undefined,
  resolveTypeName: JvmTypeNameResolver,
  deps: AccessSite["deps"],
): Promise<ReceiverTypeMember> {
  const extension = await inScopeExtension(
    { index, mod, use, deps, unindexedReceiver: receiver },
    member,
    argumentCount,
    resolveTypeName,
  );
  if (extension.status !== "member") return extension;
  const omitted = await projectReceiverOmits(index, mod, use, receiver, member, "call", deps, argumentCount);
  return (omitted ?? true) ? extension : UNPROVEN_SHADOWING;
}

/** Even if expect/actual declarations compete, every one may prove the name absent. No matching type proves nothing. */
export async function projectReceiverOmits(
  index: ProjectIndex,
  mod: ModuleIndex,
  use: SyntaxNodeLike,
  receiver: ReceiverTypeEvidence,
  member: string,
  memberUse: "call" | "value",
  deps: AccessSite["deps"],
  argumentCount?: number,
): Promise<boolean | undefined> {
  const declaredType = unindexedType(receiver.node);
  if (declaredType.nullable) return undefined;
  const type = declaredType.name;
  let simpleName = type.text;
  for (const child of type.namedChildren) {
    if (child.type === "identifier") simpleName = child.text;
  }
  const receiverPackage = getPackageDeclarationName(index, receiver.site.mod.file, "kotlin");
  const binding = findClosestScopeBinding(receiver.site.scopeIndex, type.text, type, receiver.site.parsed.sup, true);
  const projectTypeName = binding?.import?.kind === "named" ? binding.import.imported : simpleName;
  const declarations = projectCallablesNamed(index, projectTypeName);
  if (!declarations.length) return undefined;
  const pending = new Set<SymbolDef>();
  for (const candidate of declarations) {
    if (candidate.kind !== SymbolKind.Class || candidate.isMember) continue;
    const packageName = getPackageDeclarationName(index, candidate.file, "kotlin");
    const samePackageType =
      !binding?.import &&
      packageName === receiverPackage &&
      normalizeKotlinIdentifier(type.text) === normalizeKotlinIdentifier(candidate.localName);
    const qualified = packageName ? `${packageName}.${candidate.localName}` : candidate.localName;
    if (!samePackageType && !resolveExternalType(receiver.site.mod, type.text, [qualified])) continue;
    pending.add(candidate);
  }
  if (!pending.size) return undefined;
  const external = externalBasesLacking(member);
  // A platform declaration may inherit a common interface in a different source directory.
  // Queue every same-package candidate; none may declare the property. Never guess past an import.
  const checkBase: ExternalBaseOmits = (spelling, declaring) => {
    if (external(spelling, declaring)) return true;
    const name = normalizeKotlinIdentifier(spelling);
    if (declaring.imports.some((imp) => imp.kind === "named" && normalizeKotlinIdentifier(imp.local) === name))
      return false;
    const pkg = getPackageDeclarationName(index, declaring.file, "kotlin");
    if (!pkg) return false;
    let matched = false;
    for (const base of projectCallablesNamed(index, name)) {
      if (base.kind !== SymbolKind.Class || base.isMember) continue;
      if (getPackageDeclarationName(index, base.file, "kotlin") !== pkg) continue;
      pending.add(base);
      matched = true;
    }
    return matched;
  };
  for (const candidate of pending) {
    const found = await deps.findReceiverTypeMember(
      index,
      mod,
      use,
      candidate,
      member,
      argumentCount,
      memberUse === "value" ? checkBase : external,
      memberUse,
    );
    if (found.status !== "omitted") return false;
  }
  return true;
}

/** Project extensions in scope on the project receiver type `receiver`, for a call its own members cannot take. */
export function lookupReceiverTypeExtension(
  index: ProjectIndex,
  mod: ModuleIndex,
  use: SyntaxNodeLike,
  receiver: SymbolDef,
  member: string,
  argumentCount: number | undefined,
  resolveTypeName: JvmTypeNameResolver,
  deps: AccessSite["deps"],
): Promise<ReceiverTypeMember> {
  return inScopeExtension({ index, mod, use, deps, receiver }, member, argumentCount, resolveTypeName);
}

/**
 * Looks `member` up on the type `receiver` of an implicit receiver and keeps only what the call at `use` can reach: an
 * accessible member that takes the call's arguments wins, else an extension in scope on the receiver. A member that is
 * not accessible there is passed over, and one whose accessibility nothing indexed proves leaves the call `unproven`.
 * `omitted` hands the call to the next receiver and the enclosing type. A nullable receiver reaches only extensions
 * declared for a nullable receiver. `memberUse` says whether `use` calls the member or reads it, which the shared
 * member selection needs to prefer a method or an invokable property for a call.
 */
export async function lookupReceiverTypeMember(
  index: ProjectIndex,
  mod: ModuleIndex,
  use: SyntaxNodeLike,
  receiver: SymbolDef,
  member: string,
  argumentCount: number | undefined,
  resolveTypeName: JvmTypeNameResolver,
  deps: AccessSite["deps"],
  receiverNullable = false,
  memberUse?: "call" | "value",
): Promise<ReceiverTypeMember> {
  const site = { index, mod, use, deps, receiver };
  if (receiverNullable) return inScopeExtension(site, member, argumentCount, resolveTypeName, true);
  const found = await deps.findReceiverTypeMember(
    index,
    mod,
    use,
    receiver,
    member,
    argumentCount,
    externalBasesLacking(member),
    memberUse,
  );
  let unprovenMember = found.status === "unproven";
  if (found.status === "member") {
    const access = await memberAccess(site, found.member);
    unprovenMember = access === "unproven";
    if (access === "visible" && acceptsArgumentCount(found.member, argumentCount)) return found;
  }
  const extension = await inScopeExtension(site, member, argumentCount, resolveTypeName);
  if (!unprovenMember) return extension;
  return extension.status === "omitted" ? UNPROVEN : UNPROVEN_SHADOWING;
}
