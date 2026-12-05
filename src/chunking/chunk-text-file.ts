import { withChunkIds } from "./chunk-id.js";
import { collectNewlineOffsets, lineOfOffset, packWithinBudget } from "./chunk-split.js";
import { estimateTokens } from "./tokenizer.js";
import {
  DEFAULT_MAX_CHARS_PER_TOKEN,
  type Chunk,
  type ChunkFallback,
  type ChunkTokenizer,
  type LinkedChunk,
} from "./types.js";

/**
 * Options for text file chunking (JSON, YAML, config files, etc.).
 */
export interface TextChunkOptions {
  /** Text content to chunk */
  source: string;
  /** Optional source file path for chunk IDs */
  filePath?: string | undefined;
  /** Language identifier (e.g., "json", "yaml", "text") */
  languageId?: string;
  /**
   * Accepted for symmetry with `chunkFile` and ignored: text chunking packs whole lines until the next
   * line would exceed `maxTokens`, so every chunk except the last is already as large as the budget allows.
   */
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

/**
 * Splits text files into chunks respecting token budgets.
 * Useful for JSON, YAML, configuration files, and other non-code text content.
 * Whole lines are packed into each chunk up to `maxTokens` and `maxChars`; a single line over the
 * budget is split within the line. Every byte belongs to exactly one chunk, and blank lines join a
 * neighboring chunk, so no chunk is whitespace only. `minTokens` has no effect.
 *
 * @param opts Text chunking options
 * @returns Array of text chunks
 */
export function chunkTextFile(opts: TextChunkOptions): Chunk[] {
  return withChunkIds(linkedTextChunks(opts), opts.languageId ?? "text", opts.filePath);
}

/** The chunks of `chunkTextFile` before their IDs are assigned, each with `fallback` when one is given. */
export function linkedTextChunks(opts: TextChunkOptions, fallback?: ChunkFallback): LinkedChunk[] {
  const { source, filePath, languageId = "text", maxTokens = 400, tokenizer = estimateTokens } = opts;
  // Empty and whitespace-only sources have no content to chunk.
  if (!/\S/u.test(source)) return [];

  const newlineOffsets = collectNewlineOffsets(source);
  const maxChars = opts.maxChars ?? maxTokens * DEFAULT_MAX_CHARS_PER_TOKEN;
  const context = { source, newlineOffsets, tokenizer, maxTokens, maxChars };
  return packWithinBudget(context, 0, source.length).map(
    (range): LinkedChunk => ({
      languageId,
      type: "text",
      kind: "text",
      names: [],
      startLine: lineOfOffset(newlineOffsets, range.start),
      endLine: lineOfOffset(newlineOffsets, range.end - 1),
      text: source.slice(range.start, range.end),
      tokenCount: range.tokenCount,
      ...(filePath !== undefined ? { filePath } : {}),
      mode: "text",
      ...(fallback ? { fallback } : {}),
      startOffset: range.start,
      endOffset: range.end,
      depth: 0,
      parent: undefined,
      overlay: false,
    }),
  );
}
