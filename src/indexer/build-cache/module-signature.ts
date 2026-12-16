import crypto from "node:crypto";
import { normalizeLanguageExtensions } from "../../languages.js";
import type { BuildOptions } from "../types.js";
import { moduleExecutionHash } from "./module-cache.js";
import { normalizeGraphOptions } from "./options.js";
import { withScopeManifestIdentity } from "./scope-manifests.js";

/**
 * The options and environment a module row's key records besides the file's content: the language extensions,
 * `resolveNodeModules`, the resolution hints, and the resolver fingerprint (`null` when it could not be computed).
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

/**
 * The key a module is cached under: its `contentSignature` (`contentSignatureForFile`), the execution hash, and the
 * `environment`, then the identity of the manifests that govern the file (`ScopeInputs.identity`).
 *
 * The options are combined through a hash rather than raw concatenation: the disk cache stores this string in a SQLite
 * TEXT column, and node:sqlite truncates TEXT bindings at embedded NUL bytes, so a raw
 * separator character risks the stored and freshly computed keys never matching (a permanent cache miss).
 */
export function moduleSignatureFor(
  contentSignature: string,
  environment: ModuleSignatureEnvironment,
  scopeManifestIdentity: string | undefined,
): string {
  const baseSignature = `${contentSignature}:${environment.executionHash}`;
  if (environment.options === undefined) return withScopeManifestIdentity(baseSignature, scopeManifestIdentity);
  // baseSignature ends in a hex digest, so concatenating it with the options is unambiguous.
  return withScopeManifestIdentity(crypto.hash("sha1", baseSignature + environment.options), scopeManifestIdentity);
}
