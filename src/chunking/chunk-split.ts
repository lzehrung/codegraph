import type { BlockCandidate, ChunkBudget, ChunkContext, RangedChunk } from "./types.js";

/** A piece of text within a chunk budget, with its token count. */
export type BudgetSegment = { text: string; tokenCount: number };

/** Offset of every "\n" in `source`, ascending. */
export function collectNewlineOffsets(source: string): number[] {
  const newlineOffsets: number[] = [];
  for (let index = 0; index < source.length; index++) {
    if (source[index] === "\n") newlineOffsets.push(index);
  }
  return newlineOffsets;
}

/** The 1-based line that holds `offset`. */
export function lineOfOffset(newlineOffsets: readonly number[], offset: number): number {
  let low = 0;
  let high = newlineOffsets.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if (newlineOffsets[mid]! < offset) low = mid + 1;
    else high = mid;
  }
  return low + 1;
}

/**
 * Splits an oversized block into pieces of whole source lines within `maxTokens` and `maxChars`; a single line over
 * the budget is split within the line. Every piece keeps the block's type, name, and parent.
 */
export function splitLargeBlockSimple(
  block: BlockCandidate,
  context: ChunkContext,
  parentKey: number,
  out: RangedChunk[],
): void {
  for (const range of packLines(context.source, block.startByte, block.endByte, context.newlineOffsets, context)) {
    emitRangeWithinBudget(block, context, parentKey, range.start, range.end, out);
  }
}

/** Whole source lines that become one piece, or several when they are over the budget. */
export type LineRange = { start: number; end: number; startLine: number };

/**
 * Packs the whole lines of `[start, end)` into ranges within the budget; a line over the budget gets a range of its
 * own, which the caller splits within the line. A blank line joins the range before it when that range has room, and
 * joins a line over the budget when it fits that line's last piece, which then ends with it. Blank lines that join no
 * range lead into the next range or, at the end, join the last range, so that no range holds only whitespace.
 *
 * A run of blank lines is packed by offset, never line by line, and a line over the budget is split only when a blank
 * line asks where its last piece starts, so the work does not grow with the blank lines a file holds.
 */
export function packLines(
  source: string,
  start: number,
  end: number,
  newlineOffsets: readonly number[],
  budget: ChunkBudget,
): LineRange[] {
  return new LinePacker(source.slice(start, end), start, newlineOffsets, budget).pack();
}

/** The range being packed, with what decides whether the next line joins it. Offsets are within the packed text. */
type OpenRange = {
  start: number;
  end: number;
  /** The tokens of its lines, each line counted on its own. */
  tokens: number;
  hasContent: boolean;
  /** Over the budget: only blank lines that fit the last piece of its split can join it, and blank-only ranges grow. */
  overBudget: boolean;
  /** Where the last piece of its split starts, found when the first blank line after it asks. */
  lastPieceStart: number | undefined;
};

/** Packs lines into ranges for `packLines`, which states the rules. */
class LinePacker {
  private readonly ranges: LineRange[] = [];
  private open: OpenRange | undefined;

  /** `text` is the packed lines, which start at `origin` in the source. */
  constructor(
    private readonly text: string,
    private readonly origin: number,
    private readonly newlineOffsets: readonly number[],
    private readonly budget: ChunkBudget,
  ) {}

  pack(): LineRange[] {
    const { text } = this;
    let position = 0;
    while (position < text.length) {
      const firstContent = indexOfNonWhitespace(text, position);
      const lineEnd = this.lineEndAt(position);
      if (firstContent < lineEnd) {
        this.addContentLine(position, lineEnd);
        position = lineEnd;
      } else {
        // The blank lines run up to the line with the next character that is not whitespace.
        const runEnd = firstContent < text.length ? text.lastIndexOf("\n", firstContent - 1) + 1 : text.length;
        this.addBlankRun(position, runEnd);
        position = runEnd;
      }
    }
    this.finish();
    return this.ranges;
  }

  private addContentLine(lineStart: number, lineEnd: number): void {
    const { tokenizer, maxTokens, maxChars } = this.budget;
    const tokens = tokenizer(this.text.slice(lineStart, lineEnd));
    const range = this.open;
    if (range) {
      const joins = !range.overBudget && range.tokens + tokens <= maxTokens && lineEnd - range.start <= maxChars;
      if (joins) {
        range.end = lineEnd;
        range.tokens += tokens;
        range.hasContent = true;
        return;
      }
      if (range.hasContent) this.close(range);
    }

    // Blank lines that joined no range lead into this line.
    const leading = this.open;
    const start = leading?.start ?? lineStart;
    const total = (leading?.tokens ?? 0) + tokens;
    this.open = {
      start,
      end: lineEnd,
      tokens: total,
      hasContent: true,
      overBudget: (leading?.overBudget ?? false) || total > maxTokens || lineEnd - start > maxChars,
      lastPieceStart: undefined,
    };
  }

