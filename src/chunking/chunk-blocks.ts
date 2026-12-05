import type { LanguageConfig } from "./language-config.js";
import {
  CHUNK_BINDING_CAPTURE,
  CHUNK_BINDING_STATEMENT_CAPTURE,
  CHUNK_CALLBACK_CAPTURE,
  CHUNK_DECLARED_BODY_CAPTURE,
  CHUNK_LEADING_CAPTURE,
  CHUNK_SYNTAX_ERROR_CAPTURE,
  CHUNK_WRAPPED_CAPTURE,
  CHUNK_WRAPPER_CAPTURE,
} from "../languages/query-generator.js";
import { chunkKindTable, type ChunkKindTable } from "./chunk-kinds.js";
import { COMMENT_KIND } from "./chunk-selection.js";
import type { BlockCandidate, BoundName, ChunkCapture, ChunkMatch, DeclarationBlock } from "./types.js";

/** A syntax node that wraps a declaration and belongs to its chunk, such as `export` or a Python decorator list. */
export type ChunkWrapper = {
  wrapper: BlockCandidate;
  wrappedStart: number;
  wrappedEnd: number;
};

export type ChunkBlockGroups = {
  /** One block per declaration range, with its kind and every name it binds. */
  mainBlocks: DeclarationBlock[];
  comments: BlockCandidate[];
  /** Decorators and attributes that precede a declaration as siblings and belong to its chunk. */
  leading: BlockCandidate[];
  wrappers: ChunkWrapper[];
  /**
   * Block bodies of anonymous functions, such as test callbacks, whose comments stay in the chunk around them; never
   * the body of a function a declaration names.
   */
  callbacks: BlockCandidate[];
  /** The 1-based line of each ERROR or MISSING node: where the grammar found a syntax error. */
  syntaxErrorLines: number[];
};

