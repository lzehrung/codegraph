import crypto from "node:crypto";
import path from "node:path";
import { supportForFileWithoutHeaderSample, type LanguageExtensionMap } from "../../languages.js";
import { fileIdentityKey, normalizePath } from "../../util/paths.js";
import { compareStrings } from "../../util/strings.js";
import { indexLanguagePolicyFor, SCOPE_MANIFEST_GROUPS } from "../index-language-policies/index.js";
import type { ScopeManifestGroup } from "../language-hook-types.js";

/**
 * The manifests that decide how files resolve their imports (`ModuleIndexHooks.scopeManifests`), among the files one
 * build lists (`ListedManifests`). Each directory is looked up once per build, from a file's directory up to the project
 * root, with no file system call. A full build matches a manifest's directory by file identity among the manifests it
 * signs anyway. An update probes the paths a manifest could have, as it spells its files, and lists its manifests only
 * when one changed or when a group reads the manifests below the governing one, as a go.work reads go.mod files. A
 * manifest the build does not list (one that an include or ignore filter or an explicit file list leaves out) is not seen.
 */
export type ScopeManifests = {
  /** A digest of the manifests that govern `file`; undefined when its language reads none. */
  identity(file: string): string | undefined;
  /** The files among `files` that resolve differently once the manifests in `changes` were edited, added, or deleted. */
  governedFiles(changes: readonly ScopeManifestChange[], files: Iterable<string>): string[];
};

/** A manifest whose own signature changed, or that was added or deleted (`presenceChanged`). */
export type ScopeManifestChange = { file: string; presenceChanged: boolean };

/** Every file name a language's scope manifests read: the governing manifests and those read below them. */
const SCOPE_MANIFEST_NAMES: ReadonlySet<string> = new Set(
  SCOPE_MANIFEST_GROUPS.flatMap((group) => [...group.names, ...(group.readsManifestsBelow ?? [])]),
);

/** Whether `file` has the name of a manifest that some language's resolver reads. */
export function isScopeManifest(file: string): boolean {
  return SCOPE_MANIFEST_NAMES.has(path.basename(file));
}

/** The scope manifests among `files`, which a full build signs before it computes a module signature that reads them. */
export function listedScopeManifests(files: Iterable<string>): string[] {
  const manifests: string[] = [];
  for (const file of files) if (SCOPE_MANIFEST_NAMES.has(path.basename(file))) manifests.push(file);
  return manifests;
}

const SIGNATURE_SEPARATOR = "|scope:";

/** A module signature that also records the manifests governing the module. */
export function withScopeManifestIdentity(signature: string, identity: string | undefined): string {
  return identity === undefined ? signature : `${signature}${SIGNATURE_SEPARATOR}${identity}`;
}

function signatureWithoutScopeManifests(signature: string): string {
  const at = signature.indexOf(SIGNATURE_SEPARATOR);
  return at < 0 ? signature : signature.slice(0, at);
}

/**
 * Whether a cached module's signature differs from the current one only in the manifests that govern it. The file and
 * every other input are unchanged, so the module is extracted again without counting as a changed file.
 */
export function differsOnlyInScopeManifests(cached: string, current: string): boolean {
  return cached !== current && signatureWithoutScopeManifests(cached) === signatureWithoutScopeManifests(current);
}

function keyIsAtOrBelow(childKey: string, parentKey: string): boolean {
  if (childKey === parentKey) return true;
  return childKey.startsWith(parentKey.endsWith("/") ? parentKey : `${parentKey}/`);
}

function scopeManifestGroupsFor(file: string, extensions: LanguageExtensionMap | undefined) {
  const languageId = supportForFileWithoutHeaderSample(file, extensions)?.id;
  return languageId ? indexLanguagePolicyFor(languageId).module?.scopeManifests : undefined;
}

type PresenceChanges = { group: ScopeManifestGroup; directory: string; added: Set<string>; deleted: Set<string> };

/** A changed manifest that moves the files below it: a manifest of `group`, or one that `group` reads below its own. */
type AffectedScope = { group: ScopeManifestGroup; directoryKey: string; member: boolean };

/** The scope manifests one build lists, as the lookups read them. */
export type ListedManifests = {
  /** The listed manifests in `directory` named one of `names`, in the order of `names`, spelled as the build lists them. */
  in(directory: string, names: readonly string[]): string[];
  /** Every scope manifest the build lists (`listedScopeManifests`). */
  all(): readonly string[];
  /** Whether `in` matches a directory by file identity, not only as it is spelled. */
  readonly byIdentity: boolean;
};

