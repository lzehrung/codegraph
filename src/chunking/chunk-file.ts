import type { LanguageConfig } from "./language-config.js";
import { applyChunkWrappers, collectChunkBlockGroups, type ChunkBlockGroups } from "./chunk-blocks.js";
import { getChunkMatches } from "./chunk-matches.js";
import { withStableChunkIds } from "./chunk-id.js";
import { fillGapsWithMiscChunks, mergeSmallChunks } from "./chunk-merge.js";
import {
  COMMENT_KIND,
  mergeByStart,
  selectDeclarationBlocks,
  standaloneCommentRuns,
  withLeadingItems,
  type SelectedBlock,
} from "./chunk-selection.js";
import {
  collectNewlineOffsets,
  rangedChunk,
  splitLargeBlockSimple,
  splitLargeBlockUsingInnerBlocks,
} from "./chunk-split.js";
import { chunkTextFile } from "./chunk-text-file.js";
import { estimateTokens } from "./tokenizer.js";
import {
  DEFAULT_MAX_CHARS_PER_TOKEN,
  TOP_LEVEL_PARENT_KEY,
  type BlockCandidate,
  type Chunk,
  type ChunkContext,
  type ChunkFallback,
  type ChunkTokenizer,
  type RangedChunk,
} from "./types.js";

export type { Chunk, ChunkFallback, ChunkMode } from "./types.js";

/**
 * Options for semantic code chunking.
 */
export interface ChunkFileOptions {
  /** Language configuration for parsing */
  language: LanguageConfig;
  /** Source code to chunk */
  source: string;
  /** Optional source file path for chunk IDs */
  filePath?: string | undefined;
  /** Minimum tokens per chunk (default: 150). Smaller chunks are merged. */
  minTokens?: number;
  /** Maximum tokens per chunk (default: 400). Larger chunks are split. */
  maxTokens?: number;
  /**
   * Maximum characters (UTF-16 code units) per chunk (default: 16 times `maxTokens`). Larger chunks are
   * split, even text without whitespace.
   */
  maxChars?: number;
  /** Custom token counting function (default: `estimateTokens`) */
  tokenizer?: ChunkTokenizer | undefined;
}

const DEFAULT_MIN_TOKENS = 150;

/**
 * Splits code into semantic chunks using Tree-sitter queries.
 * Nested declarations retain their hierarchical chunks: parents and children are
 * emitted independently. Every source byte is covered by at least one chunk, and
 * no individual chunk text repeats a source span internally. A declaration's chunk
 * holds the decorators, attributes, and comments directly before it.
 *
 * A parent that exceeds `maxTokens` or `maxChars` is split at complete source-line
 * boundaries, while an individual oversized line is split at character boundaries.
 * Child declarations remain available as their own chunks.
 * @param opts Chunking options
 * @returns Array of semantic chunks
 */
export function chunkFile(opts: ChunkFileOptions): Chunk[] {
  const prepared = prepareChunks(opts);
  if (prepared.kind === "text") return prepared.chunks;
  return completeChunks(
    prepared.preliminary,
    opts.minTokens ?? DEFAULT_MIN_TOKENS,
    prepared.context,
    prepared.fallback,
  );
}

/** A file's declaration chunks before gaps are filled and small chunks merged, or its finished text chunks. */
type PreparedChunks =
  | { kind: "text"; chunks: Chunk[] }
  | { kind: "grammar"; preliminary: RangedChunk[]; context: ChunkContext; fallback: ChunkFallback | undefined };

function prepareChunks(opts: ChunkFileOptions): PreparedChunks {
  const { language, source, filePath, maxTokens = 400, tokenizer = estimateTokens } = opts;
  const maxChars = opts.maxChars ?? maxTokens * DEFAULT_MAX_CHARS_PER_TOKEN;
  // Empty and whitespace-only sources have no content to chunk.
  if (!/\S/u.test(source)) return { kind: "text", chunks: [] };

  const matchResult = getChunkMatches(language, source, filePath);
  if (!matchResult.matches) {
    // Without the chunk query, the file chunks as text and the result says why.
    const fallback: ChunkFallback = { kind: "query-failure", reason: matchResult.failure };
    const textChunks = chunkTextFile({ source, filePath, languageId: language.id, maxTokens, maxChars, tokenizer });
    return { kind: "text", chunks: textChunks.map((chunk) => ({ ...chunk, fallback })) };
  }

  const context: ChunkContext = {
    source,
    languageId: language.id,
    filePath,
    tokenizer,
    maxTokens,
    maxChars,
    newlineOffsets: collectNewlineOffsets(source),
  };
  const groups = collectChunkBlockGroups(language, matchResult.matches);
  const fallback = groups.syntaxErrorLines.length ? syntaxErrorFallback(groups.syntaxErrorLines) : undefined;
  const { selected, commentRuns } = selectBlocks(groups, context);
  return {
    kind: "grammar",
    preliminary: preliminaryChunks(selected, commentRuns, groups.innerBlocks, context),
    context,
    fallback,
  };
}

