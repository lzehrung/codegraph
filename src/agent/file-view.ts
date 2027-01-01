import fs from "node:fs/promises";
import path from "node:path";

import { visitLocals } from "../engine/modules.js";
import { isDeclaredSymbol } from "../indexer/declarations.js";
import type { BuildOptions } from "../indexer/types.js";
import { openConfinedReadableFile, resolveProjectFile, type ConfinedReadableFile } from "../util/confined-file.js";
import { fileIdentityKey, normalizePath, toProjectDisplayPath } from "../util/paths.js";
import {
  checkSessionFreshness,
  createRequestSession,
  type AgentFreshnessResult,
  type AgentProjectSnapshot,
  type AgentSession,
} from "./session.js";
import { quoteShellArg } from "./shell.js";

import {
  DEFAULT_FILE_VIEW_BYTES,
  MAX_FILE_VIEW_BYTES,
  DEFAULT_FILE_VIEW_LINES,
  MAX_FILE_VIEW_LINES,
} from "../query/limits.js";
import { compareStrings } from "../util/strings.js";
export {
  DEFAULT_FILE_VIEW_BYTES,
  MAX_FILE_VIEW_BYTES,
  DEFAULT_FILE_VIEW_LINES,
  MAX_FILE_VIEW_LINES,
} from "../query/limits.js";
export const FILE_VIEW_GRAPH_CONTEXT_LIMIT = 100;

export type AgentFileGraphContext = {
  usedBy: string[];
  imports: string[];
  symbols: Array<{ name: string; kind: string; line: number }>;
};

export type AgentFileViewSensitiveKind =
  | "environment"
  | "authentication-config"
  | "credential-config"
  | "key-material"
  | "terraform-values";

export type AgentFileViewSensitiveInfo = {
  kind: AgentFileViewSensitiveKind;
  redacted: boolean;
  allowSensitiveRequired: true;
};

export type AgentFileViewRequest = {
  root: string;
  file: string;
  offset?: number;
  limit?: number;
  maxBytes?: number;
  includeGraphContext?: boolean;
  allowSensitive?: boolean;
  buildOptions?: BuildOptions;
};

export type AgentFileViewResponse = {
  schemaVersion: 1;
  file: string;
  offset: number;
  limit: number;
  totalLines: number;
  content: string;
  lineFormat: "number-tab-line";
  text: string;
  truncated: boolean;
  freshness: AgentFreshnessResult;
  graphContext?: AgentFileGraphContext;
  sensitive?: AgentFileViewSensitiveInfo;
  page?: { nextOffset?: number };
};

type FilePage = {
  lines: string[];
  text: string;
  totalLines: number;
  truncated: boolean;
  nextOffset?: number;
};

type SensitiveSummary = {
  text: string;
  scanTruncated: boolean;
};

type Utf8ValidationState = {
  remainingContinuationBytes: number;
  nextByteMin: number;
  nextByteMax: number;
};

const READ_BUFFER_BYTES = 64 * 1024;
const SENSITIVE_SCAN_BYTES = 64 * 1024;
const SENSITIVE_KEY_LIMIT = 100;
const MAX_FILE_VIEW_SOURCE_BYTES = 16 * 1024 * 1024;
const BINARY_EXTENSIONS = new Set([
  ".7z",
  ".avi",
  ".bmp",
  ".class",
  ".dll",
  ".dylib",
  ".eot",
  ".exe",
  ".gif",
  ".gz",
  ".ico",
  ".jar",
  ".jpeg",
  ".jpg",
  ".mov",
  ".mp3",
  ".mp4",
  ".o",
  ".otf",
  ".pdf",
  ".p12",
  ".pfx",
  ".png",
  ".so",
  ".tar",
  ".tgz",
  ".ttf",
  ".wav",
  ".webp",
  ".woff",
  ".woff2",
  ".zip",
]);
const UTF8_DECODER = new TextDecoder("utf-8", { fatal: true });

export async function getCodegraphFileView(request: AgentFileViewRequest): Promise<AgentFileViewResponse> {
  let session: AgentSession | undefined;
  if (request.includeGraphContext) {
    session = createRequestSession(request);
  }
  return await getCodegraphFileViewWithSession(session, request);
}

