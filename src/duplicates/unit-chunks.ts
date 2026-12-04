/**
 * The chunks duplicate detection compares. Duplicate units keep the chunk selection codegraph used before chunk
 * output changed to whole declarations, so duplicate units and their fingerprints stay stable: the block patterns of
 * `DUPLICATE_UNIT_QUERIES`, a chunk for each comment outside every block, misc chunks for the source between blocks,
 * merging of small chunks, and line splitting by tokens alone. The chunks of `chunkFile` and search live in
 * `src/chunking/` and follow their own rules.
 */
import { chunkLanguageKey } from "../bootstrap/tree-sitter-languages.js";
import { withStableChunkIds } from "../chunking/chunk-id.js";
import type { BlockCandidate, Chunk, ChunkCapture, ChunkMatch } from "../chunking/types.js";
import { countDuplicateTokens } from "../duplicate-token-normalization.js";
import { supportById } from "../languages.js";
import { buildByteMap, stringIndexForByte, type ByteToStringIndexMap } from "../native/byte-index.js";
import { getNativeSingleQueryExecution, type NativeMatch } from "../native/tree-sitter-native.js";
import { DUPLICATE_UNIT_QUERIES } from "./unit-chunk-queries.js";
import {
  countLineBreaks,
  endLineForText,
  fillGapsWithMiscChunks,
  lineRanges,
  mergeSmallChunks,
  splitLargeBlockSimple,
  splitTextWithinTokenBudget,
  type RangedUnitChunk,
} from "./unit-chunk-ranges.js";

const NAME_CAPTURE = "chunk.name";
const BLOCK_CAPTURE_PREFIX = "chunk.block.";
const COMMENT_CAPTURES = ["chunk.comment", "chunk.docstring"];

/** The chunks of one file that duplicate detection compares. */
export type DuplicateChunks = {
  /** Chunks at `minTokens`: the units that find clones below and across declarations. */
  chunks: Chunk[];
  /** Chunks at `minTokens` 1, which symbol units match against. */
  symbolChunks: Chunk[];
};

/** A source to chunk for duplicate units. */
export interface DuplicateChunkOptions {
  /** Codegraph language id of the source, such as `ts`. */
  languageId: string;
  source: string;
  filePath?: string | undefined;
  /** Chunks below this many duplicate tokens merge with the chunks after them. */
  minTokens: number;
  /** Chunks above this many duplicate tokens are split. */
  maxTokens: number;
}

const queryTextByLanguageKey = new Map<string, string>();

/** The duplicate unit query of a chunk language key (`LANG_CONFIGS` key), or undefined without one. */
function duplicateUnitQueryText(languageKey: string): string | undefined {
  const cached = queryTextByLanguageKey.get(languageKey);
  if (cached !== undefined) return cached;
  const patterns = DUPLICATE_UNIT_QUERIES[languageKey];
  if (!patterns) return undefined;
  const queryText = patterns.join("\n");
  queryTextByLanguageKey.set(languageKey, queryText);
  return queryText;
}

/** Whether duplicate detection chunks a language's files with its grammar rather than as text. */
export function hasDuplicateUnitQuery(languageId: string): boolean {
  return duplicateUnitQueryText(chunkLanguageKey(languageId)) !== undefined;
}

/**
 * The duplicate unit chunks of a source file with a grammar. Nested declarations keep chunks of their own, and every
 * source byte is in a chunk.
 */
export function chunkFileForDuplicates(opts: DuplicateChunkOptions): DuplicateChunks {
  const { source, filePath, minTokens, maxTokens } = opts;
  const languageKey = chunkLanguageKey(opts.languageId);
  const tokenizer = countDuplicateTokens;
  const matches = getUnitChunkMatches(opts.languageId, duplicateUnitQueryText(languageKey), source);
  const newlineOffsets = collectNewlineOffsets(source);
  const { mainBlocks, comments } = collectUnitBlockGroups(matches);
  const selectedBlocks = selectMainBlocks(mainBlocks);
  const preliminaryChunks: RangedUnitChunk[] = [];

  for (const block of selectedBlocks) {
    appendBlockChunks(block, source, maxTokens, preliminaryChunks, languageKey, filePath);
  }

  for (const comment of selectStandaloneComments(comments, selectedBlocks)) {
    appendBlockChunks(comment, source, maxTokens, preliminaryChunks, languageKey, filePath);
  }

  preliminaryChunks.sort((left, right) => left.sourceStart - right.sourceStart || right.sourceEnd - left.sourceEnd);

  if (minTokens <= 1) {
    const completeChunks = fillGapsWithMiscChunks(
      preliminaryChunks,
      source,
      languageKey,
      filePath,
      tokenizer,
      1,
      maxTokens,
      newlineOffsets,
    );
    const chunks = withStableChunkIds(withoutOffsets(completeChunks), languageKey, filePath);
    return { chunks, symbolChunks: chunks };
  }

  const completeSymbolChunks = fillGapsWithMiscChunks(
    preliminaryChunks,
    source,
    languageKey,
    filePath,
    tokenizer,
    1,
    maxTokens,
    newlineOffsets,
  );
  const symbolChunks = withStableChunkIds(withoutOffsets(completeSymbolChunks), languageKey, filePath);

  const mergedChunks = mergeSmallChunks([...preliminaryChunks], minTokens, maxTokens, tokenizer);
  const completeChunks = fillGapsWithMiscChunks(
    mergedChunks,
    source,
    languageKey,
    filePath,
    tokenizer,
    minTokens,
    maxTokens,
    newlineOffsets,
  );
  const chunks = withStableChunkIds(withoutOffsets(completeChunks), languageKey, filePath);

  return { chunks, symbolChunks };
}

