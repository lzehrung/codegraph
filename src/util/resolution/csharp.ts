import fsp from "node:fs/promises";
import {
  languageExtensionPatterns,
  normalizeLanguageExtensions,
  supportForFileWithoutHeaderSample,
  type LanguageExtensionMap,
} from "../../languages.js";
import { confineResolvedPath, fileIdentityKey, stripBom } from "../paths.js";
import { normalizeCsharpIdentifier, normalizeCsharpQualifiedName } from "../identifiers.js";
import { getImportableLanguageGlobs } from "../resolution-candidates.js";
import { selectUniqueCsharpNamespaceTypeFile } from "../../indexer/member-lookup-policies/csharp-owner.js";
import { CSHARP_PACKAGE_MANIFEST_NAMES, resolveNearestManifestRoot } from "./files.js";
import {
  buildDeclaredContainerIndex,
  ProjectScanCache,
  type DeclaredContainer,
  type LanguageProjectSymbolIndex,
} from "./project-symbols.js";
import { recordParserBackendDegradation } from "../../native/native-backend-report.js";
import { DEFAULT_NATIVE_SOURCE_MAX_BYTES } from "../../native/source-limits.js";
import type { BuildReport } from "../../indexer/types.js";
import type { ParsedFileContext } from "../../indexer/parse-context.js";
import { CSHARP_FILE_LOCAL_PREFIX, collectCsharpNamespaceFacts, type CsharpNamespaceFacts } from "../csharp-tree.js";
import type { SpecifierTargetMetadata } from "./specifier-target-types.js";
import { parseSyntaxTree } from "../syntax-tree.js";

type CsharpProjectNamespaceIndexResult = {
  index: LanguageProjectSymbolIndex;
  complete: boolean;
};

/**
 * A namespace-qualified type name found in more than one declaring file.
 * `found` is the one declaration, or the partial-type representative when every
 * part shares one owner; `parts` is then the number of declaring files, so a caller that needs every
 * part can tell it holds only one. `ambiguous` and `partial` never name a file: ambiguity
 * is proven, and `partial` means a candidate could not be read so uniqueness is
 * not proven. Callers must not fall through to the first path match.
 */
export type CsharpNamespaceTypeResolution =
  | { status: "found"; file: string; parts?: number }
  | { status: "not_found" }
  | { status: "ambiguous" }
  | { status: "partial" };

/** The namespace facts known per file during one build, from a reused module or from the file's own tree. */
const csharpNamespaceFileCache = new Map<string, CsharpNamespaceFacts | null>();
const csharpProjectNamespaceIndexCache = new ProjectScanCache<Promise<CsharpProjectNamespaceIndexResult>>();
const NO_CSHARP_NAMESPACE_FACTS: CsharpNamespaceFacts = { regions: [], types: [] };
let namespaceFactsReader: ((file: string) => Promise<CsharpNamespaceFacts | null>) | undefined;

/** Routes unprimed project-scan files through the active build's worker pool. */
export function setCsharpNamespaceFactsReader(reader: typeof namespaceFactsReader): void {
  namespaceFactsReader = reader;
}
function csharpNamespaceCacheKey(anchor: string, languageExtensions?: LanguageExtensionMap): string {
  const mappings = Object.entries(normalizeLanguageExtensions(languageExtensions) ?? {});
  return anchor + "\0" + JSON.stringify(mappings);
}
/** The built-in C# suffixes plus every extension the active mapping assigns to C#. */
function csharpCandidateGlobs(languageExtensions: LanguageExtensionMap | undefined): string[] {
  const csharpMappings = Object.fromEntries(
    Object.entries(normalizeLanguageExtensions(languageExtensions) ?? {}).filter(
      ([, languageId]) => languageId === "csharp",
    ),
  );
  return [...getImportableLanguageGlobs("csharp"), ...languageExtensionPatterns(csharpMappings)];
}

/**
 * Gives the project scan the namespace facts a build already holds for `file`, so the scan parses nothing for
 * it. A module's facts come from its own syntax tree and depend on no other file, so they stay valid while the
 * file's content does. Call this after the build's caches are cleared and before its first resolution.
 */
