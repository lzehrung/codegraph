import { supportForFileWithoutHeaderSample } from "../languages.js";
import type { FileId } from "../types.js";
import { fileIdentityKey } from "../util/paths.js";
import { memberLookupPolicyFor } from "./member-lookup-policies/index.js";
import type { MemberOwnerRef, OwnerHooks } from "./member-lookup-policies/types.js";
import { memberLookupDeps, selectTypeMember } from "./navigation-goto.js";
import { rethrowStaleQuerySource } from "./parsed-cache.js";
import { sameDef } from "./reference-context.js";
import { SymbolKind, type ProjectIndex, type SymbolDef } from "./types.js";

/**
 * Methods that implement an interface declaration through inheritance, for the languages whose member policy marks
 * contract owners (`OwnerHooks.contractOwners`, PHP interfaces).
 *
 * In `class Child extends Base implements I {}`, the method `Base::m` implements `I::m` for `Child`. The implementation
 * lookup links a contract member only to a method its implementing class declares itself, so a rename of either method
 * leaves `Child` without an implementation of `I::m`. Both keep partial reference coverage, and so an unsafe rename.
 */

/**
 * A class-like declaration: the symbol that names it and its declaration node's type. Its syntax is read again on use,
 * so the hierarchy holds no parsed file the syntax cache could evict.
 */
type Owner = { key: string; def: SymbolDef; type: string };

type Hierarchy = {
  owners: ReadonlyMap<string, Owner>;
  /** Owner key -> the keys of the direct supertypes the shared base lookup resolves (parent, interfaces, traits). */
  supertypes: ReadonlyMap<string, readonly string[]>;
  subtypes: ReadonlyMap<string, readonly string[]>;
  /** Owner key -> the contract owners it reaches through any chain of supertypes, filled on first use. */
  contractClosures: Map<string, ReadonlySet<string>>;
  /** Owner key -> the composed owners (traits) it composes, at any depth, filled on first use. */
  composedClosures: Map<string, ReadonlySet<string>>;
};

type Generation = {
  byFile: ProjectIndex["byFile"];
  size: number;
  languageExtensions: ProjectIndex["languageExtensions"];
  hierarchy: Promise<Hierarchy>;
};

/** One hierarchy per index, rebuilt when the index's module table changed under it. */
const hierarchies = new WeakMap<ProjectIndex, Generation>();

function ownerKey(ref: Pick<MemberOwnerRef, "file" | "container">): string {
  return `${fileIdentityKey(ref.file)}:${ref.container.startIndex}:${ref.container.endIndex}`;
}

async function buildHierarchy(index: ProjectIndex): Promise<Hierarchy> {
  const refs = new Map<string, MemberOwnerRef>();
  const owners = new Map<string, Owner>();
  for (const module of index.byFile.values()) {
    const support = supportForFileWithoutHeaderSample(module.file, index.languageExtensions);
    if (!support || !memberLookupPolicyFor(support.id).ownerResolution?.contractOwners) continue;
    for (const def of module.locals) {
      if (def.isMember) continue;
      let ref: MemberOwnerRef | null;
      try {
        ref = await memberLookupDeps.keywordClassRefFromDef(index, def);
      } catch (error) {
        rethrowStaleQuerySource(error);
        break;
      }
      // Only the symbol that names a declaration stands for it.
      if (!ref || ref.container.childForFieldName("name")?.startIndex !== def.range.start.index) continue;
      const key = ownerKey(ref);
      refs.set(key, ref);
      owners.set(key, { key, def, type: ref.container.type });
    }
  }
  const supertypes = new Map<string, string[]>();
  const subtypes = new Map<string, string[]>();
  for (const [key, ref] of refs) {
    const keys: string[] = [];
    for (const base of await memberLookupDeps.baseOwnersOf(index, ref)) {
      const baseKey = ownerKey(base);
      if (!owners.has(baseKey) || keys.includes(baseKey)) continue;
      keys.push(baseKey);
      const list = subtypes.get(baseKey);
      if (list) list.push(key);
      else subtypes.set(baseKey, [key]);
    }
    supertypes.set(key, keys);
  }
  return { owners, supertypes, subtypes, contractClosures: new Map(), composedClosures: new Map() };
}

function hierarchyFor(index: ProjectIndex): Promise<Hierarchy> {
  const cached = hierarchies.get(index);
  if (
    cached &&
    cached.byFile === index.byFile &&
    cached.size === index.byFile.size &&
    cached.languageExtensions === index.languageExtensions
  ) {
    return cached.hierarchy;
  }
  const hierarchy = buildHierarchy(index);
  hierarchies.set(index, {
    byFile: index.byFile,
    size: index.byFile.size,
    languageExtensions: index.languageExtensions,
    hierarchy,
  });
  return hierarchy;
}

/** The owners `from` reaches through supertypes, at any depth, that `keep` accepts; `enter` limits the walk. */
function reachable(
  hierarchy: Hierarchy,
  from: string,
  keep: (owner: Owner) => boolean,
  enter: (owner: Owner) => boolean,
): Set<string> {
  const found = new Set<string>();
  const seen = new Set<string>([from]);
  const pending = [from];
  while (pending.length) {
    for (const key of hierarchy.supertypes.get(pending.pop()!) ?? []) {
      if (seen.has(key)) continue;
      seen.add(key);
      const owner = hierarchy.owners.get(key)!;
      if (keep(owner)) found.add(key);
      if (enter(owner)) pending.push(key);
    }
  }
  return found;
}