/**
 * The scope manifests among `manifests`, all of a build's (`listedScopeManifests`). A directory matches by file identity
 * and a name exactly, so a list that spells one directory two ways (`NESTED/composer.json` beside `Nested/read.php` on a
 * case-insensitive file system) still finds the manifest, spelled as listed.
 */
export function listedManifestsAmong(manifests: readonly string[]): ListedManifests {
  const byDirectory = new Map<string, Map<string, string>>();
  for (const file of manifests) {
    const directoryKey = fileIdentityKey(path.dirname(file));
    let names = byDirectory.get(directoryKey);
    if (!names) byDirectory.set(directoryKey, (names = new Map()));
    const name = path.basename(file);
    if (!names.has(name)) names.set(name, file);
  }
  return {
    in: (directory, names) => {
      const listed = byDirectory.get(fileIdentityKey(directory));
      if (!listed) return [];
      const found: string[] = [];
      for (const name of names) {
        const file = listed.get(name);
        if (file !== undefined) found.push(file);
      }
      return found;
    },
    all: () => manifests,
    byIdentity: true,
  };
}

/**
 * The scope manifests among `files`, every file an update lists, found by probing each name at the spelling of the
 * directory asked about, so a lookup visits no other file. `all` lists the manifests on first use.
 */
export function listedManifestsProbing(files: ReadonlySet<string>): ListedManifests {
  let manifests: readonly string[] | undefined;
  return {
    in: (directory, names) => {
      const found: string[] = [];
      for (const name of names) {
        const candidate = normalizePath(path.join(directory, name));
        if (files.has(candidate)) found.push(candidate);
      }
      return found;
    },
    all: () => (manifests ??= listedScopeManifests(files)),
    byIdentity: false,
  };
}

/**
 * The key under which a lookup shares its answer for `directory`. A lookup that matches by file identity answers alike
 * for every spelling of a directory. One that probes the paths a list spells answers by spelling, and shares an answer
 * only between identical spellings: sharing it between two would give a file the identity of whichever file was signed
 * first, and a snapshot that signs the same files in another order would expect other keys than the update wrote.
 */
function answerKey(listed: ListedManifests, directory: string): string {
  return listed.byIdentity ? fileIdentityKey(directory) : directory;
}

/** The nearest directory, up to the project root, that holds a listed manifest of a group, each looked up once. */
function nearestManifestDirectories(listed: ListedManifests, rootKey: string) {
  const governingByGroup = new Map<ScopeManifestGroup, Map<string, string | null>>();
  return (group: ScopeManifestGroup, directory: string): string | null => {
    let memo = governingByGroup.get(group);
    if (!memo) governingByGroup.set(group, (memo = new Map()));
    const visited: string[] = [];
    const remember = (governing: string | null): string | null => {
      for (const key of visited) memo.set(key, governing);
      return governing;
    };
    let current = directory;
    for (;;) {
      const key = answerKey(listed, current);
      const known = memo.get(key);
      if (known !== undefined) return remember(known);
      visited.push(key);
      if (listed.in(current, group.names).length) return remember(current);
      const parent = path.dirname(current);
      if (
        fileIdentityKey(current) === rootKey ||
        parent === current ||
        !keyIsAtOrBelow(fileIdentityKey(parent), rootKey)
      ) {
        return remember(null);
      }
      current = parent;
    }
  };
}

/**
 * Lookups over `listed`, the scope manifests one build lists. Signing a file reads `listed` as it is; deciding what a
 * changed manifest governs, which only an update that changed one does, matches directories by identity, listing the
 * build's manifests when `listed` does not. `signatureOf` gives a manifest's content signature, through the spelling
 * the build lists it under, read only for groups whose contents count.
 */
