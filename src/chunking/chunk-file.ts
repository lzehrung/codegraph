import type { LanguageConfig } from "./language-config.js";
import { assemblePieces, mergeSmallSiblings, type AssembledChunk } from "./chunk-assembly.js";
import { applyChunkWrappers, collectChunkBlockGroups, type ChunkBlockGroups } from "./chunk-blocks.js";
import { withChunkIds } from "./chunk-id.js";
import { getChunkMatches } from "./chunk-matches.js";
import { nestedOverlays } from "./chunk-nested.js";
import { partitionPieces } from "./chunk-partition.js";
import {
  buildDeclarationTree,
  COMMENT_KIND,
  mergeByStart,
  selectDeclarationBlocks,
  withLeadingItems,
  type DeclarationNode,
} from "./chunk-selection.js";
import { collectNewlineOffsets, lineOfOffset } from "./chunk-split.js";
import { linkedTextChunks } from "./chunk-text-file.js";
import { estimateTokens } from "./tokenizer.js";
import {
  DEFAULT_MAX_CHARS_PER_TOKEN,
  type Chunk,
  type ChunkContext,
  type ChunkFallback,
  type ChunkLayout,
  type ChunkTokenizer,
  type LinkedChunk,
} from "./types.js";

export type { Chunk, ChunkFallback, ChunkKind, ChunkLayout, ChunkMode } from "./types.js";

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
  /** Minimum tokens per chunk (default: 150). Smaller chunks are merged with the sibling chunks after them. */
  minTokens?: number;
  /** Maximum tokens per chunk (default: 400). Larger declarations are split. */
  maxTokens?: number;
  /**
   * Maximum characters (UTF-16 code units) per chunk (default: 16 times `maxTokens`). Larger chunks are
   * split, even text without whitespace.
   */
  maxChars?: number;
  /** Custom token counting function (default: `estimateTokens`) */
  tokenizer?: ChunkTokenizer | undefined;
  /**
   * `partition` (default) returns chunks that never overlap; `nested` also returns each declaration inside a whole
   * chunk as an overlapping chunk of its own.
   */
  layout?: ChunkLayout | undefined;
}

const DEFAULT_MIN_TOKENS = 150;

/**
 * Splits code into semantic chunks using Tree-sitter queries.
 *
 * By default the chunks partition the source: every byte belongs to exactly one chunk. A declaration that fits
 * `maxTokens` and `maxChars` is one chunk, with the decorators, attributes, and comments directly before it. A larger
 * declaration with declarations inside it is split into its head (its start up to its first member) and its
 * members, which sit one level deeper (`depth`, `parentId`); a larger declaration without members is split at
 * complete source lines, and a single oversized line within the line. `layout: "nested"` also returns every
 * declaration inside a whole chunk as an overlapping chunk of its own.
 * @param opts Chunking options
 * @returns Array of semantic chunks
 */
export function chunkFile(opts: ChunkFileOptions): Chunk[] {
  return withChunkIds(linkedChunksOfFile(opts), opts.language.id, opts.filePath);
}

/** The chunks of `chunkFile` before their IDs are assigned, linked to their parents, in source order. */
export function linkedChunksOfFile(opts: ChunkFileOptions): LinkedChunk[] {
  const { language, source, filePath, maxTokens = 400, tokenizer = estimateTokens, layout = "partition" } = opts;
  const maxChars = opts.maxChars ?? maxTokens * DEFAULT_MAX_CHARS_PER_TOKEN;
  // Empty and whitespace-only sources have no content to chunk.
  if (!/\S/u.test(source)) return [];

  const matchResult = getChunkMatches(language, source, filePath);
  if (!matchResult.matches) {
    // Without the chunk query, the file chunks as text and the result says why.
    const fallback: ChunkFallback = { kind: "query-failure", reason: matchResult.failure };
    return linkedTextChunks({ source, filePath, languageId: language.id, maxTokens, maxChars, tokenizer }, fallback);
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
  const pieces = partitionPieces(declarationTree(groups, source), context);
  const partition = assemblePieces(pieces, 0, source.length, context);
  // Overlays come from the chunks before merging, which they never join.
  const overlays = layout === "nested" ? nestedOverlays(partition, context) : [];
  const { chunks, mergedInto } = mergeSmallSiblings(partition, opts.minTokens ?? DEFAULT_MIN_TOKENS, context);
  if (!overlays.length) return linkChunks(chunks, context, fallback, new Set());
  for (const overlay of overlays) {
    const mergedParent = overlay.parent && mergedInto.get(overlay.parent);
    if (mergedParent) overlay.parent = mergedParent;
  }
  const ordered = [...chunks, ...overlays].sort((left, right) => left.start - right.start || right.end - left.end);
  return linkChunks(ordered, context, fallback, new Set(overlays));
}

/**
 * The declaration tree of a file: each declaration extended over the decorators, attributes and comments directly
 * before it, with the comment runs inside it. The comments inside an anonymous callback stay in the chunk around it.
 */
function declarationTree(groups: ChunkBlockGroups, source: string): DeclarationNode {
  const { mainBlocks, callbacks, comments, leading, wrappers } = groups;
  const blocks = applyChunkWrappers(mainBlocks, wrappers);
  const declarations = withLeadingItems(selectDeclarationBlocks(blocks), leading, source);
  const attachableComments = comments.filter((comment) => comment.kind === COMMENT_KIND);
  const documented = withLeadingItems(declarations, mergeByStart(leading, attachableComments), source);
  return buildDeclarationTree(documented, comments, callbacks, source);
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

/**
 * `chunks` as grammar chunks with their text, lines and offsets, linked to their parents, with the `nested` layout's
 * `overlays` among them marked.
 */
function linkChunks(
  chunks: readonly AssembledChunk[],
  context: ChunkContext,
  fallback: ChunkFallback | undefined,
  overlays: ReadonlySet<AssembledChunk>,
): LinkedChunk[] {
  const { source, newlineOffsets, languageId, filePath } = context;
  const linked = new Map<AssembledChunk, LinkedChunk>();
  const result = chunks.map((chunk): LinkedChunk => {
    const { type, kind, name, names } = chunk.label;
    const linkedChunk: LinkedChunk = {
      languageId,
      ...(filePath !== undefined ? { filePath } : {}),
      type,
      kind,
      ...(name !== undefined ? { name } : {}),
      // Each chunk owns its list, so changing one chunk's names leaves the others alone.
      names: [...names],
      startLine: lineOfOffset(newlineOffsets, chunk.start),
      endLine: lineOfOffset(newlineOffsets, chunk.end - 1),
      text: source.slice(chunk.start, chunk.end),
      tokenCount: chunk.tokenCount,
      mode: "grammar",
      ...(fallback ? { fallback } : {}),
      startOffset: chunk.start,
      endOffset: chunk.end,
      depth: chunk.depth,
      parent: undefined,
      overlay: overlays.has(chunk),
    };
    linked.set(chunk, linkedChunk);
    return linkedChunk;
  });
  for (let index = 0; index < chunks.length; index++) {
    const parent = chunks[index]!.parent;
    if (parent) result[index]!.parent = linked.get(parent);
  }
  return result;
}