export function primeCsharpNamespaceFacts(
  file: string,
  facts: CsharpNamespaceFacts | null,
  languageExtensions?: LanguageExtensionMap,
): void {
  csharpNamespaceFileCache.set(csharpNamespaceCacheKey(fileIdentityKey(file), languageExtensions), facts);
}

/** The namespaces `facts` declare, each with the types declared directly in it. */
function declaredContainersOf(facts: CsharpNamespaceFacts): DeclaredContainer[] {
  const symbolsByNamespace = new Map<string, Set<string>>();
  for (const region of facts.regions) {
    if (region.name && !symbolsByNamespace.has(region.name)) symbolsByNamespace.set(region.name, new Set<string>());
  }
  for (const type of facts.types) {
    const declared = type.startsWith(CSHARP_FILE_LOCAL_PREFIX) ? type.slice(CSHARP_FILE_LOCAL_PREFIX.length) : type;
    const separator = declared.lastIndexOf(".");
    if (separator > 0) symbolsByNamespace.get(declared.slice(0, separator))?.add(declared.slice(separator + 1));
    if (separator < 0 && !type.startsWith(CSHARP_FILE_LOCAL_PREFIX)) {
      let globals = symbolsByNamespace.get("");
      if (!globals) symbolsByNamespace.set("", (globals = new Set<string>()));
      globals.add(declared);
    }
  }
  return Array.from(symbolsByNamespace, ([name, symbols]) => ({ name, symbols }));
}

/**
 * The namespace facts of one file: the facts a build primed, else those of its retained tree, else those of a
 * fresh parse. `null` when its tree is unavailable, which leaves the file's declarations unknown.
 */
async function readCsharpNamespaceFacts(
  filePath: string,
  languageExtensions: LanguageExtensionMap | undefined,
  report: BuildReport | undefined,
  parsedFiles?: ReadonlyMap<string, ParsedFileContext>,
): Promise<CsharpNamespaceFacts | null> {
  const fileKey = fileIdentityKey(filePath);
  const cacheKey = csharpNamespaceCacheKey(fileKey, languageExtensions);
  const cached = csharpNamespaceFileCache.get(cacheKey);
  if (cached !== undefined) return cached;

  const support = supportForFileWithoutHeaderSample(filePath, languageExtensions);
  // An active mapping can give a C# suffix to another language; such a file declares no namespace.
  if (support?.id !== "csharp") return NO_CSHARP_NAMESPACE_FACTS;
  if (namespaceFactsReader) {
    const facts = await namespaceFactsReader(filePath);
    csharpNamespaceFileCache.set(cacheKey, facts);
    return facts;
  }
  const retained = parsedFiles?.get(fileKey);
  let tree = retained?.sup?.id === "csharp" ? retained.tree : undefined;
  if (!tree) {
    const source = await fsp.readFile(filePath, "utf8");
    const sourceBytes = Buffer.byteLength(source, "utf8");
    if (sourceBytes > DEFAULT_NATIVE_SOURCE_MAX_BYTES) {
      recordParserBackendDegradation(report, {
        file: slashPath(filePath),
        languageId: support.id,
        nativeFallbackReason: "sourceTooLarge",
        nativeError: `source exceeds native byte limit (${sourceBytes} > ${DEFAULT_NATIVE_SOURCE_MAX_BYTES})`,
      });
      csharpNamespaceFileCache.set(cacheKey, null);
      return null;
    }
    const parsed = parseSyntaxTree(stripBom(source), support);
    if (!parsed.tree) {
      recordParserBackendDegradation(report, {
        file: slashPath(filePath),
        languageId: support.id,
        ...(parsed.fallbackReason ? { nativeFallbackReason: parsed.fallbackReason } : {}),
        ...(parsed.error ? { nativeError: parsed.error } : {}),
      });
      return null;
    }
    tree = parsed.tree;
  }
  const facts = collectCsharpNamespaceFacts(tree);
  csharpNamespaceFileCache.set(cacheKey, facts);
  return facts;
}

