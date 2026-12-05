import { linkedChunksOfFile } from "./chunk-file.js";
import { withChunkIds } from "./chunk-id.js";
import { chunkTextFile, linkedTextChunks } from "./chunk-text-file.js";
import { errorMessage } from "../util/errors.js";
import { LANG_CONFIGS } from "../bootstrap/tree-sitter-languages.js";
import {
  parseSFC,
  buildSvelteTemplateBlocks,
  scriptLanguageIdForBlock,
  styleLanguageKey,
  templateLanguageKey,
  type SFCBlock,
  type SFCFramework,
} from "../languages/sfc.js";
import { logWithLevel, type LogLevel } from "../logging.js";
import {
  DEFAULT_MAX_CHARS_PER_TOKEN,
  type Chunk,
  type ChunkFallback,
  type ChunkLayout,
  type LinkedChunk,
} from "./types.js";

export interface ChunkSFCOptions {
  source: string;
  filePath?: string | undefined;
  framework: SFCFramework;
  minTokens?: number;
  maxTokens?: number;
  /** Maximum characters (UTF-16 code units) per chunk (default: 16 times `maxTokens`). */
  maxChars?: number;
  tokenizer?: ((text: string) => number) | undefined;
  /** The layout of the chunks of each block chunked with its grammar (default: `partition`); see `chunkFile`. */
  layout?: ChunkLayout | undefined;
  logLevel?: LogLevel;
}

/**
 * Chunks an SFC while covering the whole file: each block's content is chunked with its grammar (or as text), with
 * offsets shifted by the block's start and the block type before each chunk's type, and its tags and the text between
 * blocks are `misc` chunks of kind `code` at depth 0. In the default `partition` layout, every source byte belongs to
 * exactly one chunk.
 */
export function chunkSFCFile(opts: ChunkSFCOptions): Chunk[] {
  const { source, filePath, framework, minTokens = 150, maxTokens = 400, tokenizer, layout, logLevel } = opts;
  const maxChars = opts.maxChars ?? maxTokens * DEFAULT_MAX_CHARS_PER_TOKEN;
  const baseBlocks = parseSFC(source);
  const blocks =
    framework === "svelte" ? [...baseBlocks, ...buildSvelteTemplateBlocks(source, baseBlocks)] : baseBlocks;

  if (!blocks.length) {
    return chunkTextFile({
      source,
      filePath,
      languageId: framework,
      minTokens,
      maxTokens,
      maxChars,
      tokenizer,
    });
  }

  const sortedBlocks = blocks.sort((a, b) => a.startOffset - b.startOffset || b.endOffset - a.endOffset);
  const chunks: LinkedChunk[] = [];

  for (const block of sortedBlocks) {
    const blockChunks = chunkBlock({
      block,
      framework,
      filePath,
      minTokens,
      maxTokens,
      maxChars,
      tokenizer,
      layout,
      ...(logLevel ? { logLevel } : {}),
    });
    for (const chunk of blockChunks) {
      chunk.startLine += block.startLine - 1;
      chunk.endLine += block.startLine - 1;
      chunk.startOffset += block.startOffset;
      chunk.endOffset += block.startOffset;
      chunk.type = `${block.type}:${chunk.type}`;
      chunks.push(chunk);
    }
  }

  // Semantic and text block chunkers cover every byte of non-blank block content.
  // Keep each block's wrappers separate from inter-block text so inserting a
  // preceding block cannot change an unchanged block's content-addressed misc IDs.
  const miscRanges: SourceRange[] = [];
  let coveredUntil = 0;
  for (const block of sortedBlocks) {
    if (block.blockStart < coveredUntil) continue;
    miscRanges.push({ start: coveredUntil, end: block.blockStart });
    if (block.content.trim()) {
      miscRanges.push({ start: block.blockStart, end: block.startOffset });
      miscRanges.push({ start: block.endOffset, end: block.blockEnd });
    } else {
      miscRanges.push({ start: block.blockStart, end: block.blockEnd });
    }
    coveredUntil = block.blockEnd;
  }
  miscRanges.push({ start: coveredUntil, end: source.length });
  for (const range of joinWhitespaceRanges(source, miscRanges)) {
    appendMiscChunks(chunks, source, range, framework, filePath, { minTokens, maxTokens, maxChars, tokenizer });
  }

  const sortedChunks = chunks.sort(
    (left, right) => left.startOffset - right.startOffset || right.endOffset - left.endOffset,
  );
  return withChunkIds(sortedChunks, framework, filePath);
}

type SourceRange = { start: number; end: number };

