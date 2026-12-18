import path from "node:path";
import { previewRenameInSnapshot, type RenamePreviewResponse } from "../../src/agent/rename-preview.js";
import type { AgentProjectSnapshot } from "../../src/agent/session.js";
import { findReferences, symbolId, type ProjectIndex } from "../../src/index.js";
import { placeOf, type Batch3Fixture, type Place, type Sources } from "./csharp-java-batch3-fixture.js";
import { siteOf } from "./warm-builds.js";

/** `file:line:column` of each place, sorted. */
export function placeKeys(sources: Sources, places: readonly Place[]): string[] {
  return places
    .map((place) => {
      const { line, column } = placeOf(sources, place);
      return `${place.file}:${line}:${column}`;
    })
    .sort();
}

/** The rename preview of the declaration at `declaration`, started from the handle `findReferences` answers there. */
export async function previewRenameAt(
  fixture: Batch3Fixture,
  index: ProjectIndex,
  snapshot: AgentProjectSnapshot,
  declaration: Place,
): Promise<RenamePreviewResponse> {
  const at = placeOf(fixture.sources, declaration);
  const found = await findReferences(index, { file: fixture.files[declaration.file]!, ...at });
  if (found.status !== "ok") throw new Error(`no declaration at ${declaration.file}:${at.line}:${at.column}`);
  return await previewRenameInSnapshot(snapshot, {
    root: fixture.root,
    handle: symbolId(found.definition),
    newName: "renamed",
  });
}

/** The sites a rename preview edits, as `file:line:column`. */
export function editKeys(fixture: Batch3Fixture, preview: RenamePreviewResponse): string[] {
  return preview.edits.map((edit) => siteOf(fixture.root, path.resolve(fixture.root, edit.file), edit.range)).sort();
}
