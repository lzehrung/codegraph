import { createHash } from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import { isFileSystemErrorCode, isMissingPathError } from "../util/errors.js";
import { fileIdentityKey } from "../util/paths.js";
import { logWithLevel, type LogLevel } from "../logging.js";
import { detectSFCFramework } from "../languages/sfc.js";
import { engineFileOf, engineHoldsSource } from "../engine/view.js";
import type { NativeSyntaxTree } from "../native/contracts.js";
import { ProjectedSyntaxTree } from "../native/projected-tree.js";
import type { ByteToStringIndexMap } from "../native/byte-index.js";
import type { SyntaxNodeLike, SyntaxTreeLike } from "../languages/types.js";
import {
  ensureParsedContext,
  isSyntaxProjectionLimitError,
  parseNavigationContext,
  SyntaxTreeUnavailableError,
  syntaxProjectionLimitDetail,
  type ParsedFileContext,
} from "./parse-context.js";
import type { BuildOptions, ImportBinding, ProjectIndex } from "./types.js";
import type { ScopeIndex } from "./scope-types.js";
import { scopeIndexWithImports } from "./scope-rebinding.js";
import { fileGenerationIdentity, scopeModuleView } from "./file-generation-identity.js";
import { dependencyRecording, peekIndexedModule, recordModuleRead, recordSyntaxRead } from "./dependency-recorder.js";
import type { FileId } from "../types.js";
/** Synchronous access to parsed files; loading providers retain misses for an async retry. */
export type ParsedFileProvider = {
  get(file: FileId): ParsedFileContext | null;
};

export type LoadingParsedFileProvider = ParsedFileProvider & {
  takeMisses(): FileId[];
  load(files: readonly FileId[]): Promise<void>;
};

export function parsedCacheMaxEntries(opts: BuildOptions | undefined): number {
  return Math.max(1, opts?.parsedCacheMaxEntries ?? 1024);
}

export function setParsedCacheEntry(
  parsedMap: Map<string, ParsedFileContext>,
  file: string,
  entry: ParsedFileContext,
  maxEntries: number,
): void {
  const key = fileIdentityKey(file);
  if (parsedMap.has(key)) parsedMap.delete(key);
  parsedMap.set(key, entry);
  while (parsedMap.size > maxEntries) {
    const oldest = parsedMap.keys().next().value;
    if (!oldest) break;
    parsedMap.delete(oldest);
  }
}

export function retainedParsedCache(
  parsedMap: Map<string, ParsedFileContext>,
  opts: BuildOptions | undefined,
): Map<string, ParsedFileContext> | undefined {
  const keepParsed = opts?.keepParsed ?? false;
  const maxParsedEntries = parsedCacheMaxEntries(opts);
  if (!keepParsed) {
    parsedMap.clear();
    return undefined;
  }
  while (parsedMap.size > maxParsedEntries) {
    const oldest = parsedMap.keys().next().value;
    if (!oldest) break;
    parsedMap.delete(oldest);
  }
  // Indexing and file-edge collection are done. Queries need the tree, not the extraction captures.
  for (const parsed of parsedMap.values()) {
    if (parsed.nativeQueries) delete parsed.nativeQueries;
  }
  return parsedMap;
}

/**
 * Query views are more expensive than their native columnar source: a projected tree
 * allocates a node slot per syntax node, and a scope index keeps additional wrappers.
 * Keep the compact source/columns in a separate bounded tier so evicting those views
 * does not force another native parse.
 */
const DEFAULT_COMPACT_SYNTAX_CACHE_BYTES = 4 * 1024 * 1024 * 1024;
const DEFAULT_LIVE_SYNTAX_CACHE_BYTES = 2 * 1024 * 1024 * 1024;
const DEFAULT_SYNTAX_CACHE_MAX_ENTRIES = 32_768;

type CompactSyntaxContext = {
  source: string;
  sup: ParsedFileContext["sup"];
  columns: NativeSyntaxTree;
  byteIndexMap: ByteToStringIndexMap;
  embeddedBlocks: ParsedFileContext["embeddedBlocks"];
  bytes: number;
  nativeBufferBytes: number;
  sourceBytes: number;
  positionMapBytes: number;
  compactHeapBytes: number;
};

type CachedIdentifierSpellings = {
  tree: SyntaxTreeLike;
  support: ParsedFileContext["sup"];
  normalize: ParsedFileContext["sup"]["normalizeIdentifier"];
  spelling: ParsedFileContext["sup"]["referenceSpelling"];
  structuralLiterals: boolean;
  names: ReadonlyMap<string, readonly SyntaxNodeLike[]>;
  bytes: number;
};

/** A scope from the previous generation, adopted once this generation proves the same module identity. */
type CarriedScope = {
  scope: ScopeIndex;
  /** `fileGenerationIdentity(previous, file, "module")`. */
  identity: string;
  /** The previous module view's imports, which the scope's import bindings name by position. */
  imports: readonly ImportBinding[];
};

type CachedParsedContext = {
  signature: string | undefined;
  signatureBytes: number;
  /**
   * The views come from a source proven to be the content this index recorded for the file: a build-time tree, or a
   * query-time read that `readMatchesIndexedContent` accepted. Only proven views carry into a later generation.
   */
  proven: boolean;
  compact?: CompactSyntaxContext;
  parsed?: ParsedFileContext | undefined;
  identifierSpellings?: CachedIdentifierSpellings | undefined;
  identifierSpellingQueryTree?: SyntaxTreeLike | undefined;
  // This source-only bound survives view eviction and is retried when the live budget has room.
  identifierSpellingEstimateBytes?: number;
  unavailableReason?: string;
  unavailableFingerprint?: string;
  /** The tree that the scope in `index.scopeCache` or `carriedScope` was built from, and its share of `liveBytes`. */
  scopeTree?: SyntaxTreeLike | undefined;
  scopeBytes?: number | undefined;
  carriedScope?: CarriedScope | undefined;
  compactBytes: number;
  liveBytes: number;
};

type PendingParsedContext = {
  signature: string | undefined;
  promise: Promise<ParsedFileContext>;
};

type QuerySourceIdentity = {
  signature: string | undefined;
  fingerprint: string;
  stale: boolean;
  /** A read with this fingerprint was proven to be the content this index recorded (`readMatchesIndexedContent`). */
  proven: boolean;
  verifiedStat?: string;
};

type QuerySyntaxCache = {
  entries: Map<string, CachedParsedContext>;
  liveEntries: Map<string, CachedParsedContext>;
  spellingEntries: Map<string, CachedParsedContext>;
  spellingAdmissionEnabled: boolean;
  inFlight: Map<string, PendingParsedContext>;
  sourceIdentities: Map<string, QuerySourceIdentity>;
  compactBytes: number;
  liveBytes: number;
  compactEntries: number;
  maxCompactBytes: number;
  maxLiveBytes: number;
  maxEntries: number;
};

const querySyntaxCaches = new WeakMap<ProjectIndex, QuerySyntaxCache>();

function querySyntaxCacheFor(index: ProjectIndex): QuerySyntaxCache {
  let cache = querySyntaxCaches.get(index);
  if (!cache) {
    cache = {
      entries: new Map(),
      liveEntries: new Map(),
      spellingEntries: new Map(),
      spellingAdmissionEnabled: true,
      inFlight: new Map(),
      sourceIdentities: new Map(),
      compactBytes: 0,
      liveBytes: 0,
      compactEntries: 0,
      maxCompactBytes: DEFAULT_COMPACT_SYNTAX_CACHE_BYTES,
      maxLiveBytes: DEFAULT_LIVE_SYNTAX_CACHE_BYTES,
      maxEntries: DEFAULT_SYNTAX_CACHE_MAX_ENTRIES,
    };
    querySyntaxCaches.set(index, cache);
  }
  return cache;
}

function indexFileSignature(index: ProjectIndex, fileKey: string): string | undefined {
  // Resolve the identity key because manifest entries use the module's path spelling. A peek: each entry point records
  // the syntax or module key of what it reads, and a memo hit records nothing, so a lookup here must not either.
  const file = peekIndexedModule(index, fileKey)?.file ?? fileKey;
  const entry = index.manifestEntries?.get(file);
  if (!entry) return undefined;
  return `${entry.sig}\0${entry.cacheSig ?? ""}\0${entry.gitSig ?? ""}`;
}