  /** Packs the blank lines of `[runStart, runEnd)`, which ends where a line ends. */
  private addBlankRun(runStart: number, runEnd: number): void {
    let from = runStart;
    const range = this.open;
    if (range) {
      if (range.overBudget && !range.hasContent) {
        // Blank lines only grow a range that holds nothing else, so no line of the run needs a decision.
        range.end = runEnd;
        return;
      }
      const joinedTo = range.overBudget
        ? this.joinLastPiece(range, from, runEnd)
        : this.joinWithinBudget(range, from, runEnd);
      if (joinedTo > from) {
        range.end = joinedTo;
        from = joinedTo;
        if (from === runEnd) return;
      }
      if (!range.hasContent) {
        // A blank line that fits no range leads into the next line, with the blank lines after it.
        range.end = runEnd;
        range.overBudget = true;
        return;
      }
      this.close(range);
    }
    this.openBlankRange(from, runEnd);
  }

  /** Starts a range of blank lines with the first line of `[from, runEnd)` and joins the lines after it that fit. */
  private openBlankRange(from: number, runEnd: number): void {
    const { tokenizer, maxTokens, maxChars } = this.budget;
    const firstEnd = this.lineEndAt(from);
    const tokens = tokenizer(this.text.slice(from, firstEnd));
    const range: OpenRange = {
      start: from,
      end: firstEnd,
      tokens,
      hasContent: false,
      overBudget: tokens > maxTokens || firstEnd - from > maxChars,
      lastPieceStart: undefined,
    };
    this.open = range;
    if (firstEnd === runEnd) return;

    const joinedTo = range.overBudget ? firstEnd : this.joinWithinBudget(range, firstEnd, runEnd);
    range.end = runEnd;
    // A blank line that fits no range leads into the next line, with the blank lines after it.
    if (joinedTo < runEnd) range.overBudget = true;
  }

  /**
   * Joins the blank lines of `[from, upTo)` that fit `range`, each line adding its own tokens, and returns where they
   * end, or `from` when the first one does not fit.
   */
  private joinWithinBudget(range: OpenRange, from: number, upTo: number): number {
    const { tokenizer, maxTokens, maxChars } = this.budget;
    const limit = this.lineEndWithin(from, upTo, range.start + maxChars);
    if (limit <= from) return from;
    // Whitespace that counts no tokens joins whole; otherwise the lines join one by one.
    if (!tokenizer(this.text.slice(from, limit))) return limit;
    let joinedTo = from;
    while (joinedTo < limit) {
      const lineEnd = this.lineEndAt(joinedTo);
      const tokens = tokenizer(this.text.slice(joinedTo, lineEnd));
      if (range.tokens + tokens > maxTokens) break;
      range.tokens += tokens;
      joinedTo = lineEnd;
    }
    return joinedTo;
  }

  /**
   * Joins the blank lines of `[from, upTo)` that fit the last piece of `range`, whose split ends with them, and
   * returns where they end, or `from` when the first one does not fit.
   */
  private joinLastPiece(range: OpenRange, from: number, upTo: number): number {
    const { tokenizer, maxChars } = this.budget;
    const pieceStart = this.lastPieceStart(range);
    const limit = this.lineEndWithin(from, upTo, pieceStart + maxChars);
    if (limit <= from) return from;
    return this.fittingLineEnd(from, limit, (lineEnd) => tokenizer(this.text.slice(pieceStart, lineEnd)));
  }

  /** The end of the last line in `(from, limit]` whose `tokensAt` is within `maxTokens`, or `from` when none is. */
  private fittingLineEnd(from: number, limit: number, tokensAt: (lineEnd: number) => number): number {
    const { maxTokens } = this.budget;
    if (tokensAt(limit) <= maxTokens) return limit;
    const lineEnds: number[] = [];
    for (
      let index = this.text.indexOf("\n", from);
      index >= 0 && index + 1 < limit;
      index = this.text.indexOf("\n", index + 1)
    ) {
      lineEnds.push(index + 1);
    }
    let best = from;
    let low = 0;
    let high = lineEnds.length - 1;
    while (low <= high) {
      const mid = (low + high) >>> 1;
      const lineEnd = lineEnds[mid]!;
      if (tokensAt(lineEnd) <= maxTokens) {
        best = lineEnd;
        low = mid + 1;
      } else {
        high = mid - 1;
      }
    }
    return best;
  }

