import path from "node:path";
import { previewRenameInSnapshot } from "../../src/agent/rename-preview.js";
import type { AgentProjectSnapshot } from "../../src/agent/session.js";
import { findReferences, symbolId } from "../../src/index.js";
import { normalizePath } from "../../src/util/paths.js";
import { requestAt, siteOf, type Site } from "./warm-builds.js";

/** Reference coverage of the declaration at `site`: its state, reasons and the files that hold the doubt. */
export async function coverageAt(root: string, snapshot: AgentProjectSnapshot, site: Site) {
  const result = await findReferences(snapshot.index, await requestAt(root, site));
  if (result.status !== "ok") throw new Error(`${site.file}: ${result.reason}`);
  const { state, reasons = [], affectedFiles = [], unaccountedOccurrence } = result.referenceCoverage;
  return {
    state,
    reasons,
    affected: affectedFiles.map((file) => normalizePath(path.relative(root, file))).sort(),
    ...(unaccountedOccurrence && {
      unaccountedOccurrence: siteOf(root, unaccountedOccurrence.file, unaccountedOccurrence.range),
    }),
  };
}

/** Whether renaming the declaration at `site` is safe, and the reasons each unsafe site gives. */
export async function renameAt(root: string, snapshot: AgentProjectSnapshot, site: Site) {
  const result = await findReferences(snapshot.index, await requestAt(root, site));
  if (result.status !== "ok") throw new Error(`${site.file}: ${result.reason}`);
  const preview = await previewRenameInSnapshot(snapshot, {
    root,
    handle: symbolId(result.definition),
    newName: "Renamed",
  });
  const occurrence = preview.unsafeSites.find((unsafe) => unsafe.reason === "unaccounted_occurrence")?.location;
  return {
    safe: preview.safe,
    reasons: preview.unsafeSites.map((unsafe) => unsafe.reason),
    ...(occurrence && { unaccountedOccurrence: siteOf(root, path.join(root, occurrence.file), occurrence.range) }),
  };
}

/** The answers of a declaration nothing makes doubtful. */
export const UNDOUBTED = { state: "complete", reasons: [] as string[], affected: [] as string[] };

/** The answers of a declaration that an unbound `import` of its module makes doubtful, naming the importing files. */
export function doubtedBy(...affected: string[]) {
  return { state: "partial", reasons: ["unresolved_import"], affected };
}

export function unaccountedAt(unaccountedOccurrence: string) {
  return { state: "partial", reasons: ["unaccounted_occurrence"], affected: [], unaccountedOccurrence };
}

export function renameDoubtAt(unaccountedOccurrence: string) {
  return { safe: false, reasons: ["unaccounted_occurrence"], unaccountedOccurrence };
}
