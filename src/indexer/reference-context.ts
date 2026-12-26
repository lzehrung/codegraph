import { supportForFileWithoutHeaderSample, type LanguageExtensionMap, type LanguageSupport } from "../languages.js";
import { fileIdentityKey } from "../util/paths.js";
import { sliceText } from "../util/ast.js";
import type { SyntaxNodeLike, SyntaxTreeLike } from "../languages/types.js";
import type { Range } from "../types.js";
import type { ReferenceCoverage, SymbolDef } from "./types.js";

/** Stable identity of one declaration site: file identity plus start offset (or line and column). */
export function definitionIdentityKey(def: SymbolDef): string {
  return `${fileIdentityKey(def.file)}:${def.range.start.index ?? `${def.range.start.line}:${def.range.start.column}`}`;
}

/** Whether `def` is a member of a type. Go declares a method outside its type, so only the callable says it. */
export function isMemberDefinition(def: SymbolDef): boolean {
  return !!def.isMember || def.callable?.kind === "instance-method";
}

export function sameDef(left: SymbolDef, right: SymbolDef, languageExtensions?: LanguageExtensionMap): boolean {
  const leftIndex = left.range.start.index ?? 0;
  const rightIndex = right.range.start.index ?? 0;
  const normalizeIdentifier =
    supportForFileWithoutHeaderSample(left.file, languageExtensions)?.normalizeIdentifier ?? ((name) => name);
  return (
    fileIdentityKey(left.file) === fileIdentityKey(right.file) &&
    normalizeIdentifier(left.localName) === normalizeIdentifier(right.localName) &&
    leftIndex === rightIndex
  );
}

export function mapReferenceCoverageFiles(
  coverage: ReferenceCoverage,
  mapFile: (file: string) => string,
): ReferenceCoverage {
  const { affectedFiles, unaccountedOccurrence } = coverage;
  if (!affectedFiles && !unaccountedOccurrence) return coverage;
  return {
    ...coverage,
    ...(affectedFiles && { affectedFiles: affectedFiles.map(mapFile) }),
    ...(unaccountedOccurrence && {
      unaccountedOccurrence: { ...unaccountedOccurrence, file: mapFile(unaccountedOccurrence.file) },
    }),
  };
}

/** A qualified reference can cover the terminal token without starting on it. */
export function listedReferenceTokens(
  references: readonly { file: string; range: Range }[],
  absoluteFile?: (file: string) => string,
): (file: string, range: Range) => boolean {
  const starts = new Map<string, Range["start"]>();
  for (const {
    file,
    range: { start, end },
  } of references) {
    const key = `${fileIdentityKey(absoluteFile?.(file) ?? file)}:${end.line}:${end.column}`;
    const current = starts.get(key);
    if (!current || current.line > start.line || (current.line === start.line && current.column > start.column)) {
      starts.set(key, start);
    }
  }
  return (file, { start, end }) => {
    const known = starts.get(`${fileIdentityKey(file)}:${end.line}:${end.column}`);
    return !!known && (known.line < start.line || (known.line === start.line && known.column <= start.column));
  };
}

export function rangeContains(range: Range, pos: { row: number; column: number }): boolean {
  if (pos.row < range.start.line || pos.row > range.end.line) return false;
  if (pos.row === range.start.line && pos.column < range.start.column) {
    return false;
  }
  if (pos.row === range.end.line && pos.column > range.end.column) {
    return false;
  }
  return true;
}

export function extractLineContext(source: string, line: number, lines: number): string {
  const allLines = source.split(/\r?\n/);
  const startLine = Math.max(0, line - 1 - lines);
  const endLine = Math.min(allLines.length, line - 1 + lines + 1);
  return allLines.slice(startLine, endLine).join("\n");
}

export function extractLineContextWithMaxTotal(source: string, line: number, maxLines: number): string {
  const allLines = source.split(/\r?\n/);
  const safeMaxLines = Math.max(1, maxLines);
  const focusIndex = Math.max(0, line - 1);
  let startLine = Math.max(0, focusIndex - Math.floor((safeMaxLines - 1) / 2));
  const endLine = Math.min(allLines.length, startLine + safeMaxLines);

  if (endLine - startLine < safeMaxLines) {
    startLine = Math.max(0, endLine - safeMaxLines);
  }

  return allLines.slice(startLine, endLine).join("\n");
}

export function extractEnclosingBlock(
  source: string,
  tree: SyntaxTreeLike,
  range: Range,
  maxLines: number,
  sup: LanguageSupport,
): string {
  const node = tree.rootNode.descendantForIndex(range.start.index ?? 0, range.end.index ?? range.start.index ?? 0);
  if (!node) {
    return extractLineContextWithMaxTotal(source, range.start.line, maxLines);
  }

  let current: SyntaxNodeLike | null = node;
  let genericCandidate: SyntaxNodeLike | null = null;
  const isRootLikeNode = (type: string): boolean =>
    type === "program" || type === "module" || type === "source_file" || type === "document" || type === "config_file";
  const blockPriorities = sup.referenceBlockPriorities;

  let bestBlockNode: SyntaxNodeLike | null = null;
  let bestBlockPriority = 0;
  while (current) {
    const entry = blockPriorities?.[current.type];
    const priority = typeof entry === "number" ? entry : 0;
    if (priority > bestBlockPriority) {
      bestBlockNode = current;
      bestBlockPriority = priority;
      if (priority >= 2) break;
    }
    if (!isRootLikeNode(current.type) && current.startPosition.row !== current.endPosition.row) {
      genericCandidate = current;
    }
    const parent: SyntaxNodeLike | null = current.parent;
    if (!parent) break;
    current = parent;
  }

  const blockNode = bestBlockNode ?? genericCandidate;
  if (!blockNode) {
    return extractLineContextWithMaxTotal(source, range.start.line, maxLines);
  }

  const blockText = sliceText(blockNode, source);
  const blockLines = blockText.split(/\r?\n/);
  if (blockLines.length > maxLines) {
    if (maxLines <= 1) {
      return "...";
    }
    return [...blockLines.slice(0, maxLines - 1), "..."].join("\n");
  }

  return blockText;
}
