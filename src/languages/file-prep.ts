import fsp from "node:fs/promises";

import { JS_SUPPORT, TS_SUPPORT, TSX_SUPPORT, supportForFile, supportById } from "../languages.js";
import type { LanguageExtensionMap, LanguageSupport } from "../languages.js";
import {
  buildSvelteTemplateBlocks,
  detectSFCFramework,
  findUnclosedBlock,
  parseSFC,
  prepareSFCBlockSource,
  prepareSFCScriptSource,
  styleLanguageKey,
  templateLanguageKey,
} from "./sfc.js";
import type { SFCBlock, SFCFramework } from "./sfc.js";

export interface PreparedSFCEmbeddedBlock {
  block: SFCBlock;
  source: string;
  sup: LanguageSupport;
}

export interface SourceInput {
  source: string;
  /** The original SFC text, when `source` is a masked script. */
  originalSource?: string;
  sup: LanguageSupport;
  embeddedBlocks?: PreparedSFCEmbeddedBlock[];
  /** The script with a scope of its own inside that of the other one. */
  instance?: SFCBlock;
  /** Where the part of a component starts that belongs to none of its blocks, because nothing closes the one there. */
  unclosedAt?: number;
}

export class UnsupportedParserInputError extends Error {
  readonly file: string;

  constructor(file: string) {
    super(`Unsupported file extension: ${file}`);
    this.name = "UnsupportedParserInputError";
    this.file = file;
  }
}

const SCRIPT_SUPPORT_MAP: Record<string, LanguageSupport> = {
  js: JS_SUPPORT,
  ts: TS_SUPPORT,
  tsx: TSX_SUPPORT,
};

export interface SourceInputOptions {
  source?: string | undefined;
  languageExtensions?: LanguageExtensionMap | undefined;
  /**
   * Language the caller already resolved for `file`, with `languageExtensions` applied. Supplying
   * it skips re-resolution, which for a `.h` header also skips the synchronous sample read that
   * separates C from C++. Single-file component sources ignore it: their language comes from the
   * script block.
   */
  support?: LanguageSupport | undefined;
}

export async function prepareSourceInput(file: string, opts?: SourceInputOptions): Promise<SourceInput> {
  const framework = detectSFCFramework(file);
  if (framework) {
    const rawSource = opts?.source ?? (await fsp.readFile(file, "utf8"));
    return prepareSFCSourceInput(rawSource, framework);
  }

  const sup = opts?.support ?? supportForFile(file, opts?.languageExtensions);
  if (!sup) throw new UnsupportedParserInputError(file);
  const rawSource = opts?.source ?? (await fsp.readFile(file, "utf8"));
  return {
    source: rawSource,
    sup,
  };
}

export function isUnsupportedParserInputError(error: unknown): error is UnsupportedParserInputError {
  return error instanceof UnsupportedParserInputError;
}

/** Takes a component apart: its script, at the length of the whole, and each block of markup or styles. */
export function prepareSFCSourceInput(source: string, framework: SFCFramework): SourceInput {
  const { maskedSource, scriptLangId, instance } = prepareSFCScriptSource(source, framework);
  const sup = SCRIPT_SUPPORT_MAP[scriptLangId] ?? supportById(scriptLangId) ?? JS_SUPPORT;
  const parsedBlocks = parseSFC(source);
  const blocks =
    framework === "svelte" ? [...parsedBlocks, ...buildSvelteTemplateBlocks(source, parsedBlocks)] : parsedBlocks;
  const embeddedBlocks = prepareEmbeddedSFCBlocks(source, framework, blocks);
  const unclosedAt = findUnclosedBlock(source, parsedBlocks);
  return {
    source: maskedSource,
    originalSource: source,
    sup,
    ...(embeddedBlocks.length ? { embeddedBlocks } : {}),
    ...(instance ? { instance } : {}),
    ...(unclosedAt === undefined ? {} : { unclosedAt }),
  };
}

function prepareEmbeddedSFCBlocks(
  source: string,
  framework: SFCFramework,
  blocks: SFCBlock[],
): PreparedSFCEmbeddedBlock[] {
  const prepared: PreparedSFCEmbeddedBlock[] = [];
  for (const block of blocks) {
    let languageId: "css" | "scss" | "less" | "html" | null = null;
    if (block.type === "style") {
      languageId = styleLanguageKey(block);
    } else if (block.type === "template") {
      languageId = templateLanguageKey(framework);
    }
    if (!languageId) continue;

    const sup = supportById(languageId);
    if (!sup) continue;
    prepared.push({
      block,
      source: prepareSFCBlockSource(source, block),
      sup,
    });
  }
  return prepared;
}
