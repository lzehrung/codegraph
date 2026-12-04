import { withStableChunkIds } from "./chunk-id.js";
import { collectNewlineOffsets, lineOfOffset, packLines, splitTextWithinBudget } from "./chunk-split.js";
import { estimateTokens } from "./tokenizer.js";
import { DEFAULT_MAX_CHARS_PER_TOKEN, type Chunk, type ChunkBudget, type ChunkTokenizer } from "./types.js";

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
 * budget is split within the line. Blank lines join a neighboring chunk, so no chunk is whitespace
 * only. `minTokens` has no effect.
 *
 * @param opts Text chunking options
 * @returns Array of text chunks
 */
export function chunkTextFile(opts: TextChunkOptions): Chunk[] {
  const { source, filePath, languageId = "text", maxTokens = 400, tokenizer = estimateTokens } = opts;
  const budget: ChunkBudget = {
    tokenizer,
    maxTokens,
    maxChars: opts.maxChars ?? maxTokens * DEFAULT_MAX_CHARS_PER_TOKEN,
  };
  // Empty and whitespace-only sources have no content to chunk.
  if (!/\S/u.test(source)) return [];

  const newlineOffsets = collectNewlineOffsets(source);
  const chunks: Chunk[] = [];
  for (const range of packLines(source, 0, source.length, newlineOffsets, budget)) {
    pushBoundedRange(chunks, source, range.start, range.end, newlineOffsets, languageId, filePath, budget);
  }
  return withStableChunkIds(chunks, languageId, filePath);
}

function pushBoundedRange(
  chunks: Chunk[],
  source: string,
  start: number,
  end: number,
  newlineOffsets: readonly number[],
  languageId: string,
  filePath: string | undefined,
  budget: ChunkBudget,
): void {
  let segmentStart = start;
  for (const segment of splitTextWithinBudget(source.slice(start, end), budget)) {
    const segmentEnd = segmentStart + segment.text.length;
    chunks.push({
      id: "",
      languageId,
      type: "text",
      startLine: lineOfOffset(newlineOffsets, segmentStart),
      endLine: lineOfOffset(newlineOffsets, segmentEnd - 1),
      text: segment.text,
      tokenCount: segment.tokenCount,
      ...(filePath !== undefined ? { filePath } : {}),
      mode: "text",
    });
    segmentStart = segmentEnd;
  }
}
