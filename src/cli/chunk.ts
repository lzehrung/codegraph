import { chunkLanguageKey } from "../bootstrap/tree-sitter-languages.js";
import { CHUNK_PATH_LANGUAGES, chunkPath, chunkPathLanguageId } from "../chunking/chunk-path.js";
import { DEFAULT_MAX_CHARS_PER_TOKEN, type Chunk, type ChunkLayout } from "../chunking/types.js";
import { OutsideProjectRootError } from "../util/confined-file.js";
import { parseSourceLocationInput } from "../util/source-location.js";
import {
  exitWithError,
  type CliJsonWriterContext,
  type CliOptionContext,
  type CliPositionalsContext,
  type CliRootContext,
  type CliStderrExitContext,
  type CliStdoutWriterContext,
} from "./context.js";
import { getCliCommandUsage, parsePositiveIntegerOption } from "./options.js";
import { writeCliOutput } from "./pretty.js";

const chunkLanguageHelp = CHUNK_PATH_LANGUAGES.join(", ");

/** One line per chunk, indented by its depth: its lines, its kind and names, and its token count. */
function formatChunkLine(chunk: Chunk): string {
  const lineRange = chunk.startLine === chunk.endLine ? `${chunk.startLine}` : `${chunk.startLine}-${chunk.endLine}`;
  const location = `${chunk.filePath ?? "(input)"}:${lineRange}`;
  const kind = chunk.kind ?? chunk.type;
  const names = chunk.names?.join(", ");
  const label = names ? `${kind} ${names}` : kind;
  return `${"  ".repeat(chunk.depth ?? 0)}- ${location} ${label} (${chunk.tokenCount} tokens)`;
}

function formatChunkSummary(chunks: readonly Chunk[]): string {
  if (!chunks.length) {
    return "No chunks.";
  }
  const fallbacks = new Set<string>();
  for (const { fallback } of chunks) {
    if (fallback) fallbacks.add(`Fallback (${fallback.kind}): ${fallback.reason}.`);
  }
  return [`${chunks.length} chunk(s).`, ...fallbacks, ...chunks.map(formatChunkLine)].join("\n");
}

export type ChunkCommandContext = CliPositionalsContext &
  CliOptionContext &
  CliRootContext &
  CliJsonWriterContext &
  CliStdoutWriterContext &
  CliStderrExitContext;

type ChunkSizeBounds = { minTokens: number; maxTokens: number; maxChars: number };

/** Token and character bounds from the command line; an invalid value is a usage error. */
function parseChunkSizeBounds(context: ChunkCommandContext): ChunkSizeBounds {
  try {
    const minTokens = parsePositiveIntegerOption(context.getOpt("--min-tokens"), "--min-tokens", 150);
    const maxTokens = parsePositiveIntegerOption(context.getOpt("--max-tokens"), "--max-tokens", 400);
    if (maxTokens < minTokens) {
      throw new Error(
        `Invalid --max-tokens value "${maxTokens}". Expected a value greater than or equal to --min-tokens.`,
      );
    }
    const defaultMaxChars = maxTokens * DEFAULT_MAX_CHARS_PER_TOKEN;
    const maxChars = parsePositiveIntegerOption(context.getOpt("--max-chars"), "--max-chars", defaultMaxChars);
    return { minTokens, maxTokens, maxChars };
  } catch (error) {
    exitWithError(context, error, 2);
  }
}

/** The `--layout` value; any other value than `partition` or `nested` is a usage error. */
function parseChunkLayout(context: ChunkCommandContext): ChunkLayout | undefined {
  const layout = context.getOpt("--layout");
  if (layout === undefined || layout === "partition" || layout === "nested") return layout;
  context.writeStderrLine(`Invalid --layout value "${layout}". Expected partition or nested.`);
  context.exit(2);
}

export async function handleChunkCommand(context: ChunkCommandContext): Promise<void> {
  const inputFilePath = context.positionals[0];
  if (!inputFilePath) {
    context.writeStderrLine(getCliCommandUsage("chunk"));
    context.writeStderrLine("Options:");
    context.writeStderrLine(
      "  --root PATH       Project root; paths and chunk IDs are relative to it (default: current directory)",
    );
    context.writeStderrLine(
      "  --layout LAYOUT   partition (default) or nested, which also returns declarations inside chunks",
    );
    context.writeStderrLine("  --min-tokens N    Minimum tokens per chunk (default: 150)");
    context.writeStderrLine("  --max-tokens N    Maximum tokens per chunk (default: 400)");
    context.writeStderrLine("  --max-chars N     Maximum characters per chunk (default: 16 times --max-tokens)");
    context.writeStderrLine(`  --language LANG   Language override (${chunkLanguageHelp})`);
    context.writeStderrLine("  --text            Force text chunking mode");
    context.exit(2);
  }
  const language = context.getOpt("--language");
  if (language !== undefined && !chunkPathLanguageId(language)) {
    context.writeStderrLine(
      `Unsupported --language value "${chunkLanguageKey(language)}". Supported languages: ${chunkLanguageHelp}.`,
    );
    context.exit(2);
  }
  const layout = parseChunkLayout(context);
  const { minTokens, maxTokens, maxChars } = parseChunkSizeBounds(context);

  let chunks: Chunk[];
  try {
    chunks = await chunkPath({
      file: parseSourceLocationInput(inputFilePath).file,
      root: context.root,
      language,
      text: context.hasFlag("--text"),
      layout,
      minTokens,
      maxTokens,
      maxChars,
    });
  } catch (error) {
    if (error instanceof OutsideProjectRootError) {
      exitWithError(context, `${error.message}. Use --root to choose a project root that contains the file.`, 2);
    }
    exitWithError(context, error, 1, "Chunking failed");
  }
  writeCliOutput(context, chunks, formatChunkSummary);
}
