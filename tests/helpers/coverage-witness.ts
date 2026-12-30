import path from "node:path";
import { expect } from "vitest";
import type { RenamePreviewResponse } from "../../src/agent/rename-preview.js";
import type { ReferenceCoverage } from "../../src/indexer/types.js";
import { normalizePath } from "../../src/util/paths.js";
import { supportForFileWithoutHeaderSample } from "../../src/languages.js";
import { isInRust } from "./engine.js";

export function referenceDoubtSite(coverage: ReferenceCoverage, root: string): string | undefined {
  const site = coverage.unaccountedOccurrence;
  if (!site) return undefined;
  return `${normalizePath(path.relative(root, site.file))}:${site.range.start.line}:${site.range.start.column}`;
}

export function expectReferenceDoubt(coverage: ReferenceCoverage, root: string, witness: string, label?: string): void {
  expect(coverage.state, label).toBe("partial");
  expect(coverage.reasons, label).toEqual(["unaccounted_occurrence"]);
  const language = supportForFileWithoutHeaderSample(witness.replace(/:\d+:\d+$/, ""))?.id ?? "";
  if (!isInRust(language)) expect(coverage.affectedFiles, label).toBeUndefined();
  expect(referenceDoubtSite(coverage, root), label).toBe(witness);
}

export function expectRenameDoubt(preview: Pick<RenamePreviewResponse, "safe" | "unsafeSites">, witness: string): void {
  expect(preview.safe).toBe(false);
  expect(
    preview.unsafeSites.map(
      ({ reason, location: { file, range } }) => `${reason}:${file}:${range.start.line}:${range.start.column}`,
    ),
  ).toEqual([`unaccounted_occurrence:${witness}`]);
}