  /** Where the last piece of the split of `range` starts. */
  private lastPieceStart(range: OpenRange): number {
    if (range.lastPieceStart === undefined) {
      const pieces = splitTextWithinBudget(this.text.slice(range.start, range.end), this.budget);
      range.lastPieceStart = range.end - pieces[pieces.length - 1]!.text.length;
    }
    return range.lastPieceStart;
  }

  /** The end of the line that starts at `from`. */
  private lineEndAt(from: number): number {
    const newline = this.text.indexOf("\n", from);
    return newline < 0 ? this.text.length : newline + 1;
  }

  /** The end of the last line within `(from, upTo]` that ends at or before `limit`, or `from` when none does. */
  private lineEndWithin(from: number, upTo: number, limit: number): number {
    if (limit >= upTo) return upTo;
    if (limit <= from) return from;
    const lineEnd = this.text.lastIndexOf("\n", limit - 1) + 1;
    return lineEnd > from ? lineEnd : from;
  }

  private close(range: OpenRange): void {
    const start = this.origin + range.start;
    this.ranges.push({
      start,
      end: this.origin + range.end,
      startLine: lineOfOffset(this.newlineOffsets, start),
    });
    this.open = undefined;
  }

  private finish(): void {
    const range = this.open;
    if (!range) return;
    const last = this.ranges[this.ranges.length - 1];
    if (!range.hasContent && last) {
      // Trailing blank lines that fit no range join the last one; its last piece ends with them.
      last.end = this.origin + range.end;
    } else {
      this.close(range);
    }
  }
}

const NON_WHITESPACE = /\S/u;
const UNICODE_WHITESPACE = /\s/u;

/** How many characters of a line's indentation to check one by one before a regular expression takes over. */
const INDENTATION_PROBE_LENGTH = 16;

/** The index of the first character of `text` at or after `from` that is not whitespace, or `text.length`. */
function indexOfNonWhitespace(text: string, from: number): number {
  const probeEnd = Math.min(text.length, from + INDENTATION_PROBE_LENGTH);
  for (let index = from; index < probeEnd; index++) {
    const code = text.charCodeAt(index);
    const isAsciiWhitespace = code === 32 || (code >= 9 && code <= 13);
    if (isAsciiWhitespace) continue;
    if (code < 128 || !UNICODE_WHITESPACE.test(text[index]!)) return index;
  }
  if (probeEnd === text.length) return probeEnd;
  const offset = text.slice(probeEnd).search(NON_WHITESPACE);
  return offset < 0 ? text.length : probeEnd + offset;
}

export function splitLargeBlockUsingInnerBlocks(
  block: BlockCandidate,
  _innerBlocks: BlockCandidate[],
  context: ChunkContext,
  parentKey: number,
  out: RangedChunk[],
): void {
  // Semantic boundaries are useful for selecting a parent chunk, but splitting
  // that parent at arbitrary AST offsets can make sibling line ranges overlap.
  // Pack complete source lines here; split within a line only when that line
  // alone exceeds the budget.
  splitLargeBlockSimple(block, context, parentKey, out);
}

/**
 * Splits `text` into consecutive pieces within `maxTokens` and `maxChars`. A piece ends after a line break when one
 * fits, and otherwise after the last whole character that fits, so a surrogate pair is never split.
 */
export function splitTextWithinBudget(text: string, budget: ChunkBudget): BudgetSegment[] {
  const segments: BudgetSegment[] = [];
  let start = 0;

  while (start < text.length) {
    const limit = Math.min(text.length, start + budget.maxChars);
    if (limit === text.length) {
      const rest = text.slice(start);
      const tokenCount = budget.tokenizer(rest);
      if (tokenCount <= budget.maxTokens) {
        segments.push({ text: rest, tokenCount });
        break;
      }
    }

    const segment = lineSegment(text, start, limit, budget) ?? characterSegment(text, start, limit, budget);
    const kept = withoutWhitespaceRemainder(text, start, segment, budget);
    segments.push(kept);
    start += kept.text.length;
  }

  return segments;
}

/**
 * `segment` ended before its last non-whitespace character when only whitespace follows it and that character and
 * the whitespace fit in one more piece, so that no piece holds only whitespace.
 */
function withoutWhitespaceRemainder(
  text: string,
  start: number,
  segment: BudgetSegment,
  budget: ChunkBudget,
): BudgetSegment {
  const end = start + segment.text.length;
  const remainder = text.length - end;
  if (!remainder || remainder >= budget.maxChars || /\S/u.test(text.slice(end))) return segment;

  let cut = end;
  while (cut > start && /\s/u.test(text[cut - 1]!)) cut--;
  cut = codePointBoundaryAtOrBefore(text, cut - 1);
  if (cut <= start || text.length - cut > budget.maxChars) return segment;
  const shortened = text.slice(start, cut);
  return { text: shortened, tokenCount: budget.tokenizer(shortened) };
}

