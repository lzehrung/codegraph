import { describe, it, expect } from "vitest";
import fsp from "node:fs/promises";
import path from "node:path";
import { analyzeImpactFromDiff } from "../src/impact/index.js";
import { buildProjectIndex } from "../src/indexer/build-index.js";
import { mkTmpDir } from "./helpers/filesystem.js";
import { createTestIndex } from "./test-utils.js";

describe("Impact Analysis Context Snippets", () => {
  describe("Default behavior (no context)", () => {
    it("should not include refs field when refContext is not specified", async () => {
      const index = await createTestIndex("typescript");

      const diffText = `diff --git a/utils.ts b/utils.ts
index 1234567..abcdef0 100644
--- a/utils.ts
+++ b/utils.ts
@@ -1,3 +1,4 @@
 export function helper() {
   return 42;
+  console.log("added");
 }
`;

      const report = await analyzeImpactFromDiff(process.cwd() + "/tests/samples/typescript", index, {
        provider: "raw",
        diffText,
      });

      // Check that no impact items have refs field
      for (const item of report.impacted) {
        if ("refs" in item) {
          expect(item.refs).toBeUndefined();
        }
      }
    });
  });

  describe("Line context mode", () => {
    it("should include line context snippets when refContext is 'line'", async () => {
      const index = await createTestIndex("typescript");

      const diffText = `diff --git a/utils.ts b/utils.ts
index 1234567..abcdef0 100644
--- a/utils.ts
+++ b/utils.ts
@@ -1,3 +1,4 @@
 export function helper() {
   return 42;
+  console.log("added");
 }
`;

      const report = await analyzeImpactFromDiff(process.cwd() + "/tests/samples/typescript", index, {
        provider: "raw",
        diffText,
        refContext: "line",
        refContextLines: 1,
      });

      // Find items with refs (only present in regular reports, not compact)
      const itemsWithRefs = report.impacted.filter((item) => {
        return "refs" in item && Boolean(item.refs) && !!item.refs?.length;
      }) as Array<{ refs: NonNullable<any> }>;
      if (itemsWithRefs.length) {
        for (const item of itemsWithRefs) {
          expect(item.refs).toBeDefined();
          expect(Array.isArray(item.refs)).toBe(true);

          for (const ref of item.refs) {
            expect(ref.range).toBeDefined();
            expect(typeof ref.context).toBe("string");
            // Should have at most 11 lines (5 before + target + 5 after)
            const lines = ref.context!.split(/\r?\n/);
            expect(lines.length).toBeLessThanOrEqual(11);
          }
        }
      }
    });

    it("keeps the reference lines of a file that is also a transitive dependent", async () => {
      const root = await mkTmpDir("cg-impact-ref-lines-");
      const sources = {
        "price.ts": "export function price(n: number) {\n  return n * 3;\n}\n",
        "invoice.ts":
          'import { price } from "./price";\n\nexport function invoice(n: number) {\n  return price(n) + 1;\n}\n',
        "order.ts":
          'import { price } from "./price";\nimport { invoice } from "./invoice";\n\nexport const order = invoice(1) + price(2);\n',
        "report.ts": 'import { order } from "./order";\n\nexport const report = order;\n',
      };
      for (const [name, source] of Object.entries(sources)) await fsp.writeFile(path.join(root, name), source);
      const index = await buildProjectIndex(root, { cache: "off", threads: 1, logLevel: "silent" });
      const report = await analyzeImpactFromDiff(root, index, {
        provider: "raw",
        diffText: [
          "diff --git a/price.ts b/price.ts",
          "--- a/price.ts",
          "+++ b/price.ts",
          "@@ -2 +2 @@",
          "-  return n * 2;",
          "+  return n * 3;",
          "",
        ].join("\n"),
        refContext: "line",
        refContextLines: 0,
      });
      const found = report.impacted.map((item) => ({
        file: path.basename(item.file),
        transitive: item.reasons.includes("transitive"),
        lines: "refs" in item ? item.refs?.map((ref) => ref.range.start.line) : undefined,
      }));
      expect(found.sort((left, right) => (left.file < right.file ? -1 : 1))).toEqual([
        { file: "invoice.ts", transitive: true, lines: [1, 4] },
        { file: "order.ts", transitive: true, lines: [1, 4] },
        { file: "price.ts", transitive: false, lines: [1] },
        { file: "report.ts", transitive: true, lines: undefined },
      ]);
    });

    it("should respect refContextLines parameter", async () => {
      const index = await createTestIndex("typescript");

      const diffText = `diff --git a/utils.ts b/utils.ts
index 1234567..abcdef0 100644
--- a/utils.ts
+++ b/utils.ts
@@ -1,3 +1,4 @@
 export function helper() {
   return 42;
+  console.log("added");
 }
`;

      const report = await analyzeImpactFromDiff(process.cwd() + "/tests/samples/typescript", index, {
        provider: "raw",
        diffText,
        refContext: "line",
        refContextLines: 2, // More context lines
      });

      const itemsWithRefs = report.impacted.filter((item) => {
        return "refs" in item && Boolean(item.refs) && !!item.refs?.length;
      }) as Array<{ refs: NonNullable<any> }>;
      if (itemsWithRefs.length) {
        for (const item of itemsWithRefs) {
          for (const ref of item.refs) {
            // Should have at most 5 lines (2 before + target + 2 after)
            const lines = ref.context!.split(/\r?\n/);
            expect(lines.length).toBeLessThanOrEqual(5);
          }
        }
      }
    });
  });

  describe("Block context mode", () => {
    it("should include block context snippets when refContext is 'block'", async () => {
      const index = await createTestIndex("typescript");

      const diffText = `diff --git a/utils.ts b/utils.ts
index 1234567..abcdef0 100644
--- a/utils.ts
+++ b/utils.ts
@@ -1,3 +1,4 @@
 export function helper() {
   return 42;
+  console.log("added");
 }
`;

      const report = await analyzeImpactFromDiff(process.cwd() + "/tests/samples/typescript", index, {
        provider: "raw",
        diffText,
        refContext: "block",
        refBlockMaxLines: 10,
      });

      const itemsWithRefs = report.impacted.filter((item) => {
        return "refs" in item && Boolean(item.refs) && !!item.refs?.length;
      }) as Array<{ refs: NonNullable<any> }>;
      if (itemsWithRefs.length) {
        for (const item of itemsWithRefs) {
          expect(item.refs).toBeDefined();

          for (const ref of item.refs) {
            expect(ref.range).toBeDefined();
            expect(typeof ref.context).toBe("string");
            // Should contain a meaningful scoped snippet, either a block or
            // the fallback line window when no enclosing block exists.
            expect(ref.context!).toMatch(/function|export|class|import|const/);
            // Should be limited by max lines
            const lines = ref.context!.split(/\r?\n/);
            expect(lines.length).toBeLessThanOrEqual(10);
          }
        }
      }
    });

    it("should respect refBlockMaxLines parameter and truncate long blocks", async () => {
      const index = await createTestIndex("typescript");

      const diffText = `diff --git a/utils.ts b/utils.ts
index 1234567..abcdef0 100644
--- a/utils.ts
+++ b/utils.ts
@@ -1,3 +1,4 @@
 export function helper() {
   return 42;
+  console.log("added");
 }
`;

      const report = await analyzeImpactFromDiff(process.cwd() + "/tests/samples/typescript", index, {
        provider: "raw",
        diffText,
        refContext: "block",
        refBlockMaxLines: 5, // Small limit
      });

      const itemsWithRefs = report.impacted.filter((item) => {
        return "refs" in item && Boolean(item.refs) && !!item.refs?.length;
      }) as Array<{ refs: NonNullable<any> }>;
      if (itemsWithRefs.length) {
        for (const item of itemsWithRefs) {
          for (const ref of item.refs) {
            const lines = ref.context!.split(/\r?\n/);
            expect(lines.length).toBeLessThanOrEqual(5);
          }
        }
      }
    });
  });

  describe("Integration with maxRefs", () => {
    it("should respect maxRefs limit when collecting contexts", async () => {
      const index = await createTestIndex("typescript");

      const diffText = `diff --git a/utils.ts b/utils.ts
index 1234567..abcdef0 100644
--- a/utils.ts
+++ b/utils.ts
@@ -1,3 +1,4 @@
 export function helper() {
   return 42;
+  console.log("added");
 }
`;

      const report = await analyzeImpactFromDiff(process.cwd() + "/tests/samples/typescript", index, {
        provider: "raw",
        diffText,
        refContext: "line",
        maxRefs: 2, // Limit refs
      });

      for (const item of report.impacted) {
        if ("refs" in item && item.refs) {
          expect(item.refs.length).toBeLessThanOrEqual(2);
        }
      }
    });
  });

  describe("Compact report compatibility", () => {
    it("preserves reference context in compact format", async () => {
      const index = await createTestIndex("typescript");
      const diffText = [
        "diff --git a/utils.ts b/utils.ts",
        "index 1234567..abcdef0 100644",
        "--- a/utils.ts",
        "+++ b/utils.ts",
        "@@ -1,3 +1,4 @@",
        " export function helperFunction(): string {",
        '   return "Hello from utils";',
        '+  console.log("added");',
        " }",
        "",
      ].join("\n");
      const report = await analyzeImpactFromDiff(process.cwd() + "/tests/samples/typescript", index, {
        provider: "raw",
        diffText,
        refContext: "line",
        compact: true,
      });
      if (!("files" in report)) {
        throw new Error("Expected compact report");
      }
      expect(report.impacted.flatMap((item) => item.refs ?? [])).not.toHaveLength(0);
    });
  });
});
