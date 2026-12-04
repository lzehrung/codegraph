import { TOP_LEVEL_PARENT_KEY, type BlockCandidate } from "./types.js";

/** Kind of the comment candidates that belong to the declaration directly after them. */
export const COMMENT_KIND = "comment";

/** A selected declaration block, keyed so its pieces and children know their parent. */
export type SelectedBlock = {
  block: BlockCandidate;
  /** Index of this entry in the selection; children name it as their `parentKey`. */
  key: number;
  parentKey: number;
};

type BlockNode = {
  block: BlockCandidate;
  children: BlockNode[];
};

/** Every block of the declaration tree in source order, parents before their children. */
export function selectDeclarationBlocks(mainBlocks: BlockCandidate[]): SelectedBlock[] {
  const selected: SelectedBlock[] = [];
  const visit = (node: BlockNode, parentKey: number) => {
    const key = selected.length;
    selected.push({ block: node.block, key, parentKey });
    for (const child of node.children) visit(child, key);
  };
  for (const node of buildBlockTree(mainBlocks)) visit(node, TOP_LEVEL_PARENT_KEY);
  return selected;
}

/**
 * `selected` with each block extended back over the items directly before it, such as decorators, attributes
 * and comments, never past the end of the previous sibling block or the start of the parent, so blocks never
 * cross. Only whitespace may separate an item from what follows it. A comment also has to start its own line
 * with no blank line after it, so a trailing comment of the previous statement or a comment set apart by a
 * blank line stays out. Items must be sorted by start.
 */
export function withLeadingItems(
  selected: readonly SelectedBlock[],
  items: readonly BlockCandidate[],
  source: string,
): SelectedBlock[] {
  if (!items.length) return [...selected];
  const result: SelectedBlock[] = [];
  const previousSiblingEnd = new Map<number, number>();
  for (const entry of selected) {
    const parent = result[entry.parentKey];
    const floor = previousSiblingEnd.get(entry.parentKey) ?? parent?.block.startByte ?? 0;
    previousSiblingEnd.set(entry.parentKey, entry.block.endByte);
    const block = extendOverLeadingItems(entry.block, floor, items, source);
    result.push(block === entry.block ? entry : { ...entry, block });
  }
  return result;
}

function extendOverLeadingItems(
  block: BlockCandidate,
  floor: number,
  items: readonly BlockCandidate[],
  source: string,
): BlockCandidate {
  let start = block.startByte;
  let startLine = block.startLine;
  for (let index = lastIndexStartingBefore(items, start); index >= 0; index--) {
    const item = items[index]!;
    if (item.startByte < floor) break;
    if (item.endByte > start) continue;
    const lineBreaks = lineBreaksInWhitespace(source, item.endByte, start);
    if (lineBreaks < 0) break;
    if (item.kind === COMMENT_KIND) {
      // A trailing comment of the previous statement, or one set apart by a blank line, describes something else.
      if (!startsOwnLine(source, item.startByte) || leavesBlankLine(source, item, lineBreaks)) break;
    }
    start = item.startByte;
    startLine = item.startLine;
  }
  return start === block.startByte ? block : { ...block, startByte: start, startLine };
}

/**
 * Comments outside every top-level block and every container, in source order. A container is a range whose
 * comments stay in the chunk around it, such as the body of an anonymous callback that has no chunk of its own.
 * Consecutive comments of one kind, with no blank line between them, form one run, so merging never splits a
 * comment run.
 */