/**
 * When an indexed oversized file's stat changes, compare its content with the indexed fingerprint once.
 * A deleted file is stale, as on the read path. If no stat signature is recorded or the stat fails for another
 * reason, the indexed fact stands without a source read.
 */
export function assertIndexedOversizedSourceCurrent(index: ProjectIndex, file: string): void {
  const fileKey = fileIdentityKey(file);
  const indexed = peekIndexedModule(index, fileKey);
  if (!indexed?.syntaxTreeUnavailableFingerprint) return;
  const fingerprint = indexed.syntaxTreeUnavailableFingerprint;
  const recorded = index.manifestEntries?.get(indexed.file)?.sig;
  if (!recorded) return;
  // Confined reads use a size:content-hash signature rather than a filesystem stat signature.
  // It cannot be compared with a stat without reading the source again.
  if (!/^\d+(?:\.\d+)?:\d+(?::[0-9a-f]+)?$/.test(recorded)) return;
  let cache = querySyntaxCaches.get(index);
  const identity = cache?.sourceIdentities.get(fileKey);
  if (identity?.stale && cache) markQuerySourceStale(index, cache, fileKey, file);
  let stat: fs.Stats;
  try {
    stat = fs.statSync(file);
  } catch (error) {
    if (isMissingPathError(error)) markQuerySourceStale(index, cache ?? querySyntaxCacheFor(index), fileKey, file);
    return;
  }
  const prefix = `${stat.mtimeMs}:${stat.size}`;
  if (recorded === prefix || recorded.startsWith(`${prefix}:`) || identity?.verifiedStat === prefix) return;
  let source: string;
  try {
    source = fs.readFileSync(file, "utf8");
  } catch (error) {
    if (isMissingPathError(error)) markQuerySourceStale(index, cache ?? querySyntaxCacheFor(index), fileKey, file);
    throw error;
  }
  cache ??= querySyntaxCacheFor(index);
  const currentFingerprint = recordQuerySource(index, cache, fileKey, file, indexFileSignature(index, fileKey), source);
  if (currentFingerprint !== fingerprint) markQuerySourceStale(index, cache, fileKey, file);
  const currentIdentity = cache.sourceIdentities.get(fileKey);
  if (currentIdentity) currentIdentity.verifiedStat = prefix;
}

/** A previously queried file no longer belongs to this index snapshot. */
export class StaleQuerySourceError extends Error {
  constructor(file: string) {
    super(`Query source changed or disappeared: ${file}. Rebuild the project index before querying it again.`);
    this.name = "StaleQuerySourceError";
  }
}

export function rethrowStaleQuerySource(error: unknown): void {
  if (error instanceof StaleQuerySourceError) throw error;
}

export function ignoreQueryParseFailure(error: unknown): null {
  rethrowStaleQuerySource(error);
  return null;
}

/** Whether a query could not use a file that the index lists: it is gone, changed, unreadable, or has no tree. */
export function isQuerySourceUnavailable(error: unknown): boolean {
  if (error instanceof StaleQuerySourceError || error instanceof SyntaxTreeUnavailableError) return true;
  return isMissingPathError(error) || isFileSystemErrorCode(error, "EACCES") || isFileSystemErrorCode(error, "EPERM");
}

function markQuerySourceStale(index: ProjectIndex, cache: QuerySyntaxCache, fileKey: string, file: string): never {
  const identity = cache.sourceIdentities.get(fileKey);
  if (identity) {
    identity.stale = true;
  } else if (peekIndexedModule(index, fileKey)) {
    cache.sourceIdentities.set(fileKey, {
      signature: indexFileSignature(index, fileKey),
      fingerprint: "",
      stale: true,
      proven: false,
    });
  }
  const entry = cache.entries.get(fileKey);
  if (entry) evictEntry(index, cache, fileKey, entry);
  throw new StaleQuerySourceError(file);
}

function assertQuerySourceCurrent(
  index: ProjectIndex,
  cache: QuerySyntaxCache,
  fileKey: string,
  file: string,
  signature: string | undefined,
): void {
  const identity = cache.sourceIdentities.get(fileKey);
  if (identity && (identity.stale || identity.signature !== signature)) {
    markQuerySourceStale(index, cache, fileKey, file);
  }
}

/**
 * Reject a source already known to have left this index snapshot.
 *
 * Except for a file that the Rust engine owns: a query that needs none of its text is answered from the generation of
 * the index, which no change on disk reaches. A read of the text still refuses it.
 */
export function assertQuerySourceForIndex(index: ProjectIndex, file: string): void {
  const cache = querySyntaxCaches.get(index);
  if (!cache) return;
  const fileKey = fileIdentityKey(file);
  if (!cache.sourceIdentities.has(fileKey) || engineFileOf(index, file)) return;
  assertQuerySourceCurrent(index, cache, fileKey, file, indexFileSignature(index, fileKey));
}

/**
 * A Git blob id of `text`: SHA-1 of the blob header and the bytes, or SHA-256 in a repository that uses that object
 * format, as the id's length tells.
 */
function gitBlobId(text: string, idLength: number): string {
  const algorithm = idLength === 64 ? "sha256" : "sha1";
  return createHash(algorithm)
    .update(`blob ${Buffer.byteLength(text, "utf8")}\0`)
    .update(text)
    .digest("hex");
}

/** Every line feed of `source` follows a carriage return, so the text is the one CRLF form of its LF lines. */
function hasOnlyCrlfLineBreaks(source: string): boolean {
  for (let at = source.indexOf("\n"); at >= 0; at = source.indexOf("\n", at + 1)) {
    if (source.charCodeAt(at - 1) !== 13) return false;
  }
  return true;
}

/**
 * Whether `source` has the content signature that `gitSig` records (`fileSignature`): the raw size, and the blob id,
 * which Git takes after converting CRLF line breaks to LF. Only uniformly CRLF text maps back to one source, so text
 * with mixed line breaks must match the blob as it is.
 */
function sourceMatchesGitSignature(source: string, gitSig: string): boolean {
  const separator = gitSig.indexOf(":");
  if (separator < 0) return false;
  const blobId = gitSig.slice(0, separator);
  if (Buffer.byteLength(source, "utf8") !== Number(gitSig.slice(separator + 1))) return false;
  if (gitBlobId(source, blobId.length) === blobId) return true;
  const convertible = source.includes("\r\n") && hasOnlyCrlfLineBreaks(source);
  return convertible && gitBlobId(source.replaceAll("\r\n", "\n"), blobId.length) === blobId;
}

/** The parts of a file signature that name content. One that consists of time and size has neither. */
export type ContentSignature = { gitSig?: string; contentHash?: string };

export function contentIdentity(signature: ContentSignature | undefined): string | undefined {
  return signature?.gitSig ?? signature?.contentHash;
}

/** Whether `source` is the content that `signature` names. */
export function sourceMatchesSignature(source: string, signature: ContentSignature | undefined): boolean {
  const { gitSig, contentHash } = signature ?? {};
  if (gitSig) return sourceMatchesGitSignature(source, gitSig);
  if (!contentHash) return false;
  const algorithm = contentHash.length === 64 ? "sha256" : "sha1";
  return createHash(algorithm).update(source).digest("hex") === contentHash;
}

/** The SHA-1 of the bytes that ends a strict filesystem signature. */
const STRICT_SIGNATURE_HASH = /:([0-9a-f]{40})$/;

/**
 * Whether a source is the content `index` recorded for the file, by the content signature it recorded: the Git blob
 * and raw size (`gitSig`), else the SHA-1 of the bytes that ends a strict `sig`. Other signatures prove nothing, nor
 * does a source whose bytes are not UTF-8.
 */
function readMatchesIndexedContent(index: ProjectIndex, fileKey: string, source: string): boolean {
  const file = peekIndexedModule(index, fileKey)?.file ?? fileKey;
  const entry = index.manifestEntries?.get(file);
  if (!entry) return false;
  if (entry.gitSig) return sourceMatchesGitSignature(source, entry.gitSig);
  const hash = STRICT_SIGNATURE_HASH.exec(entry.sig)?.[1];
  return !!hash && createHash("sha1").update(source).digest("hex") === hash;
}

