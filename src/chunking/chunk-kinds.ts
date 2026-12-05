import type { LanguageDefinition } from "../languages/types.js";
import type { ChunkKind } from "./types.js";

/** Kinds whose declarations make the functions and variables declared directly inside them members. */
const CONTAINER_KINDS: Partial<Record<ChunkKind, true>> = {
  class: true,
  struct: true,
  interface: true,
  enum: true,
  impl: true,
};

/** What a function or variable declared directly inside a container is. */
const MEMBER_KINDS: Partial<Record<ChunkKind, ChunkKind>> = { function: "method", variable: "property" };

/**
 * The kind of a declaration of `kind` whose nearest enclosing declaration has `enclosingKind`: a function or variable
 * directly inside a class, struct, interface, enum or impl is a method or property, and any other declaration keeps
 * its kind.
 */
export function memberKind(kind: ChunkKind, enclosingKind: ChunkKind): ChunkKind {
  if (!CONTAINER_KINDS[enclosingKind]) return kind;
  return MEMBER_KINDS[kind] ?? kind;
}

/** Kinds of chunks that hold no declaration. */
const CONTENT_KINDS: Partial<Record<ChunkKind, true>> = { code: true, comment: true, text: true };

/** Whether a chunk of `kind` holds a declaration rather than only code, comments or text. */
export function holdsDeclaration(kind: ChunkKind): boolean {
  return !CONTENT_KINDS[kind];
}

/** The kinds a language declares for its chunk blocks, and the chunk type of its statements that bind several names. */
export type ChunkKindTable = {
  /** The kind of a chunk of `type`, a block's capture id; `code` when the language declares none. */
  kindOf(type: string): ChunkKind;
  /** The type of the chunk of a statement of node type `nodeType` that binds several names. */
  statementTypeOf(nodeType: string): string;
};

const tables = new WeakMap<LanguageDefinition, ChunkKindTable>();

/** The kind table of `definition`, built once from its chunk blocks and binding statements. */
export function chunkKindTable(definition: LanguageDefinition): ChunkKindTable {
  let table = tables.get(definition);
  if (!table) {
    table = buildChunkKindTable(definition);
    tables.set(definition, table);
  }
  return table;
}

function buildChunkKindTable(definition: LanguageDefinition): ChunkKindTable {
  const { blocks, bindingStatements = [] } = definition.structure;
  const kinds = new Map<string, ChunkKind>();
  for (const block of blocks) {
    if (!block.kind) continue;
    // The generated query captures each block as `chunk.block.<captureId or type>`, which becomes the chunk's type.
    const type = block.captureId || block.type;
    const declared = kinds.get(type);
    if (declared && declared !== block.kind) {
      throw new Error(
        `The ${definition.id} chunk blocks declare both "${declared}" and "${block.kind}" for "${type}".`,
      );
    }
    kinds.set(type, block.kind);
  }
  const statementTypes = new Map<string, string>();
  for (const statement of bindingStatements) {
    const type = statement.captureId || statement.type;
    const declared = statementTypes.get(statement.type);
    if (declared && declared !== type) {
      throw new Error(
        `The ${definition.id} binding statements give "${statement.type}" both "${declared}" and "${type}".`,
      );
    }
    statementTypes.set(statement.type, type);
  }
  return {
    kindOf: (type) => kinds.get(type) ?? "code",
    statementTypeOf: (nodeType) => statementTypes.get(nodeType) ?? nodeType,
  };
}