async function getCsharpProjectNamespaceIndex(
  indexRoot: string,
  languageExtensions: LanguageExtensionMap | undefined = undefined,
  report: BuildReport | undefined = undefined,
  parsedFiles?: ReadonlyMap<string, ParsedFileContext>,
): Promise<CsharpProjectNamespaceIndexResult> {
  const cacheKey = csharpNamespaceCacheKey(indexRoot, languageExtensions);
  let pending = csharpProjectNamespaceIndexCache.get(cacheKey);
  if (!pending) {
    let complete = true;
    pending = buildDeclaredContainerIndex(indexRoot, csharpCandidateGlobs(languageExtensions), async (filePath) => {
      let facts: CsharpNamespaceFacts | null;
      try {
        facts = await readCsharpNamespaceFacts(filePath, languageExtensions, report, parsedFiles);
      } catch {
        complete = false;
        return [];
      }
      if (!facts) {
        complete = false;
        return [];
      }
      return declaredContainersOf(facts);
    })
      .then((index) => ({ index, complete }))
      .catch((error: unknown) => {
        csharpProjectNamespaceIndexCache.delete(cacheKey);
        throw error;
      });
    csharpProjectNamespaceIndexCache.set(cacheKey, pending);
  }
  return await pending;
}

/**
 * Every file under the nearest C# project manifest (or `projectRoot` when none
 * exists) that declares `spec` as a namespace, via either a block-scoped or a
 * file-scoped namespace declaration. Sorted by the shared project symbol index.
 */
export async function resolveCsharpNamespaceImportPaths(
  projectRoot: string,
  spec: string,
  fromFile: string,
  languageExtensions?: LanguageExtensionMap,
  report?: BuildReport,
  parsedFiles?: ReadonlyMap<string, ParsedFileContext>,
): Promise<string[]> {
  const indexRoot = await resolveNearestManifestRoot(projectRoot, fromFile, CSHARP_PACKAGE_MANIFEST_NAMES);
  const projectIndex = await getCsharpProjectNamespaceIndex(indexRoot, languageExtensions, report, parsedFiles);
  const normalized = normalizeCsharpQualifiedName(spec);
  const lookup = normalized.startsWith("global::") ? normalized.slice("global::".length) : normalized;
  if (!lookup) return [];
  const packageCandidates = projectIndex.index.filesByPackage.get(lookup) ?? [];
  const confined: string[] = [];
  for (const candidate of packageCandidates) {
    const hit = await confineResolvedPath(projectRoot, candidate);
    if (hit && isActiveCsharpFile(hit, languageExtensions)) confined.push(hit);
  }
  return confined;
}

function slashPath(filePath: string): string {
  return filePath.replace(/\\/g, "/");
}

/**
 * Candidate discovery uses C# filename globs. An active extension mapping can assign one of those
 * suffixes to another language, and such a file is never a C# namespace or type target.
 */
function isActiveCsharpFile(file: string, languageExtensions: LanguageExtensionMap | undefined): boolean {
  return !languageExtensions || supportForFileWithoutHeaderSample(file, languageExtensions)?.id === "csharp";
}

/** A using target cannot name a file parsed by another grammar. */
export function csharpSpecifierAcceptsFile(file: string, metadata: SpecifierTargetMetadata): boolean {
  return supportForFileWithoutHeaderSample(file, metadata.languageExtensions)?.id === "csharp";
}

async function confineCsharpTypeFiles(
  projectRoot: string,
  files: readonly string[],
  languageExtensions: LanguageExtensionMap | undefined,
): Promise<string[]> {
  const confined: string[] = [];
  const seen = new Set<string>();
  for (const candidate of files) {
    const hit = await confineResolvedPath(projectRoot, candidate);
    if (!hit || !isActiveCsharpFile(hit, languageExtensions)) continue;
    const normalized = slashPath(hit);
    const key = fileIdentityKey(normalized);
    if (seen.has(key)) continue;
    seen.add(key);
    confined.push(normalized);
  }
  return confined;
}

/**
 * The file that declares `typeName` directly in `namespaceName`.
 * One file binds immediately. Several files bind only when partial-type ownership
 * collapses them to one representative; otherwise the result is `ambiguous` or
 * `partial` and never the first path.
 */