/** A digest of the bytes of a file, which a cache keeps where Git names nothing. */
const CONTENT_HASH = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

/** Whether a file still holds the text that `index` read. False also where the index kept nothing that names the text. */
export async function fileHoldsIndexedContent(index: ProjectIndex, file: string): Promise<boolean> {
  const source = await fsp.readFile(file, "utf8").catch(() => undefined);
  if (source === undefined) return false;
  const fileKey = fileIdentityKey(file);
  const isHeld = engineHoldsSource(index, file, source) ?? readMatchesIndexedContent(index, fileKey, source);
  if (isHeld || engineFileOf(index, file)) return isHeld;
  // path-identity: spelling -- The manifest entries of an index are spelled like its modules.
  const cacheSig = index.manifestEntries?.get(peekIndexedModule(index, fileKey)?.file ?? file)?.cacheSig;
  return !!cacheSig && CONTENT_HASH.test(cacheSig) && sourceMatchesSignature(source, { contentHash: cacheSig });
}

function recordQuerySource(
  index: ProjectIndex,
  cache: QuerySyntaxCache,
  fileKey: string,
  file: string,
  signature: string | undefined,
  source: string,
): string {
  assertQuerySourceCurrent(index, cache, fileKey, file, signature);
  if (indexFileSignature(index, fileKey) !== signature) markQuerySourceStale(index, cache, fileKey, file);
  const fingerprint = createHash("sha256").update(source).digest("hex");
  const identity = cache.sourceIdentities.get(fileKey);
  if (identity && identity.fingerprint !== fingerprint) markQuerySourceStale(index, cache, fileKey, file);
  // Every later read of this generation has the same fingerprint, so the first decides the proof.
  if (!identity && peekIndexedModule(index, fileKey)) {
    const engineHolds = engineHoldsSource(index, file, source);
    if (engineHolds === false) markQuerySourceStale(index, cache, fileKey, file);
    const proven = engineHolds ?? readMatchesIndexedContent(index, fileKey, source);
    cache.sourceIdentities.set(fileKey, { signature, fingerprint, stale: false, proven });
  }
  return fingerprint;
}

/** Read and validate a source needed by a synchronous query consumer. */
export function readQuerySourceForIndexSync(index: ProjectIndex, file: string): string | null {
  const fileKey = fileIdentityKey(file);
  if (dependencyRecording.enabled) recordSyntaxRead(index, fileKey);
  const cache = querySyntaxCacheFor(index);
  const signature = indexFileSignature(index, fileKey);
  assertQuerySourceCurrent(index, cache, fileKey, file, signature);
  let source: string;
  try {
    source = fs.readFileSync(file, "utf8");
  } catch (error) {
    if (isMissingPathError(error) && cache.sourceIdentities.has(fileKey)) {
      markQuerySourceStale(index, cache, fileKey, file);
    }
    return null;
  }
  recordQuerySource(index, cache, fileKey, file, signature, source);
  return source;
}

function syntaxProjectionUnavailableReason(
  index: ProjectIndex,
  cache: QuerySyntaxCache,
  fileKey: string,
  signature: string | undefined,
  fingerprint: string,
): string | undefined {
  const recorded = peekIndexedModule(index, fileKey);
  if (recorded?.syntaxTreeUnavailableReason && recorded.syntaxTreeUnavailableFingerprint === fingerprint) {
    return recorded.syntaxTreeUnavailableReason;
  }
  const entry = cache.entries.get(fileKey);
  if (!entry || entry.signature !== signature || entry.unavailableFingerprint !== fingerprint) return undefined;
  return entry.unavailableReason;
}

function rememberSyntaxProjectionLimit(
  cache: QuerySyntaxCache,
  fileKey: string,
  signature: string | undefined,
  fingerprint: string,
  reason: string,
): void {
  // The reason holds only for a source with `fingerprint`, which every read of this generation has.
  const proven = cache.sourceIdentities.get(fileKey)?.proven ?? false;
  const existing = cache.entries.get(fileKey);
  if (existing) {
    existing.signature = signature;
    existing.signatureBytes = retainedSignatureBytes(signature);
    existing.proven = proven;
    existing.unavailableReason = reason;
    existing.unavailableFingerprint = fingerprint;
    return;
  }
  cache.entries.set(fileKey, {
    signature,
    signatureBytes: retainedSignatureBytes(signature),
    proven,
    compactBytes: 0,
    liveBytes: 0,
    unavailableReason: reason,
    unavailableFingerprint: fingerprint,
  });
}

async function parseQuerySource(
  index: ProjectIndex,
  cache: QuerySyntaxCache,
  fileKey: string,
  file: string,
  signature: string | undefined,
): Promise<ParsedFileContext> {
  let source: string;
  try {
    source = await fsp.readFile(file, "utf8");
  } catch (error) {
    if (isMissingPathError(error) && cache.sourceIdentities.has(fileKey)) {
      markQuerySourceStale(index, cache, fileKey, file);
    }
    throw error;
  }
  const fingerprint = recordQuerySource(index, cache, fileKey, file, signature, source);
  const unavailable = syntaxProjectionUnavailableReason(index, cache, fileKey, signature, fingerprint);
  if (unavailable) {
    throw new SyntaxTreeUnavailableError(file, unavailable, syntaxProjectionLimitDetail(unavailable));
  }
  try {
    const parsed = await parseNavigationContext(file, index.languageExtensions, source);
    assertQuerySourceCurrent(index, cache, fileKey, file, signature);
    if (indexFileSignature(index, fileKey) !== signature) markQuerySourceStale(index, cache, fileKey, file);
    return parsed;
  } catch (error) {
    if (isSyntaxProjectionLimitError(error)) {
      rememberSyntaxProjectionLimit(cache, fileKey, signature, fingerprint, error.projectionLimit);
    }
    throw error;
  }
}

function stringBytes(value: string): number {
  return value.length * 2 + 24;
}

function byteIndexMapBytes(map: ByteToStringIndexMap): number {
  return (
    96 + map.byteToStringIndex.byteLength + map.lineStartBytes.length * 8 + (map.loneCrLineStarts?.length ?? 0) * 8
  );
}

function retainedSignatureBytes(signature: string | undefined): number {
  return signature === undefined ? 0 : stringBytes(signature);
}

function nativeColumnBufferBytes(columns: NativeSyntaxTree): number {
  const buffers = new Set<ArrayBufferLike>();
  buffers.add(columns.kindIds.buffer);
  buffers.add(columns.parentIds.buffer);
  buffers.add(columns.named.buffer);
  buffers.add(columns.isMissing.buffer);
  buffers.add(columns.startRow.buffer);
  buffers.add(columns.startColumn.buffer);
  buffers.add(columns.startIndex.buffer);
  buffers.add(columns.endRow.buffer);
  buffers.add(columns.endColumn.buffer);
  buffers.add(columns.endIndex.buffer);
  buffers.add(columns.childOffsets.buffer);
  buffers.add(columns.childIds.buffer);
  buffers.add(columns.childFieldNameIds.buffer);
  buffers.add(columns.namedChildOffsets.buffer);
  buffers.add(columns.namedChildIds.buffer);
  let bytes = 0;
  for (const buffer of buffers) bytes += buffer.byteLength;
  return bytes;
}

function nativeColumnHeapBytes(columns: NativeSyntaxTree): number {
  let bytes = 256;
  for (const kind of columns.kinds) bytes += stringBytes(kind);
  for (const fieldName of columns.fieldNames) bytes += stringBytes(fieldName);
  return bytes;
}

