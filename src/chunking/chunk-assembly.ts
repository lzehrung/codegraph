import { CODE_KIND, type Piece } from "./chunk-partition.js";
import type { DeclarationNode } from "./chunk-selection.js";
import { packWithinBudget, previousLineBreak } from "./chunk-split.js";
import { estimateTokens } from "./tokenizer.js";
import type { ChunkContext } from "./types.js";

/** A chunk the assembly built from pieces: a source range with its token count and place in the declaration tree. */
export type AssembledChunk = {
  start: number;
  end: number;
  tokenCount: number;
  type: string;
  name: string | undefined;
  depth: number;
  /** The chunk where the enclosing declaration starts (its head), or undefined at file level. */
  parent: AssembledChunk | undefined;
  /** Whether the chunk is the head of a split declaration, which never merges. */
  isHead: boolean;
  /** The declaration the chunk holds whole, when declarations sit inside it (the `nested` layout overlays them). */
  declaration: DeclarationNode | undefined;
  /** The pieces that joined the chunk after its first piece, in source order. */
  joined: Piece[] | undefined;
};

/**
 * Builds the chunks that tile `[from, to)` from `pieces`, which hold all of its content. A piece that joins the chunk
 * before it does so when the result fits the budget. The whitespace between two pieces is split at its last line
 * break: up to and including the break it joins the chunk before, and the indentation after it joins the chunk after,
 * each when it fits. Whitespace that fits in neither becomes a chunk of its own, which only a tiny `maxChars` causes.
 */
export function assemblePieces(
  pieces: readonly Piece[],
  from: number,
  to: number,
  context: ChunkContext,
): AssembledChunk[] {
  const assembly = new Assembly(context);
  let cursor = from;
  for (const piece of pieces) {
    assembly.add(piece, cursor);
    cursor = piece.end;
  }
  assembly.finish(cursor, to);
  return assembly.chunks;
}

class Assembly {
  readonly chunks: AssembledChunk[] = [];
  private readonly chunkOfHead = new Map<Piece, AssembledChunk>();
  /** The default token estimate counts no whitespace, so adding whitespace to a chunk leaves its count unchanged. */
  private readonly whitespaceCountsNoTokens: boolean;

  constructor(private readonly context: ChunkContext) {
    this.whitespaceCountsNoTokens = context.tokenizer === estimateTokens;
  }

  /** Adds `piece`, which follows whitespace from `whitespaceStart`. */
  add(piece: Piece, whitespaceStart: number): void {
    const last = this.chunks[this.chunks.length - 1];
    if (piece.joins && last && this.extend(last, piece.end, false)) {
      (last.joined ??= []).push(piece);
      return;
    }
    const chunk: AssembledChunk = {
      start: piece.start,
      end: piece.end,
      tokenCount: piece.tokenCount,
      type: piece.type,
      name: piece.name,
      depth: piece.depth,
      parent: piece.parent ? this.chunkOfHead.get(piece.parent) : undefined,
      isHead: piece.isHead,
      declaration: piece.declaration,
      joined: undefined,
    };
    this.placeWhitespace(last, whitespaceStart, piece.start, chunk);
    this.chunks.push(chunk);
    if (piece.isHead) this.chunkOfHead.set(piece, chunk);
  }

  /** Gives the whitespace `[cursor, to)` after the last piece to the last chunk. */
  finish(cursor: number, to: number): void {
    const last = this.chunks[this.chunks.length - 1];
    if (cursor >= to || !last) return;
    if (!this.extend(last, to, true)) this.pushWhitespace(cursor, to, last);
  }

  /** Splits the whitespace `[start, end)` between `last` (when there is one) and `next`. */
  private placeWhitespace(last: AssembledChunk | undefined, start: number, end: number, next: AssembledChunk): void {
    if (start >= end) return;
    if (!last) {
      if (!this.prepend(next, start)) this.pushWhitespace(start, end, next);
      return;
    }
    const lineBreak = previousLineBreak(this.context.newlineOffsets, end);
    const split = lineBreak >= start ? lineBreak + 1 : start;
    const rest = split > start && this.extend(last, split, true) ? split : start;
    if (rest === end || this.prepend(next, rest)) return;
    if (this.extend(last, end, true)) return;
    if (rest < split && this.prepend(next, split)) {
      this.pushWhitespace(rest, split, next);
      return;
    }
    this.pushWhitespace(rest, end, next);
  }

