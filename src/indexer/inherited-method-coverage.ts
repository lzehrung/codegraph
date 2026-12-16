import { supportForFileWithoutHeaderSample } from "../languages.js";
import type { FileId } from "../types.js";
import { normalizeKotlinQualifiedName } from "../util/identifiers.js";
import { fileIdentityKey } from "../util/paths.js";
import { memberLookupPolicyFor } from "./member-lookup-policies/index.js";
import type { OwnerHooks } from "./member-lookup-policies/types.js";
import { memberContainerForDefinition, resolveImported } from "./navigation-resolve.js";
import { perIndexCache } from "./reference-query-index.js";
import {
  SymbolKind,
  type InheritedMethodOwnerFact,
  type ModuleIndex,
  type ProjectIndex,
  type SymbolDef,
  type WrittenBase,
} from "./types.js";

// A name from an object method without an indexed declaration cannot be covered by a rename edit.
type MethodDeclarations = SymbolDef | SymbolDef[] | null;

type Owner = {
  file: FileId;
  fileKey: string;
  packageName?: string | null;
  bases?: (readonly Owner[])[];
  unknownBase?: true;
  subtypes?: Owner[];
  methods?: Map<string, MethodDeclarations>;
};

type Family = {
  named: Map<string, Owner[]>;
  methodOwners: Map<FileId, Map<number, Owner>>;
};

type BaseContext = {
  module: ModuleIndex;
  family: Family;
  group: NonNullable<OwnerHooks["inheritedMethodFamily"]>;
  normalize: (name: string) => string;
  fileKey: string;
  packageName: string | undefined;
  defaultPackages: ReadonlySet<string> | undefined;
};

type ImportedBase = Pick<SymbolDef, "file" | "localName">;

function isTypeDeclaration(definition: SymbolDef): boolean {
  return (
    !definition.typeParameter &&
    (definition.kind === SymbolKind.Class ||
      definition.kind === SymbolKind.Interface ||
      definition.kind === SymbolKind.TypeAlias)
  );
}

function uniqueInPackage(candidates: readonly Owner[] | undefined, packageName: string): Owner | undefined {
  let found: Owner | undefined;
  for (const candidate of candidates ?? []) {
    if (typeof candidate.packageName !== "string") return undefined;
    if (candidate.packageName !== packageName) continue;
    if (found) return undefined;
    found = candidate;
  }
  return found;
}

function uniqueInFile(candidates: readonly Owner[] | undefined, fileKey: string): Owner | undefined {
  let found: Owner | undefined;
  for (const candidate of candidates ?? []) {
    if (candidate.fileKey !== fileKey) continue;
    if (found) return undefined;
    found = candidate;
  }
  return found;
}

function visiblePackageOwners(
  candidates: readonly Owner[],
  packageName: string,
  defaultPackages: ReadonlySet<string> | undefined,
): readonly Owner[] {
  let visible: Owner[] | undefined;
  for (let i = 0; i < candidates.length; i++) {
    const candidate = candidates[i]!;
    const candidatePackage = candidate.packageName;
    const outsidePackage =
      typeof candidatePackage === "string" &&
      candidatePackage !== packageName &&
      !defaultPackages?.has(candidatePackage);
    if (outsidePackage) visible ??= candidates.slice(0, i);
    else visible?.push(candidate);
  }
  return visible ?? candidates;
}

function namespaceBaseOwner(
  index: ProjectIndex,
  context: BaseContext,
  qualifier: string,
  name: string,
): Owner | undefined {
  const { module, family, normalize } = context;
  let declaration: SymbolDef | undefined;
  for (const binding of module.imports) {
    if (binding.kind !== "namespace" || normalize(binding.localNS) !== qualifier) continue;
    if (declaration || !binding.localRange || binding.resolvedType === "heuristic") return undefined;
    const target = resolveImported(index, binding, name, { typeOnly: true, allowLocalFallback: false });
    if (!target || !("localName" in target) || !isTypeDeclaration(target)) return undefined;
    declaration = target;
  }
  if (!declaration || module.locals.some((local) => normalize(local.localName) === qualifier)) return undefined;
  return uniqueInFile(family.named.get(normalize(declaration.localName)), fileIdentityKey(declaration.file));
}