function compactContextFor(parsed: ParsedFileContext): CompactSyntaxContext | undefined {
  if (!(parsed.tree instanceof ProjectedSyntaxTree)) return undefined;
  const sourceBytes = stringBytes(parsed.source);
  const nativeBufferBytes = nativeColumnBufferBytes(parsed.tree.columns);
  const positionMapBytes = byteIndexMapBytes(parsed.tree.byteIndexMap);
  let compactHeapBytes = nativeColumnHeapBytes(parsed.tree.columns) + 128;
  if (parsed.embeddedBlocks) {
    for (const block of parsed.embeddedBlocks) compactHeapBytes += 160 + stringBytes(block.source);
  }
  return {
    source: parsed.source,
    sup: parsed.sup,
    columns: parsed.tree.columns,
    byteIndexMap: parsed.tree.byteIndexMap,
    embeddedBlocks: parsed.embeddedBlocks,
    bytes: sourceBytes + nativeBufferBytes + positionMapBytes + compactHeapBytes,
    nativeBufferBytes,
    sourceBytes,
    positionMapBytes,
    compactHeapBytes,
  };
}

function projectedViewBytes(parsed: ParsedFileContext): number {
  const tree = parsed.tree;
  if (!(tree instanceof ProjectedSyntaxTree)) return 256 + parsed.source.length * 2;
  return 256 + tree.columns.nodeCount * 40;
}

function scopeIndexBytes(scope: ScopeIndex): number {
  let occurrenceCount = 0;
  for (const binding of scope.all) occurrenceCount += binding.occurrences.length;
  return (
    256 +
    scope.allScopes.length * 256 +
    scope.all.length * 512 +
    occurrenceCount * 128 +
    scope.bindings.size * 64 +
    scope.cppQualifiedFunctionBindings.size * 64
  );
}

function touchEntry(cache: QuerySyntaxCache, fileKey: string, entry: CachedParsedContext): void {
  cache.entries.delete(fileKey);
  cache.entries.set(fileKey, entry);
  if (entry.liveBytes) {
    cache.liveEntries.delete(fileKey);
    cache.liveEntries.set(fileKey, entry);
  }
  if (entry.identifierSpellings) {
    cache.spellingEntries.delete(fileKey);
    cache.spellingEntries.set(fileKey, entry);
  }
}

/** Spelling tables are optional accelerators; release them before sacrificing a parsed tree or scope. */
function evictIdentifierSpellings(cache: QuerySyntaxCache, fileKey: string, entry: CachedParsedContext): void {
  cache.spellingEntries.delete(fileKey);
  const table = entry.identifierSpellings;
  if (!table) return;
  entry.identifierSpellings = undefined;
  entry.liveBytes -= table.bytes;
  cache.liveBytes -= table.bytes;
}

/** A scope belongs to the tree it was built from and goes with that tree's view. The caller recounts `liveBytes`. */
function releaseScope(index: ProjectIndex, fileKey: string, entry: CachedParsedContext): void {
  index.scopeCache.delete(fileKey);
  entry.scopeTree = undefined;
  entry.scopeBytes = undefined;
  entry.carriedScope = undefined;
}

function evictLiveView(
  index: ProjectIndex,
  cache: QuerySyntaxCache,
  fileKey: string,
  entry: CachedParsedContext,
): void {
  evictIdentifierSpellings(cache, fileKey, entry);
  cache.liveEntries.delete(fileKey);
  if (entry.liveBytes) {
    cache.liveBytes -= entry.liveBytes;
    entry.liveBytes = 0;
  }
  entry.identifierSpellingQueryTree = undefined;
  entry.parsed = undefined;
  releaseScope(index, fileKey, entry);
  if (!entry.compact) cache.entries.delete(fileKey);
}

function evictEntry(index: ProjectIndex, cache: QuerySyntaxCache, fileKey: string, entry: CachedParsedContext): void {
  evictLiveView(index, cache, fileKey, entry);
  if (entry.compact) {
    cache.compactBytes -= entry.compactBytes;
    cache.compactEntries -= 1;
  }
  cache.entries.delete(fileKey);
}

function trimQuerySyntaxCache(index: ProjectIndex, cache: QuerySyntaxCache): void {
  while (cache.liveBytes > cache.maxLiveBytes) {
    const oldestTable = cache.spellingEntries.entries().next().value;
    if (oldestTable) {
      evictIdentifierSpellings(cache, oldestTable[0], oldestTable[1]);
      continue;
    }
    const oldest = cache.liveEntries.entries().next().value;
    if (!oldest) break;
    cache.spellingAdmissionEnabled = false;
    evictLiveView(index, cache, oldest[0], oldest[1]);
  }
  while (cache.compactBytes > cache.maxCompactBytes || cache.compactEntries > cache.maxEntries) {
    let evicted = false;
    for (const [fileKey, entry] of cache.entries) {
      if (!entry.compact) continue;
      evictEntry(index, cache, fileKey, entry);
      evicted = true;
      break;
    }
    if (!evicted) break;
  }
  while (cache.entries.size > cache.maxEntries) {
    const oldest = cache.entries.entries().next().value;
    if (!oldest) break;
    evictEntry(index, cache, oldest[0], oldest[1]);
  }
}

function cacheEntryFor(
  index: ProjectIndex,
  cache: QuerySyntaxCache,
  fileKey: string,
  signature: string | undefined,
): CachedParsedContext | undefined {
  const entry = cache.entries.get(fileKey);
  if (!entry) return undefined;
  if (entry.signature !== signature) {
    evictEntry(index, cache, fileKey, entry);
    return undefined;
  }
  return entry;
}

function retainCompactContext(cache: QuerySyntaxCache, entry: CachedParsedContext, parsed: ParsedFileContext): void {
  const tree = parsed.tree;
  if (
    entry.compact &&
    tree instanceof ProjectedSyntaxTree &&
    entry.compact.columns === tree.columns &&
    entry.compact.byteIndexMap === tree.byteIndexMap &&
    entry.compact.source === parsed.source &&
    entry.compact.embeddedBlocks === parsed.embeddedBlocks
  ) {
    return;
  }
  if (entry.compact) {
    cache.compactBytes -= entry.compactBytes;
    cache.compactEntries -= 1;
    delete entry.compact;
    entry.compactBytes = 0;
  }
  const compact = compactContextFor(parsed);
  if (!compact) return;
  entry.compact = compact;
  entry.compactBytes = compact.bytes;
  cache.compactBytes += compact.bytes;
  cache.compactEntries += 1;
}

function retainParsedContext(
  index: ProjectIndex,
  cache: QuerySyntaxCache,
  fileKey: string,
  signature: string | undefined,
  parsed: ParsedFileContext,
  proven: boolean,
): void {
  if (indexFileSignature(index, fileKey) !== signature) return;
  let entry = cache.entries.get(fileKey);
  if (entry && entry.signature !== signature) {
    evictEntry(index, cache, fileKey, entry);
    entry = undefined;
  }
  if (!entry) {
    entry = { signature, signatureBytes: retainedSignatureBytes(signature), proven, compactBytes: 0, liveBytes: 0 };
    cache.entries.set(fileKey, entry);
  }
  retainCompactContext(cache, entry, parsed);
  // Every view of the entry now comes from `parsed`.
  entry.proven = proven;
  if (entry.parsed !== parsed) {
    if (entry.identifierSpellings?.tree !== parsed.tree) evictIdentifierSpellings(cache, fileKey, entry);
    if (entry.liveBytes) cache.liveBytes -= entry.liveBytes;
    entry.parsed = parsed;
    if (entry.identifierSpellingQueryTree !== parsed.tree) entry.identifierSpellingQueryTree = undefined;
    entry.liveBytes = projectedViewBytes(parsed) + (entry.identifierSpellings?.bytes ?? 0);
    cache.liveBytes += entry.liveBytes;
    releaseScope(index, fileKey, entry);
  }
  touchEntry(cache, fileKey, entry);
  trimQuerySyntaxCache(index, cache);
}

/** Register a context parsed from the source that `readQuerySourceForIndexSync` returned for `file`. */
export function retainParsedContextForIndexSync(index: ProjectIndex, file: string, parsed: ParsedFileContext): void {
  const fileKey = fileIdentityKey(file);
  const cache = querySyntaxCacheFor(index);
  const signature = indexFileSignature(index, fileKey);
  assertQuerySourceCurrent(index, cache, fileKey, file, signature);
  retainParsedContext(index, cache, fileKey, signature, parsed, cache.sourceIdentities.get(fileKey)?.proven ?? false);
}

