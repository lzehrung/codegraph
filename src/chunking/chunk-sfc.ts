import type { Chunk, ChunkFallback } from "./chunk-file.js";
import { chunkFile } from "./chunk-file.js";
import { chunkTextFile } from "./chunk-text-file.js";
import { errorMessage } from "../util/errors.js";
import { withStableChunkIds } from "./chunk-id.js";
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
import { DEFAULT_MAX_CHARS_PER_TOKEN } from "./types.js";

export interface ChunkSFCOptions {
  source: string;
  filePath?: string | undefined;
  framework: SFCFramework;
  minTokens?: number;
  maxTokens?: number;
  /** Maximum characters (UTF-16 code units) per chunk (default: 16 times `maxTokens`). */
  maxChars?: number;
  tokenizer?: ((text: string) => number) | undefined;
  logLevel?: LogLevel;
}

/**
 * Chunks an SFC while preserving whole-file coverage: every source byte belongs
 * to at least one semantic block chunk or bounded misc chunk.
 */
export function chunkSFCFile(opts: ChunkSFCOptions): Chunk[] {
  const { source, filePath, framework, minTokens = 150, maxTokens = 400, tokenizer, logLevel } = opts;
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
  const chunks: Chunk[] = [];

  for (const block of sortedBlocks) {
    const blockChunks = chunkBlock({
      block,
      framework,
      filePath,
      minTokens,
      maxTokens,
      maxChars,
      tokenizer,
      ...(logLevel ? { logLevel } : {}),
    });
    for (const chunk of blockChunks) {
      chunks.push({
        ...chunk,
        id: "",
        startLine: chunk.startLine + block.startLine - 1,
        endLine: chunk.endLine + block.startLine - 1,
        type: `${block.type}:${chunk.type}`,
        filePath: filePath ?? chunk.filePath,
      });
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

  const sortedChunks = chunks.sort((left, right) => left.startLine - right.startLine || left.endLine - right.endLine);
  return withStableChunkIds(sortedChunks, framework, filePath);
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
  chunks: Chunk[],
  source: string,
  range: SourceRange,
  framework: SFCFramework,
  filePath: string | undefined,
  sizes: { minTokens: number; maxTokens: number; maxChars: number; tokenizer: ((text: string) => number) | undefined },
): void {
  if (range.end <= range.start) return;
  const startLine = lineForOffset(source, range.start);
  const gapChunks = chunkTextFile({
    source: source.slice(range.start, range.end),
    filePath,
    languageId: framework,
    ...sizes,
  });
  for (const chunk of gapChunks) {
    chunks.push({
      ...chunk,
      id: "",
      startLine: chunk.startLine + startLine - 1,
      endLine: chunk.endLine + startLine - 1,
      type: "misc",
      filePath: filePath ?? chunk.filePath,
    });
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
  logLevel?: LogLevel;
}): Chunk[] {
  const { block, framework, filePath, minTokens, maxTokens, maxChars, tokenizer, logLevel } = opts;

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
    return chunkTextBlock(block, textOptions).map((chunk) => ({ ...chunk, fallback }));
  }

  try {
    return chunkFile({
      language: config,
      source: block.content,
      filePath,
      minTokens,
      maxTokens,
      maxChars,
      tokenizer,
    });
  } catch (error) {
    logWithLevel(logLevel, "warn", `Warning: Semantic chunking failed for ${framework} ${block.type} block:`, error);
    const fallback: ChunkFallback = {
      kind: "query-failure",
      reason: `semantic chunking failed: ${errorMessage(error)}`,
    };
    return chunkTextBlock(block, textOptions).map((chunk) => ({ ...chunk, fallback }));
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
): Chunk[] {
  const { framework, filePath, minTokens, maxTokens, maxChars, tokenizer } = opts;
  const languageId = `${framework}-${block.type}`;
  const textChunks = chunkTextFile({
    source: block.content,
    filePath,
    languageId,
    minTokens,
    maxTokens,
    maxChars,
    tokenizer,
  });
  return textChunks;
}
