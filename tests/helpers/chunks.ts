import { expect } from "vitest";

import { LANG_CONFIGS } from "../../src/bootstrap/tree-sitter-languages.js";
import { chunkFile } from "../../src/chunking/chunk-file.js";
import { holdsDeclaration } from "../../src/chunking/chunk-kinds.js";
import { CHUNK_KINDS, type Chunk, type ChunkLayout, type ChunkTokenizer } from "../../src/chunking/types.js";

/** Whitespace-separated words: a tokenizer whose merge thresholds a test can count by hand. */
export const countWords: ChunkTokenizer = (text) => (text.trim() ? text.trim().split(/\s+/).length : 0);

/** Chunks of `source` with the library's default tokenizer, at the search index's `minTokens` unless given. */
export function chunksOf(
  languageKey: string,
  source: string,
  minTokens = 1,
  maxTokens = 400,
  tokenizer?: ChunkTokenizer,
  layout?: ChunkLayout,
): Chunk[] {
  const language = LANG_CONFIGS[languageKey];
  if (!language) throw new Error(`No chunking config for ${languageKey}`);
  return chunkFile({ language, source, filePath: `sample.${languageKey}`, minTokens, maxTokens, tokenizer, layout });
}

/** The text of the first chunk named `name`, or undefined. */
export function textOfChunkNamed(chunks: readonly Chunk[], name: string): string | undefined {
  return chunks.find((chunk) => chunk.name === name)?.text;
}

/** The last line a chunk's text reaches when it starts on `startLine`; a trailing newline ends the line. */
export function lastLineOfText(chunk: Chunk): number {
  const lineBreaks = chunk.text.split("\n").length - 1;
  return chunk.startLine + lineBreaks - (chunk.text.endsWith("\n") ? 1 : 0);
}

/** The source range of a chunk; every codegraph chunker sets the offsets. */
function rangeOf(chunk: Chunk): { start: number; end: number } {
  if (chunk.startOffset === undefined || chunk.endOffset === undefined) {
    throw new Error(`${chunk.type} on line ${chunk.startLine} has no offsets`);
  }
  return { start: chunk.startOffset, end: chunk.endOffset };
}

/** Whether `outer` holds all of `inner` and more. */
function strictlyContains(outer: Chunk, inner: Chunk): boolean {
  const outerRange = rangeOf(outer);
  const innerRange = rangeOf(inner);
  const holds = outerRange.start <= innerRange.start && innerRange.end <= outerRange.end;
  return holds && (outerRange.start < innerRange.start || innerRange.end < outerRange.end);
}

/**
 * Checks what every chunk list must hold. Each chunk's offsets give its text and its lines, no chunk is whitespace
 * only, and a chunk with a parent sits one level below it. Its kind is in the vocabulary, its names never repeat, a
 * named chunk lists its name alone, and a chunk of code, comments or text lists none. The partition (the chunks no
 * other chunk contains) tiles the source, every byte exactly once, and each split declaration's head and the chunks
 * below it lie together. In the `partition` layout the partition is every chunk; in the `nested` layout any other
 * chunk is an overlay, which lies inside its parent. Two chunks never cross.
 */