export async function getCodegraphFileViewWithSession(
  session: AgentSession | undefined,
  request: AgentFileViewRequest,
): Promise<AgentFileViewResponse> {
  const root = path.resolve(request.root);
  const realRoot = await fs.realpath(root);
  const opened = await openConfinedReadableFile(realRoot, root, request.file);
  try {
    const offset = boundedPositiveInteger(request.offset, 1, Number.MAX_SAFE_INTEGER);
    const limit = boundedPositiveInteger(request.limit, DEFAULT_FILE_VIEW_LINES, MAX_FILE_VIEW_LINES);
    const maxBytes = boundedPositiveInteger(request.maxBytes, DEFAULT_FILE_VIEW_BYTES, MAX_FILE_VIEW_BYTES);
    const displaySensitiveKind = classifySensitiveFile(opened.displayPath);
    let sensitiveKind = classifySensitiveFile(opened.realPath);
    const keyMaterialAlias = displaySensitiveKind === "key-material" || sensitiveKind === "key-material";
    if (keyMaterialAlias) sensitiveKind = "key-material";
    else if (!sensitiveKind) sensitiveKind = displaySensitiveKind;

    let page: FilePage;
    let truncated: boolean;
    let sensitive: AgentFileViewSensitiveInfo | undefined;
    if (sensitiveKind && !request.allowSensitive) {
      const summary = await buildSensitiveSummary(opened, sensitiveKind);
      page = paginateText(summary.text, offset, limit);
      truncated = summary.scanTruncated;
      sensitive = { kind: sensitiveKind, redacted: true, allowSensitiveRequired: true };
    } else {
      page = await readTextFilePage(opened, offset, limit, maxBytes);
      truncated = page.truncated;
      if (sensitiveKind) {
        sensitive = { kind: sensitiveKind, redacted: false, allowSensitiveRequired: true };
      }
    }

    let freshness: AgentFreshnessResult = { state: "fresh" };
    let graphContext: AgentFileGraphContext | undefined;
    if (request.includeGraphContext) {
      const activeSession =
        session ??
        createRequestSession({ root, ...(request.buildOptions ? { buildOptions: request.buildOptions } : {}) });
      freshness = await checkSessionFreshness(activeSession);
      // Path-only index lookup; byte reads already use the confined descriptor above.
      const projectFile = await resolveProjectFile(realRoot, root, request.file);
      const snapshot = await activeSession.loadProject({ symbolGraph: "skip" });
      graphContext = buildFileGraphContext(snapshot, projectFile);
    }

    return buildResponse({
      file: opened.displayPath,
      offset,
      limit,
      page,
      truncated,
      freshness,
      ...(graphContext ? { graphContext } : {}),
      ...(sensitive ? { sensitive } : {}),
    });
  } finally {
    await opened.handle.close();
  }
}

export function formatAgentFileViewResponse(response: AgentFileViewResponse): string {
  const lines = [`File: ${response.file}`];
  if (response.sensitive?.redacted) {
    lines.push(`Sensitive ${response.sensitive.kind}: values omitted; pass --allow-sensitive to read raw content.`);
  }
  if (response.graphContext) {
    lines.push(formatUsedByLine(response.graphContext.usedBy));
    lines.push(formatContextLine("Imports", response.graphContext.imports));
    const symbols = response.graphContext.symbols.map(
      (symbol) => `${symbol.name} (${symbol.kind}, line ${symbol.line})`,
    );
    lines.push(formatContextLine("Symbols", symbols));
  }

  const returnedLineCount = response.content ? response.content.split("\n").length : 0;
  if (returnedLineCount) {
    const endLine = Math.min(response.totalLines, response.offset + returnedLineCount - 1);
    lines.push(`Lines ${response.offset}-${endLine} of ${response.totalLines}`);
  } else {
    lines.push(`Lines: none at offset ${response.offset} of ${response.totalLines}`);
  }
  if (response.content) lines.push(response.content);
  if (response.truncated) {
    lines.push(`Content was truncated by the ${MAX_FILE_VIEW_BYTES}-byte hard limit or a smaller requested maxBytes.`);
  }
  const nextOffset = response.page?.nextOffset;
  if (nextOffset !== undefined) {
    lines.push(
      `Next page: codegraph file ${quoteShellArg(response.file)} --offset ${nextOffset} --limit ${response.limit}`,
    );
  }
  return lines.join("\n");
}