/**
 * Joins each whitespace-only range to the adjacent range before it (the previous block's closing tag),
 * or after it at the start of the file, so no misc chunk holds only whitespace.
 */
function joinWhitespaceRanges(source: string, ranges: readonly SourceRange[]): SourceRange[] {
  const joined: SourceRange[] = [];
  let pendingStart = -1;
  for (const range of ranges) {
    if (range.end <= range.start) continue;
    const previous = joined[joined.length - 1];
    if (!/\S/u.test(source.slice(range.start, range.end))) {
      if (previous && previous.end === range.start) previous.end = range.end;
      else if (pendingStart < 0) pendingStart = range.start;
      continue;
    }
    const start = pendingStart >= 0 ? pendingStart : range.start;
    pendingStart = -1;
    joined.push({ start, end: range.end });
  }
  if (pendingStart >= 0) joined.push({ start: pendingStart, end: source.length });
  return joined;
}

function appendMiscChunks(
  chunks: LinkedChunk[],
  source: string,
  range: SourceRange,
  framework: SFCFramework,
  filePath: string | undefined,
  sizes: { minTokens: number; maxTokens: number; maxChars: number; tokenizer: ((text: string) => number) | undefined },
): void {
  if (range.end <= range.start) return;
  const startLine = lineForOffset(source, range.start);
  const gapChunks = linkedTextChunks({
    source: source.slice(range.start, range.end),
    filePath,
    languageId: framework,
    ...sizes,
  });
  for (const chunk of gapChunks) {
    chunk.startLine += startLine - 1;
    chunk.endLine += startLine - 1;
    chunk.startOffset += range.start;
    chunk.endOffset += range.start;
    chunk.type = "misc";
    chunk.kind = "code";
    chunks.push(chunk);
  }
}

function lineForOffset(source: string, offset: number): number {
  let line = 1;
  for (let index = 0; index < offset; index++) {
    if (source[index] === "\n") line++;
  }
  return line;
}

function chunkBlock(opts: {
  block: SFCBlock;
  framework: SFCFramework;
  filePath?: string | undefined;
  minTokens: number;
  maxTokens: number;
  maxChars: number;
  tokenizer?: ((text: string) => number) | undefined;
  layout: ChunkLayout | undefined;
  logLevel?: LogLevel;
}): LinkedChunk[] {
  const { block, framework, filePath, minTokens, maxTokens, maxChars, tokenizer, layout, logLevel } = opts;

  if (!block.content.trim()) {
    return [];
  }

  const textOptions = { framework, filePath, minTokens, maxTokens, maxChars, tokenizer };
  const languageKey = selectLanguageKey(block, framework);
  const config = languageKey ? LANG_CONFIGS[languageKey] : undefined;
  if (!config) {
    const fallback: ChunkFallback = {
      kind: "no-grammar",
      reason: `the ${framework} ${block.type} block has no chunking grammar; chunked as text`,
    };
    return chunkTextBlock(block, textOptions, fallback);
  }

  try {
    return linkedChunksOfFile({
      language: config,
      source: block.content,
      filePath,
      minTokens,
      maxTokens,
      maxChars,
      tokenizer,
      layout,
    });
  } catch (error) {
    logWithLevel(logLevel, "warn", `Warning: Semantic chunking failed for ${framework} ${block.type} block:`, error);
    const fallback: ChunkFallback = {
      kind: "query-failure",
      reason: `semantic chunking failed: ${errorMessage(error)}`,
    };
    return chunkTextBlock(block, textOptions, fallback);
  }
}

function selectLanguageKey(block: SFCBlock, framework: SFCFramework): string | null {
  if (block.type === "script") {
    const langId = scriptLanguageIdForBlock(block);
    if (langId === "ts") return "typescript";
    if (langId === "tsx") return "tsx";
    return "javascript";
  }
  if (block.type === "style") {
    const styleKey = styleLanguageKey(block);
    if (!styleKey) return null;
    return styleKey;
  }
  if (block.type === "template") {
    return templateLanguageKey(framework);
  }
  return null;
}

function chunkTextBlock(
  block: SFCBlock,
  opts: {
    framework: SFCFramework;
    filePath?: string | undefined;
    minTokens: number;
    maxTokens: number;
    maxChars: number;
    tokenizer?: ((text: string) => number) | undefined;
  },
  fallback: ChunkFallback,
): LinkedChunk[] {
  const { framework, filePath, minTokens, maxTokens, maxChars, tokenizer } = opts;
  const languageId = `${framework}-${block.type}`;
  return linkedTextChunks(
    {
      source: block.content,
      filePath,
      languageId,
      minTokens,
      maxTokens,
      maxChars,
      tokenizer,
    },
    fallback,
  );
}