export function expectChunkInvariants(
  source: string,
  chunks: readonly Chunk[],
  label: string,
  layout: ChunkLayout = "partition",
): void {
  const lineStarts = [0];
  for (let index = 0; index < source.length; index++) if (source[index] === "\n") lineStarts.push(index + 1);
  const lineOf = (offset: number) => {
    let low = 0;
    let high = lineStarts.length - 1;
    while (low < high) {
      const mid = (low + high + 1) >>> 1;
      if (lineStarts[mid]! <= offset) low = mid;
      else high = mid - 1;
    }
    return low + 1;
  };
  const byId = new Map(chunks.map((chunk) => [chunk.id, chunk]));
  for (const chunk of chunks) {
    const where = `${label}: ${chunk.type} ${chunk.name ?? ""} on line ${chunk.startLine}`;
    const { start, end } = rangeOf(chunk);
    expect(source.slice(start, end), `${where} text`).toBe(chunk.text);
    expect([chunk.startLine, chunk.endLine], `${where} lines`).toEqual([lineOf(start), lineOf(end - 1)]);
    expect(chunk.endLine, `${where} endLine`).toBe(lastLineOfText(chunk));
    expect(chunk.text.trim(), `${where} is whitespace only`).not.toBe("");
    const parent = chunk.parentId === undefined ? undefined : byId.get(chunk.parentId);
    if (chunk.parentId !== undefined) expect(parent, `${where} parent`).toBeDefined();
    expect(chunk.depth, `${where} depth`).toBe(parent ? parent.depth! + 1 : 0);
    expect(CHUNK_KINDS, `${where} kind`).toContain(chunk.kind);
    const names = chunk.names ?? [];
    expect(chunk.names, `${where} names`).toBeDefined();
    expect(new Set(names).size, `${where} names repeat`).toBe(names.length);
    if (chunk.name !== undefined) expect(names, `${where} names of a named chunk`).toEqual([chunk.name]);
    if (!holdsDeclaration(chunk.kind!)) expect(names, `${where} names of ${chunk.kind}`).toEqual([]);
  }

  for (const chunk of chunks) {
    for (const other of chunks) {
      if (chunk === other) continue;
      const left = rangeOf(chunk);
      const right = rangeOf(other);
      const crosses = left.start < right.start && right.start < left.end && left.end < right.end;
      expect(
        crosses,
        `${label}: ${chunk.type} on line ${chunk.startLine} crosses ${other.type} on line ${other.startLine}`,
      ).toBe(false);
    }
  }

  const partition = chunks.filter((chunk) => !chunks.some((other) => strictlyContains(other, chunk)));
  if (layout === "partition") {
    expect(
      chunks.filter((chunk) => !partition.includes(chunk)).map((chunk) => chunk.startLine),
      `${label}: lines of chunks inside another chunk`,
    ).toEqual([]);
  }
  const sorted = [...partition].sort((left, right) => rangeOf(left).start - rangeOf(right).start);
  let next = 0;
  for (const chunk of sorted) {
    expect(rangeOf(chunk).start, `${label}: the partition chunk after offset ${next}`).toBe(next);
    next = rangeOf(chunk).end;
  }
  expect(next, `${label}: the end of the partition`).toBe(source.length);

  const indexOf = new Map(sorted.map((chunk, index) => [chunk, index]));
  const descendsFrom = (chunk: Chunk, ancestor: Chunk) => {
    for (let parent = byId.get(chunk.parentId ?? ""); parent; parent = byId.get(parent.parentId ?? "")) {
      if (parent === ancestor) return true;
    }
    return false;
  };
  for (const chunk of chunks) {
    const parent = byId.get(chunk.parentId ?? "");
    if (!parent) continue;
    const where = `${label}: ${chunk.type} ${chunk.name ?? ""} on line ${chunk.startLine}`;
    const index = indexOf.get(chunk);
    if (index === undefined) {
      expect(strictlyContains(parent, chunk), `${where} lies inside its parent`).toBe(true);
      continue;
    }
    const parentIndex = indexOf.get(parent);
    expect(parentIndex, `${where} has a head in the partition`).toBeDefined();
    for (let between = parentIndex! + 1; between < index; between++) {
      expect(descendsFrom(sorted[between]!, parent), `${where} lies together with its head`).toBe(true);
    }
  }
}

/**
 * Checks that the `nested` layout of a file holds its `partition` layout unchanged. Each partition chunk has a nested
 * chunk with the same source range that no other nested chunk contains, with the same fields, a parent at the same
 * range and the same ID, since the partition chunks take their IDs before the overlays. Every other nested chunk is
 * an overlay, whose ID no partition chunk has.
 */
export function expectLayoutsAgree(partition: readonly Chunk[], nested: readonly Chunk[], label: string): void {
  const rangeKey = (chunk: Chunk | undefined) => chunk && `${rangeOf(chunk).start}-${rangeOf(chunk).end}`;
  const tiling = nested.filter((chunk) => !nested.some((other) => strictlyContains(other, chunk)));
  const nestedByRange = new Map(tiling.map((chunk) => [rangeKey(chunk), chunk]));
  const partitionById = new Map(partition.map((chunk) => [chunk.id, chunk]));
  const nestedById = new Map(nested.map((chunk) => [chunk.id, chunk]));
  expect(tiling.length, `${label}: chunks of the nested partition`).toBe(partition.length);
  for (const chunk of partition) {
    const where = `${label}: ${chunk.type} ${chunk.name ?? ""} on line ${chunk.startLine}`;
    const match = nestedByRange.get(rangeKey(chunk));
    if (!match) throw new Error(`${where} has no nested chunk with its range`);
    const { id, parentId, ...fields } = chunk;
    const { id: nestedId, parentId: nestedParentId, ...nestedFields } = match;
    expect(nestedFields, `${where} fields`).toEqual(fields);
    const parentRange = rangeKey(partitionById.get(parentId ?? ""));
    expect(rangeKey(nestedById.get(nestedParentId ?? "")), `${where} parent`).toBe(parentRange);
    expect(nestedId, `${where} ID`).toBe(id);
  }
  const overlayIds = nested.filter((chunk) => !tiling.includes(chunk)).map((chunk) => chunk.id);
  expect(
    overlayIds.filter((id) => partitionById.has(id)),
    `${label}: overlays with a partition chunk's ID`,
  ).toEqual([]);
}