  /** Extends `chunk` to `end` when the result fits; `isWhitespace` says the added text is whitespace only. */
  private extend(chunk: AssembledChunk, end: number, isWhitespace: boolean): boolean {
    const tokenCount = this.fittingTokenCount(chunk, chunk.start, end, isWhitespace);
    if (tokenCount === undefined) return false;
    chunk.end = end;
    chunk.tokenCount = tokenCount;
    return true;
  }

  /** Extends `chunk` back over the whitespace from `start` when the result fits. */
  private prepend(chunk: AssembledChunk, start: number): boolean {
    const tokenCount = this.fittingTokenCount(chunk, start, chunk.end, true);
    if (tokenCount === undefined) return false;
    chunk.start = start;
    chunk.tokenCount = tokenCount;
    return true;
  }

  /** The token count of `chunk` grown to `[start, end)`, or undefined when that is over the budget. */
  private fittingTokenCount(
    chunk: AssembledChunk,
    start: number,
    end: number,
    addsWhitespace: boolean,
  ): number | undefined {
    const { source, tokenizer, maxTokens, maxChars } = this.context;
    if (end - start > maxChars) return undefined;
    if (addsWhitespace && this.whitespaceCountsNoTokens) return chunk.tokenCount;
    const tokenCount = tokenizer(source.slice(start, end));
    return tokenCount <= maxTokens ? tokenCount : undefined;
  }

  /** The whitespace `[start, end)` as chunks of its own beside `neighbor`, within the budget. */
  private pushWhitespace(start: number, end: number, neighbor: AssembledChunk): void {
    for (const range of packWithinBudget(this.context, start, end)) {
      this.chunks.push({
        start: range.start,
        end: range.end,
        tokenCount: range.tokenCount,
        type: CODE_KIND,
        name: undefined,
        depth: neighbor.depth,
        parent: neighbor.parent,
        isHead: false,
        declaration: undefined,
        joined: undefined,
      });
    }
  }
}

/**
 * Merges each chunk below `minTokens` into one with the sibling chunks after it (the same parent, neither one a head)
 * while the merged text stays within `maxTokens` and `maxChars`. Chunks that tile a source are adjacent, so a merge
 * never skips text. A merged chunk keeps the first one's object, and the returned map gives the chunk each later one
 * merged into.
 */
export function mergeSmallSiblings(
  chunks: readonly AssembledChunk[],
  minTokens: number,
  context: ChunkContext,
): { chunks: AssembledChunk[]; mergedInto: Map<AssembledChunk, AssembledChunk> } {
  const { source, tokenizer, maxTokens, maxChars } = context;
  const merged: AssembledChunk[] = [];
  const mergedInto = new Map<AssembledChunk, AssembledChunk>();
  let index = 0;
  while (index < chunks.length) {
    const current = chunks[index++]!;
    merged.push(current);
    if (current.isHead) continue;
    while (current.tokenCount < minTokens && index < chunks.length) {
      // Whitespace that fit in no chunk stays apart.
      if (current.type === CODE_KIND && !current.tokenCount) break;
      const next = chunks[index]!;
      if (next.isHead || next.parent !== current.parent || next.end - current.start > maxChars) break;
      const tokenCount = tokenizer(source.slice(current.start, next.end));
      if (tokenCount > maxTokens) break;
      current.type = mergedType(current, next);
      current.name ??= next.name;
      current.end = next.end;
      current.tokenCount = tokenCount;
      mergedInto.set(next, current);
      index++;
    }
  }
  return { chunks: merged, mergedInto };
}

/** The type of `current` merged with `next`: both types joined by `+`, except for whitespace of no tokens. */
function mergedType(current: AssembledChunk, next: AssembledChunk): string {
  const nextIsBlank = next.type === CODE_KIND && !next.tokenCount;
  if (nextIsBlank || current.type === next.type) return current.type;
  return `${current.type}+${next.type}`;
}
