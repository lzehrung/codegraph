import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { supportForFileWithoutHeaderSample, type LanguageExtensionMap } from "../../languages.js";
import { createRootPathMapper, type FileKey, type PathContext } from "../../util/paths.js";
import { compareStrings } from "../../util/strings.js";
import { indexLanguagePolicyFor, SCOPE_MANIFEST_GROUPS } from "../index-language-policies/index.js";
import type { ScopeManifestGroup } from "../language-hook-types.js";

/**
 * One build's listed scope manifests and their content signatures. Builds and the snapshot writer use the same
 * descriptions. An absent manifest, and a listed manifest with no signature, make different descriptions.
 */
export type ScopeInputs = {
  /** A digest of the manifests that govern `file`; undefined when its language reads none. */
  identity(file: string): string | undefined;
  /** Files whose resolution depends on a manifest that changed. */
  governedFiles(changes: readonly ScopeManifestChange[], files: Iterable<string>): string[];
};

/** A manifest whose own signature changed, or that was added or deleted (`presenceChanged`). */
export type ScopeManifestChange = { file: string; presenceChanged: boolean };

/** Every file name a language's scope manifests read: the governing manifests and those read below them. */
const SCOPE_MANIFEST_NAMES: ReadonlySet<string> = new Set(
  SCOPE_MANIFEST_GROUPS.flatMap((group) => [...group.names, ...(group.readsManifestsBelow ?? [])]),
);

function isScopeManifestName(name: string): boolean {
  return SCOPE_MANIFEST_NAMES.has(name);
}

/** Whether `file` has the exact name of a manifest that some language's resolver reads. */
export function isScopeManifest(file: string): boolean {
  return isScopeManifestName(path.basename(file));
}

export type IndexManifestFiles = Readonly<{ scope: readonly string[]; workspace: readonly string[] }>;

