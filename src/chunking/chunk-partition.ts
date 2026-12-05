import type { CommentRun, DeclarationNode } from "./chunk-selection.js";
import { nextLineBreak, packWithinBudget, previousLineBreak } from "./chunk-split.js";
import type { BoundName, ChunkContext, ChunkLabel } from "./types.js";

/** Type of a chunk of code outside every declaration. */
export const CODE_KIND = "misc";

/** The label of code outside every declaration. */
export const CODE_LABEL: ChunkLabel = { type: CODE_KIND, kind: "code", name: undefined, names: [] };

/**
 * A run of content in the partition walk: a whole declaration, the head or a line piece of a split one, a comment run,
 * or code outside declarations. Pieces never overlap, and only whitespace lies between two pieces in a row; the
 * assembly (`assemblePieces`) gives that whitespace to the chunks around it.
 */
export type Piece = {
  start: number;
  end: number;
  tokenCount: number;
  label: ChunkLabel;
  /** How many declarations enclose the piece, not counting the one it starts. */
  depth: number;
  /** The head of the declaration that encloses the piece, or undefined at file level. */
  parent: Piece | undefined;
  /** The first piece of a split or line-packed declaration; a head never merges. */
  isHead: boolean;
  /**
   * Text that joins the chunk before it when the result fits: the closing text of a split declaration, or text that
   * starts on the line where the chunk before it ends. When it does not fit, it is a chunk of its own.
   */
  joins: boolean;
  /** The declaration the piece holds whole, when declarations sit inside it (the `nested` layout overlays them). */
  declaration: DeclarationNode | undefined;
};

/**
 * The pieces of a file in source order. A declaration that fits the budget is one piece. One that does not is split:
 * its head runs from its start to its first member, and its members, its comment runs and the code between them sit
 * one level deeper; its closing text joins the piece before it. An oversized head, code gap, comment run, or
 * declaration without members is packed by lines, and the later pieces of a declaration sit one level deeper.
 */
export function partitionPieces(root: DeclarationNode, context: ChunkContext): Piece[] {
  const walk = new PartitionWalk(context, false);
  walk.level(root, 0, context.source.length, 0, undefined, undefined);
  return walk.pieces;
}

/**
 * The pieces of `declaration` as if every declaration in it, itself included, were split: what its parts would hold
 * at a budget too small for any declaration with members to stay whole.
 */
export function splitDeclarationPieces(declaration: DeclarationNode, depth: number, context: ChunkContext): Piece[] {
  const walk = new PartitionWalk(context, true);
  walk.declaration(declaration, depth, undefined);
  return walk.pieces;
}

class PartitionWalk {
  readonly pieces: Piece[] = [];

  constructor(
    private readonly context: ChunkContext,
    /** Whether every declaration with members splits, whatever its size. */
    private readonly splitsAll: boolean,
  ) {}

  /**
   * The members and comment runs of `owner` that start in `[regionStart, regionEnd)`, with the code between them, at
   * `depth`; for a split declaration, `closingOf` is the declaration, whose closing text ends the region.
   */
  level(
    owner: DeclarationNode,
    regionStart: number,
    regionEnd: number,
    depth: number,
    parent: Piece | undefined,
    closingOf: DeclarationNode | undefined,
  ): void {
    const { members, commentRuns } = owner;
    let runIndex = 0;
    // The comment runs before the first member are part of the head.
    while (runIndex < commentRuns.length && commentRuns[runIndex]!.startByte < regionStart) runIndex++;
    let memberIndex = 0;
    let cursor = regionStart;
    while (memberIndex < members.length || runIndex < commentRuns.length) {
      const member = members[memberIndex];
      const run = commentRuns[runIndex];
      const runComesFirst = run !== undefined && (!member || run.startByte < member.block.startByte);
      if (runComesFirst) {
        this.gap(owner, cursor, run.startByte, depth, parent, undefined);
        this.commentRun(run, depth, parent);
        cursor = run.endByte;
        runIndex++;
      } else if (member) {
        this.gap(owner, cursor, member.block.startByte, depth, parent, undefined);
        this.declaration(member, depth, parent);
        cursor = member.block.endByte;
        memberIndex++;
      }
    }
    this.gap(owner, cursor, regionEnd, depth, parent, closingOf);
  }

  declaration(node: DeclarationNode, depth: number, parent: Piece | undefined): void {
    const { startByte: start, endByte: end } = node.block;
    const firstMember = node.members[0];
    const splits = this.splitsAll && firstMember !== undefined;
    const tokenCount = splits ? undefined : this.measure(start, end);
    if (tokenCount !== undefined) {
      const piece = this.push(node.label, start, end, tokenCount, depth, parent);
      if (firstMember) piece.declaration = node;
      return;
    }
    const headEnd = firstMember ? this.contentEnd(start, firstMember.block.startByte) : start;
    if (headEnd <= start) {
      // No members, or no head text before the first member: the declaration is packed by lines.
      this.declarationPieces(node, start, end, depth, parent, !splits);
      return;
    }
    const head = this.declarationPieces(node, start, headEnd, depth, parent, false);
    this.level(node, firstMember!.block.startByte, end, depth + 1, head, node);
  }