function parsedContextFromCompact(compact: CompactSyntaxContext): ParsedFileContext {
  const parsed: ParsedFileContext = {
    source: compact.source,
    tree: new ProjectedSyntaxTree(compact.source, compact.columns, compact.byteIndexMap),
    sup: compact.sup,
  };
  if (compact.embeddedBlocks) parsed.embeddedBlocks = compact.embeddedBlocks;
  return parsed;
}

function restoreParsedContext(
  index: ProjectIndex,
  cache: QuerySyntaxCache,
  fileKey: string,
  entry: CachedParsedContext,
): ParsedFileContext {
  const compact = entry.compact;
  if (!compact) throw new Error("Cannot restore a query syntax view without compact columns");
  const parsed = parsedContextFromCompact(compact);
  evictIdentifierSpellings(cache, fileKey, entry);
  if (entry.liveBytes) cache.liveBytes -= entry.liveBytes;
  entry.parsed = parsed;
  entry.identifierSpellingQueryTree = undefined;
  entry.liveBytes = projectedViewBytes(parsed);
  cache.liveBytes += entry.liveBytes;
  releaseScope(index, fileKey, entry);
  touchEntry(cache, fileKey, entry);
  trimQuerySyntaxCache(index, cache);
  return parsed;
}

/** Synchronous owners can reuse a completed shared tree without creating another parser pass. */
export function cachedParsedContextForIndexSync(index: ProjectIndex, file: string): ParsedFileContext | undefined {
  const fileKey = fileIdentityKey(file);
  if (dependencyRecording.enabled) recordSyntaxRead(index, fileKey);
  const retained = index.parsed?.get(fileKey);
  if (retained) {
    const cache = querySyntaxCaches.get(index);
    if (cache) {
      const entry = cacheEntryFor(index, cache, fileKey, indexFileSignature(index, fileKey));
      if (entry) touchEntry(cache, fileKey, entry);
    }
    return retained;
  }
  const cache = querySyntaxCaches.get(index);
  if (!cache) return undefined;
  assertQuerySourceCurrent(index, cache, fileKey, file, indexFileSignature(index, fileKey));
  const entry = cacheEntryFor(index, cache, fileKey, indexFileSignature(index, fileKey));
  if (!entry) return undefined;
  if (entry.parsed) {
    touchEntry(cache, fileKey, entry);
    return entry.parsed;
  }
  if (entry.compact) return restoreParsedContext(index, cache, fileKey, entry);
  return undefined;
}

/**
 * The carried scope, rebound to this generation's imports, while its module identity holds. It belongs to the entry's
 * live tree: every change of that tree releases it (`releaseScope`).
 */
function carriedScopeForGeneration(
  index: ProjectIndex,
  fileKey: string,
  carried: CarriedScope,
): ScopeIndex | undefined {
  if (fileGenerationIdentity(index, fileKey, "module") !== carried.identity) return undefined;
  const view = scopeModuleView(index, fileKey);
  return view ? scopeWithImports(carried.scope, carried.imports, view.imports) : undefined;
}

/**
 * A carried scope serves this generation only while the file's module identity is unchanged. Its import bindings then
 * move to this generation's import objects, which lookups compare by identity.
 */
function adoptCarriedScope(
  index: ProjectIndex,
  cache: QuerySyntaxCache,
  fileKey: string,
  entry: CachedParsedContext,
  carried: CarriedScope,
): void {
  entry.carriedScope = undefined;
  const scope = carriedScopeForGeneration(index, fileKey, carried);
  if (scope) {
    index.scopeCache.set(fileKey, scope);
    return;
  }
  const scopeBytes = entry.scopeBytes ?? 0;
  entry.liveBytes -= scopeBytes;
  cache.liveBytes -= scopeBytes;
  entry.scopeTree = undefined;
  entry.scopeBytes = undefined;
}

/** Positional import replacements are sound because equal module identities hash equal import lists. */
function scopeWithImports(
  scope: ScopeIndex,
  previous: readonly ImportBinding[],
  next: readonly ImportBinding[],
): ScopeIndex | undefined {
  if (previous.length !== next.length) return undefined;
  if (previous.every((binding, position) => binding === next[position])) return scope;
  const replacements = new Map<ImportBinding, ImportBinding>();
  previous.forEach((binding, position) => replacements.set(binding, next[position]!));
  return scopeIndexWithImports(scope, replacements);
}

/** Return a cached scope and refresh its owning query-view entry in the LRU. */
export function cachedScopeIndexForIndex(index: ProjectIndex, file: string): ScopeIndex | undefined {
  const fileKey = fileIdentityKey(file);
  // A scope binds its module's imports: a read of it is a read of the module.
  if (dependencyRecording.enabled) recordModuleRead(index, fileKey);
  const cache = querySyntaxCaches.get(index);
  if (cache?.sourceIdentities.has(fileKey)) {
    assertQuerySourceCurrent(index, cache, fileKey, file, indexFileSignature(index, fileKey));
  }
  if (cache) {
    const entry = cacheEntryFor(index, cache, fileKey, indexFileSignature(index, fileKey));
    if (entry?.carriedScope) adoptCarriedScope(index, cache, fileKey, entry, entry.carriedScope);
    if (entry) touchEntry(cache, fileKey, entry);
  }
  return index.scopeCache.get(fileKey);
}

/** Keep scope references under the same live-view budget as the tree wrappers they reference. */
export function retainScopeIndexForIndex(
  index: ProjectIndex,
  file: string,
  parsed: ParsedFileContext,
  scope: ScopeIndex,
): void {
  const fileKey = fileIdentityKey(file);
  const cache = querySyntaxCacheFor(index);
  const signature = indexFileSignature(index, fileKey);
  assertQuerySourceCurrent(index, cache, fileKey, file, signature);
  let callerSourceProven = false;
  if (!cache.sourceIdentities.has(fileKey) && !index.parsed?.has(fileKey) && !detectSFCFramework(file)) {
    recordQuerySource(index, cache, fileKey, file, signature, parsed.source);
    callerSourceProven = cache.sourceIdentities.get(fileKey)?.proven ?? false;
  }
  let entry = cacheEntryFor(index, cache, fileKey, signature);
  if (!entry) {
    entry = {
      signature,
      signatureBytes: retainedSignatureBytes(signature),
      proven: false,
      compactBytes: 0,
      liveBytes: 0,
    };
    cache.entries.set(fileKey, entry);
  }

  let retainedParsed: ParsedFileContext;
  if (entry.parsed?.tree === parsed.tree) {
    retainedParsed = entry.parsed;
  } else {
    const indexedParsed = index.parsed?.get(fileKey);
    const retainedIndexedParsed = indexedParsed?.tree === parsed.tree ? indexedParsed : undefined;
    retainedParsed = retainedIndexedParsed ?? parsed;
    // A build-time tree is the parse that its module's facts came from. Another caller's parse is proven when its
    // source was, or when it is the source of the entry's proven compact view again.
    const sameProvenSource = entry.proven && entry.compact?.source === retainedParsed.source;
    entry.proven = !!retainedIndexedParsed || callerSourceProven || sameProvenSource;
    retainCompactContext(cache, entry, retainedParsed);
    entry.parsed = retainedIndexedParsed ? undefined : retainedParsed;
  }
  if (entry.identifierSpellings?.tree !== retainedParsed.tree) evictIdentifierSpellings(cache, fileKey, entry);
  const previousLiveBytes = entry.liveBytes;
  if (previousLiveBytes) cache.liveBytes -= previousLiveBytes;
  const scopeBytes = scopeIndexBytes(scope);
  if (entry.identifierSpellingQueryTree !== retainedParsed.tree) entry.identifierSpellingQueryTree = undefined;
  entry.liveBytes = projectedViewBytes(retainedParsed) + scopeBytes + (entry.identifierSpellings?.bytes ?? 0);
  cache.liveBytes += entry.liveBytes;
  index.scopeCache.set(fileKey, scope);
  entry.scopeTree = retainedParsed.tree;
  entry.scopeBytes = scopeBytes;
  entry.carriedScope = undefined;
  touchEntry(cache, fileKey, entry);
  trimQuerySyntaxCache(index, cache);
}

