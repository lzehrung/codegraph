/**
 * The normalized kinds of chunks, the same in every language. A function or variable declared directly inside a
 * class, struct, interface, enum or impl is a `method` or `property`; `code` is text outside every declaration,
 * `comment` a comment run, and `text` a chunk packed from lines without a grammar.
 */
export const CHUNK_KINDS = [
  "function",
  "method",
  "class",
  "struct",
  "interface",
  "enum",
  "type",
  "impl",
  "module",
  "variable",
  "property",
  "macro",
  "import",
  "rule",
  "element",
  "statement",
  "block",
  "comment",
  "code",
  "text",
] as const;

/** A chunk's normalized kind: one of `CHUNK_KINDS`. */
export type ChunkKind = (typeof CHUNK_KINDS)[number];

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
  /**
   * The language's label for the chunk (e.g., "function", "module_var", "misc"); a chunk merged from several by
   * `minTokens` joins their labels with `+`. Chunk IDs hash it.
   */
  type: string;
  /** Normalized kind, the same in every language (`CHUNK_KINDS`). Codegraph's chunkers always set it. */
  kind?: ChunkKind;
  /** Name of the declaration the chunk holds; absent when it holds none or several (see `names`). */
  name?: string;
  /**
   * Every name the chunk's own declarations bind, in source order without repeats: the bindings of a statement that
   * binds several names, the declarations of a merged chunk, and none for code, comments and text. A declaration of
   * one name gives it to its head and every piece; a piece of a split declaration that binds several lists only the
   * names whose token lies in it. Declarations nested in a whole chunk are not listed. Always set by codegraph.
   */
  names?: string[];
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
  /**
   * Where the chunk text starts in the source string, in UTF-16 code units (JavaScript string indices; a byte-order
   * mark is offset 0), so `source.slice(startOffset, endOffset) === text`. Codegraph's chunkers always set it.
   */
  startOffset?: number;
  /** Where the chunk text ends in the source string, exclusive, in UTF-16 code units. Always set by codegraph. */
  endOffset?: number;
  /**
   * How many declarations enclose the chunk, not counting the one the chunk starts; 0 at file level. Always set by
   * codegraph.
   */
  depth?: number;
  /**
   * ID of the chunk where the enclosing declaration starts: its head when the declaration is split, or its whole
   * chunk in the `nested` layout. Absent at depth 0.
   */
  parentId?: string;
}

/**
 * Which chunks a grammar chunker returns: `partition`, the default, cuts the source into chunks that never overlap;
 * `nested` adds each declaration inside a whole chunk as an overlapping chunk of its own.
 */
export type ChunkLayout = "partition" | "nested";

/** A chunk before its ID is assigned, linked to the chunk where its enclosing declaration starts. */
export type LinkedChunk = Omit<Chunk, "id" | "parentId" | "kind" | "names"> & {
  kind: ChunkKind;
  names: string[];
  startOffset: number;
  endOffset: number;
  depth: number;
  parent: LinkedChunk | undefined;
  /** Whether the chunk is an overlay of the `nested` layout rather than a chunk of the partition. */
  overlay: boolean;
};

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
  /** The language's label: the block's capture id, or `comment`, `docstring` and the like for other candidates. */
  kind: string;
  name?: string;
  /** Start offset in JS string index units (UTF-16 code units). */
  startByte: number;
  /** End offset in JS string index units (UTF-16 code units). */
  endByte: number;
  startLine: number;
  endLine: number;
}

/**
 * A name that a declaration of several names binds, at its token. `isDeclarator` says the name is its declarator whole
 * (`a = 1`, a C `*Pointer`) rather than part of a pattern (`{ a } = b`), which can bind names nested deeper than its
 * patterns list.
 */
export type BoundName = {
  name: string;
  /** Where the name's token starts. */
  start: number;
  isDeclarator: boolean;
};

/**
 * A declaration block: a candidate with the kind its language declares for it, before the member rule of
 * `memberKind`, and every name it binds in source order without repeats. `name` is set only when it binds one.
 */
export type DeclarationBlock = BlockCandidate & {
  declaredKind: ChunkKind;
  names: string[];
  /**
   * The names of a declaration that binds names without a `name`, at their tokens in source order, so that each piece
   * of it lists the names whose token lies in that piece; empty for any other declaration.
   */
  boundNames: readonly BoundName[];
  /** Where each declarator of such a declaration starts, in source order, a pattern that lists no name included. */
  declaratorStarts: readonly number[];
};

/** How a chunk is labeled: its language `type`, normalized `kind`, `name` and `names`, as `Chunk` defines them. */
export type ChunkLabel = {
  type: string;
  kind: ChunkKind;
  name: string | undefined;
  names: readonly string[];
};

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

/** Key of the top level for `SelectedBlock.parentKey`. */
export const TOP_LEVEL_PARENT_KEY = -1;

/** What every chunk emitted for one source shares. */
export type ChunkContext = ChunkBudget & {
  source: string;
  languageId: string;
  filePath: string | undefined;
  /** Offset of every "\n" in `source`, ascending. */
  newlineOffsets: number[];
};
