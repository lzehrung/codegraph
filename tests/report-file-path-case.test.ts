import { afterEach, describe, expect, it } from "vitest";
import fsp from "node:fs/promises";
import path from "node:path";
import { analyzeImpactFromDiff } from "../src/impact/index.js";
import { buildProjectIndexFromFiles, buildReviewReport, type ProjectIndex } from "../src/index.js";
import { fileIdentityKey, resetFileIdentityCaseSensitivityForTests } from "../src/util/paths.js";
import { mkTmpDir } from "./helpers/filesystem.js";

const PROJECT_FILES: Record<string, string> = {
  "README.md": "# Readme\n",
  "Docs/Guide.md": "# Guide\n\n[Missing](./missing.md)\n[Inner](./Sub/Inner.md)\n",
  "Docs/Sub/Inner.md": "# Inner\n\n[Missing](../nope.md)\n",
  "src/Mixed/Service.ts": "export const service = 1;\n",
};

const DIFF_TEXT = [
  "diff --git a/Docs/Guide.md b/Docs/Guide.md",
  "index 1234567..abcdef0 100644",
  "--- a/Docs/Guide.md",
  "+++ b/Docs/Guide.md",
  "@@ -0,0 +1 @@",
  "+[Missing](./missing.md)",
  "diff --git a/Docs/Sub/Inner.md b/Docs/Sub/Inner.md",
  "index 1234567..abcdef0 100644",
  "--- a/Docs/Sub/Inner.md",
  "+++ b/Docs/Sub/Inner.md",
  "@@ -0,0 +1 @@",
  "+[Missing](../nope.md)",
  "",
].join("\n");

const EXPECTED_FAILURES = [
  ["Docs/Guide.md", "Docs/missing.md"],
  ["Docs/Sub/Inner.md", "Docs/nope.md"],
];

afterEach(() => {
  resetFileIdentityCaseSensitivityForTests();
});

async function writeProject(): Promise<string> {
  const root = await mkTmpDir("cg-report-path-case-");
  for (const [file, text] of Object.entries(PROJECT_FILES)) {
    const absolute = path.join(root, file);
    await fsp.mkdir(path.dirname(absolute), { recursive: true });
    await fsp.writeFile(absolute, text, "utf8");
  }
  return root;
}

/**
 * An index whose `byFile` keys are file identity keys, as they are on a case-insensitive volume (Windows, macOS):
 * lowercased. The modules keep the spelling of the files on disk.
 */
async function buildIndexWithIdentityKeys(root: string): Promise<ProjectIndex> {
  const files = Object.keys(PROJECT_FILES).map((file) => path.join(root, file));
  const built = await buildProjectIndexFromFiles(root, files, { cache: "off" });
  // The first read of a list looks its file up by the key of the platform that built the index.
  expect([...built.byFile.values()].flatMap(({ locals, exports }) => [...locals, ...exports])).not.toEqual([]);
  resetFileIdentityCaseSensitivityForTests(true);
  const byFile = new Map(
    Array.from(built.byFile.values(), (module) => [fileIdentityKey(module.file), module] as const),
  );
  expect([...byFile.keys()].every((key) => key === key.toLowerCase())).toBe(true);
  expect([...byFile.values()].some((module) => module.file.endsWith("Docs/Guide.md"))).toBe(true);
  return { ...built, modules: byFile, byFile };
}

describe("report file paths keep the case of the file on disk", () => {
  it("keeps Markdown link findings of an impact report in the case of the files, not of the index keys", async () => {
    const root = await writeProject();
    try {
      const index = await buildIndexWithIdentityKeys(root);

      const report = await analyzeImpactFromDiff(root, index, { provider: "raw", diffText: DIFF_TEXT });

      expect(report.markdownLinks?.summary).toMatchObject({ filesScanned: 3, failures: 2 });
      expect(report.markdownLinks?.failures.map((failure) => [failure.file, failure.target])).toEqual(
        EXPECTED_FAILURES,
      );
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it("keeps Markdown link findings of a review report in the case of the files, not of the index keys", async () => {
    const root = await writeProject();
    try {
      const index = await buildIndexWithIdentityKeys(root);

      const report = await buildReviewReport(root, { diffText: DIFF_TEXT }, { index });

      expect(report.markdownLinks?.summary).toMatchObject({ filesScanned: 3, failures: 2 });
      expect(report.markdownLinks?.failures.map((failure) => [failure.file, failure.target])).toEqual(
        EXPECTED_FAILURES,
      );
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });
});