export function buildFileGraphContext(snapshot: AgentProjectSnapshot, file: string): AgentFileGraphContext | undefined {
  const normalizedFile = normalizePath(file);
  const moduleIndex = snapshot.index.byFile.get(fileIdentityKey(normalizedFile));
  if (!moduleIndex) return undefined;

  const usedBy = uniqueSorted(
    snapshot.fileGraph.edges
      .filter((edge) => edge.to.type === "file" && fileIdentityKey(edge.to.path) === fileIdentityKey(normalizedFile))
      .map((edge) => toProjectDisplayPath(snapshot.root, edge.from)),
  ).slice(0, FILE_VIEW_GRAPH_CONTEXT_LIMIT);
  const imports = uniqueSorted(
    moduleIndex.imports.map((importBinding) => {
      const resolved =
        importBinding.kind === "namespace"
          ? (importBinding.loadedModule ?? importBinding.resolved)
          : importBinding.resolved;
      if (typeof resolved === "string") return toProjectDisplayPath(snapshot.root, resolved);
      if (resolved) return resolved.external;
      return importBinding.from;
    }),
  ).slice(0, FILE_VIEW_GRAPH_CONTEXT_LIMIT);
  const symbols: AgentFileGraphContext["symbols"] = [];
  visitLocals(
    moduleIndex,
    (symbol) => {
      if (isDeclaredSymbol(symbol))
        symbols.push({ name: symbol.localName, kind: symbol.kind, line: symbol.range.start.line });
    },
    undefined,
    "outline",
  );
  symbols.sort((left, right) => left.line - right.line || compareStrings(left.name, right.name));

  return { usedBy, imports, symbols: symbols.slice(0, FILE_VIEW_GRAPH_CONTEXT_LIMIT) };
}

function buildResponse(args: {
  file: string;
  offset: number;
  limit: number;
  page: FilePage;
  truncated: boolean;
  freshness: AgentFreshnessResult;
  graphContext?: AgentFileGraphContext;
  sensitive?: AgentFileViewSensitiveInfo;
}): AgentFileViewResponse {
  return {
    schemaVersion: 1,
    file: args.file,
    offset: args.offset,
    limit: args.limit,
    totalLines: args.page.totalLines,
    content: args.page.lines.map((line, index) => `${args.offset + index}\t${line}`).join("\n"),
    lineFormat: "number-tab-line",
    text: args.page.text,
    truncated: args.truncated,
    freshness: args.freshness,
    ...(args.graphContext ? { graphContext: args.graphContext } : {}),
    ...(args.sensitive ? { sensitive: args.sensitive } : {}),
    ...(args.page.nextOffset !== undefined ? { page: { nextOffset: args.page.nextOffset } } : {}),
  };
}