/** Select both kinds of manifest during one pass over the accepted file list. */
export function listIndexManifestFiles(files: Iterable<string>): IndexManifestFiles {
  const scope: string[] = [];
  const workspace: string[] = [];
  for (const file of files) {
    const name = path.basename(file);
    if (name === "package.json") workspace.push(file);
    if (isScopeManifestName(name)) scope.push(file);
  }
  return { scope, workspace };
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

/** The scope-manifest digest recorded on a module row key, or undefined when the file reads no scope manifest. */
export function scopeManifestIdentityOf(signature: string): string | undefined {
  const at = signature.indexOf(SIGNATURE_SEPARATOR);
  return at < 0 ? undefined : signature.slice(at + SIGNATURE_SEPARATOR.length);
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
type AffectedScope = { group: ScopeManifestGroup; directoryKey: FileKey; member: boolean };

/** The exact basenames and listed spellings in each directory. */
type ManifestDirectories = ReadonlyMap<FileKey, ReadonlyMap<string, string>>;

function indexListedManifests(paths: PathContext, manifests: readonly string[]): ManifestDirectories {
  const byDirectory = new Map<FileKey, Map<string, string>>();
  for (const file of manifests) {
    const directoryKey = paths.fileKey(path.dirname(file));
    let names = byDirectory.get(directoryKey);
    if (!names) byDirectory.set(directoryKey, (names = new Map()));
    const name = path.basename(file);
    // path-identity: spelling -- An exact manifest basename, not a path key.
    if (names.has(name)) continue;
    // path-identity: spelling -- Retain the first listed spelling under that exact basename.
    names.set(name, file);
  }
  return byDirectory;
}

/** The nearest directory, up to the project root, that holds a listed manifest of a group, each looked up once. */
function nearestManifestDirectories(paths: PathContext, rootKey: FileKey, listed: () => ManifestDirectories) {
  const governingByGroup = new Map<ScopeManifestGroup, Map<FileKey, string | null>>();
  return (group: ScopeManifestGroup, directory: string): string | null => {
    let memo = governingByGroup.get(group);
    if (!memo) governingByGroup.set(group, (memo = new Map()));
    const visited: FileKey[] = [];
    const remember = (governing: string | null): string | null => {
      // path-identity: file-key -- The memo shares a governing spelling under every visited directory key.
      for (const key of visited) memo.set(key, governing);
      return governing;
    };
    let current = directory;
    for (;;) {
      const key = paths.fileKey(current);
      const known = memo.get(key);
      if (known !== undefined) return remember(known);
      visited.push(key);
      const names = listed().get(key);
      if (names && group.names.some((name) => names.has(name))) return remember(current);
      const parent = path.dirname(current);
      if (key === rootKey || parent === current || !keyIsAtOrBelow(paths.fileKey(parent), rootKey)) {
        return remember(null);
      }
      current = parent;
    }
  };
}

function readListedManifest(file: string): string | undefined {
  try {
    return fs.readFileSync(file, "utf8");
  } catch {
    // A listed manifest can disappear before it is read.
    return undefined;
  }
}

/**
 * Selects governing manifests by directory file key and exact basename. All reads use the spelling the file list
 * supplied, never a path reconstructed from the directory key. The listing is read only when a scope lookup needs it.
 */
export function createScopeInputs(args: {
  paths: PathContext;
  listedManifests: () => readonly string[];
  signatureOf: (file: string) => string | undefined;
  languageExtensions?: LanguageExtensionMap | undefined;
  readManifestSource?: (file: string) => string | undefined;
}): ScopeInputs {
  const { paths } = args;
  const rootKey = paths.fileKey(path.resolve(paths.logicalRoot));
  let manifestDirectories: ManifestDirectories | undefined;
  const listedByDirectory = (): ManifestDirectories =>
    (manifestDirectories ??= indexListedManifests(paths, args.listedManifests()));
  const listedIn = (group: ScopeManifestGroup, directory: string): string[] => {
    const listed = listedByDirectory().get(paths.fileKey(directory));
    const found: string[] = [];
    if (listed) {
      for (const name of group.names) {
        const file = listed.get(name);
        if (file !== undefined) found.push(file);
      }
    }
    return found;
  };
  const governingDirectory = nearestManifestDirectories(paths, rootKey, listedByDirectory);

  // Scope records use the listed relative spelling, not the identity key. The lexical mapper performs no I/O.
  let relativeOf: ((file: string) => string) | undefined;
  const contentOf = (file: string): string => {
    relativeOf ??= createRootPathMapper(paths.logicalRoot).toRelative;
    return `${relativeOf(file)}=${args.signatureOf(file) ?? "unsigned"}`;
  };

  // Only a candidate outside the governing directory needs the `use` list. Share one parse within the build.
  let directoriesByManifest: Map<string, ReadonlySet<FileKey>> | undefined;
  const memberDirectoriesOf = (
    file: string,
    parse: NonNullable<ScopeManifestGroup["referencedMemberDirectories"]>,
  ): ReadonlySet<FileKey> => {
    directoriesByManifest ??= new Map();
    // path-identity: spelling -- This memo reads the exact manifest spelling supplied by the listing.
    const known = directoriesByManifest.get(file);
    if (known !== undefined) return known;
    const source = (args.readManifestSource ?? readListedManifest)(file);
    const keys = new Set<FileKey>();
    if (source !== undefined) {
      for (const directory of parse(file, source)) keys.add(paths.fileKey(directory));
    }
    // path-identity: spelling -- Reuse only under the spelling that was read above.
    directoriesByManifest.set(file, keys);
    return keys;
  };
  const isReferencedMember = (
    group: ScopeManifestGroup,
    manifests: readonly string[],
    directoryKey: FileKey,
  ): boolean => {
    const parse = group.referencedMemberDirectories;
    // path-identity: file-key -- Both the set and lookup use directory file keys.
    return !!parse && manifests.some((file) => memberDirectoriesOf(file, parse).has(directoryKey));
  };

  const describeMembers = (group: ScopeManifestGroup, governing: string, manifests: readonly string[]): string[] => {
    const memberNames = group.readsManifestsBelow;
    if (!memberNames?.length) return [];
    const governingKey = paths.fileKey(governing);
    const members: string[] = [];
    for (const [directoryKey, files] of listedByDirectory()) {
      const below = keyIsAtOrBelow(directoryKey, governingKey);
      for (const [name, file] of files) {
        if (!memberNames.includes(name)) continue;
        if (!below && !isReferencedMember(group, manifests, directoryKey)) break;
        members.push(contentOf(file));
      }
    }
    return members.sort((left, right) => compareStrings(left, right));
  };
  /** The manifests of `group` above `governing`, nearest first up to the project root, for a resolver that reads them. */
  const manifestsAbove = (group: ScopeManifestGroup, governing: string): string[] => {
    if (!group.readsManifestsAbove) return [];
    const above: string[] = [];
    for (let directory = governing; paths.fileKey(directory) !== rootKey; ) {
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
      const governingKey = governing === null ? rootKey : paths.fileKey(governing);
      return governingKey === rootKey ? "" : governingKey.slice(rootKey.length);
    }
    if (governing === null) return "-";
    const manifests = listedIn(group, governing);
    return [
      ...manifests.map(contentOf),
      ...describeMembers(group, governing, manifests),
      ...manifestsAbove(group, governing),
    ].join("\n");
  };
  // Descriptions by group and governing directory key, so a workspace lists its members once.
  const descriptions = new Map<ScopeManifestGroup, Map<FileKey | null, string>>();
  const describeGoverning = (group: ScopeManifestGroup, directory: string): string => {
    const governing = governingDirectory(group, directory);
    let byGoverning = descriptions.get(group);
    if (!byGoverning) descriptions.set(group, (byGoverning = new Map()));
    const governingKey = governing === null ? null : paths.fileKey(governing);
    let description = byGoverning.get(governingKey);
    if (description === undefined) {
      description = describe(group, governing);
      byGoverning.set(governingKey, description);
    }
    return description;
  };

  const identities = new Map<readonly ScopeManifestGroup[], Map<FileKey, string>>();
  const identity = (file: string): string | undefined => {
    const groups = scopeManifestGroupsFor(file, args.languageExtensions);
    if (!groups) return undefined;
    let byDirectory = identities.get(groups);
    if (!byDirectory) identities.set(groups, (byDirectory = new Map()));
    const directory = path.dirname(file);
    const directoryKey = paths.fileKey(directory);
    let digest = byDirectory.get(directoryKey);
    if (digest === undefined) {
      const description = groups.map((group) => describeGoverning(group, directory)).join("\0");
      digest = crypto.createHash("sha1").update(description).digest("hex");
      byDirectory.set(directoryKey, digest);
    }
    return digest;
  };

  /** Manifest edits that move a scope: changes to its contents, members or presence. */
  const affectedScopes = (changes: readonly ScopeManifestChange[]): AffectedScope[] => {
    const affected: AffectedScope[] = [];
    // Additions and deletions of manifests whose contents do not count, by group and directory.
    const presenceChanges = new Map<string, PresenceChanges>();
    for (const change of changes) {
      const name = path.basename(change.file);
      if (!isScopeManifestName(name)) continue;
      const directory = path.dirname(change.file);
      const directoryKey = paths.fileKey(directory);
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
        const listed = listedByDirectory().get(directoryKey);
        // path-identity: spelling -- Presence matches the language's exact manifest basename.
        const present = listed?.has(name);
        // path-identity: spelling -- Keep the exact basename on each side of the change.
        (present ? entry.added : entry.deleted).add(name);
      }
    }
    for (const { group, directory, added, deleted } of presenceChanges.values()) {
      const directoryKey = paths.fileKey(directory);
      if (directoryKey === rootKey) continue;
      const listed = listedByDirectory().get(directoryKey);
      const after = group.names.filter((name) => listed?.has(name));
      const hadManifest = !!deleted.size || after.some((name) => !added.has(name));
      // A directory that holds another manifest of the group before and after still governs the same files.
      if (!!after.length !== hadManifest) affected.push({ group, directoryKey, member: false });
    }
    return affected;
  };

  const governedFiles = (changes: readonly ScopeManifestChange[], candidates: Iterable<string>): string[] => {
    const affected = affectedScopes(changes);
    if (!affected.length) return [];
    const isGoverned = (scopes: readonly AffectedScope[], directory: string): boolean => {
      const directoryKey = paths.fileKey(directory);
      return scopes.some(({ group, directoryKey: changedKey, member }) => {
        // A file below the changed manifest reads it as its own or as one above its own.
        if (!member && group.readsManifestsAbove) return keyIsAtOrBelow(directoryKey, changedKey);
        const governing = governingDirectory(group, directory);
        if (governing === null) return !member && keyIsAtOrBelow(directoryKey, changedKey);
        const governingKey = paths.fileKey(governing);
        // The workspace reads members below it and members in directories it names.
        if (member) {
          return (
            keyIsAtOrBelow(changedKey, governingKey) ||
            isReferencedMember(group, listedIn(group, governing), changedKey)
          );
        }
        // The changed manifest governs, or governed, a file below it that no nearer manifest of the group governs.
        return keyIsAtOrBelow(directoryKey, changedKey) && keyIsAtOrBelow(changedKey, governingKey);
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
      const directoryKey = paths.fileKey(directory);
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