function directDefaultBase(index: ProjectIndex, file: FileId): ImportedBase | undefined {
  const module = index.byFile.get(fileIdentityKey(file));
  if (!module || module.parseErrorRanges?.length) return undefined;
  if (module.exports.some((entry) => entry.type !== "exportStar" && entry.exportedAs === "default")) return undefined;
  let localName: string | undefined;
  for (const owner of module.inheritedMethodOwners ?? []) {
    if (!owner.defaultExport || !owner.name) continue;
    if (localName) return undefined;
    localName = owner.name;
  }
  if (localName) return { file: module.file, localName };
}

/** Keep the name-only candidates unless a written qualifier, import, or package proves the owner. */
function baseOwners(
  index: ProjectIndex,
  context: BaseContext,
  owner: Owner,
  written: WrittenBase,
): readonly Owner[] | undefined {
  const { module, family, normalize, fileKey } = context;
  const name = normalize(typeof written === "string" ? written : written[0]);
  const candidates = family.named.get(name);
  if (typeof written !== "string") {
    if (module.jvmFacts?.incomplete || module.parseErrorRanges?.length) return candidates;
    const qualifier = normalize(normalizeKotlinQualifiedName(written[1].slice(0, -written[0].length - 1)));
    if (context.group === "typescript") {
      const declared = namespaceBaseOwner(index, context, qualifier, name);
      return declared ? [declared] : candidates;
    }
    if (!candidates || candidates.length < 2) return candidates;
    const declared = uniqueInPackage(candidates, qualifier);
    return declared ? [declared] : candidates;
  }

  let fallback: Owner[] | undefined;
  let imported: ImportedBase | undefined;
  let sawNamed = false;
  let ambiguous = false;
  let sawStar = false;
  for (const binding of module.imports) {
    if (binding.kind === "star") {
      sawStar = true;
      continue;
    }
    if (binding.kind !== "named" && binding.kind !== "default") continue;
    if (normalize(binding.local) !== name) continue;
    const explicit = !!binding.localRange;
    if (explicit) {
      ambiguous ||= sawNamed || binding.resolvedType === "heuristic";
      if (binding.kind === "named" && binding.jvmPackageIncomplete) ambiguous = true;
      sawNamed = true;
    } else {
      sawStar = true;
    }
    const exported = binding.kind === "named" ? binding.imported : "default";
    const isDefault = context.group === "typescript" && exported === "default";
    // Star expansions have no declaration token of their own. They do not prove an explicit binding.
    const options = isDefault ? { allowLocalFallback: false } : { typeOnly: true };
    const target = explicit ? resolveImported(index, binding, exported, options) : null;
    const symbol = target && "localName" in target ? target : undefined;
    const member = isDefault && symbol ? memberContainerForDefinition(index, symbol) : symbol;
    const trustworthyImport = explicit && binding.resolvedType !== "heuristic";
    let declaration: ImportedBase | undefined;
    if (member && isTypeDeclaration(member)) declaration = member;
    else if (isDefault && trustworthyImport && !target && typeof binding.resolved === "string") {
      declaration = directDefaultBase(index, binding.resolved);
    }
    if (declaration) imported = declaration;
    else if (explicit) ambiguous = true;
    if (isDefault && (!declaration || !trustworthyImport)) owner.unknownBase = true;
    const alias = normalize(declaration?.localName ?? symbol?.localName ?? exported);
    if (alias === name || alias === "default") continue;
    const alternate = family.named.get(alias);
    if (alternate?.length) {
      fallback ??= [...(candidates ?? [])];
      fallback.push(...alternate);
    }
  }

  const possible = fallback ?? candidates;
  if (!possible || ambiguous) return possible;
  if (module.jvmFacts?.incomplete || module.parseErrorRanges?.length) return possible;
  if (imported) {
    if (possible.length < 2) return possible;
    const targetKey = fileIdentityKey(imported.file);
    const importedName = normalize(imported.localName);
    if (module.jvmFacts && possible.some((owner) => typeof owner.packageName !== "string")) return possible;
    if (fileKey !== targetKey && candidates?.some((owner) => owner.fileKey === fileKey)) return possible;
    const declared = uniqueInFile(family.named.get(importedName), targetKey);
    return declared ? [declared] : possible;
  }
  if (sawStar) return possible;
  if (context.group === "typescript") {
    if (possible.length < 2) return possible;
    const declared = uniqueInFile(possible, fileKey);
    return declared ? [declared] : possible;
  }
  if (context.packageName === undefined) return possible;
  const visible = visiblePackageOwners(possible, context.packageName, context.defaultPackages);
  if (visible.length < 2) return visible;
  const peer = uniqueInPackage(visible, context.packageName);
  // A declaration in another file of this package might not be visible here.
  return peer?.fileKey === fileKey ? [peer] : visible;
}

