import fsp from "node:fs/promises";
import path from "node:path";
import { chunkLanguageKey, LANG_CONFIGS } from "../bootstrap/tree-sitter-languages.js";
import { LANGUAGE_SUPPORTS, supportForFileWithSource } from "../languages.js";
import { sfcFrameworkForLanguage } from "../languages/sfc.js";
import { openConfinedReadableFile, projectRelativePathWithinRoot } from "../util/confined-file.js";
import { chunkFile } from "./chunk-file.js";
import { chunkSFCFile } from "./chunk-sfc.js";
import { chunkTextFile } from "./chunk-text-file.js";
import type { Chunk, ChunkFallback, ChunkLayout, ChunkTokenizer } from "./types.js";

/**
 * Options for `chunkPath` and `chunkIdAt`: the file, the project root that its path and chunk IDs are relative to, and
 * the chunking options of `codegraph chunk`.
 */
export interface ChunkPathOptions {
  /** The file to chunk, absolute or relative to `root`. It must be under `root`. */
  file: string;
  /** The project root (default: `process.cwd()`). Chunks name the file by its `/`-separated path relative to it. */
  root?: string | undefined;
  /**
   * The text of the file. When it is absent, the file is read as UTF-8; when it is given, nothing is read and `file`
   * only names the chunks.
   */
  source?: string | undefined;
  /** A language id that replaces the one of the file's extension, such as `typescript`, `markdown` or `json`. */
  language?: string | undefined;
  /** Chunk the file as text, whatever its language. */
  text?: boolean | undefined;
  /** `partition` (default) or `nested`, as for `chunkFile`; text chunks are the same in both. */
  layout?: ChunkLayout | undefined;
  /** Minimum tokens per chunk (default: 150); text chunking ignores it. */
  minTokens?: number | undefined;
  /** Maximum tokens per chunk (default: 400). */
  maxTokens?: number | undefined;
  /** Maximum characters (UTF-16 code units) per chunk (default: 16 times `maxTokens`). */
  maxChars?: number | undefined;
  /** Custom token counting function (default: `estimateTokens`). */
  tokenizer?: ChunkTokenizer | undefined;
}

/**
 * Options for `chunkIdAt`: those of `chunkPath`, and the position to find, a UTF-16 `offset` into the text of the file
 * or a 1-based `line`.
 */
export type ChunkIdAtOptions = ChunkPathOptions & { at: { offset: number } | { line: number } };

/** Text formats that `chunkPath` finds by extension; they have no chunking grammar. */
const TEXT_LANGUAGE_BY_EXTENSION: Readonly<Record<string, string>> = {
  ".json": "json",
  ".yaml": "yaml",
  ".yml": "yaml",
};

/** Codegraph's languages by chunk key; one without a chunking grammar or SFC blocks chunks as text. */
const registeredChunkLanguageIds = new Set(LANGUAGE_SUPPORTS.map((support) => chunkLanguageKey(support.id)));
const supportedChunkLanguageIds = new Set([
  ...Object.keys(LANG_CONFIGS),
  ...registeredChunkLanguageIds,
  "json",
  "yaml",
  "text",
]);

/** Every `language` value that `chunkPath` accepts, sorted. */
export const CHUNK_PATH_LANGUAGES: readonly string[] = [...supportedChunkLanguageIds].sort();

/** The chunk language key of `language` (`js` is `javascript`), or undefined when `chunkPath` does not accept it. */
export function chunkPathLanguageId(language: string): string | undefined {
  const languageId = chunkLanguageKey(language);
  return supportedChunkLanguageIds.has(languageId) ? languageId : undefined;
}

/**
 * Chunks a project file as `codegraph chunk` does: with the grammar of its extension or of `language`, Vue and Svelte
 * components block by block, and a file without a chunking grammar as text. The file is read as UTF-8 under the same
 * root confinement as other project reads, which follows links. Every chunk names the file by its `/`-separated path
 * relative to `root`, and the chunk IDs include that path, so another checkout of the project gets the same IDs.
 * Throws for a file outside `root` and for a `language` that `chunkPath` does not accept.
 */