/**
 * The longest piece of `text` from `start` that ends after a line break at or before `limit` and fits the budget.
 * The line breaks in the whitespace at `start` do not count, so that the piece holds more than whitespace.
 */
function lineSegment(text: string, start: number, limit: number, budget: ChunkBudget): BudgetSegment | undefined {
  const firstContent = text.slice(start, limit).search(NON_WHITESPACE);
  const lineEnds: number[] = [];
  if (firstContent >= 0) {
    for (let index = start + firstContent; index < limit; index++) {
      if (text[index] === "\n") lineEnds.push(index + 1);
    }
  }

  let best: BudgetSegment | undefined;
  let low = 0;
  let high = lineEnds.length - 1;
  while (low <= high) {
    const mid = (low + high) >>> 1;
    const candidate = text.slice(start, lineEnds[mid]);
    const tokenCount = budget.tokenizer(candidate);
    if (tokenCount <= budget.maxTokens) {
      best = { text: candidate, tokenCount };
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }
  return best;
}

/** The longest piece of `text` from `start` that ends on a character boundary at or before `limit` and fits. */
function characterSegment(text: string, start: number, limit: number, budget: ChunkBudget): BudgetSegment {
  const firstEnd = nextCodePointBoundary(text, start);
  if (firstEnd > limit) throw new RangeError("maxChars is smaller than one character");
  const first = text.slice(start, firstEnd);
  const firstTokens = budget.tokenizer(first);
  if (firstTokens > budget.maxTokens) {
    throw new RangeError("maxTokens is smaller than the configured tokenizer's smallest unit");
  }

  // Whitespace and short words usually fit the whole window, which spares the search.
  const windowEnd = codePointBoundaryAtOrBefore(text, limit);
  if (windowEnd > firstEnd) {
    const window = text.slice(start, windowEnd);
    const windowTokens = budget.tokenizer(window);
    if (windowTokens <= budget.maxTokens) return { text: window, tokenCount: windowTokens };
  }

  let best: BudgetSegment = { text: first, tokenCount: firstTokens };
  let low = firstEnd + 1;
  let high = limit;
  while (low <= high) {
    const mid = (low + high) >>> 1;
    const candidate = text.slice(start, codePointBoundaryAtOrBefore(text, mid));
    const tokenCount = budget.tokenizer(candidate);
    if (tokenCount <= budget.maxTokens) {
      best = { text: candidate, tokenCount };
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }
  return best;
}

function emitRangeWithinBudget(
  block: BlockCandidate,
  context: ChunkContext,
  parentKey: number,
  start: number,
  end: number,
  out: RangedChunk[],
): void {
  let segmentStart = start;
  for (const segment of splitTextWithinBudget(context.source.slice(start, end), context)) {
    const segmentEnd = segmentStart + segment.text.length;
    out.push(
      rangedChunk(
        block,
        context,
        parentKey,
        segmentStart,
        segmentEnd,
        lineOfOffset(context.newlineOffsets, segmentStart),
        segment.text,
        segment.tokenCount,
        lineOfOffset(context.newlineOffsets, segmentEnd - 1),
      ),
    );
    segmentStart = segmentEnd;
  }
}

/**
 * A chunk of `block`'s type and name over `[sourceStart, sourceEnd)`, whose text is `text`. `endLine` is the line
 * where the text ends unless the caller knows it.
 */
export function rangedChunk(
  block: BlockCandidate,
  context: ChunkContext,
  parentKey: number,
  sourceStart: number,
  sourceEnd: number,
  startLine: number,
  text: string,
  tokenCount: number,
  endLine = endLineForText(startLine, text),
): RangedChunk {
  return {
    id: "",
    languageId: context.languageId,
    type: block.kind,
    startLine,
    endLine,
    text,
    tokenCount,
    sourceStart,
    sourceEnd,
    parentKey,
    ...(context.filePath !== undefined ? { filePath: context.filePath } : {}),
    ...(block.name !== undefined ? { name: block.name } : {}),
  };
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

/** `index`, or the index before it when `index` falls between the two halves of a surrogate pair. */
function codePointBoundaryAtOrBefore(text: string, index: number): number {
  if (index <= 0 || index >= text.length) return index;
  const code = text.charCodeAt(index);
  const previous = text.charCodeAt(index - 1);
  // A low surrogate (U+DC00-U+DFFF) right after a high surrogate (U+D800-U+DBFF).
  const splitsPair = code >= 0xdc00 && code <= 0xdfff && previous >= 0xd800 && previous <= 0xdbff;
  return splitsPair ? index - 1 : index;
}