async function readTextFilePage(
  opened: ConfinedReadableFile,
  offset: number,
  limit: number,
  maxBytes: number,
): Promise<FilePage> {
  assertReadableTextFile(opened);
  const filePath = opened.realPath;
  const handle = opened.handle;
  const selectedLines: string[] = [];
  let lineNumber = 1;
  let remainingBytes = maxBytes;
  let byteBudgetExhausted = false;
  let pageTruncated = false;
  let currentLineInitialized = false;
  let currentLineSelected = false;
  let currentLineTruncated = false;
  let currentLineChunks: Buffer[] = [];
  let lastReturnedLine: number | undefined;
  const utf8State = createUtf8ValidationState();
  let totalBytes = 0;

  const initializeLine = (): void => {
    if (currentLineInitialized) return;
    currentLineInitialized = true;
    if (lineNumber < offset || selectedLines.length >= limit || byteBudgetExhausted) return;
    if (selectedLines.length) {
      if (!remainingBytes) {
        byteBudgetExhausted = true;
        return;
      }
      remainingBytes -= 1;
    }
    currentLineSelected = true;
  };

  const consumeSegment = (segment: Buffer): void => {
    initializeLine();
    if (!currentLineSelected || !segment.length) return;
    const bytesToKeep = Math.min(segment.length, remainingBytes);
    if (bytesToKeep) {
      currentLineChunks.push(Buffer.from(segment.subarray(0, bytesToKeep)));
      remainingBytes -= bytesToKeep;
    }
    if (bytesToKeep < segment.length) {
      currentLineTruncated = true;
      byteBudgetExhausted = true;
    }
  };

  const finishLine = (): void => {
    initializeLine();
    if (currentLineSelected) {
      const lineBuffer = currentLineChunks.length === 1 ? currentLineChunks[0]! : Buffer.concat(currentLineChunks);
      selectedLines.push(decodeLineBuffer(lineBuffer, currentLineTruncated, filePath));
      lastReturnedLine = lineNumber;
      if (currentLineTruncated) pageTruncated = true;
    }
    currentLineInitialized = false;
    currentLineSelected = false;
    currentLineTruncated = false;
    currentLineChunks = [];
  };

  const buffer = Buffer.allocUnsafe(READ_BUFFER_BYTES);
  while (true) {
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, null);
    if (!bytesRead) break;
    const chunk = buffer.subarray(0, bytesRead);
    totalBytes += bytesRead;
    assertFileViewSourceBytes(totalBytes, filePath);
    if (chunk.includes(0)) {
      throw new Error(`Binary files are not supported: ${filePath}`);
    }
    validateUtf8Chunk(chunk, utf8State, filePath);
    let segmentStart = 0;
    for (let index = 0; index < chunk.length; index += 1) {
      if (chunk[index] !== 0x0a) continue;
      consumeSegment(chunk.subarray(segmentStart, index));
      finishLine();
      lineNumber += 1;
      segmentStart = index + 1;
    }
    consumeSegment(chunk.subarray(segmentStart));
  }
  assertUtf8Complete(utf8State, filePath);
  finishLine();

  let nextOffset: number | undefined;
  if (lastReturnedLine !== undefined && lastReturnedLine < lineNumber) {
    nextOffset = lastReturnedLine + 1;
  }
  return {
    lines: selectedLines,
    text: selectedLines.join("\n"),
    totalLines: lineNumber,
    truncated: pageTruncated,
    ...(nextOffset !== undefined ? { nextOffset } : {}),
  };
}

function validateUtf8Chunk(buffer: Buffer, state: Utf8ValidationState, filePath: string): void {
  for (const byte of buffer) {
    if (state.remainingContinuationBytes) {
      if (byte < state.nextByteMin || byte > state.nextByteMax) {
        throw new Error(`Binary or non-UTF-8 files are not supported: ${filePath}`);
      }
      state.remainingContinuationBytes -= 1;
      state.nextByteMin = 0x80;
      state.nextByteMax = 0xbf;
      continue;
    }
    if (byte <= 0x7f) continue;
    if (byte >= 0xc2 && byte <= 0xdf) {
      startUtf8Sequence(state, 1, 0x80, 0xbf);
      continue;
    }
    if (byte === 0xe0) {
      startUtf8Sequence(state, 2, 0xa0, 0xbf);
      continue;
    }
    if ((byte >= 0xe1 && byte <= 0xec) || (byte >= 0xee && byte <= 0xef)) {
      startUtf8Sequence(state, 2, 0x80, 0xbf);
      continue;
    }
    if (byte === 0xed) {
      startUtf8Sequence(state, 2, 0x80, 0x9f);
      continue;
    }
    if (byte === 0xf0) {
      startUtf8Sequence(state, 3, 0x90, 0xbf);
      continue;
    }
    if (byte >= 0xf1 && byte <= 0xf3) {
      startUtf8Sequence(state, 3, 0x80, 0xbf);
      continue;
    }
    if (byte === 0xf4) {
      startUtf8Sequence(state, 3, 0x80, 0x8f);
      continue;
    }
    throw new Error(`Binary or non-UTF-8 files are not supported: ${filePath}`);
  }
}

function startUtf8Sequence(state: Utf8ValidationState, continuationBytes: number, min: number, max: number): void {
  state.remainingContinuationBytes = continuationBytes;
  state.nextByteMin = min;
  state.nextByteMax = max;
}