/**
 * Reuse a table, request a first-walk size estimate with `"estimate"`, or build one with `undefined`.
 * `false` keeps an unretained or unaffordable lookup targeted. The caller has already validated `parsed`.
 */
export function identifierSpellingsForIndex(
  index: ProjectIndex,
  file: string,
  parsed: ParsedFileContext,
  structuralLiterals: boolean,
): ReadonlyMap<string, readonly SyntaxNodeLike[]> | "estimate" | false | undefined {
  const cache = querySyntaxCaches.get(index);
  const entry = cache?.entries.get(fileIdentityKey(file));
  if (!cache || !entry || entry.parsed?.tree !== parsed.tree) return false;
  const cached = entry.identifierSpellings;
  const sameSpellingRules =
    cached?.support === parsed.sup &&
    cached.normalize === parsed.sup.normalizeIdentifier &&
    cached.spelling === parsed.sup.referenceSpelling;
  if (cached?.tree === parsed.tree && sameSpellingRules && (!structuralLiterals || cached.structuralLiterals)) {
    return cached.names;
  }
  if (!cache.spellingAdmissionEnabled) return false;
  if (entry.identifierSpellingQueryTree !== parsed.tree) {
    entry.identifierSpellingQueryTree = parsed.tree;
    return entry.identifierSpellingEstimateBytes === undefined ? "estimate" : false;
  }
  const estimate = entry.identifierSpellingEstimateBytes;
  if (estimate === undefined || cache.liveBytes - (cached?.bytes ?? 0) + estimate > cache.maxLiveBytes) return false;
  return undefined;
}

/** Keep a source-only size hint, and charge an admitted table to its validated tree's live-view budget. */
export function retainIdentifierSpellingsForIndex(
  index: ProjectIndex,
  file: string,
  parsed: ParsedFileContext,
  names: ReadonlyMap<string, readonly SyntaxNodeLike[]> | undefined,
  bytes: number,
  structuralLiterals: boolean,
): void {
  const fileKey = fileIdentityKey(file);
  const cache = querySyntaxCaches.get(index);
  const entry = cache?.entries.get(fileKey);
  // A zero or exhausted live budget can evict the tree before its caller builds this table.
  if (!cache || !entry || entry.parsed?.tree !== parsed.tree) return;
  entry.identifierSpellingEstimateBytes = Math.max(entry.identifierSpellingEstimateBytes ?? 0, bytes);
  if (!names) return;
  const addedBytes = bytes - (entry.identifierSpellings?.bytes ?? 0);
  entry.identifierSpellings = {
    tree: parsed.tree,
    support: parsed.sup,
    normalize: parsed.sup.normalizeIdentifier,
    spelling: parsed.sup.referenceSpelling,
    structuralLiterals,
    names,
    bytes,
  };
  entry.liveBytes += addedBytes;
  cache.liveBytes += addedBytes;
  cache.spellingEntries.delete(fileKey);
  cache.spellingEntries.set(fileKey, entry);
  trimQuerySyntaxCache(index, cache);
}

/** Reuse one query-time syntax parse per file, including files loaded from a disk-cached index. */
export function ensureParsedContextForIndex(index: ProjectIndex, file: string): Promise<ParsedFileContext> {
  const fileKey = fileIdentityKey(file);
  if (dependencyRecording.enabled) recordSyntaxRead(index, fileKey);
  const retained = index.parsed?.get(fileKey);
  if (retained) {
    const cache = querySyntaxCacheFor(index);
    retainParsedContext(index, cache, fileKey, indexFileSignature(index, fileKey), retained, true);
    return ensureParsedContext(file, retained, index.languageExtensions);
  }

  const cache = querySyntaxCacheFor(index);
  const signature = indexFileSignature(index, fileKey);
  assertQuerySourceCurrent(index, cache, fileKey, file, signature);
  const indexed = peekIndexedModule(index, fileKey);
  if (indexed?.syntaxTreeUnavailableReason && indexed.syntaxTreeUnavailableFingerprint) {
    assertIndexedOversizedSourceCurrent(index, file);
    return Promise.reject(
      new SyntaxTreeUnavailableError(file, indexed.syntaxTreeUnavailableReason, indexed.syntaxTreeUnavailableReason),
    );
  }
  const entry = cacheEntryFor(index, cache, fileKey, signature);
  if (entry?.parsed) {
    touchEntry(cache, fileKey, entry);
    return Promise.resolve(entry.parsed);
  }
  if (entry?.compact) return Promise.resolve(restoreParsedContext(index, cache, fileKey, entry));

  const pending = cache.inFlight.get(fileKey);
  if (pending && pending.signature === signature) return pending.promise;

  const promise = parseQuerySource(index, cache, fileKey, file, signature);
  const pendingEntry: PendingParsedContext = { signature, promise };
  cache.inFlight.set(fileKey, pendingEntry);
  void promise.then(
    (context) => {
      if (cache.inFlight.get(fileKey) !== pendingEntry) return;
      cache.inFlight.delete(fileKey);
      if (cache.sourceIdentities.get(fileKey)?.stale) return;
      retainParsedContext(
        index,
        cache,
        fileKey,
        signature,
        context,
        cache.sourceIdentities.get(fileKey)?.proven ?? false,
      );
    },
    () => {
      if (cache.inFlight.get(fileKey) === pendingEntry) cache.inFlight.delete(fileKey);
    },
  );
  return promise;
}

/** Graph builds may skip a missing tree; navigation still rejects, and failed parses remain retryable. */
export async function tryEnsureParsedContextForIndex(
  index: ProjectIndex,
  file: string,
): Promise<ParsedFileContext | null> {
  try {
    return await ensureParsedContextForIndex(index, file);
  } catch (error) {
    if (error instanceof SyntaxTreeUnavailableError) return null;
    throw error;
  }
}

/**
 * The query views of one index generation, taken from it so that the index itself can be released. Each entry keeps
 * its scope, if any, as `carriedScope`. `attachQuerySyntaxViews` consumes them.
 */
export type QuerySyntaxViews = {
  /** Oldest first: build-time trees that no query retained, then entries in least-recently-used order. */
  entries: Map<string, CachedParsedContext>;
  liveOrder: string[];
  spellingOrder: string[];
  sourceIdentities: Map<string, QuerySourceIdentity>;
  /** `fileGenerationIdentity(previous, file, "syntax")` for every file above. */
  syntaxIdentities: Map<string, string>;
};

/** Reusing views is an optimization: a failed handoff carries nothing and must not fail a build. */
function reportViewHandoffFailure(logLevel: LogLevel | undefined, error: unknown): void {
  logWithLevel(logLevel, "warn", "Warning: could not reuse the query syntax views of the previous index:", error);
}

/**
 * The scope that a later generation may adopt: the one `previous` served, with its module identity and imports, or
 * one carried into `previous` and never adopted, which keeps those of the generation that built it.
 */
function scopeToCarry(previous: ProjectIndex, fileKey: string, entry: CachedParsedContext): CarriedScope | undefined {
  const scope = previous.scopeCache.get(fileKey);
  if (!scope) return entry.carriedScope;
  const identity = fileGenerationIdentity(previous, fileKey, "module");
  const view = identity ? scopeModuleView(previous, fileKey) : undefined;
  return identity && view ? { scope, identity, imports: view.imports } : undefined;
}

/**
 * A copy of `entry` for a later generation: its compact view and unavailable-syntax reason and, when its scope goes
 * along, the live tree `live` that holds the scope's nodes (a build-time tree of `previous` when the entry referenced
 * one) with that tree's spelling table. Compact data rebuilds any other view without a native parse. Undefined when
 * nothing reusable is left.
 */
