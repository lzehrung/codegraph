import { lineOfOffset, rangedChunk, splitLargeBlockSimple } from "./chunk-split.js";
import { TOP_LEVEL_PARENT_KEY, type ChunkContext, type RangedChunk } from "./types.js";

/** Whitespace and stray statement terminators between chunks, which join a neighboring chunk. */
const TRIVIA_PATTERN = /^[\s;]*$/u;

/**
 * Merges each chunk below `minTokens` with the chunks that follow it while they are byte-adjacent
 * siblings (same parent) and the merged text stays within `maxTokens` and `maxChars`.
 */
export function mergeSmallChunks(chunks: RangedChunk[], minTokens: number, context: ChunkContext): RangedChunk[] {
  if (!chunks.length) return [];
  const { tokenizer, maxTokens, maxChars } = context;

  const merged: RangedChunk[] = [];
  let index = 0;

  while (index < chunks.length) {
    let current = { ...chunks[index]! };
    index++;

    while (current.tokenCount < minTokens && index < chunks.length) {
      if (current.type === "misc" && current.tokenCount === 0) break;
      const next = chunks[index]!;

      // Hierarchical chunks may overlap, but nested ranges must remain separate.
      // Only genuinely adjacent siblings can be concatenated without duplicating
      // source text or reaching past the enclosing declaration.
      if (next.sourceStart !== current.sourceEnd || next.parentKey !== current.parentKey) break;
      if (current.text.length + next.text.length > maxChars) break;
      const combinedText = `${current.text}${next.text}`;
      const combinedTokens = tokenizer(combinedText);
      if (combinedTokens > maxTokens) break;

      const resolvedName = current.name ?? next.name;

      let type = current.type;
      if (current.type === "misc" && current.tokenCount === 0) {
        type = next.type;
      } else if (next.type === "misc" && next.tokenCount === 0) {
        type = current.type;
      } else if (current.type !== next.type) {
        type = `${current.type}+${next.type}`;
      }

      current = {
        ...current,
        endLine: next.endLine,
        sourceEnd: next.sourceEnd,
        text: combinedText,
        tokenCount: combinedTokens,
        type,
        ...(resolvedName !== undefined ? { name: resolvedName } : {}),
      };
      index++;
    }

    merged.push(current);
  }

  return merged;
}

/**
 * Covers the source between top-level chunks. Whitespace (and stray `;`) between chunks joins the
 * top-level chunk before it, or the one after it at the start of the file or when the one before is
 * full; never a nested chunk, so a child never reaches past its parent. Other uncovered source becomes
 * `misc` chunks, after its leading blank lines join the chunk before it.
 */
export function fillGapsWithMiscChunks(chunks: RangedChunk[], minTokens: number, context: ChunkContext): RangedChunk[] {
  const { source } = context;
  if (!source.length) return [];

  const result: RangedChunk[] = [];
  let coveredUntil = 0;
  let lastTopLevel = -1;
  const sortedChunks = [...chunks].sort(
    (left, right) => left.sourceStart - right.sourceStart || right.sourceEnd - left.sourceEnd,
  );

  // Covers [start, end) and returns where trivia that still waits for the next top-level chunk starts, or -1.
  const fillGap = (start: number, end: number): number => {
    if (TRIVIA_PATTERN.test(source.slice(start, end))) {
      if (lastTopLevel >= 0 && appendTrivia(result, lastTopLevel, start, end, context)) return -1;
      return start;
    }
    let miscStart = start;
    const leadingBlankLinesEnd = endOfLeadingBlankLines(source, start, end);
    if (leadingBlankLinesEnd > start && lastTopLevel >= 0) {
      if (appendTrivia(result, lastTopLevel, start, leadingBlankLinesEnd, context)) miscStart = leadingBlankLinesEnd;
    }
    pushMiscRange(result, miscStart, end, context);
    lastTopLevel = result.length - 1;
    return -1;
  };

  for (const chunk of sortedChunks) {
    if (chunk.sourceStart < coveredUntil) {
      // Nested declarations stay independent chunks; their bytes are already inside the parent.
      result.push(chunk);
      continue;
    }
    let topLevel = chunk;
    const pendingTriviaStart = chunk.sourceStart > coveredUntil ? fillGap(coveredUntil, chunk.sourceStart) : -1;
    if (pendingTriviaStart >= 0) {
      const prepended = prependTrivia(chunk, pendingTriviaStart, context);
      if (prepended) topLevel = prepended;
      else pushMiscRange(result, pendingTriviaStart, chunk.sourceStart, context);
    }
    lastTopLevel = result.length;
    result.push(topLevel);
    coveredUntil = chunk.sourceEnd;
  }

  if (coveredUntil < source.length) {
    const pendingTriviaStart = fillGap(coveredUntil, source.length);
    if (pendingTriviaStart >= 0) pushMiscRange(result, pendingTriviaStart, source.length, context);
  }

  return mergeSmallChunks(result, minTokens, context);
}

/** Extends `chunks[index]` over the trivia `[start, end)` that follows it, when the result fits the budget. */
function appendTrivia(
  chunks: RangedChunk[],
  index: number,
  start: number,
  end: number,
  context: ChunkContext,
): boolean {
  const previous = chunks[index]!;
  if (previous.sourceEnd !== start) return false;
  if (previous.text.length + end - start > context.maxChars) return false;
  const text = `${previous.text}${context.source.slice(start, end)}`;
  const tokenCount = context.tokenizer(text);
  if (tokenCount > context.maxTokens) return false;

  chunks[index] = {
    ...previous,
    endLine: lineOfOffset(context.newlineOffsets, end - 1),
    sourceEnd: end,
    text,
    tokenCount,
  };
  return true;
}

/** `chunk` extended back over the trivia from `start`, or undefined when that exceeds the budget. */
function prependTrivia(chunk: RangedChunk, start: number, context: ChunkContext): RangedChunk | undefined {
  if (chunk.sourceStart - start + chunk.text.length > context.maxChars) return undefined;
  const text = `${context.source.slice(start, chunk.sourceStart)}${chunk.text}`;
  const tokenCount = context.tokenizer(text);
  if (tokenCount > context.maxTokens) return undefined;
  return {
    ...chunk,
    startLine: lineOfOffset(context.newlineOffsets, start),
    sourceStart: start,
    text,
    tokenCount,
  };
}

/** The offset just past the last line break in the whitespace that starts `[start, end)`, or `start`. */
function endOfLeadingBlankLines(source: string, start: number, end: number): number {
  let lineStart = start;
  for (let offset = start; offset < end; offset++) {
    const char = source[offset]!;
    if (char === "\n") lineStart = offset + 1;
    else if (!/\s/u.test(char)) break;
  }
  return lineStart;
}

function pushMiscRange(out: RangedChunk[], start: number, end: number, context: ChunkContext): void {
  if (end <= start) return;

  const block = {
    kind: "misc",
    startByte: start,
    endByte: end,
    startLine: lineOfOffset(context.newlineOffsets, start),
    endLine: lineOfOffset(context.newlineOffsets, end - 1),
  };
  const text = context.source.slice(start, end);
  if (text.length <= context.maxChars) {
    const tokenCount = context.tokenizer(text);
    if (tokenCount <= context.maxTokens) {
      out.push(rangedChunk(block, context, TOP_LEVEL_PARENT_KEY, start, end, block.startLine, text, tokenCount));
      return;
    }
  }

  splitLargeBlockSimple(block, context, TOP_LEVEL_PARENT_KEY, out);
}
