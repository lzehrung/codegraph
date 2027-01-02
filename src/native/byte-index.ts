import { lruMapGet } from "../util/lru-map.js";
import { collectLineStartOffsets, positionAtOffset } from "../util/lines.js";

/**
 * Tree-sitter native captures expose UTF-8 byte offsets (Rust `start_byte()`/`end_byte()` and a
 * byte-relative `Point.column`), while codegraph's `Range` type and JS `String.slice` operate on
 * UTF-16 code units. This module builds the byte -> string-index conversion table once per source
 * file so every capture in that file converts in O(1) instead of re-scanning the source per offset.
 */

export type ByteToStringIndexMap = {
  readonly isAscii: boolean;
  readonly sourceLength: number;
  readonly byteToStringIndex: Uint32Array;
  readonly lineStartBytes: readonly number[];
  /**
   * UTF-16 line starts that also end lines at a lone `\r`, present only when the source has one.
   * Tree-sitter counts rows at `\n` only, so those files take positions from the string index.
   */
  readonly loneCrLineStarts?: readonly number[];
};

const EMPTY_BYTE_TO_STRING_INDEX = new Uint32Array(0);
const EMPTY_LINE_START_BYTES: readonly number[] = [];

export function buildByteToStringIndexMap(source: string): ByteToStringIndexMap {
  const map = buildByteMap(source);
  if (!/\r(?!\n)/.test(source)) return map;
  return { ...map, loneCrLineStarts: collectLineStartOffsets(source) };
}

export function buildByteMap(source: string): ByteToStringIndexMap {
  const byteLength = Buffer.byteLength(source, "utf8");
  if (byteLength === source.length) {
    // Pure ASCII: byte offsets and UTF-16 indexes coincide, so skip building the table.
    return {
      isAscii: true,
      sourceLength: source.length,
      byteToStringIndex: EMPTY_BYTE_TO_STRING_INDEX,
      lineStartBytes: EMPTY_LINE_START_BYTES,
    };
  }

  const byteToStringIndex = new Uint32Array(byteLength + 1);
  const lineStartBytes: number[] = [0];
  let byteOffset = 0;
  let stringIndex = 0;

  while (stringIndex < source.length) {
    const codePoint = source.codePointAt(stringIndex);
    if (codePoint === undefined) break;

    const charStringLength = codePoint > 0xffff ? 2 : 1;
    const charByteLength = utf8ByteLengthForCodePoint(codePoint);

    for (let offset = 1; offset < charByteLength; offset += 1) {
      byteToStringIndex[byteOffset + offset] = stringIndex;
    }

    byteOffset += charByteLength;
    stringIndex += charStringLength;
    byteToStringIndex[byteOffset] = stringIndex;

    if (codePoint === 10) {
      lineStartBytes.push(byteOffset);
    }
  }

  byteToStringIndex[byteOffset] = source.length;
  return { isAscii: false, sourceLength: source.length, byteToStringIndex, lineStartBytes };
}

export function stringIndexForByte(map: ByteToStringIndexMap, byteIndex: number): number {
  if (map.isAscii) return Math.max(0, Math.min(byteIndex, map.sourceLength));
  const bounded = Math.max(0, Math.min(byteIndex, map.byteToStringIndex.length - 1));
  return map.byteToStringIndex[bounded] ?? map.sourceLength;
}

/**
 * Converts a Tree-sitter `Point` (0-based row, byte-offset-within-row column) into the
 * equivalent 0-based row/column pair expressed in UTF-16 code units.
 */
export function stringPositionForBytePoint(
  map: ByteToStringIndexMap,
  point: { row: number; column: number; index: number },
): { row: number; column: number } {
  if (map.loneCrLineStarts) {
    const position = positionAtOffset(map.loneCrLineStarts, stringIndexForByte(map, point.index));
    return { row: position.line - 1, column: position.column - 1 };
  }
  if (map.isAscii) return { row: point.row, column: point.column };
  const lineStartByte = map.lineStartBytes[point.row] ?? 0;
  const lineStartIndex = stringIndexForByte(map, lineStartByte);
  const pointIndex = stringIndexForByte(map, lineStartByte + point.column);
  return { row: point.row, column: Math.max(0, pointIndex - lineStartIndex) };
}

function utf8ByteLengthForCodePoint(codePoint: number): number {
  if (codePoint <= 0x7f) return 1;
  if (codePoint <= 0x7ff) return 2;
  if (codePoint <= 0xffff) return 3;
  return 4;
}

// Import extraction converts every capture of a file from a UTF-8 byte offset, and the files of a build interleave
// at each await. Scanning from the start of the source for every capture is quadratic in the file, so each source
// keeps one conversion table in a least-recently-used cache. A build keeps at most 64 files in flight (8 by
// default), so 96 sources never thrash; the byte budget stops a project of very large files from pinning its tables.
const BYTE_MAP_CACHE_MAX_SOURCES = 96;
const BYTE_MAP_CACHE_MAX_BYTES = 64 * 1024 * 1024;

type CachedByteMap = { readonly map: ByteToStringIndexMap; readonly retainedBytes: number };

const byteMapCache = new Map<string, CachedByteMap>();
let byteMapCacheBytes = 0;

function cachedByteMap(source: string): ByteToStringIndexMap {
  const cached = lruMapGet(byteMapCache, source);
  if (cached) return cached.map;
  // A pure ASCII source builds no table: the map only records that byte offsets and string indexes coincide.
  const map = buildByteMap(source);
  // The key retains the UTF-16 source; the map retains a typed byte table and numeric line starts.
  const retainedBytes = source.length * 2 + map.byteToStringIndex.byteLength + map.lineStartBytes.length * 8;
  byteMapCache.set(source, { map, retainedBytes });
  byteMapCacheBytes += retainedBytes;
  // The entry just added stays, however large: evicting it would rebuild its table on every call.
  while (
    byteMapCache.size > BYTE_MAP_CACHE_MAX_SOURCES ||
    (byteMapCacheBytes > BYTE_MAP_CACHE_MAX_BYTES && byteMapCache.size > 1)
  ) {
    const oldest = byteMapCache.entries().next();
    if (oldest.done) break;
    byteMapCache.delete(oldest.value[0]);
    byteMapCacheBytes -= oldest.value[1].retainedBytes;
  }
  return map;
}

/**
 * The UTF-16 index of the first code point boundary at or after the UTF-8 `byteOffset` of `source`: an offset inside a
 * code point resolves to the end of that code point, and an offset at or past the end resolves to `source.length`.
 */
export function utf8ByteOffsetToStringIndex(source: string, byteOffset: number): number {
  if (byteOffset <= 0) return 0;
  const map = cachedByteMap(source);
  // A NaN offset fails every comparison below and so resolves to the end, as the scan this replaces resolved it.
  if (map.isAscii) return byteOffset < source.length ? Math.ceil(byteOffset) : source.length;
  const table = map.byteToStringIndex;
  if (!(byteOffset < table.length - 1)) return source.length;
  const byte = Math.ceil(byteOffset);
  const index = table[byte] ?? source.length;
  // Every byte of a multi-byte code point maps to its start, while a boundary maps past the previous byte's index.
  if (table[byte - 1] !== index) return index;
  const codePoint = source.codePointAt(index) ?? 0;
  return index + (codePoint > 0xffff ? 2 : 1);
}