function viewToCarry(
  previous: ProjectIndex,
  fileKey: string,
  entry: CachedParsedContext | undefined,
  live: ParsedFileContext | undefined,
): CachedParsedContext | undefined {
  const view: CachedParsedContext = {
    signature: undefined,
    signatureBytes: 0,
    proven: true,
    compactBytes: 0,
    liveBytes: 0,
  };
  const compact = entry?.compact ?? (live ? compactContextFor(live) : undefined);
  if (compact) {
    view.compact = compact;
    view.compactBytes = compact.bytes;
  }
  if (entry?.unavailableReason !== undefined) view.unavailableReason = entry.unavailableReason;
  if (entry?.unavailableFingerprint !== undefined) view.unavailableFingerprint = entry.unavailableFingerprint;
  if (entry?.identifierSpellingEstimateBytes !== undefined) {
    view.identifierSpellingEstimateBytes = entry.identifierSpellingEstimateBytes;
  }
  const carriedScope = liveScopeToCarry(previous, fileKey, entry, live);
  if (live && carriedScope) {
    view.parsed = live;
    view.scopeTree = live.tree;
    view.scopeBytes = entry?.scopeBytes;
    view.carriedScope = carriedScope;
    view.liveBytes = projectedViewBytes(live) + (entry?.scopeBytes ?? 0);
    if (entry?.identifierSpellings?.tree === live.tree) {
      view.identifierSpellings = entry.identifierSpellings;
      view.liveBytes += entry.identifierSpellings.bytes;
    }
    if (entry?.identifierSpellingQueryTree === live.tree) view.identifierSpellingQueryTree = live.tree;
  }
  if (!hasReusableView(view)) return undefined;
  return view;
}

/** The scope of `entry` built from the live tree `live`, which goes along with that tree. */
function liveScopeToCarry(
  previous: ProjectIndex,
  fileKey: string,
  entry: CachedParsedContext | undefined,
  live: ParsedFileContext | undefined,
): CarriedScope | undefined {
  if (!entry || !live) return undefined;
  if (entry.scopeTree !== live.tree) return undefined;
  return scopeToCarry(previous, fileKey, entry);
}

function hasReusableView(view: CachedParsedContext): boolean {
  if (view.compact || view.parsed) return true;
  return view.unavailableReason !== undefined;
}

/** A source fingerprint that a later generation may check its reads against: proven and never found stale. */
function isCarriableFingerprint(identity: QuerySourceIdentity): boolean {
  return identity.proven && !identity.stale;
}

function queryViewsOf(previous: ProjectIndex): QuerySyntaxViews | undefined {
  const from = querySyntaxCaches.get(previous);
  if (!from && !previous.parsed?.size) return undefined;
  const syntaxIdentities = new Map<string, string>();
  const hasSyntaxIdentity = (fileKey: string): boolean => {
    if (syntaxIdentities.has(fileKey)) return true;
    const identity = fileGenerationIdentity(previous, fileKey, "syntax");
    if (identity === undefined) return false;
    syntaxIdentities.set(fileKey, identity);
    return true;
  };
  const entries = new Map<string, CachedParsedContext>();
  // A build-time tree is the parse that its module's facts came from, so it is proven.
  for (const [fileKey, parsed] of previous.parsed ?? []) {
    if (from?.entries.has(fileKey) || !hasSyntaxIdentity(fileKey)) continue;
    const view = viewToCarry(previous, fileKey, undefined, parsed);
    if (view) entries.set(fileKey, view);
  }
  const built = [...entries.keys()];
  for (const [fileKey, entry] of from?.entries ?? []) {
    if (!entry.proven || !hasSyntaxIdentity(fileKey)) continue;
    // A view without its own tree that still counts live bytes holds a scope of the build-time tree.
    const live = entry.parsed ?? (entry.liveBytes ? previous.parsed?.get(fileKey) : undefined);
    const view = viewToCarry(previous, fileKey, entry, live);
    if (view) entries.set(fileKey, view);
  }
  // Build-time trees join the query-cache budgets here, as their least recently used views.
  const limits = from ?? {
    maxCompactBytes: DEFAULT_COMPACT_SYNTAX_CACHE_BYTES,
    maxLiveBytes: DEFAULT_LIVE_SYNTAX_CACHE_BYTES,
    maxEntries: DEFAULT_SYNTAX_CACHE_MAX_ENTRIES,
  };
  let compactBytes = 0;
  let liveBytes = 0;
  for (const view of entries.values()) {
    compactBytes += view.compactBytes;
    liveBytes += view.liveBytes;
  }
  const overBudget = (): boolean =>
    compactBytes > limits.maxCompactBytes || liveBytes > limits.maxLiveBytes || entries.size > limits.maxEntries;
  for (const fileKey of built) {
    if (!overBudget()) break;
    const view = entries.get(fileKey);
    entries.delete(fileKey);
    compactBytes -= view?.compactBytes ?? 0;
    liveBytes -= view?.liveBytes ?? 0;
  }
  const sourceIdentities = new Map<string, QuerySourceIdentity>();
  for (const [fileKey, identity] of from?.sourceIdentities ?? []) {
    if (isCarriableFingerprint(identity) && hasSyntaxIdentity(fileKey)) sourceIdentities.set(fileKey, { ...identity });
  }
  const liveOrder = [...built, ...(from?.liveEntries.keys() ?? [])].filter((key) => !!entries.get(key)?.liveBytes);
  const spellingOrder = [...(from?.spellingEntries.keys() ?? [])].filter(
    (key) => !!entries.get(key)?.identifierSpellings,
  );
  return { entries, liveOrder, spellingOrder, sourceIdentities, syntaxIdentities };
}

/**
 * Take the query views of `previous` that a later generation of the same project may reuse: only views and source
 * fingerprints proven to be the indexed content, each with its file's syntax identity, and scopes with their module
 * identity and imports. `previous` keeps its own, so queries already running on it are unaffected, and the result holds
 * no reference to it, so the index itself can be released. A failure takes nothing.
 */
export function detachQuerySyntaxViews(previous: ProjectIndex, logLevel?: LogLevel): QuerySyntaxViews | undefined {
  try {
    return queryViewsOf(previous);
  } catch (error) {
    reportViewHandoffFailure(logLevel, error);
    return undefined;
  }
}

/** Move the contents out of `views`, which stays empty, so that no two indexes ever share an entry. */
function takeViews(views: QuerySyntaxViews): QuerySyntaxViews {
  const taken = { ...views };
  views.entries = new Map();
  views.liveOrder = [];
  views.spellingOrder = [];
  views.sourceIdentities = new Map();
  views.syntaxIdentities = new Map();
  return taken;
}

/**
 * Hand `views` to `next`, a later generation of the same project. A file takes its view and source fingerprint only
 * while its syntax identity is unchanged, and its scope only once `next` proves the same module identity. Carried
 * entries are restamped with the signatures of `next`, keep their least-recently-used order ahead of the entries of
 * `next`, and count against its budgets. Call this once `next` is built, before it serves a query. `views` is consumed;
 * a failure carries nothing, since `next` changes only after everything that can fail.
 */
export function attachQuerySyntaxViews(views: QuerySyntaxViews, next: ProjectIndex, logLevel?: LogLevel): void {
  const taken = takeViews(views);
  const to = querySyntaxCacheFor(next);
  try {
    const carries = (fileKey: string): boolean => {
      if (to.entries.has(fileKey) || to.sourceIdentities.has(fileKey) || to.inFlight.has(fileKey)) return false;
      // A tree that the build of `next` retained serves this file instead.
      if (next.parsed?.has(fileKey)) return false;
      const identity = taken.syntaxIdentities.get(fileKey);
      return identity !== undefined && identity === fileGenerationIdentity(next, fileKey, "syntax");
    };
    const carried = new Map<string, CachedParsedContext>();
    for (const [fileKey, entry] of taken.entries) {
      if (!carries(fileKey)) continue;
      entry.signature = indexFileSignature(next, fileKey);
      entry.signatureBytes = retainedSignatureBytes(entry.signature);
      carried.set(fileKey, entry);
    }
    const identities = new Map<string, QuerySourceIdentity>();
    for (const [fileKey, identity] of taken.sourceIdentities) {
      if (!carried.has(fileKey) && !carries(fileKey)) continue;
      identity.signature = indexFileSignature(next, fileKey);
      identities.set(fileKey, identity);
    }

    const entries = new Map(carried);
    const liveEntries = new Map<string, CachedParsedContext>();
    const spellingEntries = new Map<string, CachedParsedContext>();
    for (const fileKey of taken.liveOrder) {
      const entry = carried.get(fileKey);
      if (entry?.liveBytes) liveEntries.set(fileKey, entry);
    }
    for (const fileKey of taken.spellingOrder) {
      const entry = carried.get(fileKey);
      if (entry?.identifierSpellings) spellingEntries.set(fileKey, entry);
    }
    let compactBytes = 0;
    let compactEntries = 0;
    let liveBytes = 0;
    for (const [fileKey, entry] of carried) {
      if (entry.compact) {
        compactBytes += entry.compactBytes;
        compactEntries += 1;
      }
      liveBytes += entry.liveBytes;
      // Every live view and table stays reachable by eviction, even one its previous order missed.
      if (entry.liveBytes && !liveEntries.has(fileKey)) liveEntries.set(fileKey, entry);
      if (entry.identifierSpellings && !spellingEntries.has(fileKey)) spellingEntries.set(fileKey, entry);
    }
    for (const [fileKey, entry] of to.entries) entries.set(fileKey, entry);
    for (const [fileKey, entry] of to.liveEntries) liveEntries.set(fileKey, entry);
    for (const [fileKey, entry] of to.spellingEntries) spellingEntries.set(fileKey, entry);

    to.entries = entries;
    to.liveEntries = liveEntries;
    to.spellingEntries = spellingEntries;
    to.compactBytes += compactBytes;
    to.compactEntries += compactEntries;
    to.liveBytes += liveBytes;
    for (const [fileKey, identity] of identities) to.sourceIdentities.set(fileKey, identity);
    trimQuerySyntaxCache(next, to);
  } catch (error) {
    reportViewHandoffFailure(logLevel, error);
  }
}