export function createScopeManifests(args: {
  projectRoot: string;
  listed: ListedManifests;
  signatureOf: (file: string) => string | undefined;
  languageExtensions?: LanguageExtensionMap | undefined;
}): ScopeManifests {
  const root = path.resolve(args.projectRoot);
  const rootKey = fileIdentityKey(root);
  const listedIn = (group: ScopeManifestGroup, directory: string): string[] => args.listed.in(directory, group.names);
  const governingDirectory = nearestManifestDirectories(args.listed, rootKey);
  type Lookups = { listed: ListedManifests; governingDirectory: typeof governingDirectory };
  let governanceLookups: Lookups | undefined;
  const governance = (): Lookups => {
    if (governanceLookups) return governanceLookups;
    if (args.listed.byIdentity) return (governanceLookups = { listed: args.listed, governingDirectory });
    const listed = listedManifestsAmong(args.listed.all());
    return (governanceLookups = { listed, governingDirectory: nearestManifestDirectories(listed, rootKey) });
  };

  const relativeTo = (file: string): string => normalizePath(path.relative(root, file));
  const contentOf = (file: string): string => `${relativeTo(file)}=${args.signatureOf(file) ?? "unsigned"}`;

  // The listed manifests by directory key, listed on first use.
  let manifestsByDirectory: Map<string, string[]> | undefined;
  const listedByDirectory = (): Map<string, string[]> => {
    if (manifestsByDirectory) return manifestsByDirectory;
    manifestsByDirectory = new Map();
    for (const file of args.listed.all()) {
      const directoryKey = fileIdentityKey(path.dirname(file));
      const files = manifestsByDirectory.get(directoryKey);
      if (files) files.push(file);
      else manifestsByDirectory.set(directoryKey, [file]);
    }
    return manifestsByDirectory;
  };
  const membersBelow = (group: ScopeManifestGroup, governing: string): string[] => {
    const memberNames = group.readsManifestsBelow;
    if (!memberNames?.length) return [];
    const governingKey = fileIdentityKey(governing);
    const members: string[] = [];
    for (const [directoryKey, files] of listedByDirectory()) {
      if (!keyIsAtOrBelow(directoryKey, governingKey)) continue;
      for (const file of files) if (memberNames.includes(path.basename(file))) members.push(contentOf(file));
    }
    return members.sort((left, right) => compareStrings(left, right));
  };
  /** The manifests of `group` above `governing`, nearest first up to the project root, for a resolver that reads them. */
  const manifestsAbove = (group: ScopeManifestGroup, governing: string): string[] => {
    if (!group.readsManifestsAbove) return [];
    const above: string[] = [];
    for (let directory = governing; fileIdentityKey(directory) !== rootKey; ) {
      const parent = path.dirname(directory);
      if (parent === directory) break;
      const next = governingDirectory(group, parent);
      if (next === null) break;
      for (const file of listedIn(group, next)) above.push(contentOf(file));
      directory = next;
    }
    return above;
  };
  const describe = (group: ScopeManifestGroup, governing: string | null): string => {
    if (!group.readsContent) {
      // The project root governs a file that no manifest does, so a manifest there moves nothing. The directory is
      // described by identity, so every spelling of it describes it alike.
      const governingKey = governing === null ? rootKey : fileIdentityKey(governing);
      return governingKey === rootKey ? "" : governingKey.slice(rootKey.length);
    }
    if (governing === null) return "-";
    return [
      ...listedIn(group, governing).map(contentOf),
      ...membersBelow(group, governing),
      ...manifestsAbove(group, governing),
    ].join("\n");
  };
  // Descriptions by group and governing directory key, so a workspace lists its members once.
  const descriptions = new Map<ScopeManifestGroup, Map<string, string>>();
  const describeGoverning = (group: ScopeManifestGroup, directory: string): string => {
    const governing = governingDirectory(group, directory);
    let byGoverning = descriptions.get(group);
    if (!byGoverning) descriptions.set(group, (byGoverning = new Map()));
    const governingKey = governing === null ? "" : answerKey(args.listed, governing);
    let description = byGoverning.get(governingKey);
    if (description === undefined) {
      description = describe(group, governing);
      byGoverning.set(governingKey, description);
    }
    return description;
  };

  const identities = new Map<readonly ScopeManifestGroup[], Map<string, string>>();
  const identity = (file: string): string | undefined => {
    const groups = scopeManifestGroupsFor(file, args.languageExtensions);
    if (!groups) return undefined;
    let byDirectory = identities.get(groups);
    if (!byDirectory) identities.set(groups, (byDirectory = new Map()));
    const directory = path.dirname(file);
    const directoryKey = answerKey(args.listed, directory);
    let digest = byDirectory.get(directoryKey);
    if (digest === undefined) {
      const description = groups.map((group) => describeGoverning(group, directory)).join("\0");
      digest = crypto.createHash("sha1").update(description).digest("hex");
      byDirectory.set(directoryKey, digest);
    }
    return digest;
  };

  /**
   * The scopes that `changes` move: content changes, members read below a governing manifest, and presence flips. Only a
   * presence change reads the listing, through `lookups`.
   */
  const affectedScopes = (changes: readonly ScopeManifestChange[], lookups: () => Lookups): AffectedScope[] => {
    const affected: AffectedScope[] = [];
    // Additions and deletions of manifests whose contents do not count, by group and directory.
    const presenceChanges = new Map<string, PresenceChanges>();
    for (const change of changes) {
      const name = path.basename(change.file);
      if (!SCOPE_MANIFEST_NAMES.has(name)) continue;
      const directory = path.dirname(change.file);
      const directoryKey = fileIdentityKey(directory);
      for (const [index, group] of SCOPE_MANIFEST_GROUPS.entries()) {
        if (group.readsManifestsBelow?.includes(name)) affected.push({ group, directoryKey, member: true });
        if (!group.names.includes(name)) continue;
        if (group.readsContent) {
          affected.push({ group, directoryKey, member: false });
          continue;
        }
        if (!change.presenceChanged) continue;
        const key = `${index}\0${directoryKey}`;
        let entry = presenceChanges.get(key);
        if (!entry) presenceChanges.set(key, (entry = { group, directory, added: new Set(), deleted: new Set() }));
        (lookups().listed.in(directory, [name]).length ? entry.added : entry.deleted).add(name);
      }
    }
    for (const { group, directory, added, deleted } of presenceChanges.values()) {
      const directoryKey = fileIdentityKey(directory);
      if (directoryKey === rootKey) continue;
      const after = lookups()
        .listed.in(directory, group.names)
        .map((file) => path.basename(file));
      const before = new Set([...after.filter((name) => !added.has(name)), ...deleted]);
      // A directory that holds another manifest of the group before and after still governs the same files.
      if (!!after.length !== !!before.size) affected.push({ group, directoryKey, member: false });
    }
    return affected;
  };

  const governedFiles = (changes: readonly ScopeManifestChange[], candidates: Iterable<string>): string[] => {
    const affected = affectedScopes(changes, governance);
    if (!affected.length) return [];
    const lookups = governance();
    const isGoverned = (scopes: readonly AffectedScope[], directory: string): boolean => {
      const directoryKey = fileIdentityKey(directory);
      return scopes.some(({ group, directoryKey: changedKey, member }) => {
        // A file below the changed manifest reads it as its own or as one above its own.
        if (!member && group.readsManifestsAbove) return keyIsAtOrBelow(directoryKey, changedKey);
        const governing = lookups.governingDirectory(group, directory);
        const governingKey = governing === null ? null : fileIdentityKey(governing);
        // A changed member counts for every file of the manifest that reads it, which sits at or above the member.
        if (member) return governingKey !== null && keyIsAtOrBelow(changedKey, governingKey);
        // The changed manifest governs, or governed, a file below it that no nearer manifest of the group governs.
        if (!keyIsAtOrBelow(directoryKey, changedKey)) return false;
        return governingKey === null || keyIsAtOrBelow(changedKey, governingKey);
      });
    };
    // The scopes each language's groups read, and the verdict for each directory, so a file costs one lookup.
    const scopesByGroups = new Map<readonly ScopeManifestGroup[], AffectedScope[]>();
    const verdicts = new Map<readonly ScopeManifestGroup[], Map<string, boolean>>();
    const governed: string[] = [];
    for (const file of candidates) {
      const groups = scopeManifestGroupsFor(file, args.languageExtensions);
      if (!groups) continue;
      let scopes = scopesByGroups.get(groups);
      if (!scopes) scopesByGroups.set(groups, (scopes = affected.filter(({ group }) => groups.includes(group))));
      if (!scopes.length) continue;
      let byDirectory = verdicts.get(groups);
      if (!byDirectory) verdicts.set(groups, (byDirectory = new Map()));
      const directory = path.dirname(file);
      const directoryKey = fileIdentityKey(directory);
      let verdict = byDirectory.get(directoryKey);
      if (verdict === undefined) {
        verdict = isGoverned(scopes, directory);
        byDirectory.set(directoryKey, verdict);
      }
      if (verdict) governed.push(file);
    }
    return governed;
  };

  return { identity, governedFiles };
}