export async function resolveCsharpNamespaceTypePath(
  projectRoot: string,
  namespaceName: string,
  typeName: string,
  fromFile: string,
  languageExtensions?: LanguageExtensionMap,
  report?: BuildReport,
  parsedFiles?: ReadonlyMap<string, ParsedFileContext>,
): Promise<CsharpNamespaceTypeResolution> {
  const normalizedNamespace = normalizeCsharpQualifiedName(namespaceName);
  const namespaceLookup = normalizedNamespace.startsWith("global::")
    ? normalizedNamespace.slice("global::".length)
    : normalizedNamespace;
  const normalizedType = normalizeCsharpIdentifier(typeName);
  if (!normalizedType) return { status: "not_found" };

  const indexRoot = await resolveNearestManifestRoot(projectRoot, fromFile, CSHARP_PACKAGE_MANIFEST_NAMES);
  const projectIndexResult = await getCsharpProjectNamespaceIndex(indexRoot, languageExtensions, report, parsedFiles);
  if (!projectIndexResult.complete) return { status: "partial" };
  const files = projectIndexResult.index.filesByPackageSymbol.get(namespaceLookup)?.get(normalizedType) ?? [];
  const confined = await confineCsharpTypeFiles(projectRoot, files, languageExtensions);
  if (confined.length === 0) return { status: "not_found" };
  if (confined.length === 1) return { status: "found", file: confined[0]! };
  const selected = selectUniqueCsharpNamespaceTypeFile(
    confined,
    namespaceLookup,
    normalizedType,
    languageExtensions,
    parsedFiles,
  );
  return selected.status === "found" ? { ...selected, parts: confined.length } : selected;
}

/** The namespace and type of a C# import target; a single segment belongs to the global namespace. */
function splitCsharpTypeName(spec: string): { namespaceName: string; typeName: string } | null {
  const normalized = normalizeCsharpQualifiedName(spec);
  if (normalized.includes("<") || normalized.includes(">")) return null;
  const body = normalized.startsWith("global::") ? normalized.slice("global::".length) : normalized;
  const parts = body.split(".").filter(Boolean);
  if (!parts.length) return null;
  return { namespaceName: parts.slice(0, -1).join("."), typeName: parts[parts.length - 1]! };
}

/** Resolves a C# namespace-qualified type from its source name. */
export async function resolveCsharpDottedTypeImportPath(
  projectRoot: string,
  spec: string,
  fromFile: string,
  languageExtensions?: LanguageExtensionMap,
  report?: BuildReport,
  parsedFiles?: ReadonlyMap<string, ParsedFileContext>,
): Promise<CsharpNamespaceTypeResolution> {
  const split = splitCsharpTypeName(spec);
  if (!split) return { status: "not_found" };
  return await resolveCsharpNamespaceTypePath(
    projectRoot,
    split.namespaceName,
    split.typeName,
    fromFile,
    languageExtensions,
    report,
    parsedFiles,
  );
}

/**
 * Whether a project file declares the namespace a dotted C# type name qualifies (`N` for `N.Solo`). The type lookup
 * over a declared namespace is authoritative: `N.Solo` never names the generic `Solo<T>`, so a path-like guess
 * (`N/Solo.cs`) must not answer when that lookup finds no type.
 */
export async function csharpTypeNameQualifierDeclared(
  projectRoot: string,
  spec: string,
  fromFile: string,
  languageExtensions?: LanguageExtensionMap,
  report?: BuildReport,
  parsedFiles?: ReadonlyMap<string, ParsedFileContext>,
): Promise<boolean> {
  const split = splitCsharpTypeName(spec);
  if (!split) return false;
  const declaring = await resolveCsharpNamespaceImportPaths(
    projectRoot,
    split.namespaceName,
    fromFile,
    languageExtensions,
    report,
    parsedFiles,
  );
  return declaring.length > 0;
}

export function clearCsharpResolutionCaches(): void {
  csharpNamespaceFileCache.clear();
  csharpProjectNamespaceIndexCache.clear();
  namespaceFactsReader = undefined;
}