export function standaloneCommentRuns(
  comments: readonly BlockCandidate[],
  selected: readonly SelectedBlock[],
  source: string,
  containers: readonly BlockCandidate[] = [],
): BlockCandidate[] {
  const roots = selected.filter((entry) => entry.parentKey === TOP_LEVEL_PARENT_KEY).map((entry) => entry.block);
  const outer = outermostRanges(mergeByStart(roots, containers));
  const runs: BlockCandidate[] = [];
  let outerIndex = 0;
  let coveredUntil = 0;
  for (const comment of comments) {
    // Two captures of one comment, or a capture inside another, add nothing.
    if (comment.startByte < coveredUntil) continue;
    while (outerIndex < outer.length && outer[outerIndex]!.endByte <= comment.startByte) outerIndex++;
    const range = outer[outerIndex];
    if (range && range.startByte <= comment.startByte && comment.endByte <= range.endByte) continue;
    coveredUntil = comment.endByte;

    const run = runs[runs.length - 1];
    if (run?.kind === comment.kind && continuesRun(source, run, comment)) {
      runs[runs.length - 1] = { ...run, endByte: comment.endByte, endLine: comment.endLine };
    } else {
      runs.push({ ...comment });
    }
  }
  return runs;
}

/** The ranges of `sorted` (sorted by start) that no other range contains, with ranges that overlap joined. */
function outermostRanges(sorted: readonly BlockCandidate[]): BlockCandidate[] {
  const outer: BlockCandidate[] = [];
  for (const range of sorted) {
    const last = outer[outer.length - 1];
    if (!last || range.startByte >= last.endByte) {
      outer.push(range);
    } else if (range.endByte > last.endByte) {
      outer[outer.length - 1] = { ...last, endByte: range.endByte, endLine: range.endLine };
    }
  }
  return outer;
}

/** Whether `comment` continues `run`: only whitespace between them, and no blank line. */
function continuesRun(source: string, run: BlockCandidate, comment: BlockCandidate): boolean {
  const lineBreaks = lineBreaksInWhitespace(source, run.endByte, comment.startByte);
  return lineBreaks >= 0 && !leavesBlankLine(source, run, lineBreaks);
}

/** `left` and `right`, each sorted by start, as one list sorted by start. */
export function mergeByStart(left: readonly BlockCandidate[], right: readonly BlockCandidate[]): BlockCandidate[] {
  if (!left.length) return [...right];
  if (!right.length) return [...left];
  const merged: BlockCandidate[] = [];
  let leftIndex = 0;
  let rightIndex = 0;
  while (leftIndex < left.length || rightIndex < right.length) {
    const takeLeft =
      rightIndex >= right.length ||
      (leftIndex < left.length && left[leftIndex]!.startByte <= right[rightIndex]!.startByte);
    merged.push(takeLeft ? left[leftIndex++]! : right[rightIndex++]!);
  }
  return merged;
}

/** The line breaks in `[start, end)` of `source`, or -1 when that range holds anything but whitespace. */
function lineBreaksInWhitespace(source: string, start: number, end: number): number {
  let lineBreaks = 0;
  for (let offset = start; offset < end; offset++) {
    const char = source[offset]!;
    if (char === "\n") lineBreaks++;
    else if (!WHITESPACE.test(char)) return -1;
  }
  return lineBreaks;
}

/**
 * Whether a blank line follows `item`, given the line breaks in the whitespace after it. A node that ends with its
 * own line break (a Rust `//` comment) leaves a blank line at the next one.
 */
function leavesBlankLine(source: string, item: BlockCandidate, lineBreaksAfter: number): boolean {
  const endsWithLineBreak = item.endByte > item.startByte && source[item.endByte - 1] === "\n";
  return lineBreaksAfter > (endsWithLineBreak ? 0 : 1);
}

/** Whether only whitespace comes before `offset` on its line. */
function startsOwnLine(source: string, offset: number): boolean {
  for (let index = offset - 1; index >= 0; index--) {
    const char = source[index]!;
    if (char === "\n") return true;
    if (!WHITESPACE.test(char)) return false;
  }
  return true;
}

const WHITESPACE = /\s/u;

/** Index of the last candidate (sorted by start) that starts before `offset`, or -1. */
function lastIndexStartingBefore(candidates: readonly BlockCandidate[], offset: number): number {
  let low = 0;
  let high = candidates.length;
  while (low < high) {
    const mid = (low + high) >> 1;
    if (candidates[mid]!.startByte < offset) low = mid + 1;
    else high = mid;
  }
  return low - 1;
}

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
