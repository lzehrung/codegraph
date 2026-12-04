import fsp from "node:fs/promises";
import path from "node:path";
import { chunkLanguageKey, LANG_CONFIGS } from "../bootstrap/tree-sitter-languages.js";
import { chunkFile } from "../chunking/chunk-file.js";
import { chunkSFCFile } from "../chunking/chunk-sfc.js";
import { chunkTextFile } from "../chunking/chunk-text-file.js";
import { DEFAULT_MAX_CHARS_PER_TOKEN, type Chunk, type ChunkFallback } from "../chunking/types.js";
import { LANGUAGE_SUPPORTS, supportForFile } from "../languages.js";
import { parseSourceLocationInput } from "../util/source-location.js";
import {
  exitWithError,
  type CliCwdContext,
  type CliJsonWriterContext,
  type CliOptionContext,
  type CliPositionalsContext,
  type CliStderrExitContext,
  type CliStdoutWriterContext,
} from "./context.js";
import { getCliCommandUsage, parsePositiveIntegerOption } from "./options.js";
import { writeCliOutput } from "./pretty.js";

const chunkTextLanguageByExtension: Record<string, string> = {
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
const chunkLanguageHelp = [...supportedChunkLanguageIds].sort().join(", ");

function formatChunkLine(chunk: Chunk): string {
  const lineRange = chunk.startLine === chunk.endLine ? `${chunk.startLine}` : `${chunk.startLine}-${chunk.endLine}`;
  const location = `${chunk.filePath ?? "(input)"}:${lineRange}`;
  let descriptor = chunk.type;
  if (chunk.name) {
    descriptor = `${descriptor} ${chunk.name}`;
  }
  return `- ${location} ${descriptor} (${chunk.tokenCount} tokens)`;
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
  CliCwdContext &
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

export async function handleChunkCommand(context: ChunkCommandContext): Promise<void> {
  const inputFilePath = context.positionals[0];
  if (!inputFilePath) {
    context.writeStderrLine(getCliCommandUsage("chunk"));
    context.writeStderrLine("Options:");
    context.writeStderrLine("  --min-tokens N    Minimum tokens per chunk (default: 150)");
    context.writeStderrLine("  --max-tokens N    Maximum tokens per chunk (default: 400)");
    context.writeStderrLine("  --max-chars N     Maximum characters per chunk (default: 16 times --max-tokens)");
    context.writeStderrLine(`  --language LANG   Language override (${chunkLanguageHelp})`);
    context.writeStderrLine("  --text            Force text chunking mode");
    context.exit(2);
  }
  const languageOverride = context.getOpt("--language");
  if (languageOverride) {
    const languageId = chunkLanguageKey(languageOverride);
    const isSupported = supportedChunkLanguageIds.has(languageId);
    if (!isSupported) {
      context.writeStderrLine(
        `Unsupported --language value "${languageId}". Supported languages: ${chunkLanguageHelp}.`,
      );
      context.exit(2);
    }
  }
  const { minTokens, maxTokens, maxChars } = parseChunkSizeBounds(context);

  try {
    const filePath = path.resolve(context.cwd(), parseSourceLocationInput(inputFilePath).file);
    const source = await fsp.readFile(filePath, "utf8");
    const ext = path.extname(filePath).toLowerCase();

    let languageId: string;
    if (!languageOverride) {
      const support = supportForFile(filePath);
      languageId = support ? chunkLanguageKey(support.id) : chunkTextLanguageByExtension[ext] || "text";
    } else {
      languageId = chunkLanguageKey(languageOverride);
    }

    const forceText = context.hasFlag("--text");

    const isSFC = languageId === "vue" || languageId === "svelte";
    if (forceText || (!isSFC && !LANG_CONFIGS[languageId])) {
      const textChunks = chunkTextFile({ source, filePath, languageId, minTokens, maxTokens, maxChars });
      // A codegraph language without a chunking grammar (Markdown, MDX, ...) falls back to text and says so.
      const fallsBackToText = !forceText && registeredChunkLanguageIds.has(languageId);
      const fallback: ChunkFallback = {
        kind: "no-grammar",
        reason: `${languageId} has no chunking grammar; chunked as text`,
      };
      const chunks = fallsBackToText ? textChunks.map((chunk) => ({ ...chunk, fallback })) : textChunks;
      writeCliOutput(context, chunks, formatChunkSummary);
      return;
    }

    if (isSFC) {
      writeCliOutput(
        context,
        chunkSFCFile({
          source,
          filePath,
          framework: languageId as "vue" | "svelte",
          minTokens,
          maxTokens,
          maxChars,
        }),
        formatChunkSummary,
      );
      return;
    }

    const langConfig = LANG_CONFIGS[languageId];
    if (!langConfig) {
      context.writeStderrLine(`Unsupported language: ${languageId}`);
      context.exit(1);
    }
    writeCliOutput(
      context,
      chunkFile({
        language: langConfig,
        source,
        filePath,
        minTokens,
        maxTokens,
        maxChars,
      }),
      formatChunkSummary,
    );
  } catch (error) {
    exitWithError(context, error, 1, "Chunking failed");
  }
}