function assertUtf8Complete(state: Utf8ValidationState, filePath: string): void {
  if (!state.remainingContinuationBytes) return;
  throw new Error(`Binary or non-UTF-8 files are not supported: ${filePath}`);
}

function decodeLineBuffer(buffer: Buffer, truncated: boolean, filePath: string): string {
  const candidate = truncated ? trimToUtf8Boundary(buffer) : buffer;
  try {
    return UTF8_DECODER.decode(candidate);
  } catch {
    throw new Error(`Binary or non-UTF-8 files are not supported: ${filePath}`);
  }
}

function trimToUtf8Boundary(buffer: Buffer): Buffer {
  if (!buffer.length) return buffer;
  let leadIndex = buffer.length - 1;
  while (leadIndex >= 0) {
    const byte = buffer[leadIndex];
    if (byte === undefined || (byte & 0xc0) !== 0x80) break;
    leadIndex -= 1;
  }
  if (leadIndex < 0) return buffer.subarray(0, 0);
  const leadByte = buffer[leadIndex];
  if (leadByte === undefined) return buffer.subarray(0, 0);
  const continuationBytes = buffer.length - leadIndex - 1;
  const expectedContinuationBytes = expectedUtf8ContinuationBytes(leadByte);
  if (expectedContinuationBytes === null) return buffer.subarray(0, leadIndex);
  if (continuationBytes < expectedContinuationBytes) return buffer.subarray(0, leadIndex);
  return buffer;
}

function expectedUtf8ContinuationBytes(byte: number): number | null {
  if ((byte & 0x80) === 0) return 0;
  if ((byte & 0xe0) === 0xc0) return 1;
  if ((byte & 0xf0) === 0xe0) return 2;
  if ((byte & 0xf8) === 0xf0) return 3;
  return null;
}

function paginateText(text: string, offset: number, limit: number): FilePage {
  const lines = text.split("\n");
  const start = Math.max(0, offset - 1);
  const selectedLines = lines.slice(start, start + limit);
  const lastReturnedLine = start + selectedLines.length;
  let nextOffset: number | undefined;
  if (lastReturnedLine < lines.length) nextOffset = lastReturnedLine + 1;
  return {
    lines: selectedLines,
    text: selectedLines.join("\n"),
    totalLines: lines.length,
    truncated: false,
    ...(nextOffset !== undefined ? { nextOffset } : {}),
  };
}

export function classifySensitiveFile(filePath: string): AgentFileViewSensitiveKind | undefined {
  const basename = path.basename(filePath).toLowerCase();
  if (basename === ".env" || basename.startsWith(".env.")) return "environment";
  if (basename === ".npmrc" || basename === ".pypirc" || basename === ".netrc") {
    return "authentication-config";
  }
  if (/^(?:credentials?|secrets?|service-account)(?:\.[^.]+)*\.(?:json|ya?ml|toml|ini)$/i.test(basename)) {
    return "credential-config";
  }
  if (/\.(?:tfvars(?:\.json)?|tfstate(?:\.[^.]+)*)$/i.test(basename)) return "terraform-values";
  const customSshKey = /^id_[a-z0-9_-]+$/i.test(basename);
  if (/\.(?:key|pem|p12|pfx)$/i.test(basename) || customSshKey) return "key-material";
  return undefined;
}

async function buildSensitiveSummary(
  opened: ConfinedReadableFile,
  kind: AgentFileViewSensitiveKind,
): Promise<SensitiveSummary> {
  if (kind === "key-material") {
    return {
      text: `Sensitive key material omitted.\nSize: ${opened.size} bytes.`,
      scanTruncated: false,
    };
  }
  if (kind === "terraform-values") {
    // A line of a value over several lines, such as a private key, can look like a key.
    return { text: `Sensitive Terraform values omitted.\nSize: ${opened.size} bytes.`, scanTruncated: false };
  }
  const scan = await scanTextFilePrefix(opened, SENSITIVE_SCAN_BYTES);

  const decoded = UTF8_DECODER.decode(trimToUtf8Boundary(scan.prefix));
  const keys = extractSensitiveKeys(decoded).slice(0, SENSITIVE_KEY_LIMIT);
  const keySummary = keys.length ? keys.join(", ") : "No keys detected in bounded structural scan.";
  return {
    text: `Sensitive ${kind} values omitted.\nKeys: ${keySummary}`,
    scanTruncated: scan.totalBytes > scan.prefix.length || keys.length >= SENSITIVE_KEY_LIMIT,
  };
}