/** Every owner that reaches `from` through supertypes, at any depth. */
function descendants(hierarchy: Hierarchy, from: string): Owner[] {
  const found: Owner[] = [];
  const seen = new Set<string>([from]);
  const pending = [from];
  while (pending.length) {
    for (const key of hierarchy.subtypes.get(pending.pop()!) ?? []) {
      if (seen.has(key)) continue;
      seen.add(key);
      found.push(hierarchy.owners.get(key)!);
      pending.push(key);
    }
  }
  return found;
}

/**
 * Whether `owner`'s body declares a method named `name`, as member lookup reads it. A member of another kind (a constant
 * or property) implements no method.
 */
async function declaresMethod(index: ProjectIndex, owner: Owner, name: string): Promise<boolean> {
  const ref = await memberLookupDeps.keywordClassRefFromDef(index, owner.def);
  if (!ref) return false;
  const { module, container, context } = ref;
  return memberLookupDeps
    .findDirectLocalsWithinNode(module.locals, name, container, context, context.sup.normalizeIdentifier)
    .some((member) => member.kind === SymbolKind.Function);
}

/**
 * The files of the classes that implement a contract owner's method through a method they inherit, when `definition` is
 * either of those two methods; empty when it is neither. A class qualifies when its own body declares no method of that
 * name, and the method it inherits comes from a class that does not implement that contract owner itself: an
 * implementing class that declares the method, or a parent that implements the contract, is linked to it already.
 */
export async function inheritedContractImplementationFiles(
  index: ProjectIndex,
  definition: SymbolDef,
  ownerRules: Pick<OwnerHooks, "contractOwners" | "composedOwnerType">,
): Promise<FileId[]> {
  const contractTypes = ownerRules.contractOwners?.nodeTypes;
  if (!contractTypes || !definition.isMember || definition.kind !== SymbolKind.Function) return [];
  const composedType = ownerRules.composedOwnerType;
  const definitionOwner = await memberLookupDeps.keywordClassRefFromDef(index, definition);
  if (!definitionOwner) return [];
  const hierarchy = await hierarchyFor(index);
  const owner = hierarchy.owners.get(ownerKey(definitionOwner));
  if (!owner) return [];

  const name = definition.localName;
  const isContract = (candidate: Owner): boolean => !!contractTypes[candidate.type];
  const isComposed = (candidate: Owner): boolean => candidate.type === composedType;
  const contractsOf = (key: string): ReadonlySet<string> => {
    let closure = hierarchy.contractClosures.get(key);
    if (!closure) {
      closure = reachable(hierarchy, key, isContract, () => true);
      hierarchy.contractClosures.set(key, closure);
    }
    return closure;
  };
  const composedBy = (key: string): ReadonlySet<string> => {
    let closure = hierarchy.composedClosures.get(key);
    if (!closure) {
      closure = reachable(hierarchy, key, isComposed, isComposed);
      hierarchy.composedClosures.set(key, closure);
    }
    return closure;
  };
  const contractDeclares = new Map<string, boolean>();
  const declaringContracts = async (key: string): Promise<string[]> => {
    const found: string[] = [];
    for (const contract of contractsOf(key)) {
      let declares = contractDeclares.get(contract);
      if (declares === undefined) {
        declares = await declaresMethod(index, hierarchy.owners.get(contract)!, name);
        contractDeclares.set(contract, declares);
      }
      if (declares) found.push(contract);
    }
    return found;
  };
  /** The nearest class above `implementer` whose own body, or a trait it composes, declares `supplier`'s method. */
  const supplyingClass = (implementer: Owner, supplier: string): Owner | undefined => {
    const seen = new Set<string>([implementer.key]);
    let level = [implementer.key];
    while (level.length) {
      const next: string[] = [];
      for (const key of level) {
        for (const parentKey of hierarchy.supertypes.get(key) ?? []) {
          const parent = hierarchy.owners.get(parentKey)!;
          if (seen.has(parentKey) || isContract(parent) || isComposed(parent)) continue;
          seen.add(parentKey);
          if (parentKey === supplier || composedBy(parentKey).has(supplier)) return parent;
          next.push(parentKey);
        }
      }
      level = next;
    }
    return undefined;
  };

  const definitionIsContract = isContract(owner);
  // A class's own contracts link the method it declares already, so only a contract its subclass adds can leave the
  // method unlinked. A trait implements no contract, and the class that composes it differs per subclass.
  const ownerContracts = definitionIsContract || isComposed(owner) ? undefined : contractsOf(owner.key);
  const files = new Map<string, FileId>();
  for (const implementer of descendants(hierarchy, owner.key)) {
    if (isContract(implementer) || isComposed(implementer)) continue;
    const contracts = definitionIsContract ? [owner.key] : await declaringContracts(implementer.key);
    if (!contracts.length || contracts.every((key) => ownerContracts?.has(key))) continue;
    if (await declaresMethod(index, implementer, name)) continue;
    const selected = await selectTypeMember(index, implementer.def, name, false);
    if (!selected) continue;
    // A class method takes part only where the class selects it.
    if (!definitionIsContract && !sameDef(selected, definition, index.languageExtensions)) continue;
    // The method the class inherits is the one it selects; a trait it composes would supply its own.
    const inherited = await selectTypeMember(index, implementer.def, name, true);
    if (!inherited || !sameDef(inherited, selected, index.languageExtensions)) continue;
    const selectedOwner = await memberLookupDeps.keywordClassRefFromDef(index, selected);
    // A method no class declares (only a contract does) implements nothing.
    if (!selectedOwner || contractTypes[selectedOwner.container.type]) continue;
    const supplier = supplyingClass(implementer, ownerKey(selectedOwner));
    if (!supplier) continue;
    const suppliedContracts = contractsOf(supplier.key);
    if (contracts.every((key) => suppliedContracts.has(key))) continue;
    files.set(fileIdentityKey(implementer.def.file), implementer.def.file);
  }
  return [...files.values()];
}
