import type { LanguageDefinition } from "./types.js";

/** Capture for a decorator or attribute that precedes a declaration as a sibling and belongs to its chunk. */
export const CHUNK_LEADING_CAPTURE = "chunk.leading";
/** Capture for a node that wraps a declaration (`export`, a Python decorator list) and belongs to its chunk. */
export const CHUNK_WRAPPER_CAPTURE = "chunk.wrapper";
/** Capture for the declaration a `CHUNK_WRAPPER_CAPTURE` node wraps. */
export const CHUNK_WRAPPED_CAPTURE = "chunk.wrapped";
/** Capture for an ERROR or MISSING node: a syntax error the chunk result reports as a `parse-error` fallback. */
export const CHUNK_SYNTAX_ERROR_CAPTURE = "chunk.syntax_error";
/** Capture for the block body of an anonymous function, such as a test callback. */
export const CHUNK_CALLBACK_CAPTURE = "chunk.callback";
/**
 * Capture for the body of a function that a declaration names (`const run = () => {}`). That body belongs to the
 * declaration's chunk, so it is never also a callback.
 */
export const CHUNK_DECLARED_BODY_CAPTURE = "chunk.declared_body";
/**
 * Capture for one binding of a statement that can bind several names (`const a = () => 1, { b } = c`); a statement
 * with several captured bindings gets no block, so it chunks as the misc text around it.
 */
export const CHUNK_BINDING_CAPTURE = "chunk.binding";
/**
 * Capture for the statement of a `CHUNK_BINDING_CAPTURE` binding that no block pattern names, so every declarator of
 * the statement counts, including a destructuring pattern, which is no block of its own.
 */
export const CHUNK_BINDING_STATEMENT_CAPTURE = "chunk.binding_statement";

/**
 * Generates a Tree-sitter query string for semantic chunking based on the language definition.
 */
export function generateChunkingQuery(def: LanguageDefinition): string {
  const parts: string[] = [];

  // 1. Comments
  if (def.structure.comments.length) {
    parts.push(`;; ----- Comments -----`);
    for (const type of def.structure.comments) {
      parts.push(`(${type}) @chunk.comment`);
    }
    parts.push("");
  }

  // 2. Blocks (Classes, Functions, etc.)
  if (def.structure.blocks.length) {
    parts.push(`;; ----- Blocks -----`);
    for (const block of def.structure.blocks) {
      let query = `(${block.type}`;
      if (block.nameQuery) {
        query += ` ${block.nameQuery}`;
      }

      const isBlockCapture = block.isBlock ?? true;
      if (isBlockCapture) {
        query += `) @chunk.block.${block.captureId || block.type}`;
      } else {
        query += `)`;
      }

      parts.push(withParentTypes(query, block.parentType));
    }
    parts.push("");
  }

  // 2b. Every name a declaration statement binds, so that a statement binding several gets no block
  const bindingStatements = def.structure.bindingStatements ?? [];
  if (bindingStatements.length) {
    parts.push(`;; ----- Names bound by one statement -----`);
    for (const { type, declarator, parentType } of bindingStatements) {
      const query = `(${type} (${declarator}) @${CHUNK_BINDING_CAPTURE}) @${CHUNK_BINDING_STATEMENT_CAPTURE}`;
      parts.push(withParentTypes(query, parentType));
    }
    parts.push("");
  }

  // 3. Nodes that belong to the chunk of the declaration they wrap or precede
  const wrappers = def.structure.wrappers ?? [];
  const leading = def.structure.leading ?? [];
  if (wrappers.length || leading.length) {
    parts.push(`;; ----- Attached to declarations -----`);
    for (const wrapper of wrappers) {
      const wrapped = wrapper.field ? `${wrapper.field}: (_)` : "(_)";
      parts.push(`(${wrapper.type} ${wrapped} @${CHUNK_WRAPPED_CAPTURE}) @${CHUNK_WRAPPER_CAPTURE}`);
    }
    for (const type of leading) {
      parts.push(`(${type}) @${CHUNK_LEADING_CAPTURE}`);
    }
    parts.push("");
  }

  // 4. Bodies of anonymous functions
  const callbacks = def.structure.callbacks ?? [];
  if (callbacks.length) {
    parts.push(`;; ----- Callback bodies -----`);
    for (const callback of callbacks) {
      parts.push(`(${callback.type} body: (${callback.body}) @${CHUNK_CALLBACK_CAPTURE})`);
    }
    parts.push("");
  }

  // 5. Split Points (Inner control flow)
  if (def.structure.splitPoints.length) {
    parts.push(`;; ----- Split Points -----`);
    for (const type of def.structure.splitPoints) {
      parts.push(`(${type}) @chunk.block.inner`);
    }
    parts.push("");
  }

  // 6. Syntax errors, which the result reports
  parts.push(`;; ----- Syntax errors -----`);
  parts.push(`(ERROR) @${CHUNK_SYNTAX_ERROR_CAPTURE}`);
  parts.push(`(MISSING) @${CHUNK_SYNTAX_ERROR_CAPTURE}`);
  parts.push("");

  return parts.join("\n");
}

/** `query` as a direct child of any of `parentType`, or unchanged when there is none. */
function withParentTypes(query: string, parentType: string | readonly string[] | undefined): string {
  const parentTypes = typeof parentType === "string" ? [parentType] : (parentType ?? []);
  if (parentTypes.length === 1) return `(${parentTypes[0]} ${query})`;
  if (parentTypes.length > 1) return `[${parentTypes.map((type) => `(${type} ${query})`).join(" ")}]`;
  return query;
}
