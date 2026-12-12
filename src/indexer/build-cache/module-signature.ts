import crypto from "node:crypto";
import { normalizeLanguageExtensions, type LanguageExtensionMap } from "../../languages.js";
import type { BuildOptions } from "../types.js";
import { moduleExecutionHash } from "./module-cache.js";
import { normalizeGraphOptions } from "./options.js";
import {
  createScopeManifests,
  listedManifestsProbing,
  withScopeManifestIdentity,
  type ScopeManifests,
} from "./scope-manifests.js";

const SCOPE_MANIFEST_KEY_TAG = withScopeManifestIdentity("", "");

/**
 * The options and environment a module row's key records besides the file's content: the language extensions,
 * `resolveNodeModules`, the resolution hints, and the resolver fingerprint (`null` when the environment was too large
 * to fingerprint), with the execution hash of the process. Create it once for a build, or for a project snapshot write
 * that keys every row.
 */
export type ModuleSignatureEnvironment = {
  /** The options' canonical text, hashed into each key; undefined when none applies, so the key stays readable. */
  readonly options: string | undefined;
  readonly executionHash: string;
};

export function moduleSignatureEnvironment(
  opts: Pick<BuildOptions, "languageExtensions" | "graph"> | undefined,
  resolverEnvironmentFingerprint: string | null | undefined,
): ModuleSignatureEnvironment {
  const extensions = normalizeLanguageExtensions(opts?.languageExtensions);
  const { resolveNodeModules, resolutionHints = [] } = normalizeGraphOptions(opts?.graph);
  const executionHash = moduleExecutionHash();
  if (!extensions && !resolveNodeModules && !resolutionHints.length && resolverEnvironmentFingerprint === undefined) {
    return { options: undefined, executionHash };
  }
  // A cached ModuleIndex's ImportBinding.resolved values differ depending on whether resolveNodeModules was on at write
  // time (resolved node_modules targets vs. external), so that state and the environment that produced it must be part
  // of the key. The ordered resolutionHints list is likewise a resolution input: bare-specifier resolution tries hints
  // in order, so both the set and the order can change which file a specifier resolves to. Effective TypeScript
  // paths/baseUrl and workspace exports also determine cached import targets.
  const options =
    JSON.stringify(Object.entries(extensions ?? {})) +
    (resolveNodeModules ? "\0resolveNodeModules" : "") +
    (resolutionHints.length ? `\0resolutionHints:${JSON.stringify(resolutionHints)}` : "") +
    (resolverEnvironmentFingerprint === null
      ? "\0resolverEnvironmentTooLarge"
      : (resolverEnvironmentFingerprint ?? ""));
  return { options, executionHash };
}

/**
 * A project snapshot records the digest of the environment that validated its rows. A load compares each row with
 * its recorded key only while that environment matches.
 */
export function moduleSignatureEnvironmentDigest(environment: ModuleSignatureEnvironment): string {
  return crypto.hash("sha256", JSON.stringify([environment.executionHash, environment.options ?? null]));
}

/** A reused row can keep its resolver-environment prefix only if its own scope manifests still match. */
export function moduleSignatureMatchesScope(signature: string, scopeIdentity: string | undefined): boolean {
  return scopeIdentity === undefined
    ? !signature.includes(SCOPE_MANIFEST_KEY_TAG)
    : signature.endsWith(withScopeManifestIdentity("", scopeIdentity));
}

/**
 * The key a module is cached under: its `contentSignature` (`contentSignatureForFile`), the execution hash, and the
 * `environment`, then the identity of the manifests that govern the file (`ScopeManifests.identity`).
 *
 * The options are combined through a hash rather than raw concatenation: the disk cache stores this string in a SQLite
 * TEXT column, and node:sqlite's DatabaseSync silently truncates TEXT bind parameters at embedded NUL bytes, so a raw
 * separator character risks the stored and freshly computed keys never matching (a permanent cache miss).
 */
export function moduleSignatureFor(
  contentSignature: string,
  environment: ModuleSignatureEnvironment,
  scopeManifestIdentity: string | undefined,
): string {
  const baseSignature = `${contentSignature}:${environment.executionHash}`;
  if (environment.options === undefined) return withScopeManifestIdentity(baseSignature, scopeManifestIdentity);
  // One shot: a project snapshot write computes this key for every listed file, and `crypto.hash` skips the stream
  // object that `createHash` builds. The digest is the same as hashing `baseSignature` and then the options, because
  // `baseSignature` ends in a hex digest, so no character pair can join across the boundary.
  return withScopeManifestIdentity(crypto.hash("sha1", baseSignature + environment.options), scopeManifestIdentity);
}

/**
 * The scope manifests an update signs its modules with. A file's manifests are found by probing the paths they could
 * have, as `files` spell them, and no manifest is listed among the project's files unless one changed (see
 * `listedManifestsProbing`). A project snapshot records the key of each file's row with the same lookups over its own
 * files, so the key an update wrote for a file is the key the snapshot records, however `files` spell a directory: a
 * list that spells one directory two ways gets a different key from the lookups of a full build, which match
 * directories by file identity. `signatureOf` gives the content signature of a manifest, as `files` spell it.
 */
export function updateScopeManifests(args: {
  projectRoot: string;
  files: ReadonlySet<string>;
  signatureOf: (file: string) => string | undefined;
  languageExtensions: LanguageExtensionMap | undefined;
  memberDirectoriesOf?: ScopeManifests["memberDirectoriesOf"] | undefined;
}): ScopeManifests {
  return createScopeManifests({
    projectRoot: args.projectRoot,
    listed: listedManifestsProbing(args.files),
    signatureOf: args.signatureOf,
    languageExtensions: args.languageExtensions,
    memberDirectoriesOf: args.memberDirectoriesOf,
  });
}
