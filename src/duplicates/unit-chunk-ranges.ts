import type { BlockCandidate, Chunk, ChunkTokenizer } from "../chunking/types.js";

/** A duplicate unit chunk with its source offsets, while a file's chunks are assembled. */
export type RangedUnitChunk = Chunk & {
  sourceStart: number;
  sourceEnd: number;
};

/**
 * Merges each chunk below `minTokens` with the chunks right after it while they are adjacent and the merged text
 * stays within `maxTokens`. Nested chunks stay separate.
 */
export function mergeSmallChunks(
  chunks: RangedUnitChunk[],
  minTokens: number,
  maxTokens: number,
  tokenizer: ChunkTokenizer,
): RangedUnitChunk[] {
  if (!chunks.length) return [];

  const merged: RangedUnitChunk[] = [];
  let index = 0;

  while (index < chunks.length) {
    let current = { ...chunks[index]! };
    index++;

    while (current.tokenCount < minTokens && index < chunks.length) {
      if (current.type === "misc" && current.tokenCount === 0) break;
      const next = chunks[index]!;

      // Hierarchical chunks may overlap, but nested ranges must remain separate.
      // Only genuinely adjacent ranges can be concatenated without duplicating
      // source text inside the resulting chunk.
      if (next.sourceStart < current.sourceEnd) break;
      if (next.sourceStart !== current.sourceEnd) break;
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
 * Covers the source between chunks: whitespace (and stray `;`) right after a chunk joins it when it fits, and any
 * other uncovered source becomes `misc` chunks. Then merges the chunks below `minTokens`.
 */
export function fillGapsWithMiscChunks(
  chunks: RangedUnitChunk[],
  source: string,
  languageId: string,
  filePath: string | undefined,
  tokenizer: ChunkTokenizer,
  minTokens: number,
  maxTokens: number,
  newlineOffsets: number[],
): RangedUnitChunk[] {
  if (!source.length) return [];

  const result: RangedUnitChunk[] = [];
  let currentOffset = 0;
  const sortedChunks = [...chunks].sort(
    (left, right) => left.sourceStart - right.sourceStart || right.sourceEnd - left.sourceEnd,
  );

  for (const chunk of sortedChunks) {
    if (chunk.sourceStart > currentOffset) {
      const appendedToPrevious = appendTriviaGap(
        result,
        source,
        currentOffset,
        chunk.sourceStart,
        tokenizer,
        maxTokens,
        newlineOffsets,
      );
      if (!appendedToPrevious) {
        pushMiscRange(
          result,
          source,
          currentOffset,
          chunk.sourceStart,
          languageId,
          filePath,
          tokenizer,
          maxTokens,
          newlineOffsets,
        );
      }
    }

    // Keep nested declarations as independent chunks. They already cover bytes
    // inside the parent, so they must not cause another misc chunk to be emitted.
    result.push(chunk);
    currentOffset = Math.max(currentOffset, chunk.sourceEnd);
  }

  if (currentOffset < source.length) {
    const appendedToPrevious = appendTriviaGap(
      result,
      source,
      currentOffset,
      source.length,
      tokenizer,
      maxTokens,
      newlineOffsets,
    );
    if (!appendedToPrevious) {
      pushMiscRange(
        result,
        source,
        currentOffset,
        source.length,
        languageId,
        filePath,
        tokenizer,
        maxTokens,
        newlineOffsets,
      );
    }
  }

  return mergeSmallChunks(result, minTokens, maxTokens, tokenizer);
}

function appendTriviaGap(
  chunks: RangedUnitChunk[],
  source: string,
  start: number,
  end: number,
  tokenizer: ChunkTokenizer,
  maxTokens: number,
  newlineOffsets: number[],
): boolean {
  if (!chunks.length || end <= start) return false;

  const previous = chunks[chunks.length - 1]!;
  if (previous.sourceEnd !== start) return false;
  const text = source.slice(start, end);
  if (!/^[\s;]+$/u.test(text)) return false;

  const combinedText = `${previous.text}${text}`;
  const tokenCount = tokenizer(combinedText);
  if (tokenCount > maxTokens) return false;

  const [endRow] = locateLineFromOffset(newlineOffsets, Math.max(start, end - 1));
  chunks[chunks.length - 1] = {
    ...previous,
    endLine: endRow + 1,
    sourceEnd: end,
    text: combinedText,
    tokenCount,
  };
  return true;
}

function pushMiscRange(
  out: RangedUnitChunk[],
  source: string,
  start: number,
  end: number,
  languageId: string,
  filePath: string | undefined,
  tokenizer: ChunkTokenizer,
  maxTokens: number,
  newlineOffsets: number[],
): void {
  if (end <= start) return;

  const [startRow] = locateLineFromOffset(newlineOffsets, start);
  const [endRow] = locateLineFromOffset(newlineOffsets, Math.max(start, end - 1));
  const block: BlockCandidate = {
    kind: "misc",
    startByte: start,
    endByte: end,
    startLine: startRow + 1,
    endLine: endRow + 1,
  };
  const text = source.slice(start, end);
  const tokenCount = tokenizer(text);

  if (tokenCount <= maxTokens) {
    out.push({
      id: "",
      languageId,
      type: "misc",
      startLine: block.startLine,
      endLine: block.endLine,
      text,
      tokenCount,
      sourceStart: start,
      sourceEnd: end,
      ...(filePath !== undefined ? { filePath } : {}),
    });
    return;
  }

  splitLargeBlockSimple(block, source, tokenizer, maxTokens, out, languageId, filePath);
}

function locateLineFromOffset(newlineOffsets: number[], offset: number): [number, number] {
  let low = 0;
  let high = newlineOffsets.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if (newlineOffsets[mid]! < offset) low = mid + 1;
    else high = mid;
  }
  const previousNewline = low > 0 ? newlineOffsets[low - 1]! : -1;
  return [low, offset - previousNewline - 1];
}

/**
 * Splits an oversized block into pieces of whole source lines within `maxTokens`; a single line over the budget is
 * a piece of its own, split at token boundaries.
 */
export function splitLargeBlockSimple(
  block: BlockCandidate,
  source: string,
  tokenizer: ChunkTokenizer,
  maxTokens: number,
  out: RangedUnitChunk[],
  languageId: string,
  filePath?: string,
): void {
  let currentStart = -1;
  let currentEnd = -1;
  let currentStartLine = block.startLine;
  let currentTokens = 0;

  const flush = () => {
    if (currentStart === -1) return;
    emitRangeWithinBudget(
      block,
      source,
      currentStart,
      currentEnd,
      currentStartLine,
      tokenizer,
      maxTokens,
      out,
      languageId,
      filePath,
    );
    currentStart = -1;
    currentEnd = -1;
    currentTokens = 0;
  };

  for (const line of lineRanges(source, block.startByte, block.endByte, block.startLine)) {
    const lineText = source.slice(line.start, line.end);
    const lineTokens = tokenizer(lineText);

    if (lineTokens > maxTokens) {
      flush();
      emitRangeWithinBudget(
        block,
        source,
        line.start,
        line.end,
        line.startLine,
        tokenizer,
        maxTokens,
        out,
        languageId,
        filePath,
      );
      continue;
    }

    if (currentStart !== -1 && currentTokens + lineTokens > maxTokens) {
      flush();
    }

    if (currentStart === -1) {
      currentStart = line.start;
      currentStartLine = line.startLine;
    }
    currentEnd = line.end;
    currentTokens += lineTokens;
  }

  flush();
}

/** Splits an oversized string on code-point boundaries using the configured tokenizer. */
export function splitTextWithinTokenBudget(text: string, tokenizer: ChunkTokenizer, maxTokens: number): string[] {
  if (!text.length) return [];
  if (tokenizer(text) <= maxTokens) return [text];

  const segments: string[] = [];
  let start = 0;

  while (start < text.length) {
    if (tokenizer(text.slice(start)) <= maxTokens) {
      segments.push(text.slice(start));
      break;
    }

    let low = nextCodePointBoundary(text, start);
    let high = text.length;
    let end = start;

    while (low <= high) {
      const candidate = previousCodePointBoundary(text, low + ((high - low) >>> 1));
      if (candidate <= start) {
        low = nextCodePointBoundary(text, start);
        continue;
      }

      if (tokenizer(text.slice(start, candidate)) <= maxTokens) {
        end = candidate;
        low = candidate + 1;
      } else {
        high = candidate - 1;
      }
    }

    if (end === start) {
      const next = nextCodePointBoundary(text, start);
      const singleCodePoint = text.slice(start, next);
      if (tokenizer(singleCodePoint) > maxTokens) {
        throw new RangeError("maxTokens is smaller than the configured tokenizer's smallest unit");
      }
      end = next;
    }

    segments.push(text.slice(start, end));
    start = end;
  }

  return segments;
}

function emitRangeWithinBudget(
  block: BlockCandidate,
  source: string,
  start: number,
  end: number,
  startLine: number,
  tokenizer: ChunkTokenizer,
  maxTokens: number,
  out: RangedUnitChunk[],
  languageId: string,
  filePath: string | undefined,
): void {
  const text = source.slice(start, end);
  const tokenCount = tokenizer(text);
  if (tokenCount <= maxTokens) {
    pushRangedChunk(
      out,
      block,
      languageId,
      filePath,
      start,
      end,
      startLine,
      endLineForText(startLine, text),
      text,
      tokenCount,
    );
    return;
  }

  let segmentStart = start;
  let segmentStartLine = startLine;
  for (const segment of splitTextWithinTokenBudget(text, tokenizer, maxTokens)) {
    const segmentEnd = segmentStart + segment.length;
    pushRangedChunk(
      out,
      block,
      languageId,
      filePath,
      segmentStart,
      segmentEnd,
      segmentStartLine,
      endLineForText(segmentStartLine, segment),
      segment,
      tokenizer(segment),
    );
    segmentStartLine += countLineBreaks(segment);
    segmentStart = segmentEnd;
  }
}

function pushRangedChunk(
  out: RangedUnitChunk[],
  block: BlockCandidate,
  languageId: string,
  filePath: string | undefined,
  sourceStart: number,
  sourceEnd: number,
  startLine: number,
  endLine: number,
  text: string,
  tokenCount: number,
): void {
  out.push({
    id: "",
    languageId,
    type: block.kind,
    startLine,
    endLine,
    text,
    tokenCount,
    sourceStart,
    sourceEnd,
    ...(filePath !== undefined ? { filePath } : {}),
    ...(block.name !== undefined ? { name: block.name } : {}),
  });
}

export function lineRanges(
  source: string,
  start: number,
  end: number,
  startLine: number,
): Array<{ start: number; end: number; startLine: number }> {
  const ranges: Array<{ start: number; end: number; startLine: number }> = [];
  let rangeStart = start;
  let line = startLine;

  for (let offset = start; offset < end; offset++) {
    if (source[offset] !== "\n") continue;
    ranges.push({ start: rangeStart, end: offset + 1, startLine: line });
    rangeStart = offset + 1;
    line++;
  }

  if (rangeStart < end) {
    ranges.push({ start: rangeStart, end, startLine: line });
  }

  return ranges;
}

export function countLineBreaks(text: string): number {
  let count = 0;
  for (let index = 0; index < text.length; index++) {
    if (text[index] === "\n") count++;
  }
  return count;
}

export function endLineForText(startLine: number, text: string): number {
  const lineBreaks = countLineBreaks(text);
  return startLine + lineBreaks - (text.endsWith("\n") ? 1 : 0);
}

function nextCodePointBoundary(text: string, index: number): number {
  if (index >= text.length) return text.length;
  const codePoint = text.codePointAt(index);
  return index + (codePoint !== undefined && codePoint > 0xffff ? 2 : 1);
}

function previousCodePointBoundary(text: string, index: number): number {
  if (index <= 0 || index >= text.length || text.charCodeAt(index) < 0xdc00 || text.charCodeAt(index) > 0xdfff) {
    return index;
  }
  return index - 1;
}
