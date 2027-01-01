import {
  normalizeLanguageExtensions,
  supportForFileWithoutHeaderSample,
  type LanguageExtensionMap,
} from "../../languages.js";
import { fileIdentityKey } from "../paths.js";
import { ProjectScanCache, type LanguageProjectSymbolIndex } from "./project-symbols.js";
import { type CsharpNamespaceFacts } from "../csharp-tree.js";
import type { SpecifierTargetMetadata } from "./specifier-target-types.js";

type CsharpProjectNamespaceIndexResult = {
  index: LanguageProjectSymbolIndex;
  complete: boolean;
};

/** The namespace facts known per file during one build, from a reused module or from the file's own tree. */
const csharpNamespaceFileCache = new Map<string, CsharpNamespaceFacts | null>();
const csharpProjectNamespaceIndexCache = new ProjectScanCache<Promise<CsharpProjectNamespaceIndexResult>>();
let namespaceFactsReader: ((file: string) => Promise<CsharpNamespaceFacts | null>) | undefined;

/** Routes unprimed project-scan files through the active build's worker pool. */
export function setCsharpNamespaceFactsReader(reader: typeof namespaceFactsReader): void {
  namespaceFactsReader = reader;
}
function csharpNamespaceCacheKey(anchor: string, languageExtensions?: LanguageExtensionMap): string {
  const mappings = Object.entries(normalizeLanguageExtensions(languageExtensions) ?? {});
  return anchor + "\0" + JSON.stringify(mappings);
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

/** A using target cannot name a file parsed by another grammar. */
export function csharpSpecifierAcceptsFile(file: string, metadata: SpecifierTargetMetadata): boolean {
  return supportForFileWithoutHeaderSample(file, metadata.languageExtensions)?.id === "csharp";
}

export function clearCsharpResolutionCaches(): void {
  csharpNamespaceFileCache.clear();
  csharpProjectNamespaceIndexCache.clear();
  namespaceFactsReader = undefined;
}