async function scanTextFilePrefix(
  opened: ConfinedReadableFile,
  prefixLimit: number,
): Promise<{ prefix: Buffer; totalBytes: number }> {
  assertReadableTextFile(opened);
  const filePath = opened.realPath;
  const handle = opened.handle;
  const prefixChunks: Buffer[] = [];
  let prefixBytes = 0;
  let totalBytes = 0;
  const utf8State = createUtf8ValidationState();
  const buffer = Buffer.allocUnsafe(READ_BUFFER_BYTES);
  while (true) {
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, null);
    if (!bytesRead) break;
    const chunk = buffer.subarray(0, bytesRead);
    if (chunk.includes(0)) {
      throw new Error(`Binary files are not supported: ${filePath}`);
    }
    validateUtf8Chunk(chunk, utf8State, filePath);
    if (prefixBytes < prefixLimit) {
      const bytesToKeep = Math.min(chunk.length, prefixLimit - prefixBytes);
      prefixChunks.push(Buffer.from(chunk.subarray(0, bytesToKeep)));
      prefixBytes += bytesToKeep;
    }
    totalBytes += chunk.length;
    assertFileViewSourceBytes(totalBytes, filePath);
  }
  assertUtf8Complete(utf8State, filePath);
  return {
    prefix: prefixChunks.length === 1 ? prefixChunks[0]! : Buffer.concat(prefixChunks),
    totalBytes,
  };
}

function assertReadableTextFile(opened: ConfinedReadableFile): void {
  assertTextFileExtension(opened.displayPath);
  assertTextFileExtension(opened.realPath);
  assertFileViewSourceBytes(opened.size, opened.realPath);
}

function assertFileViewSourceBytes(totalBytes: number, filePath: string): void {
  if (totalBytes <= MAX_FILE_VIEW_SOURCE_BYTES) return;
  throw new Error(`File exceeds the ${MAX_FILE_VIEW_SOURCE_BYTES}-byte file view input limit: ${filePath}`);
}

function assertTextFileExtension(filePath: string): void {
  if (!BINARY_EXTENSIONS.has(path.extname(filePath).toLowerCase())) return;
  throw new Error(`Binary files are not supported: ${filePath}`);
}

function createUtf8ValidationState(): Utf8ValidationState {
  return {
    remainingContinuationBytes: 0,
    nextByteMin: 0x80,
    nextByteMax: 0xbf,
  };
}

function extractSensitiveKeys(text: string): string[] {
  const keys: string[] = [];
  const patterns = [
    // `=` or `==` at the end of a line closes Base64 text, such as the last line of a private key.
    /(?:^|\n)\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_.:-]*)\s*(?:=(?!=?[ \t\r]*(?:\n|$))|:)/g,
    /"([^"\n]+)"\s*:/g,
    /(?:^|\s)(machine|login|password|account)\s+/g,
  ];
  for (const pattern of patterns) {
    for (const match of text.matchAll(pattern)) {
      const key = match[1];
      if (key) keys.push(key);
    }
  }
  return uniqueSorted(keys);
}

function uniqueSorted(values: Iterable<string>): string[] {
  return Array.from(new Set(values)).sort((left, right) => compareStrings(left, right));
}

function boundedPositiveInteger(value: number | undefined, fallback: number, max: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(1, Math.floor(value)));
}

function formatUsedByLine(values: readonly string[]): string {
  const noun = values.length === 1 ? "file" : "files";
  if (!values.length) return `Used by 0 ${noun}: none`;
  return `Used by ${values.length} ${noun}: ${values.join(", ")}`;
}

function formatContextLine(label: string, values: readonly string[]): string {
  if (!values.length) return `${label} 0: none`;
  return `${label} ${values.length}: ${values.join(", ")}`;
}