function indexOwner(table: Map<string, Owner[]>, name: string, owner: Owner): void {
  const entries = table.get(name);
  if (!entries) table.set(name, [owner]);
  else entries.push(owner);
}

function indexMethod(owner: Owner, name: string, declaration: SymbolDef): void {
  const methods = (owner.methods ??= new Map());
  const existing = methods.get(name);
  if (existing === undefined) methods.set(name, declaration);
  else if (Array.isArray(existing)) existing.push(declaration);
  else if (existing) methods.set(name, [existing, declaration]);
}

function hasUnlinkedMethod(
  owner: Owner,
  name: string,
  includesDeclaration: ((definition: SymbolDef) => boolean) | undefined,
): boolean {
  const declarations = owner.methods?.get(name);
  if (declarations === undefined) return false;
  if (!declarations || !includesDeclaration) return true;
  if (Array.isArray(declarations)) return declarations.some((declaration) => !includesDeclaration(declaration));
  return !includesDeclaration(declarations);
}

const inheritedMethodFamilies = perIndexCache((index): Map<string, Family> => {
  const families = new Map<string, Family>();
  const connections: { context: BaseContext; owner: Owner; bases: WrittenBase[] }[] = [];
  for (const module of index.byFile.values()) {
    if (!module.inheritedMethodOwners) continue;
    const support = supportForFileWithoutHeaderSample(module.file, index.languageExtensions);
    const policy = support && memberLookupPolicyFor(support.id).ownerResolution;
    const group = policy?.inheritedMethodFamily;
    if (!support || !group) continue;
    const normalize = support.normalizeIdentifier;
    const facts = module.jvmFacts;
    const packageName =
      facts && !facts.incomplete ? normalize(normalizeKotlinQualifiedName(facts.packageName ?? "")) : undefined;
    const fileKey = fileIdentityKey(module.file);
    let family = families.get(group);
    if (!family) {
      family = { named: new Map(), methodOwners: new Map() };
      families.set(group, family);
    }
    const context = {
      module,
      family,
      group,
      normalize,
      packageName,
      fileKey,
      defaultPackages: policy?.inheritedMethodDefaultPackages,
    };
    const byOffset = new Map<number, Owner>();
    for (const declaration of module.inheritedMethodOwners) {
      const name = declaration.name ? normalize(declaration.name) : undefined;
      const owner: Owner = { file: module.file, fileKey };
      if (name) indexOwner(family.named, name, owner);
      if (declaration.objectMethods) {
        const methods = (owner.methods ??= new Map());
        for (const method of declaration.objectMethods) methods.set(normalize(method), null);
      }
      for (const offset of declaration.methods ?? []) byOffset.set(offset, owner);
      if (declaration.bases) connections.push({ context, owner, bases: declaration.bases });
    }
    if (byOffset.size) family.methodOwners.set(fileKey, byOffset);
    else if (packageName === undefined) continue;
    for (const local of module.locals) {
      if (local.kind === SymbolKind.Function) {
        const offset = local.range.start.index;
        const owner = offset === undefined ? undefined : byOffset.get(offset);
        if (owner) indexMethod(owner, normalize(local.localName), local);
        continue;
      }
      if (!facts || packageName === undefined || !isTypeDeclaration(local)) continue;
      const name = normalize(local.localName);
      const matches = family.named.get(name);
      const owner = matches?.at(-1);
      if (!owner || owner.fileKey !== fileKey || matches?.at(-2)?.fileKey === fileKey) continue;
      // A top-level name alone cannot identify this owner: a nested type may share its spelling.
      const topLevel =
        local.jvmTypeOwnerStartIndex === undefined && facts.symbols.some((symbol) => normalize(symbol) === name);
      owner.packageName = owner.packageName === undefined && topLevel ? packageName : null;
    }
  }
  for (const { context, owner, bases } of connections) {
    for (const base of bases) {
      const parents = baseOwners(index, context, owner, base);
      if (!parents?.length || (parents.length === 1 && parents[0] === owner)) continue;
      (owner.bases ??= []).push(parents);
      for (const parent of parents) {
        if (parent === owner || parent.subtypes?.at(-1) === owner) continue;
        (parent.subtypes ??= []).push(owner);
      }
    }
  }
  for (const family of families.values()) family.named.clear();
  return families;
});