export function collectChunkBlockGroups(language: LanguageConfig, matches: ChunkMatch[]): ChunkBlockGroups {
  const comments: BlockCandidate[] = [];
  const leading: BlockCandidate[] = [];
  const wrappers: ChunkWrapper[] = [];
  const callbacks: BlockCandidate[] = [];
  const declaredBodies = new Set<string>();
  const syntaxErrorLines: number[] = [];
  const blockMatches = new Map<string, BlockMatches>();
  const statementBindings = new Map<string, StatementBindings>();
  /** The names that the root pattern of destructured names captured on each declarator, by where it starts. */
  const declaratorNames = new Map<number, ChunkCapture[]>();

  for (const match of matches) {
    const nameCaptures: ChunkCapture[] = [];
    let blockCapture: ChunkCapture | undefined;
    let wrapperCapture: ChunkCapture | undefined;
    let wrappedCapture: ChunkCapture | undefined;
    let bindingCapture: ChunkCapture | undefined;
    let statementCapture: ChunkCapture | undefined;

    for (const capture of match.captures) {
      const { name } = capture;

      if (name === language.captures.name) {
        if (capture.text) nameCaptures.push(capture);
      } else if (language.captures.comments.includes(name)) {
        comments.push(candidateFor(name === "chunk.docstring" ? "docstring" : COMMENT_KIND, capture));
      } else if (name === language.captures.innerBlock) {
        // Split points (inner control flow) are no declarations, and chunking does not split at them.
        continue;
      } else if (name === CHUNK_LEADING_CAPTURE) {
        leading.push(candidateFor("leading", capture));
      } else if (name === CHUNK_WRAPPER_CAPTURE) {
        wrapperCapture = capture;
      } else if (name === CHUNK_WRAPPED_CAPTURE) {
        wrappedCapture = capture;
      } else if (name === CHUNK_SYNTAX_ERROR_CAPTURE) {
        syntaxErrorLines.push(capture.startLine);
      } else if (name === CHUNK_CALLBACK_CAPTURE) {
        callbacks.push(candidateFor(CALLBACK_KIND, capture));
      } else if (name === CHUNK_DECLARED_BODY_CAPTURE) {
        declaredBodies.add(rangeKey(capture));
      } else if (name === CHUNK_BINDING_CAPTURE) {
        bindingCapture = capture;
      } else if (name === CHUNK_BINDING_STATEMENT_CAPTURE) {
        statementCapture = capture;
      } else if (name.startsWith(language.captures.blockPrefix)) {
        // A pattern can capture a declaration and a node inside it; the declaration is the widest capture.
        const isWider =
          !blockCapture || capture.startByte < blockCapture.startByte || capture.endByte > blockCapture.endByte;
        if (isWider) blockCapture = capture;
      }
    }

    if (wrapperCapture && wrappedCapture) {
      wrappers.push({
        wrapper: candidateFor("wrapper", wrapperCapture),
        wrappedStart: wrappedCapture.startByte,
        wrappedEnd: wrappedCapture.endByte,
      });
    }

    // A binding belongs to the statement that a block pattern captured, or to the one that only counts its bindings.
    // The root pattern of destructured names captures a declarator with its names alone; they join its statement below.
    const bindingStatement = blockCapture ?? statementCapture;
    if (bindingCapture && bindingStatement) {
      recordBinding(statementBindings, bindingStatement, bindingCapture, nameCaptures);
    } else if (bindingCapture) {
      const captured = declaratorNames.get(bindingCapture.startByte);
      if (captured) captured.push(...nameCaptures);
      else declaratorNames.set(bindingCapture.startByte, nameCaptures);
    }
    if (blockCapture) {
      const type = blockCapture.name.slice(language.captures.blockPrefix.length) || blockCapture.nodeType;
      recordBlockMatch(blockMatches, blockCapture, type, nameCaptures);
    }
  }

  // The declarators of a binding statement bind the destructured names the root pattern captured on them; those of
  // every other declarator, such as a local's, belong to no binding statement.
  for (const { bindings } of statementBindings.values()) {
    for (const [start, names] of bindings) {
      for (const name of declaratorNames.get(start) ?? []) addName(names, name);
    }
  }

  const kinds = chunkKindTable(language.definition);
  const blocks: DeclarationBlock[] = [];
  for (const [range, entry] of blockMatches) {
    if (bindsSeveral(statementBindings.get(range))) continue;
    // The patterns captured each name on its own: every name is a declarator of its own.
    const boundNames = bySourceOrder(entry.names).map(([start, name]) => ({ name, start, isDeclarator: true }));
    blocks.push(declarationBlock(entry.capture, entry.type, kinds, boundNames, undefined, false));
  }
  // A statement that binds several names (`export const a = () => 1, { b } = c;`), by identifier or by destructuring,
  // is one block of the statement's type that lists every name it binds and takes none as its `name`, so no chunk
  // carries one binding's name over another binding or its comment. Split, each piece lists the names whose token
  // lies in it.
  for (const bindings of statementBindings.values()) {
    if (!bindsSeveral(bindings)) continue;
    const type = kinds.statementTypeOf(bindings.statement.nodeType);
    const declarators = bySourceOrder(bindings.bindings);
    const boundNames = declarators.flatMap(([start, captured]) => {
      const names = bySourceOrder(captured);
      // A binding is its one name when it starts with it; a pattern can bind names nested deeper than it lists.
      const isDeclarator = names.length === 1 && names[0]![0] === start;
      return names.map(([nameStart, name]) => ({ name, start: nameStart, isDeclarator }));
    });
    const declaratorStarts = declarators.map(([start]) => start);
    blocks.push(declarationBlock(bindings.statement, type, kinds, boundNames, declaratorStarts, true));
  }

  blocks.sort((a, b) => a.startByte - b.startByte || a.endByte - b.endByte);
  comments.sort((a, b) => a.startByte - b.startByte || a.endByte - b.endByte);
  leading.sort((a, b) => a.startByte - b.startByte || a.endByte - b.endByte);
  const anonymousCallbacks = callbacks
    .filter((callback) => !declaredBodies.has(rangeKey(callback)))
    .sort((a, b) => a.startByte - b.startByte || b.endByte - a.endByte);

  return {
    mainBlocks: blocks,
    comments,
    leading,
    wrappers,
    callbacks: anonymousCallbacks,
    syntaxErrorLines,
  };
}

/** The block patterns that matched one declaration, in the order of their matches. */
type BlockMatches = {
  capture: ChunkCapture;
  /** The declaration's type: a named pattern's over an unnamed one's, and the alphabetically first for one name. */
  type: string;
  /** The name that the pattern giving `type` captured. */
  typeName: string | undefined;
  /** Every name the patterns captured, by the offset where it starts. */
  names: Map<number, string>;
};

function recordBlockMatch(
  blockMatches: Map<string, BlockMatches>,
  capture: ChunkCapture,
  type: string,
  nameCaptures: readonly ChunkCapture[],
): void {
  const range = rangeKey(capture);
  const typeName = nameCaptures[0]?.text;
  let entry = blockMatches.get(range);
  if (!entry) {
    entry = { capture, type, typeName, names: new Map() };
    blockMatches.set(range, entry);
  } else {
    const takesType = (!entry.typeName && typeName) || (entry.typeName === typeName && type < entry.type);
    if (takesType) {
      entry.type = type;
      entry.typeName = typeName;
    }
  }
  for (const name of nameCaptures) addName(entry.names, name);
}