  /**
   * `[start, end)` of `node` as its head, or as line pieces when it is over the budget: the first piece is the head,
   * and the later pieces sit one level deeper under it with the declaration's type and kind (see `rangeLabel`).
   */
  private declarationPieces(
    node: DeclarationNode,
    start: number,
    end: number,
    depth: number,
    parent: Piece | undefined,
    isOversized: boolean,
  ): Piece {
    const tokenCount = isOversized ? undefined : this.measure(start, end);
    const ranges = tokenCount === undefined ? packWithinBudget(this.context, start, end) : [{ start, end, tokenCount }];
    // A declaration of one name labels every piece with it; a piece of one that binds several and holds none of its
    // names keeps only its type and kind.
    const empty: ChunkLabel = node.block.boundNames.length ? { ...node.label, name: undefined, names: [] } : node.label;
    const first = ranges[0]!;
    const headLabel = rangeLabel(node, first.start, first.end, empty);
    const head = this.push(headLabel, first.start, first.end, first.tokenCount, depth, parent);
    for (let index = 1; index < ranges.length; index++) {
      const range = ranges[index]!;
      const label = rangeLabel(node, range.start, range.end, empty);
      this.push(label, range.start, range.end, range.tokenCount, depth + 1, head);
    }
    head.isHead = true;
    return head;
  }

  /**
   * The code in `[start, end)` of `owner`, between two items of a level or after its last one. Text that starts on the
   * line where the piece before it ends joins that piece; for a split declaration's closing gap, so does the text on
   * its last line (such as `}` or `end`). Any other code is a code piece.
   */
  private gap(
    owner: DeclarationNode,
    start: number,
    end: number,
    depth: number,
    parent: Piece | undefined,
    closingOf: DeclarationNode | undefined,
  ): void {
    const contentEnd = this.contentEnd(start, end);
    let from = this.contentStart(start, contentEnd);
    if (from >= contentEnd) return;
    if (this.startsOnLastLine(from)) {
      const lineBreak = nextLineBreak(this.context.newlineOffsets, from);
      const trailingEnd = this.contentEnd(from, lineBreak < 0 || lineBreak > contentEnd ? contentEnd : lineBreak);
      this.joinOrCode(from, trailingEnd, CODE_LABEL, owner, depth, parent);
      from = this.contentStart(trailingEnd, contentEnd);
      if (from >= contentEnd) return;
    }
    if (!closingOf) {
      this.code(from, contentEnd, owner, depth, parent);
      return;
    }
    const lastLineStart = previousLineBreak(this.context.newlineOffsets, contentEnd) + 1;
    if (lastLineStart > from) {
      this.code(from, this.contentEnd(from, lastLineStart), owner, depth, parent);
      from = this.contentStart(lastLineStart, contentEnd);
    }
    this.joinOrCode(from, contentEnd, CODE_LABEL, owner, depth, parent);
  }

  /** A comment run; its first comment joins the piece before it when it starts on the line where that piece ends. */
  private commentRun(run: CommentRun, depth: number, parent: Piece | undefined): void {
    const label: ChunkLabel = { type: run.kind, kind: "comment", name: undefined, names: CODE_LABEL.names };
    if (!this.startsOnLastLine(run.startByte)) {
      this.codePieces(run.startByte, run.endByte, label, undefined, depth, parent, false);
      return;
    }
    this.joinOrCode(run.startByte, run.firstEnd, label, undefined, depth, parent);
    if (run.secondStart !== undefined) {
      this.codePieces(run.secondStart, run.endByte, label, undefined, depth, parent, false);
    }
  }

  /** Code of `owner`; a run of stray statement terminators (`;`) joins the piece before it. */
  private code(start: number, end: number, owner: DeclarationNode, depth: number, parent: Piece | undefined): void {
    if (this.holdsOnlyTerminators(start, end)) this.joinOrCode(start, end, CODE_LABEL, owner, depth, parent);
    else this.codePieces(start, end, CODE_LABEL, owner, depth, parent, false);
  }

  /**
   * `[start, end)` as one piece that joins the piece before it, or as line pieces when over the budget, each labeled
   * `label` unless it holds the token of a name `owner` binds (see `rangeLabel`).
   */
  private joinOrCode(
    start: number,
    end: number,
    label: ChunkLabel,
    owner: DeclarationNode | undefined,
    depth: number,
    parent: Piece | undefined,
  ): void {
    const tokenCount = this.measure(start, end);
    if (tokenCount === undefined) {
      this.codePieces(start, end, label, owner, depth, parent, true);
      return;
    }
    const pieceLabel = owner ? rangeLabel(owner, start, end, label) : label;
    this.push(pieceLabel, start, end, tokenCount, depth, parent).joins = true;
  }

