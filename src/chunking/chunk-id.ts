import { createHash } from "node:crypto";
import type { Chunk, LinkedChunk } from "./types.js";

/**
 * Assigns content-addressed IDs after chunking has finalized each chunk's text.
 * Identical chunks use a deterministic suffix only to preserve uniqueness.
 */
export function withStableChunkIds(chunks: Chunk[], languageId: string, filePath: string | undefined): Chunk[] {
  const occurrences = new Map<string, number>();
  const scopedPath = filePath ?? "unknown";

  return chunks.map((chunk) => {
    const digest = createHash("sha256")
      .update("codegraph-chunk-id-v1\0")
      .update(languageId)
      .update("\0")
      .update(scopedPath)
      .update("\0")
      .update(chunk.type)
      .update("\0")
      .update(chunk.name ?? "")
      .update("\0")
      .update(chunk.text)
      .digest("hex");
    const occurrence = occurrences.get(digest) ?? 0;
    occurrences.set(digest, occurrence + 1);
    const id =
      occurrence === 0
        ? `${languageId}:${scopedPath}:${digest}`
        : `${languageId}:${scopedPath}:${digest}:${occurrence}`;

    return { ...chunk, id };
  });
}

/**
 * `chunks` with content-addressed IDs (`withStableChunkIds`) and, for each chunk linked to the chunk where its
 * enclosing declaration starts, that chunk's ID as `parentId`. A parent must be one of `chunks`. The partition chunks
 * take their IDs first, in the order given, and the overlays after them, so a partition chunk has the same ID in both
 * layouts and an overlay that repeats one gets the next occurrence suffix.
 */
export function withChunkIds(
  chunks: readonly LinkedChunk[],
  languageId: string,
  filePath: string | undefined,
): Chunk[] {
  const order = [...chunks.keys()].sort(
    (left, right) => Number(chunks[left]!.overlay) - Number(chunks[right]!.overlay),
  );
  const identified = withStableChunkIds(
    order.map((index) => {
      const { parent: _parent, overlay: _overlay, ...chunk } = chunks[index]!;
      return { id: "", ...chunk };
    }),
    languageId,
    filePath,
  );
  const ids: string[] = [];
  for (let position = 0; position < order.length; position++) ids[order[position]!] = identified[position]!.id;
  const indexOf = new Map<LinkedChunk, number>();
  for (let index = 0; index < chunks.length; index++) indexOf.set(chunks[index]!, index);
  return chunks.map(({ parent, overlay: _overlay, ...chunk }, index): Chunk => {
    const id = ids[index]!;
    if (!parent) return { id, ...chunk };
    const parentIndex = indexOf.get(parent);
    if (parentIndex === undefined) throw new Error("A chunk's parent is not among the chunks of its file.");
    return { id, ...chunk, parentId: ids[parentIndex]! };
  });
}