/** The statement a binding capture belongs to, and its bindings: where each starts, and the names it binds by start. */
type StatementBindings = { statement: ChunkCapture; bindings: Map<number, Map<number, string>> };

function recordBinding(
  statementBindings: Map<string, StatementBindings>,
  statement: ChunkCapture,
  binding: ChunkCapture,
  nameCaptures: readonly ChunkCapture[],
): void {
  const range = rangeKey(statement);
  let entry = statementBindings.get(range);
  if (!entry) {
    entry = { statement, bindings: new Map() };
    statementBindings.set(range, entry);
  }
  let names = entry.bindings.get(binding.startByte);
  if (!names) {
    names = new Map();
    entry.bindings.set(binding.startByte, names);
  }
  for (const name of nameCaptures) addName(names, name);
}

/** Whether a statement makes several bindings, by identifier or by destructuring. */
function bindsSeveral(entry: StatementBindings | undefined): boolean {
  return (entry?.bindings.size ?? 0) > 1;
}

function addName(names: Map<number, string>, capture: ChunkCapture): void {
  if (!names.has(capture.startByte)) names.set(capture.startByte, capture.text);
}

/** The entries of `map`, keyed by source offset, in source order. */
function bySourceOrder<Value>(map: ReadonlyMap<number, Value>): Array<[number, Value]> {
  return [...map].sort((left, right) => left[0] - right[0]);
}

/**
 * The block of a declaration of `type` that binds `boundNames`: named when they are one name, unless it is a statement
 * that makes several bindings, some of whose names its patterns cannot list (a pattern nested in a destructuring
 * pattern). A block that binds names without a name keeps them, and where its declarators start (by default, at each
 * name), for the pieces it splits into.
 */
function declarationBlock(
  capture: ChunkCapture,
  type: string,
  kinds: ChunkKindTable,
  boundNames: BoundName[],
  declaratorStarts: number[] | undefined,
  makesSeveralBindings: boolean,
): DeclarationBlock {
  const names = [...new Set(boundNames.map((bound) => bound.name))];
  const block: DeclarationBlock = {
    ...candidateFor(type, capture),
    declaredKind: kinds.kindOf(type),
    names,
    boundNames: [],
    declaratorStarts: [],
  };
  if (names.length === 1 && !makesSeveralBindings) {
    block.name = names[0]!;
  } else if (names.length) {
    block.boundNames = boundNames;
    block.declaratorStarts = declaratorStarts ?? boundNames.map((bound) => bound.start);
  }
  return block;
}

function rangeKey(range: { startByte: number; endByte: number }): string {
  return `${range.startByte}:${range.endByte}`;
}

/** Kind of a callback body; callbacks get no chunk of their own. */
const CALLBACK_KIND = "callback";

function candidateFor(kind: string, capture: ChunkCapture): BlockCandidate {
  return {
    kind,
    startByte: capture.startByte,
    endByte: capture.endByte,
    startLine: capture.startLine,
    endLine: capture.endLine,
  };
}

/**
 * Extends each block over the nodes that wrap it, such as `export` before a declaration or a Python decorator
 * list, so the chunk holds the whole declaration. A wrapper of a wrapper extends the block again.
 */
export function applyChunkWrappers<Block extends BlockCandidate>(
  blocks: Block[],
  wrappers: readonly ChunkWrapper[],
): Block[] {
  if (!wrappers.length) return blocks;
  const wrapperOf = new Map<string, BlockCandidate>();
  for (const { wrapper, wrappedStart, wrappedEnd } of wrappers) {
    const isLargerThanWrapped = wrapper.startByte < wrappedStart || wrapper.endByte > wrappedEnd;
    if (isLargerThanWrapped) wrapperOf.set(`${wrappedStart}:${wrappedEnd}`, wrapper);
  }
  return blocks.map((block) => {
    let wrapper = wrapperOf.get(`${block.startByte}:${block.endByte}`);
    if (!wrapper) return block;
    let wrapped: Block = block;
    while (wrapper) {
      wrapped = { ...wrapped, ...rangeOf(wrapper) };
      wrapper = wrapperOf.get(`${wrapped.startByte}:${wrapped.endByte}`);
    }
    return wrapped;
  });
}

function rangeOf(candidate: BlockCandidate): Pick<BlockCandidate, "startByte" | "endByte" | "startLine" | "endLine"> {
  return {
    startByte: candidate.startByte,
    endByte: candidate.endByte,
    startLine: candidate.startLine,
    endLine: candidate.endLine,
  };
}