export async function chunkPath(options: ChunkPathOptions): Promise<Chunk[]> {
  const languageOverride = options.language === undefined ? undefined : chunkPathLanguageId(options.language);
  if (options.language !== undefined && !languageOverride) {
    throw new RangeError(
      `Unsupported language "${options.language}". Supported languages: ${CHUNK_PATH_LANGUAGES.join(", ")}.`,
    );
  }
  const { filePath, source } = await readProjectFile(options);
  const languageId = languageOverride ?? detectedLanguageId(filePath, source);
  const budget = {
    ...(options.minTokens === undefined ? {} : { minTokens: options.minTokens }),
    ...(options.maxTokens === undefined ? {} : { maxTokens: options.maxTokens }),
    ...(options.maxChars === undefined ? {} : { maxChars: options.maxChars }),
    tokenizer: options.tokenizer,
  };
  if (!options.text) {
    const framework = sfcFrameworkForLanguage(languageId);
    if (framework) return chunkSFCFile({ source, filePath, framework, layout: options.layout, ...budget });
    const language = LANG_CONFIGS[languageId];
    if (language) return chunkFile({ language, source, filePath, layout: options.layout, ...budget });
  }
  const chunks = chunkTextFile({ source, filePath, languageId, ...budget });
  // A codegraph language without a chunking grammar (Markdown, MDX, ...) chunks as text and says so.
  if (options.text || !registeredChunkLanguageIds.has(languageId)) return chunks;
  const fallback: ChunkFallback = {
    kind: "no-grammar",
    reason: `${languageId} has no chunking grammar; chunked as text`,
  };
  return chunks.map((chunk) => ({ ...chunk, fallback }));
}

/**
 * The ID of the chunk at a position of a project file, among the chunks that `chunkPath` returns for the same options:
 * the chunk that holds `at.offset`, or the first chunk that starts on `at.line` and else the one that covers it. Where
 * chunks overlap (`layout: "nested"`), it is the innermost one. Undefined for a position outside the file and for a
 * blank file; throws for a file outside `root`. IDs depend on the options, so pass the ones the IDs were built with.
 */
export async function chunkIdAt(options: ChunkIdAtOptions): Promise<string | undefined> {
  const { at, ...pathOptions } = options;
  return chunkAt(await chunkPath(pathOptions), at)?.id;
}

/** The project-relative path and text of the file: read under the root's confinement, or `source` when given. */
async function readProjectFile(options: ChunkPathOptions): Promise<{ filePath: string; source: string }> {
  const root = path.resolve(options.root ?? process.cwd());
  const realRoot = await fsp.realpath(root);
  if (options.source !== undefined) {
    return { filePath: projectRelativePathWithinRoot(realRoot, root, options.file), source: options.source };
  }
  const file = await openConfinedReadableFile(realRoot, root, options.file);
  try {
    return { filePath: file.displayPath, source: (await file.handle.readFile()).toString("utf8") };
  } finally {
    await file.handle.close();
  }
}

/** The chunk language key of the file's language, `json` or `yaml` by extension, and else `text`. */
function detectedLanguageId(filePath: string, source: string): string {
  const support = supportForFileWithSource(filePath, source);
  if (support) return chunkLanguageKey(support.id);
  return TEXT_LANGUAGE_BY_EXTENSION[path.extname(filePath).toLowerCase()] ?? "text";
}

/**
 * The chunk at `at`: the innermost chunk that holds the offset; for a line, the innermost chunk that starts where the
 * first chunk on the line starts, and else the innermost chunk that covers the line.
 */
function chunkAt(chunks: readonly Chunk[], at: ChunkIdAtOptions["at"]): Chunk | undefined {
  if ("offset" in at) {
    return innermost(
      chunks.filter((chunk) => {
        const { start, end } = rangeOf(chunk);
        return start <= at.offset && at.offset < end;
      }),
    );
  }
  const starting = chunks.filter((chunk) => chunk.startLine === at.line);
  if (!starting.length) {
    return innermost(chunks.filter((chunk) => chunk.startLine <= at.line && at.line <= chunk.endLine));
  }
  const firstStart = Math.min(...starting.map((chunk) => rangeOf(chunk).start));
  return innermost(starting.filter((chunk) => rangeOf(chunk).start === firstStart));
}

/** The innermost of chunks that hold one another: the shortest, and of two as long, the deeper. */
function innermost(chunks: readonly Chunk[]): Chunk | undefined {
  let found: Chunk | undefined;
  let foundLength = Infinity;
  for (const chunk of chunks) {
    const { start, end } = rangeOf(chunk);
    const length = end - start;
    const deeperOfEqualLength = length === foundLength && (chunk.depth ?? 0) > (found?.depth ?? 0);
    if (length < foundLength || deeperOfEqualLength) {
      found = chunk;
      foundLength = length;
    }
  }
  return found;
}

/** The source range of a chunk; codegraph's chunkers always set its offsets. */
function rangeOf(chunk: Chunk): { start: number; end: number } {
  const { startOffset, endOffset } = chunk;
  if (startOffset === undefined || endOffset === undefined) throw new Error(`Chunk ${chunk.id} has no offsets.`);
  return { start: startOffset, end: endOffset };
}
