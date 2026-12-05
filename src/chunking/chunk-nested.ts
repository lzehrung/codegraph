import { assemblePieces, type AssembledChunk } from "./chunk-assembly.js";
import { splitDeclarationPieces } from "./chunk-partition.js";
import type { DeclarationNode } from "./chunk-selection.js";
import type { ChunkContext } from "./types.js";

/**
 * The overlays of the `nested` layout: a chunk for every declaration inside a whole chunk of `partition`, recursively.
 * An overlay holds the text the declaration would get if the declarations around it were split, so its ID equals its
 * partition chunk at a budget that splits them. Its parent is the chunk of the declaration around it: an overlay, or
 * the whole chunk. `partition` is the partition before merging; overlays never merge.
 */
export function nestedOverlays(partition: readonly AssembledChunk[], context: ChunkContext): AssembledChunk[] {
  const overlays: AssembledChunk[] = [];
  for (const whole of partition) {
    const { declaration } = whole;
    if (!declaration) continue;
    // The pieces that joined the whole chunk after the declaration join the last chunk of its split.
    const pieces = splitDeclarationPieces(declaration, whole.depth, context);
    const split = assemblePieces([...pieces, ...(whole.joined ?? [])], whole.start, whole.end, context);
    appendOverlays(declaration, whole, split, context, overlays);
  }
  return overlays;
}

/** Appends the overlay of each member of `declaration`, and of the members inside it, in source order. */
function appendOverlays(
  declaration: DeclarationNode,
  parent: AssembledChunk,
  split: readonly AssembledChunk[],
  context: ChunkContext,
  overlays: AssembledChunk[],
): void {
  for (const member of declaration.members) {
    const { startByte, endByte, kind, name } = member.block;
    const start = chunkHolding(split, startByte).start;
    const end = chunkHolding(split, endByte - 1).end;
    const overlay: AssembledChunk = {
      start,
      end,
      tokenCount: context.tokenizer(context.source.slice(start, end)),
      type: kind,
      name,
      depth: parent.depth + 1,
      parent,
      isHead: false,
      declaration: undefined,
      joined: undefined,
    };
    overlays.push(overlay);
    appendOverlays(member, overlay, split, context, overlays);
  }
}

/** The chunk of `chunks` (which tile a range in order) that holds `offset`. */
function chunkHolding(chunks: readonly AssembledChunk[], offset: number): AssembledChunk {
  let low = 0;
  let high = chunks.length - 1;
  while (low < high) {
    const mid = (low + high + 1) >>> 1;
    if (chunks[mid]!.start <= offset) low = mid;
    else high = mid - 1;
  }
  return chunks[low]!;
}
