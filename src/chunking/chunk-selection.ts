import { memberKind } from "./chunk-kinds.js";
import { TOP_LEVEL_PARENT_KEY, type BlockCandidate, type ChunkLabel, type DeclarationBlock } from "./types.js";

/** Kind of the comment candidates that belong to the declaration directly after them. */
export const COMMENT_KIND = "comment";

/** A selected declaration block, keyed so its pieces and children know their parent. */
export type SelectedBlock = {
  block: DeclarationBlock;
  /** Index of this entry in the selection; children name it as their `parentKey`. */
  key: number;
  parentKey: number;
};

type BlockNode = {
  block: DeclarationBlock;
  children: BlockNode[];
};

/** Every block of the declaration tree in source order, parents before their children. */
export function selectDeclarationBlocks(mainBlocks: DeclarationBlock[]): SelectedBlock[] {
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
  block: DeclarationBlock,
  floor: number,
  items: readonly BlockCandidate[],
  source: string,
): DeclarationBlock {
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

/** A declaration with what its chunks need when it splits: the declarations and comment runs directly inside it. */
export type DeclarationNode = {
  block: DeclarationBlock;
  /**
   * How its chunk is labeled whole: the block's type, name and names, and its kind, a member's kind (`memberKind`)
   * inside a class, struct, interface, enum or impl. Its pieces share the type and kind (see `rangeLabel`).
   */
  label: ChunkLabel;
  /** The declarations directly inside it, in source order. */
  members: DeclarationNode[];
  /** Its comment runs: comments inside it but outside its members and anonymous callbacks, in source order. */
  commentRuns: CommentRun[];
};

/**
 * Consecutive comments of one kind with no blank line between them. Merging never splits a run, but its first
 * comment can join the chunk before it when it starts on the line where that chunk ends.
 */
export type CommentRun = BlockCandidate & {
  /** Where the run's first comment ends. */
  firstEnd: number;
  /** Where the run's second comment starts, or undefined for a run of one comment. */
  secondStart: number | undefined;
};

/** A range that owns the comments inside it: a declaration, or an anonymous callback (`node` undefined). */
type CommentOwner = { startByte: number; endByte: number; node: DeclarationNode | undefined };

/**
 * The declaration tree of a file: a root for the whole source that holds the top-level declarations, and under every
 * declaration the declarations directly inside it, each of the kind `memberKind` gives it inside its parent. Each
 * comment joins a run of the innermost declaration around it, or of the root. A comment inside an anonymous callback
 * joins no run: it stays in the chunk around the callback. `selected` is in source order with parents before their
 * children, and `comments` and `callbacks` are sorted by start.
 */
export function buildDeclarationTree(
  selected: readonly SelectedBlock[],
  comments: readonly BlockCandidate[],
  callbacks: readonly BlockCandidate[],
  source: string,
): DeclarationNode {
  const root: DeclarationNode = {
    block: {
      kind: "file",
      startByte: 0,
      endByte: source.length,
      startLine: 1,
      endLine: 1,
      declaredKind: "code",
      names: [],
      boundNames: [],
      declaratorStarts: [],
    },
    label: { type: "file", kind: "code", name: undefined, names: [] },
    members: [],
    commentRuns: [],
  };
  const nodes: DeclarationNode[] = [];
  const declarationOwners: CommentOwner[] = [];
  for (const entry of selected) {
    const { block } = entry;
    const parent = entry.parentKey === TOP_LEVEL_PARENT_KEY ? root : nodes[entry.parentKey]!;
    const kind = memberKind(block.declaredKind, parent.label.kind);
    const label: ChunkLabel = { type: block.kind, kind, name: block.name, names: block.names };
    const node: DeclarationNode = { block, label, members: [], commentRuns: [] };
    nodes[entry.key] = node;
    parent.members.push(node);
    declarationOwners.push({ startByte: block.startByte, endByte: block.endByte, node });
  }
  const callbackOwners = callbacks.map(
    (callback): CommentOwner => ({ startByte: callback.startByte, endByte: callback.endByte, node: undefined }),
  );
  const owners = mergeOwnersByStart(declarationOwners, callbackOwners);

  const open: CommentOwner[] = [];
  let nextOwner = 0;
  let coveredUntil = 0;
  for (const comment of comments) {
    // Two captures of one comment, or a capture inside another, add nothing.
    if (comment.startByte < coveredUntil) continue;
    coveredUntil = comment.endByte;
    while (nextOwner < owners.length && owners[nextOwner]!.startByte <= comment.startByte) {
      const owner = owners[nextOwner++]!;
      while (open.length && open[open.length - 1]!.endByte <= owner.startByte) open.pop();
      open.push(owner);
    }
    while (open.length && open[open.length - 1]!.endByte < comment.endByte) open.pop();
    const innermost = open[open.length - 1];
    if (innermost && !innermost.node) continue;
    appendToRun(innermost?.node ?? root, comment, source);
  }
  return root;
}

/** Adds `comment` to the last comment run of `node` when it continues it, or starts a run with it. */
function appendToRun(node: DeclarationNode, comment: BlockCandidate, source: string): void {
  const runs = node.commentRuns;
  const run = runs[runs.length - 1];
  if (run?.kind === comment.kind && continuesRun(source, run, comment)) {
    run.endByte = comment.endByte;
    run.endLine = comment.endLine;
    run.secondStart ??= comment.startByte;
    return;
  }
  runs.push({ ...comment, firstEnd: comment.endByte, secondStart: undefined });
}

/** `left` and `right`, each sorted by start and then by end descending, as one list in that order. */
function mergeOwnersByStart(left: readonly CommentOwner[], right: readonly CommentOwner[]): CommentOwner[] {
  if (!right.length) return [...left];
  const merged: CommentOwner[] = [];
  let leftIndex = 0;
  let rightIndex = 0;
  while (leftIndex < left.length || rightIndex < right.length) {
    const leftOwner = left[leftIndex];
    const rightOwner = right[rightIndex];
    const takeLeft = !rightOwner || (leftOwner !== undefined && comesFirst(leftOwner, rightOwner));
    merged.push(takeLeft ? left[leftIndex++]! : right[rightIndex++]!);
  }
  return merged;
}

/** Whether `range` sorts before `other`: it starts earlier, or starts with it and encloses it. */
function comesFirst(range: CommentOwner, other: CommentOwner): boolean {
  if (range.startByte !== other.startByte) return range.startByte < other.startByte;
  return range.endByte >= other.endByte;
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

function buildBlockTree(mainBlocks: DeclarationBlock[]): BlockNode[] {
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

function deduplicateBlocks(blocks: DeclarationBlock[]): DeclarationBlock[] {
  const byRange = new Map<string, DeclarationBlock>();

  for (const block of blocks) {
    const key = `${block.startByte}:${block.endByte}`;
    const existing = byRange.get(key);
    if (!existing || (!existing.name && block.name) || (existing.name === block.name && block.kind < existing.kind)) {
      byRange.set(key, block);
    }
  }

  return [...byRange.values()];
}
