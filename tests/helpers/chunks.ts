import { expect } from "vitest";

import { LANG_CONFIGS } from "../../src/bootstrap/tree-sitter-languages.js";
import { chunkFile } from "../../src/chunking/chunk-file.js";
import type { Chunk, ChunkTokenizer } from "../../src/chunking/types.js";

/** Whitespace-separated words: a tokenizer whose merge thresholds a test can count by hand. */
export const countWords: ChunkTokenizer = (text) => (text.trim() ? text.trim().split(/\s+/).length : 0);

/** Chunks of `source` with the library's default tokenizer, at the search index's `minTokens` unless given. */
export function chunksOf(
  languageKey: string,
  source: string,
  minTokens = 1,
  maxTokens = 400,
  tokenizer?: ChunkTokenizer,
): Chunk[] {
  const language = LANG_CONFIGS[languageKey];
  if (!language) throw new Error(`No chunking config for ${languageKey}`);
  return chunkFile({ language, source, filePath: `sample.${languageKey}`, minTokens, maxTokens, tokenizer });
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

type LocatedChunk = { chunk: Chunk; start: number; end: number };
type LabeledRange = { start: number; end: number; label: string };

/** Source offsets of each chunk, recovered from its start line and text. */
function locateChunks(source: string, chunks: readonly Chunk[]): LocatedChunk[] {
  const lineStarts = [0];
  for (let index = 0; index < source.length; index++) if (source[index] === "\n") lineStarts.push(index + 1);
  return chunks.map((chunk) => {
    const lineStart = lineStarts[chunk.startLine - 1] ?? -1;
    const nextLineStart = lineStarts[chunk.startLine] ?? source.length;
    const start = source.indexOf(chunk.text, lineStart);
    expect(lineStart, `start line of ${JSON.stringify(chunk.text.slice(0, 40))}`).toBeGreaterThanOrEqual(0);
    const startsOnItsLine = start >= lineStart && start <= nextLineStart;
    expect(startsOnItsLine, `text of ${chunk.type} on line ${chunk.startLine}`).toBe(true);
    return { chunk, start, end: start + chunk.text.length };
  });
}

/** Ranges of the chunks, with the line pieces of one split declaration joined into one range. */
function declarationRanges(located: readonly LocatedChunk[]): LabeledRange[] {
  const ranges: LabeledRange[] = [];
  const sorted = [...located].sort((left, right) => left.start - right.start || right.end - left.end);
  for (const { chunk, start, end } of sorted) {
    const label = `${chunk.type}:${chunk.name ?? ""}`;
    const piece = ranges.find((range) => range.label === label && range.end === start);
    if (piece) piece.end = end;
    else ranges.push({ start, end, label });
  }
  return ranges.sort((left, right) => left.start - right.start || right.end - left.end);
}

/**
 * Checks what every chunk list must hold: each byte covered, no whitespace-only chunk, endLine on the line the
 * text ends, and nesting without crossing.
 */
export function expectChunkInvariants(source: string, chunks: readonly Chunk[], label: string): void {
  const located = locateChunks(source, chunks);
  const covered = new Uint8Array(source.length);
  for (const { start, end } of located) covered.fill(1, start, end);
  expect(covered.indexOf(0), `${label}: first uncovered offset`).toBe(-1);

  for (const { chunk } of located) {
    const where = `${label}: ${chunk.type} on line ${chunk.startLine}`;
    expect(chunk.text.trim(), `${where} is whitespace only`).not.toBe("");
    expect(chunk.endLine, `${where} endLine`).toBe(lastLineOfText(chunk));
  }

  const open: LabeledRange[] = [];
  for (const range of declarationRanges(located)) {
    while (open.length && open[open.length - 1]!.end <= range.start) open.pop();
    const parent = open[open.length - 1];
    if (parent) expect(range.end, `${label}: ${range.label} past ${parent.label}`).toBeLessThanOrEqual(parent.end);
    open.push(range);
  }
}
