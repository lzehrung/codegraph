/**
 * Represents a semantic chunk of code or text, ready for LLM processing or vector embeddings.
 */
export interface Chunk {
  /** Unique identifier for the chunk */
  id: string;
  /** Language identifier (e.g., "javascript", "typescript", "python") */
  languageId: string;
  /** Optional source file path */
  filePath?: string | undefined;
  /** Chunk type (e.g., "function", "class", "method", "import", "misc") */
  type: string;
  /** Symbol name if applicable (e.g., function name, class name) */
  name?: string;
  /** 1-based start line number */
  startLine: number;
  /** 1-based end line number */
  endLine: number;
  /** The chunk content text */
  text: string;
  /** Estimated token count */
  tokenCount: number;
  /** How the chunk was produced; codegraph's chunkers always set it. */
  mode?: ChunkMode;
  /** Set when the file could not be chunked cleanly with its grammar: what happened and why. */
  fallback?: ChunkFallback;
}

/** How codegraph produced a chunk: `grammar` from Tree-sitter declarations, `text` by packing whole lines. */
export type ChunkMode = "grammar" | "text";

/**
 * Why a file could not be chunked cleanly with its grammar:
 * - `parse-error`: the grammar parsed the file with syntax errors, so chunks near them can be missing or mislabeled;
 * - `query-failure`: the grammar or its chunk query could not run, so the file was chunked as text;
 * - `no-grammar`: the file's language has no chunking grammar, so it was chunked as text.
 */
export interface ChunkFallback {
  kind: "parse-error" | "query-failure" | "no-grammar";
  /** What went wrong, such as the line of the first syntax error or the query's error message. */
  reason: string;
}

export interface BlockCandidate {
  kind: string;
  name?: string;
  /** Start offset in JS string index units (UTF-16 code units). */
  startByte: number;
  /** End offset in JS string index units (UTF-16 code units). */
  endByte: number;
  startLine: number;
  endLine: number;
}

export type ChunkCapture = {
  name: string;
  /** Source text of a name capture; empty for every other capture, whose text is never copied. */
  text: string;
  /** Start offset in JS string index units (UTF-16 code units). */
  startByte: number;
  /** End offset in JS string index units (UTF-16 code units). */
  endByte: number;
  startLine: number;
  endLine: number;
  nodeType: string;
};

export type ChunkMatch = {
  captures: ChunkCapture[];
};

export type ChunkTokenizer = (text: string) => number;

/** The default `maxChars` allows this many characters for every token of `maxTokens`. */
export const DEFAULT_MAX_CHARS_PER_TOKEN = 16;

/** How large one chunk may be: `maxTokens` as `tokenizer` counts them, and `maxChars` UTF-16 code units. */
export type ChunkBudget = {
  tokenizer: ChunkTokenizer;
  maxTokens: number;
  maxChars: number;
};

/** Key of the top level for `RangedChunk.parentKey`. */
export const TOP_LEVEL_PARENT_KEY = -1;

/** A chunk with the internal source offsets and nesting used while assembling a file's chunks. */
export type RangedChunk = Chunk & {
  /** Start offset in JS string index units (UTF-16 code units). */
  sourceStart: number;
  /** End offset in JS string index units (UTF-16 code units). */
  sourceEnd: number;
  /** Key of the enclosing declaration block, or `TOP_LEVEL_PARENT_KEY`; merging never crosses it. */
  parentKey: number;
};

/** What every chunk emitted for one source shares. */
export type ChunkContext = ChunkBudget & {
  source: string;
  languageId: string;
  filePath: string | undefined;
  /** Offset of every "\n" in `source`, ascending. */
  newlineOffsets: number[];
};