/** Hand the query views of `previous` to `next` (`detachQuerySyntaxViews`, then `attachQuerySyntaxViews`). */
export function carryQuerySyntaxCache(previous: ProjectIndex, next: ProjectIndex, logLevel?: LogLevel): void {
  if (previous === next) return;
  const views = detachQuerySyntaxViews(previous, logLevel);
  if (views) attachQuerySyntaxViews(views, next, logLevel);
}

/** Internal cache controls used by deterministic retention regressions. */
export function __setQuerySyntaxCacheLimitsForTests(
  index: ProjectIndex,
  limits: { compactBytes?: number; liveBytes?: number; entries?: number },
): void {
  const cache = querySyntaxCacheFor(index);
  if (limits.compactBytes !== undefined) cache.maxCompactBytes = Math.max(0, limits.compactBytes);
  if (limits.liveBytes !== undefined) {
    const liveBytes = Math.max(0, limits.liveBytes);
    if (liveBytes > cache.maxLiveBytes) cache.spellingAdmissionEnabled = true;
    cache.maxLiveBytes = liveBytes;
  }
  if (limits.entries !== undefined) cache.maxEntries = Math.max(0, limits.entries);
  trimQuerySyntaxCache(index, cache);
}

/** Byte components overlap compact/live budgets; entry, source-identity, and in-flight metadata are separate. */
export function __querySyntaxCacheStatsForTests(index: ProjectIndex): {
  compactBytes: number;
  liveBytes: number;
  compactEntries: number;
  liveEntries: number;
  entries: number;
  inFlight: number;
  sourceIdentityEntries: number;
  nativeBufferBytes: number;
  sourceBytes: number;
  positionMapBytes: number;
  compactHeapBytes: number;
  liveViewOverheadBytes: number;
  projectedNodeBytes: number;
  scopeBytes: number;
  /** Scopes carried from the previous generation and not yet adopted. */
  carriedScopeEntries: number;
  identifierSpellingBytes: number;
  signatureBytes: number;
  entryMetadataBytes: number;
  inFlightMetadataBytes: number;
  sourceIdentityMetadataBytes: number;
} {
  const cache = querySyntaxCacheFor(index);
  let liveEntries = 0;
  let nativeBufferBytes = 0;
  let sourceBytes = 0;
  let compactHeapBytes = 0;
  let positionMapBytes = 0;
  let projectedNodeBytes = 0;
  let scopeBytes = 0;
  let carriedScopeEntries = 0;
  let identifierSpellingBytes = 0;
  let signatureBytes = 0;
  let entryMetadataBytes = 0;
  let inFlightMetadataBytes = 0;
  let sourceIdentityMetadataBytes = 0;
  for (const [fileKey, entry] of cache.entries) {
    if (entry.liveBytes) {
      liveEntries += 1;
      entryMetadataBytes += 64;
    }
    signatureBytes += entry.signatureBytes;
    entryMetadataBytes += stringBytes(fileKey) + entry.signatureBytes + 136;
    if (entry.compact) {
      nativeBufferBytes += entry.compact.nativeBufferBytes;
      sourceBytes += entry.compact.sourceBytes;
      positionMapBytes += entry.compact.positionMapBytes;
      compactHeapBytes += entry.compact.compactHeapBytes;
    } else if (entry.parsed) {
      sourceBytes += stringBytes(entry.parsed.source);
    }
    if (entry.parsed?.tree instanceof ProjectedSyntaxTree) {
      projectedNodeBytes += entry.parsed.tree.columns.nodeCount * 40;
    }
    const scope = index.scopeCache.get(fileKey) ?? entry.carriedScope?.scope;
    if (scope) scopeBytes += scopeIndexBytes(scope);
    if (entry.carriedScope) carriedScopeEntries += 1;
    identifierSpellingBytes += entry.identifierSpellings?.bytes ?? 0;
  }
  for (const [fileKey, pending] of cache.inFlight) {
    inFlightMetadataBytes += stringBytes(fileKey) + retainedSignatureBytes(pending.signature) + 96;
  }
  for (const [fileKey, identity] of cache.sourceIdentities) {
    sourceIdentityMetadataBytes += stringBytes(fileKey) + stringBytes(identity.fingerprint);
    sourceIdentityMetadataBytes +=
      retainedSignatureBytes(identity.signature) + retainedSignatureBytes(identity.verifiedStat) + 96;
  }
  return {
    compactBytes: cache.compactBytes,
    liveBytes: cache.liveBytes,
    compactEntries: cache.compactEntries,
    liveEntries,
    entries: cache.entries.size,
    inFlight: cache.inFlight.size,
    sourceIdentityEntries: cache.sourceIdentities.size,
    nativeBufferBytes,
    sourceBytes,
    positionMapBytes,
    compactHeapBytes,
    liveViewOverheadBytes: cache.liveBytes - scopeBytes,
    projectedNodeBytes,
    scopeBytes,
    carriedScopeEntries,
    identifierSpellingBytes,
    signatureBytes,
    entryMetadataBytes,
    inFlightMetadataBytes,
    sourceIdentityMetadataBytes,
  };
}

export function createLoadingParsedFileProvider(
  index: ProjectIndex,
  current: { file: FileId; parsed: ParsedFileContext },
): LoadingParsedFileProvider {
  const loaded = new Map<string, ParsedFileContext | null>([[fileIdentityKey(current.file), current.parsed]]);
  const misses = new Map<string, FileId>();
  return {
    get(file) {
      const key = fileIdentityKey(file);
      const hit = loaded.get(key);
      if (hit !== undefined) return hit;
      misses.set(key, file);
      return null;
    },
    takeMisses() {
      const files = [...misses.values()];
      misses.clear();
      return files;
    },
    async load(files) {
      for (const file of files) {
        const key = fileIdentityKey(file);
        if (loaded.has(key)) continue;
        try {
          loaded.set(key, await ensureParsedContextForIndex(index, file));
        } catch (error) {
          rethrowStaleQuerySource(error);
          // A file without a usable syntax tree remains unproven on subsequent passes.
          loaded.set(key, null);
        }
      }
    },
  };
}

/** Load-and-retry passes for a lookup that reads files it has not parsed yet. */
const MAX_NAME_RESOLUTION_LOADS = 4;

/** Runs a synchronous lookup step, parsing any file it missed and rerunning it. */
export async function withParsedFiles<T>(files: LoadingParsedFileProvider, step: () => T): Promise<T> {
  let result = step();
  for (let attempt = 0; attempt < MAX_NAME_RESOLUTION_LOADS; attempt += 1) {
    const missing = files.takeMisses();
    if (!missing.length) break;
    await files.load(missing);
    result = step();
  }
  return result;
}