/**
 * The duplicate unit chunks of a text file (JSON, YAML, configuration): whole lines packed up to `maxTokens`, and a
 * line over the budget split at token boundaries.
 */
export function chunkTextForDuplicates(opts: Omit<DuplicateChunkOptions, "minTokens">): Chunk[] {
  const { source, filePath, languageId, maxTokens } = opts;
  const tokenizer = countDuplicateTokens;
  if (!source.length) return [];

  const chunks: Chunk[] = [];
  let currentStart = -1;
  let currentEnd = -1;
  let currentStartLine = 1;
  let currentTokens = 0;

  const flush = () => {
    if (currentStart === -1) return;
    pushBoundedTextRange(chunks, source, currentStart, currentEnd, currentStartLine, languageId, filePath, maxTokens);
    currentStart = -1;
    currentEnd = -1;
    currentTokens = 0;
  };

  for (const line of lineRanges(source, 0, source.length, 1)) {
    const lineTokens = tokenizer(source.slice(line.start, line.end));
    if (lineTokens > maxTokens) {
      flush();
      pushBoundedTextRange(chunks, source, line.start, line.end, line.startLine, languageId, filePath, maxTokens);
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
  return withStableChunkIds(chunks, languageId, filePath);
}

function pushBoundedTextRange(
  chunks: Chunk[],
  source: string,
  start: number,
  end: number,
  startLine: number,
  languageId: string,
  filePath: string | undefined,
  maxTokens: number,
): void {
  const tokenizer = countDuplicateTokens;
  const text = source.slice(start, end);
  const tokenCount = tokenizer(text);
  if (tokenCount <= maxTokens) {
    chunks.push({
      id: "",
      languageId,
      type: "text",
      startLine,
      endLine: endLineForText(startLine, text),
      text,
      tokenCount,
      ...(filePath !== undefined ? { filePath } : {}),
    });
    return;
  }

  let segmentStartLine = startLine;
  for (const segment of splitTextWithinTokenBudget(text, tokenizer, maxTokens)) {
    chunks.push({
      id: "",
      languageId,
      type: "text",
      startLine: segmentStartLine,
      endLine: endLineForText(segmentStartLine, segment),
      text: segment,
      tokenCount: tokenizer(segment),
      ...(filePath !== undefined ? { filePath } : {}),
    });
    segmentStartLine += countLineBreaks(segment);
  }
}

function withoutOffsets(chunks: readonly RangedUnitChunk[]): Chunk[] {
  return chunks.map(({ sourceStart: _sourceStart, sourceEnd: _sourceEnd, ...chunk }) => chunk);
}

/** The matches of a duplicate unit query, or none when the language has no grammar or the query cannot run. */
function getUnitChunkMatches(languageId: string, queryText: string | undefined, source: string): ChunkMatch[] {
  const support = supportById(languageId);
  if (!support || queryText === undefined) return [];
  // Only names are read as text, so no other capture's text is copied.
  const nativeExecution = getNativeSingleQueryExecution(source, support, queryText, [NAME_CAPTURE]);
  if (!nativeExecution.matches) return [];
  // Native Tree-sitter indexes are UTF-8 bytes; JS String.slice uses UTF-16 units.
  const byteMap = buildByteMap(source);
  return nativeExecution.matches.map((match) => toChunkMatchFromNative(match, byteMap));
}

function toChunkMatchFromNative(match: NativeMatch, byteMap: ByteToStringIndexMap): ChunkMatch {
  return {
    captures: match.captures.map((capture) => ({
      name: capture.name,
      text: capture.text,
      startByte: stringIndexForByte(byteMap, capture.start.index),
      endByte: stringIndexForByte(byteMap, capture.end.index),
      startLine: capture.start.row + 1,
      endLine: capture.end.row + 1,
      nodeType: capture.nodeType,
    })),
  };
}

/** Each match's block, the last block capture of the match, named by its name capture; and every comment. */
function collectUnitBlockGroups(matches: ChunkMatch[]): { mainBlocks: BlockCandidate[]; comments: BlockCandidate[] } {
  const mainBlocks: BlockCandidate[] = [];
  const comments: BlockCandidate[] = [];

  for (const match of matches) {
    let nameCapture: ChunkCapture | undefined;
    let blockCapture: ChunkCapture | undefined;
    let blockKind: string | undefined;

    for (const capture of match.captures) {
      const { name } = capture;

      if (name === NAME_CAPTURE) {
        nameCapture = capture;
      }

      if (COMMENT_CAPTURES.includes(name)) {
        comments.push({
          kind: name === "chunk.docstring" ? "docstring" : "comment",
          startByte: capture.startByte,
          endByte: capture.endByte,
          startLine: capture.startLine,
          endLine: capture.endLine,
        });
      }

      if (name.startsWith(BLOCK_CAPTURE_PREFIX)) {
        blockCapture = capture;
        blockKind = name.slice(BLOCK_CAPTURE_PREFIX.length) || capture.nodeType;
      }
    }

    if (blockCapture) {
      const candidate: BlockCandidate = {
        kind: blockKind ?? "block",
        startByte: blockCapture.startByte,
        endByte: blockCapture.endByte,
        startLine: blockCapture.startLine,
        endLine: blockCapture.endLine,
      };

      if (nameCapture) {
        candidate.name = nameCapture.text;
      }

      mainBlocks.push(candidate);
    }
  }

  mainBlocks.sort((a, b) => a.startByte - b.startByte || a.endByte - b.endByte);
  comments.sort((a, b) => a.startByte - b.startByte || a.endByte - b.endByte);

  return { mainBlocks, comments };
}

function appendBlockChunks(
  block: BlockCandidate,
  source: string,
  maxTokens: number,
  out: RangedUnitChunk[],
  languageId: string,
  filePath: string | undefined,
): void {
  const tokenizer = countDuplicateTokens;
  const text = source.slice(block.startByte, block.endByte);
  const tokens = tokenizer(text);

  if (tokens <= maxTokens) {
    out.push({
      id: "",
      languageId,
      type: block.kind,
      startLine: block.startLine,
      endLine: block.endLine,
      text,
      tokenCount: tokens,
      sourceStart: block.startByte,
      sourceEnd: block.endByte,
      ...(filePath !== undefined ? { filePath } : {}),
      ...(block.name !== undefined ? { name: block.name } : {}),
    });
    return;
  }

  splitLargeBlockSimple(block, source, tokenizer, maxTokens, out, languageId, filePath);
}

/** Every block of the block tree in source order, parents before their children; a block that crosses another is dropped. */
function selectMainBlocks(mainBlocks: BlockCandidate[]): BlockCandidate[] {
  const nodes = buildBlockTree(mainBlocks);
  const selected: BlockCandidate[] = [];

  const visit = (node: BlockNode) => {
    selected.push(node.block);
    for (const child of node.children) {
      visit(child);
    }
  };

  for (const node of nodes) {
    visit(node);
  }

  return selected;
}

type BlockNode = {
  block: BlockCandidate;
  children: BlockNode[];
};

function buildBlockTree(mainBlocks: BlockCandidate[]): BlockNode[] {
  const sortedBlocks = deduplicateBlocks(mainBlocks).sort(
    (left, right) => left.startByte - right.startByte || right.endByte - left.endByte,
  );
  const roots: BlockNode[] = [];
  const stack: BlockNode[] = [];

  for (const block of sortedBlocks) {
    while (stack.length && stack[stack.length - 1]!.block.endByte <= block.startByte) {
      stack.pop();
    }

    const parent = stack[stack.length - 1];
    const node: BlockNode = { block, children: [] };
    if (parent && block.endByte <= parent.block.endByte) {
      parent.children.push(node);
      stack.push(node);
      continue;
    }

    if (parent && block.startByte < parent.block.endByte) {
      continue;
    }

    roots.push(node);
    stack.push(node);
  }

  return roots;
}

function deduplicateBlocks(blocks: BlockCandidate[]): BlockCandidate[] {
  const byRange = new Map<string, BlockCandidate>();

  for (const block of blocks) {
    const key = `${block.startByte}:${block.endByte}`;
    const existing = byRange.get(key);
    if (!existing || (!existing.name && block.name) || (existing.name === block.name && block.kind < existing.kind)) {
      byRange.set(key, block);
    }
  }

  return [...byRange.values()];
}

/** The comments outside every selected block, each a chunk of its own; of overlapping comments, the first. */
function selectStandaloneComments(comments: BlockCandidate[], selectedBlocks: BlockCandidate[]): BlockCandidate[] {
  const selectedComments: BlockCandidate[] = [];

  for (const comment of deduplicateBlocks(comments)) {
    if (selectedBlocks.some((block) => block.startByte <= comment.startByte && comment.endByte <= block.endByte)) {
      continue;
    }

    const previous = selectedComments[selectedComments.length - 1];
    if (previous && comment.startByte < previous.endByte) continue;
    selectedComments.push(comment);
  }

  return selectedComments;
}

function collectNewlineOffsets(source: string): number[] {
  const newlineOffsets: number[] = [];
  for (let index = 0; index < source.length; index++) {
    if (source[index] === "\n") newlineOffsets.push(index);
  }
  return newlineOffsets;
}
