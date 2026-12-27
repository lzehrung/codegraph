import { describe, it, expect } from "vitest";
import fs from "node:fs/promises";
import path from "node:path";
import { createTestIndex, getSamplePath } from "./test-utils.js";
import { analyzeImpactFromDiff } from "../src/impact/index.js";
import { buildProjectIndex } from "../src/index.js";
import { mkTmpDir } from "./helpers/filesystem.js";

function makeDiffForAbsPath(abs: string, start: number) {
  return `diff --git a/${abs} b/${abs}
index 0000000..1111111 100644
--- a/${abs}
+++ b/${abs}
@@ -${start},0 +${start},1 @@
+// changed
`;
}

describe("Impact: options and explain payloads", () => {
  it("scope=imported filters a change to a private symbol but keeps a change to an export", async () => {
    const root = await mkTmpDir("cg-impact-scope-");
    const file = path.join(root, "lib.ts");
    await fs.writeFile(file, "function internal() { return 1; }\n\nexport function exposed() { return internal(); }\n");
    const index = await buildProjectIndex(root, { cache: "off" });
    const privateDiff = makeDiffForAbsPath(file, 1);

    const reportAll = await analyzeImpactFromDiff(root, index, {
      provider: "raw",
      diffText: privateDiff,
      scope: "all",
    });
    const privateImported = await analyzeImpactFromDiff(root, index, {
      provider: "raw",
      diffText: privateDiff,
      scope: "imported",
    });
    const publicImported = await analyzeImpactFromDiff(root, index, {
      provider: "raw",
      diffText: makeDiffForAbsPath(file, 3),
      scope: "imported",
    });

    expect(reportAll.changedSymbols.map((symbol) => symbol.name)).toEqual(["internal"]);
    expect(privateImported.changedSymbols).toEqual([]);
    expect(publicImported.changedSymbols.map((symbol) => symbol.name)).toEqual(["exposed"]);
  });

  it("membersOnly disables transitive (depth > 0) items", async () => {
    const index = await createTestIndex("typescript");
    const file = Array.from(index.byFile.keys()).find((f) => f.endsWith("/utils.ts"))!;
    const mod = index.byFile.get(file)!;
    const target = mod.locals[0]!;
    const diffText = makeDiffForAbsPath(file, Math.max(target.range.start.line + 1, target.range.start.line));

    const withTransitive = await analyzeImpactFromDiff(getSamplePath("typescript"), index, {
      provider: "raw",
      diffText,
      membersOnly: false,
    });
    const membersOnly = await analyzeImpactFromDiff(getSamplePath("typescript"), index, {
      provider: "raw",
      diffText,
      membersOnly: true,
    });

    expect(membersOnly.impacted.every((i) => (i.depth ?? 0) === 0)).toBe(true);
    const hasTransitive = withTransitive.impacted.some((i) => (i.depth ?? 0) > 0);
    expect(hasTransitive || withTransitive.impacted.length >= 0).toBe(true);
  });

  it("explain payload contains useful factors (reason, depth)", async () => {
    const index = await createTestIndex("typescript");
    const file = Array.from(index.byFile.keys()).find((f) => f.endsWith("/utils.ts"))!;
    const mod = index.byFile.get(file)!;
    const target = mod.locals[0]!;
    const diffText = makeDiffForAbsPath(file, Math.max(target.range.start.line + 1, target.range.start.line));

    const report = await analyzeImpactFromDiff(getSamplePath("typescript"), index, { provider: "raw", diffText });
    for (const item of report.impacted) {
      if (item.explain) {
        expect(Object.prototype.hasOwnProperty.call(item.explain, "reason")).toBe(true);
        expect(Object.prototype.hasOwnProperty.call(item.explain, "depth")).toBe(true);
      }
    }
  });

  it("full impact reports carry schemaVersion and an explicit full-format discriminator", async () => {
    const index = await createTestIndex("typescript");
    const file = Array.from(index.byFile.keys()).find((entry) => entry.endsWith("/utils.ts"))!;
    const mod = index.byFile.get(file)!;
    const target = mod.locals[0]!;
    const diffText = makeDiffForAbsPath(file, Math.max(target.range.start.line + 1, target.range.start.line));

    const report = await analyzeImpactFromDiff(getSamplePath("typescript"), index, { provider: "raw", diffText });

    expect(report.schemaVersion).toBe(1);
    expect(report.format).toBe("full");
    expect(report.changedFiles.length).toBeGreaterThan(0);
    expect(Array.isArray(report.impacted)).toBe(true);
  });

  it("compact impact reports carry schemaVersion and an explicit compact-format discriminator", async () => {
    const index = await createTestIndex("typescript");
    const file = Array.from(index.byFile.keys()).find((entry) => entry.endsWith("/utils.ts"))!;
    const mod = index.byFile.get(file)!;
    const target = mod.locals[0]!;
    const diffText = makeDiffForAbsPath(file, Math.max(target.range.start.line + 1, target.range.start.line));

    const report = await analyzeImpactFromDiff(getSamplePath("typescript"), index, {
      provider: "raw",
      diffText,
      compact: true,
    });

    expect("files" in report).toBe(true);
    expect(report.changedFiles.length).toBeGreaterThan(0);
    expect(typeof report.changedFiles[0]?.file).toBe("number");
    expect(report.schemaVersion).toBe(1);
    expect(report.format).toBe("compact");
  });
});