/** Another declaration of this name is outside the reference walk and any proven rename edits. */
export function unlinkedInheritedMethodFile(
  index: ProjectIndex,
  definition: SymbolDef,
  facts: readonly InheritedMethodOwnerFact[] | undefined,
  familyName: string,
  normalize: (name: string) => string,
  includesDeclaration?: (definition: SymbolDef) => boolean,
): FileId | undefined {
  const offset = definition.range.start.index;
  if (definition.kind !== SymbolKind.Function || offset === undefined) return undefined;
  if (!facts?.some((owner) => owner.methods?.includes(offset))) return undefined;
  const family = inheritedMethodFamilies(index).get(familyName);
  const start = family?.methodOwners.get(fileIdentityKey(definition.file))?.get(offset);
  if (!start) return undefined;
  if (start.unknownBase) return start.file;
  const name = normalize(definition.localName);
  const descendants: Owner[] = [start];
  const seenDescendants = new Set<Owner>(descendants);
  const seenAncestors = new Set<Owner>(descendants);
  const ancestors: Owner[] = [];
  const appendAncestors = (current: Owner, exclude?: readonly Owner[]): void => {
    for (const parents of current.bases ?? []) {
      if (parents === exclude) continue;
      for (const parent of parents) {
        if (seenAncestors.has(parent)) continue;
        seenAncestors.add(parent);
        ancestors.push(parent);
      }
    }
  };
  for (const descendant of descendants) {
    if (descendant !== start && hasUnlinkedMethod(descendant, name, includesDeclaration)) return descendant.file;
    for (const child of descendant.subtypes ?? []) {
      if (seenDescendants.has(child)) continue;
      seenDescendants.add(child);
      descendants.push(child);
    }
  }
  appendAncestors(start);
  for (const descendant of descendants) {
    if (descendant === start || !descendant.bases || descendant.bases.length < 2) continue;
    // Only distinct written bases can supply an implementation and a contract together.
    // Candidates for the sole slot connecting this descendant to the start are alternatives, not additional bases.
    let inbound: readonly Owner[] | undefined;
    for (const parents of descendant.bases) {
      if (!parents.some((parent) => seenDescendants.has(parent))) continue;
      if (inbound) {
        inbound = undefined;
        break;
      }
      inbound = parents;
    }
    appendAncestors(descendant, inbound);
  }
  for (const ancestor of ancestors) {
    if (hasUnlinkedMethod(ancestor, name, includesDeclaration)) return ancestor.file;
    appendAncestors(ancestor);
  }
  return undefined;
}
