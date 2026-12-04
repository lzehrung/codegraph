import type { LanguageConfig } from "./language-config.js";
import { supportById } from "../languages.js";
import { buildByteMap, stringIndexForByte, type ByteToStringIndexMap } from "../native/byte-index.js";
import { getNativeSingleQueryExecution, type NativeMatch, type NativePoint } from "../native/tree-sitter-native.js";
import type { ChunkMatch } from "./types.js";

/** The chunk query's matches, or why the query could not run. */
export type ChunkMatchResult = { matches: ChunkMatch[] } | { matches: null; failure: string };

export function getChunkMatches(
  language: LanguageConfig,
  source: string,
  _filePath?: string | undefined,
): ChunkMatchResult {
  const support = supportById(language.supportId);
  if (!support) return { matches: null, failure: `no Tree-sitter grammar is registered for "${language.supportId}"` };

  // Only names are read as text. A block capture can span a whole statement once per declarator in it, so copying
  // every capture's text would grow with the square of the declarator count.
  const nativeExecution = getNativeSingleQueryExecution(source, support, language.queryText, [language.captures.name]);
  if (!nativeExecution.matches) {
    const failure = nativeExecution.error ?? `the native query runner reported ${nativeExecution.fallbackReason}`;
    return { matches: null, failure };
  }

  // Native Tree-sitter indexes are UTF-8 bytes; JS String.slice uses UTF-16 units.
  const byteMap = buildByteMap(source);
  return { matches: nativeExecution.matches.map((match) => toChunkMatchFromNative(match, byteMap)) };
}

function toChunkMatchFromNative(match: NativeMatch, byteMap: ByteToStringIndexMap): ChunkMatch {
  return {
    captures: match.captures.map((capture) => ({
      name: capture.name,
      text: capture.text,
      startByte: stringIndexForByte(byteMap, capture.start.index),
      endByte: stringIndexForByte(byteMap, capture.end.index),
      startLine: capture.start.row + 1,
      endLine: lastLineOfRange(capture.start, capture.end),
      nodeType: capture.nodeType,
    })),
  };
}

/**
 * The 1-based line holding a node's last character. A node that ends at column 0 (a C `#define` or a
 * Rust `///` doc comment includes its newline) ends on the previous line; an empty node ends where it starts.
 */
function lastLineOfRange(start: NativePoint, end: NativePoint): number {
  const endsAfterLineBreak = end.column === 0 && end.row > start.row;
  return endsAfterLineBreak ? end.row : end.row + 1;
}
