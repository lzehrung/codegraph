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
import { COMMENT_KIND } from "./chunk-selection.js";
import type { BlockCandidate, ChunkCapture, ChunkMatch } from "./types.js";

/** A syntax node that wraps a declaration and belongs to its chunk, such as `export` or a Python decorator list. */
export type ChunkWrapper = {
  wrapper: BlockCandidate;
  wrappedStart: number;
  wrappedEnd: number;
};

export type ChunkBlockGroups = {
  mainBlocks: BlockCandidate[];
  innerBlocks: BlockCandidate[];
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
  const mainBlocks: BlockCandidate[] = [];
  const innerBlocks: BlockCandidate[] = [];
  const comments: BlockCandidate[] = [];
  const leading: BlockCandidate[] = [];
  const wrappers: ChunkWrapper[] = [];
  const callbacks: BlockCandidate[] = [];
  const declaredBodies = new Set<string>();
  const syntaxErrorLines: number[] = [];
  const statementBindings = new Map<string, StatementBindings>();

  for (const match of matches) {
    let nameCapture: ChunkCapture | undefined;
    let blockCapture: ChunkCapture | undefined;
    let innerCapture: ChunkCapture | undefined;
    let wrapperCapture: ChunkCapture | undefined;
    let wrappedCapture: ChunkCapture | undefined;
    let bindingCapture: ChunkCapture | undefined;
    let statementCapture: ChunkCapture | undefined;
    const matchDeclaredBodies: string[] = [];

    for (const capture of match.captures) {
      const { name } = capture;

      if (name === language.captures.name) {
        nameCapture = capture;
      } else if (language.captures.comments.includes(name)) {
        comments.push(candidateFor(name === "chunk.docstring" ? "docstring" : COMMENT_KIND, capture));
      } else if (name === language.captures.innerBlock) {
        innerCapture = capture;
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
        matchDeclaredBodies.push(rangeKey(capture));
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

    if (innerCapture) innerBlocks.push(candidateFor("inner", innerCapture));

    if (wrapperCapture && wrappedCapture) {
      wrappers.push({
        wrapper: candidateFor("wrapper", wrapperCapture),
        wrappedStart: wrappedCapture.startByte,
        wrappedEnd: wrappedCapture.endByte,
      });
    }

    for (const body of matchDeclaredBodies) declaredBodies.add(body);
    // A binding belongs to the statement that a block pattern captured, or to the one that only counts its bindings.
    const bindingStatement = blockCapture ?? statementCapture;
    if (bindingCapture && bindingStatement) {
      recordBinding(statementBindings, rangeKey(bindingStatement), bindingCapture, matchDeclaredBodies);
    }
    if (blockCapture) {
      const kind = blockCapture.name.slice(language.captures.blockPrefix.length) || blockCapture.nodeType;
      const candidate = candidateFor(kind, blockCapture);
      if (nameCapture) candidate.name = nameCapture.text;
      mainBlocks.push(candidate);
    }
  }

  // A statement that binds several names (`export const a = () => 1, { b } = c;`), by identifier or by destructuring,
  // is no block, as in earlier versions: its text stays in the misc chunk around it and its comments in comment chunks,
  // so no chunk carries one binding's name over another binding or its comment. The function bodies it declares stay
  // callbacks, whose comments stay in the chunk around them.
  const multiBindingStatements = new Set<string>();
  for (const [statement, bindings] of statementBindings) {
    if (bindings.starts.size < 2) continue;
    multiBindingStatements.add(statement);
    for (const body of bindings.declaredBodies) declaredBodies.delete(body);
  }
  const blocks = multiBindingStatements.size
    ? mainBlocks.filter((block) => !multiBindingStatements.has(rangeKey(block)))
    : mainBlocks;

  blocks.sort((a, b) => a.startByte - b.startByte || a.endByte - b.endByte);
  innerBlocks.sort((a, b) => a.startByte - b.startByte || a.endByte - b.endByte);
  comments.sort((a, b) => a.startByte - b.startByte || a.endByte - b.endByte);
  leading.sort((a, b) => a.startByte - b.startByte || a.endByte - b.endByte);
  const anonymousCallbacks = callbacks
    .filter((callback) => !declaredBodies.has(rangeKey(callback)))
    .sort((a, b) => a.startByte - b.startByte || b.endByte - a.endByte);

  return {
    mainBlocks: blocks,
    innerBlocks,
    comments,
    leading,
    wrappers,
    callbacks: anonymousCallbacks,
    syntaxErrorLines,
  };
}

/** Where each captured binding of a statement starts, and the function bodies its bindings declare. */
type StatementBindings = { starts: Set<number>; declaredBodies: string[] };

function recordBinding(
  statementBindings: Map<string, StatementBindings>,
  statement: string,
  binding: ChunkCapture,
  declaredBodies: readonly string[],
): void {
  let bindings = statementBindings.get(statement);
  if (!bindings) {
    bindings = { starts: new Set(), declaredBodies: [] };
    statementBindings.set(statement, bindings);
  }
  bindings.starts.add(binding.startByte);
  bindings.declaredBodies.push(...declaredBodies);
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
export function applyChunkWrappers(blocks: BlockCandidate[], wrappers: readonly ChunkWrapper[]): BlockCandidate[] {
  if (!wrappers.length) return blocks;
  const wrapperOf = new Map<string, BlockCandidate>();
  for (const { wrapper, wrappedStart, wrappedEnd } of wrappers) {
    const isLargerThanWrapped = wrapper.startByte < wrappedStart || wrapper.endByte > wrappedEnd;
    if (isLargerThanWrapped) wrapperOf.set(`${wrappedStart}:${wrappedEnd}`, wrapper);
  }
  return blocks.map((block) => {
    let wrapper = wrapperOf.get(`${block.startByte}:${block.endByte}`);
    if (!wrapper) return block;
    let wrapped: BlockCandidate = block;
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