/**
 * The declaration blocks to chunk, each extended over the decorators, attributes and comments directly before it,
 * and the comment runs outside them. The comments inside an anonymous callback stay in the chunk around it.
 */
function selectBlocks(
  groups: ChunkBlockGroups,
  context: ChunkContext,
): { selected: SelectedBlock[]; commentRuns: BlockCandidate[] } {
  const { mainBlocks, callbacks, comments, leading, wrappers } = groups;
  const { source } = context;
  const blocks = applyChunkWrappers(mainBlocks, wrappers);
  const declarations = withLeadingItems(selectDeclarationBlocks(blocks), leading, source);
  const attachableComments = comments.filter((comment) => comment.kind === COMMENT_KIND);
  const documented = withLeadingItems(declarations, mergeByStart(leading, attachableComments), source);
  return { selected: documented, commentRuns: standaloneCommentRuns(comments, documented, source, callbacks) };
}

/** Fills the gaps between `preliminary` chunks, merges the chunks below `minTokens`, and finalizes them. */
function completeChunks(
  preliminary: RangedChunk[],
  minTokens: number,
  context: ChunkContext,
  fallback: ChunkFallback | undefined,
): Chunk[] {
  if (minTokens <= 1) return finalizeChunks(fillGapsWithMiscChunks(preliminary, 1, context), context, fallback);
  const merged = mergeSmallChunks(preliminary, minTokens, context);
  return finalizeChunks(fillGapsWithMiscChunks(merged, minTokens, context), context, fallback);
}

/** The `parse-error` fallback for syntax errors (ERROR or MISSING nodes) on `lines`. */
function syntaxErrorFallback(lines: readonly number[]): ChunkFallback {
  let firstLine = lines[0]!;
  for (const line of lines) firstLine = Math.min(firstLine, line);
  const errors = lines.length === 1 ? "1 syntax error" : `${lines.length} syntax errors`;
  return {
    kind: "parse-error",
    reason: `the grammar found ${errors}, the first on line ${firstLine}; chunks near them can be missing or mislabeled`,
  };
}

/** The chunks of every selected block and comment run, sorted by start (an enclosing chunk before those inside it). */
function preliminaryChunks(
  selected: readonly SelectedBlock[],
  commentRuns: readonly BlockCandidate[],
  innerBlocks: readonly BlockCandidate[],
  context: ChunkContext,
): RangedChunk[] {
  const out: RangedChunk[] = [];
  for (const { block, parentKey } of selected) appendBlockChunks(block, parentKey, innerBlocks, context, out);
  for (const run of commentRuns) appendBlockChunks(run, TOP_LEVEL_PARENT_KEY, [], context, out);
  return out.sort((left, right) => left.sourceStart - right.sourceStart || right.sourceEnd - left.sourceEnd);
}

/** Drops the internal offsets and nesting, marks the chunks as grammar chunks and assigns content-addressed IDs. */
function finalizeChunks(chunks: RangedChunk[], context: ChunkContext, fallback: ChunkFallback | undefined): Chunk[] {
  return withStableChunkIds(
    chunks.map(({ sourceStart: _sourceStart, sourceEnd: _sourceEnd, parentKey: _parentKey, ...chunk }) => ({
      ...chunk,
      mode: "grammar" as const,
      ...(fallback ? { fallback } : {}),
    })),
    context.languageId,
    context.filePath,
  );
}

function appendBlockChunks(
  block: BlockCandidate,
  parentKey: number,
  innerBlocks: readonly BlockCandidate[],
  context: ChunkContext,
  out: RangedChunk[],
): void {
  const text = context.source.slice(block.startByte, block.endByte);
  if (text.length <= context.maxChars) {
    const tokens = context.tokenizer(text);
    if (tokens <= context.maxTokens) {
      out.push(rangedChunk(block, context, parentKey, block.startByte, block.endByte, block.startLine, text, tokens));
      return;
    }
  }

  const innerInRange = collectContainedInnerBlocks(innerBlocks, block);
  if (!innerInRange.length) {
    splitLargeBlockSimple(block, context, parentKey, out);
    return;
  }

  splitLargeBlockUsingInnerBlocks(block, innerInRange, context, parentKey, out);
}

function collectContainedInnerBlocks(
  sortedInnerBlocks: readonly BlockCandidate[],
  block: BlockCandidate,
): BlockCandidate[] {
  let low = 0;
  let high = sortedInnerBlocks.length;
  while (low < high) {
    const mid = (low + high) >> 1;
    if (sortedInnerBlocks[mid]!.startByte <= block.startByte) low = mid + 1;
    else high = mid;
  }

  const innerInRange: BlockCandidate[] = [];
  for (let index = low; index < sortedInnerBlocks.length; index++) {
    const innerBlock = sortedInnerBlocks[index]!;
    if (innerBlock.startByte >= block.endByte) break;
    if (innerBlock.endByte < block.endByte) innerInRange.push(innerBlock);
  }
  return innerInRange;
}