  /**
   * `[start, end)` as one piece, or as line pieces at the same depth when it is over the budget, each labeled `label`
   * unless it holds the token of a name `owner` binds (see `rangeLabel`).
   */
  private codePieces(
    start: number,
    end: number,
    label: ChunkLabel,
    owner: DeclarationNode | undefined,
    depth: number,
    parent: Piece | undefined,
    isOversized: boolean,
  ): void {
    const tokenCount = isOversized ? undefined : this.measure(start, end);
    if (tokenCount !== undefined) {
      this.push(owner ? rangeLabel(owner, start, end, label) : label, start, end, tokenCount, depth, parent);
      return;
    }
    for (const range of packWithinBudget(this.context, start, end)) {
      const pieceLabel = owner ? rangeLabel(owner, range.start, range.end, label) : label;
      this.push(pieceLabel, range.start, range.end, range.tokenCount, depth, parent);
    }
  }

  private push(
    label: ChunkLabel,
    start: number,
    end: number,
    tokenCount: number,
    depth: number,
    parent: Piece | undefined,
  ): Piece {
    const piece: Piece = {
      start,
      end,
      tokenCount,
      label,
      depth,
      parent,
      isHead: false,
      joins: false,
      declaration: undefined,
    };
    this.pieces.push(piece);
    return piece;
  }

  /** The token count of `[start, end)`, or undefined when it is over `maxTokens` or `maxChars`. */
  private measure(start: number, end: number): number | undefined {
    const { source, tokenizer, maxTokens, maxChars } = this.context;
    if (end - start > maxChars) return undefined;
    const tokenCount = tokenizer(source.slice(start, end));
    return tokenCount <= maxTokens ? tokenCount : undefined;
  }

  /** Whether `offset` is on the line where the last piece ends. */
  private startsOnLastLine(offset: number): boolean {
    const last = this.pieces[this.pieces.length - 1];
    if (!last) return false;
    const lineBreak = nextLineBreak(this.context.newlineOffsets, last.end - 1);
    return lineBreak < 0 || lineBreak >= offset;
  }

  /** The first offset in `[start, end)` that is not whitespace, or `end`. */
  private contentStart(start: number, end: number): number {
    const { source } = this.context;
    let offset = start;
    while (offset < end && isWhitespace(source, offset)) offset++;
    return offset;
  }

  /** The offset just past the last character of `[start, end)` that is not whitespace, or `start`. */
  private contentEnd(start: number, end: number): number {
    const { source } = this.context;
    let offset = end;
    while (offset > start && isWhitespace(source, offset - 1)) offset--;
    return offset;
  }

  private holdsOnlyTerminators(start: number, end: number): boolean {
    const { source } = this.context;
    for (let offset = start; offset < end; offset++) {
      if (source[offset] !== ";" && !isWhitespace(source, offset)) return false;
    }
    return true;
  }
}

/**
 * The label of a piece over `[start, end)` inside `node`. When `node` binds several names, a piece that holds the token
 * of any of them takes its type and kind and lists those names, and has a name only when it holds one that is a whole
 * declarator and starts no other declarator; a piece that holds none takes `empty`. Every token lies in one piece, so
 * a piece matches a name only when it holds the name's text.
 */
function rangeLabel(node: DeclarationNode, start: number, end: number, empty: ChunkLabel): ChunkLabel {
  const { boundNames, declaratorStarts } = node.block;
  let index = firstAtOrAfter(boundNames.length, (at) => boundNames[at]!.start, start);
  if (index >= boundNames.length || boundNames[index]!.start >= end) return empty;
  const held: BoundName[] = [];
  for (; index < boundNames.length && boundNames[index]!.start < end; index++) held.push(boundNames[index]!);
  const startOf = (at: number) => declaratorStarts[at]!;
  const count = declaratorStarts.length;
  const declarators = firstAtOrAfter(count, startOf, end) - firstAtOrAfter(count, startOf, start);
  const only = held.length === 1 ? held[0] : undefined;
  const name = only?.isDeclarator && declarators === 1 ? only.name : undefined;
  return { type: node.label.type, kind: node.label.kind, name, names: [...new Set(held.map((bound) => bound.name))] };
}

/** The index of the first of `count` ascending offsets (`offsetAt`) at or after `offset`, or `count`. */
function firstAtOrAfter(count: number, offsetAt: (index: number) => number, offset: number): number {
  let low = 0;
  let high = count;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (offsetAt(middle) < offset) low = middle + 1;
    else high = middle;
  }
  return low;
}

const UNICODE_WHITESPACE = /\s/u;

/** Whether the UTF-16 code unit at `offset` is whitespace, as `\s` defines it. */
export function isWhitespace(source: string, offset: number): boolean {
  const code = source.charCodeAt(offset);
  if (code < 128) return code === 32 || (code >= 9 && code <= 13);
  return UNICODE_WHITESPACE.test(source[offset]!);
}
