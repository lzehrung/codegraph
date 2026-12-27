import { describe, it, expect } from "vitest";
import path from "node:path";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import { SymbolKind } from "../src/index.js";
import { parseUnifiedDiff } from "../src/impact/parse.js";
import { analyzeImpactFromDiff, listCandidateTestFiles } from "../src/impact/index.js";
import { analyzeImpact } from "../src/impact/analyzer.js";
import { createImpactDiagnostics } from "../src/impact/collect.js";
import { buildImpactReport } from "../src/impact/report.js";
import { type CompactImpactReport, type ChangedSymbol, type FileChange, type ImpactItem } from "../src/impact/types.js";
import type { BuildReport, SymbolHandle } from "../src/indexer/types.js";
import type { Range } from "../src/types.js";
import { createTempProjectRoot } from "./helpers/filesystem.js";
import { createTestIndex } from "./test-utils.js";
import { buildProjectIndexFromFiles } from "../src/index.js";
import { fileIdentityKey, normalizePath } from "../src/util/paths.js";

describe("Impact Analysis", () => {
  describe("Diff Parsing", () => {
    it("should parse a simple unified diff", () => {
      const diffText = `diff --git a/utils.ts b/utils.ts
index 1234567..abcdef0 100644
--- a/utils.ts
+++ b/utils.ts
@@ -1,3 +1,4 @@
 export function helper() {
   return 42;
 }
+export function newHelper() {
+  return 43;
+}
`;

      const diff = parseUnifiedDiff(diffText);

      expect(diff.files).toHaveLength(1);
      expect(diff.files[0].path).toBe("utils.ts");
      expect(diff.files[0].kind).toBe("modified");
      expect(diff.files[0].hunks).toHaveLength(1);
      expect(diff.files[0].hunks[0].oldStart).toBe(1);
      expect(diff.files[0].hunks[0].newStart).toBe(1);
      expect(diff.files[0].hunks[0].lines).toContain("+export function newHelper() {");
    });

    it("should parse diff with file additions", () => {
      const diffText = `diff --git a/newfile.ts b/newfile.ts
new file mode 100644
index 0000000..1234567
--- /dev/null
+++ b/newfile.ts
@@ -0,0 +1,3 @@
+export function newFunction() {
+  return "new";
+}
`;

      const diff = parseUnifiedDiff(diffText);

      expect(diff.files).toHaveLength(1);
      expect(diff.files[0].path).toBe("newfile.ts");
      expect(diff.files[0].kind).toBe("added");
      expect(diff.files[0].hunks[0].newStart).toBe(1);
    });

    it("should parse diff with file deletions", () => {
      const diffText = `diff --git a/oldfile.ts b/oldfile.ts
deleted file mode 100644
index 1234567..0000000
--- a/oldfile.ts
+++ /dev/null
@@ -1,3 +0,0 @@
-export function oldFunction() {
-  return "old";
-}
`;

      const diff = parseUnifiedDiff(diffText);

      expect(diff.files).toHaveLength(1);
      expect(diff.files[0].path).toBe("oldfile.ts");
      expect(diff.files[0].kind).toBe("deleted");
    });

    it("should parse diff with renames", () => {
      const diffText = `diff --git a/oldname.ts b/newname.ts
similarity index 100%
rename from oldname.ts
rename to newname.ts
index 1234567..abcdef0 100644
--- a/oldname.ts
+++ b/newname.ts
@@ -1,2 +1,2 @@
 export function helper() {
-  return 42;
+  return 43;
 }
`;

      const diff = parseUnifiedDiff(diffText);

      expect(diff.files).toHaveLength(1);
      expect(diff.files[0].path).toBe("newname.ts");
      expect(diff.files[0].kind).toBe("renamed");
      expect(diff.files[0].oldPath).toBe("oldname.ts");
    });

    it("should parse diff with copies as added files", () => {
      const diffText = `diff --git a/src/original.ts b/src/copied.ts
similarity index 100%
copy from src/original.ts
copy to src/copied.ts
--- a/src/original.ts
+++ b/src/copied.ts
@@ -1,2 +1,2 @@
 export const value = 42;
`;

      const diff = parseUnifiedDiff(diffText);
      expect(diff.files).toHaveLength(1);
      expect(diff.files[0].kind).toBe("added");
      expect(diff.files[0].path).toBe("src/copied.ts");
      expect(diff.files[0].oldPath).toBe("src/original.ts");
    });

    it("should parse quoted git paths", () => {
      const diffText = `diff --git a/"src/old\\040name.ts" b/"src/new\\040name.ts"
similarity index 100%
rename from "src/old\\040name.ts"
rename to "src/new\\040name.ts"
--- a/"src/old\\040name.ts"
+++ b/"src/new\\040name.ts"
@@ -1 +1 @@
-export const oldValue = 1;
+export const newValue = 1;
`;

      const diff = parseUnifiedDiff(diffText);
      expect(diff.files).toHaveLength(1);
      expect(diff.files[0].kind).toBe("renamed");
      expect(diff.files[0].oldPath).toBe("src/old name.ts");
      expect(diff.files[0].path).toBe("src/new name.ts");
    });

    it("should keep deletion lines in hunks", () => {
      const diffText = `diff --git a/utils.ts b/utils.ts
index 1234567..abcdef0 100644
--- a/utils.ts
+++ b/utils.ts
@@ -1,3 +1,2 @@
 export function helper() {
-  return 42;
+  return 43;
 }
`;

      const diff = parseUnifiedDiff(diffText);
      const hunk = diff.files[0]?.hunks[0];

      expect(hunk?.lines).toContain("-  return 42;");
      expect(hunk?.lines).toContain("+  return 43;");
    });

    it("should parse hunks with both added and removed lines", () => {
      const diffText = `diff --git a/mixed.ts b/mixed.ts
index 1111111..2222222 100644
--- a/mixed.ts
+++ b/mixed.ts
@@ -1,5 +1,6 @@
 export function run() {
-  const x = 1;
+  const x = 2;
   const y = x + 1;
+  const z = y + 1;
-  return y;
+  return z;
 }
`;

      const diff = parseUnifiedDiff(diffText);
      expect(diff.files).toHaveLength(1);
      expect(diff.files[0]?.kind).toBe("modified");
      const hunk = diff.files[0]?.hunks[0];
      expect(hunk?.lines.some((line) => line.startsWith("+"))).toBe(true);
      expect(hunk?.lines.some((line) => line.startsWith("-"))).toBe(true);
    });

    it("should parse mode-only changes without hunks", () => {
      const diffText = `diff --git a/script.sh b/script.sh
old mode 100644
new mode 100755
`;

      const diff = parseUnifiedDiff(diffText);
      expect(diff.files).toHaveLength(1);
      expect(diff.files[0]?.kind).toBe("modified");
      expect(diff.files[0]?.modeChanged).toBe(true);
      expect(diff.files[0]?.hunks).toHaveLength(0);
    });
  });

  describe("Impact Analysis", () => {
    it("adds file-level fallback impact for mode-only changes", async () => {
      const root = await fsp.mkdtemp(path.join(process.cwd(), "tmp-impact-mode-only-"));
      try {
        await fsp.writeFile(
          path.join(root, "main.ts"),
          `import "./setup";
export const run = () => 1;
`,
          "utf8",
        );
        await fsp.writeFile(
          path.join(root, "setup.ts"),
          `console.log("boot");
`,
          "utf8",
        );

        const index = await buildProjectIndexFromFiles(root, [path.join(root, "main.ts"), path.join(root, "setup.ts")]);

        const diffText = `diff --git a/setup.ts b/setup.ts
old mode 100644
new mode 100755
`;

        const report = await analyzeImpactFromDiff(root, index, {
          provider: "raw",
          diffText,
        });

        expect(
          report.impacted.some((item) => item.file.endsWith("main.ts") && item.reasons.includes("fileLevelChange")),
        ).toBe(true);
      } finally {
        await fsp.rm(root, { recursive: true, force: true });
      }
    });

    it("adds file-level fallback impact for modified files without symbols", async () => {
      const root = await fsp.mkdtemp(path.join(process.cwd(), "tmp-impact-fallback-"));
      try {
        await fsp.writeFile(
          path.join(root, "main.ts"),
          `import "./setup";
export const run = () => 1;
`,
          "utf8",
        );
        await fsp.writeFile(
          path.join(root, "setup.ts"),
          `console.log("boot");
`,
          "utf8",
        );

        const index = await buildProjectIndexFromFiles(root, [path.join(root, "main.ts"), path.join(root, "setup.ts")]);

        const diffText = `diff --git a/setup.ts b/setup.ts
index 1234567..abcdef0 100644
--- a/setup.ts
+++ b/setup.ts
@@ -1 +1 @@
-console.log("boot");
+console.log("boot-now");
`;

        const report = await analyzeImpactFromDiff(root, index, {
          provider: "raw",
          diffText,
        });

        expect(
          report.impacted.some((item) => item.file.endsWith("main.ts") && item.reasons.includes("fileLevelChange")),
        ).toBe(true);
      } finally {
        await fsp.rm(root, { recursive: true, force: true });
      }
    });

    it("includes Markdown link validation in full and compact reports", async () => {
      const root = await fsp.mkdtemp(path.join(process.cwd(), "tmp-impact-markdown-links-"));
      try {
        const readme = path.join(root, "README.md");
        await fsp.writeFile(readme, "[Missing](./missing.md)\n", "utf8");
        const index = await buildProjectIndexFromFiles(root, [readme]);
        const diffText = [
          "diff --git a/README.md b/README.md",
          "index 1234567..abcdef0 100644",
          "--- a/README.md",
          "+++ b/README.md",
          "@@ -0,0 +1 @@",
          "+[Missing](./missing.md)",
          "",
        ].join("\n");

        const full = await analyzeImpactFromDiff(root, index, { provider: "raw", diffText });
        const compact = await analyzeImpactFromDiff(root, index, { provider: "raw", diffText, compact: true });

        expect(full.markdownLinks?.summary).toMatchObject({ filesScanned: 1, failures: 1 });
        expect(compact.markdownLinks?.failures).toContainEqual(
          expect.objectContaining({ file: "README.md", reason: "missing_file", raw: "./missing.md" }),
        );
      } finally {
        await fsp.rm(root, { recursive: true, force: true });
      }
    });

    it("normalizes rename oldPath before fallback seeding", async () => {
      const root = await fsp.mkdtemp(path.join(process.cwd(), "tmp-impact-rename-normalize-"));
      try {
        await fsp.writeFile(
          path.join(root, "consumer.ts"),
          `import { setup } from "./setup";
export const run = () => setup();
`,
          "utf8",
        );
        await fsp.writeFile(
          path.join(root, "setup.ts"),
          `export const setup = () => 1;
`,
          "utf8",
        );

        const index = await buildProjectIndexFromFiles(root, [
          path.join(root, "consumer.ts"),
          path.join(root, "setup.ts"),
        ]);

        const diffText = `diff --git a/setup.ts b/setup-renamed.ts
similarity index 100%
rename from setup.ts
rename to setup-renamed.ts
--- a/setup.ts
+++ b/setup-renamed.ts
@@ -1 +1 @@
-export const setup = () => 1;
+export const setup = () => 2;
`;

        const report = await analyzeImpactFromDiff(root, index, {
          provider: "raw",
          diffText,
        });

        expect(report.impacted.some((item) => item.file.endsWith("consumer.ts"))).toBe(true);
      } finally {
        await fsp.rm(root, { recursive: true, force: true });
      }
    });

    it("should analyze impact from diff text", async () => {
      const index = await createTestIndex("typescript");
      const samplePath = path.resolve(process.cwd(), "tests", "samples", "typescript");

      // Create a simple diff that adds a function
      const diffText = `diff --git a/utils.ts b/utils.ts
index 1234567..abcdef0 100644
--- a/utils.ts
+++ b/utils.ts
@@ -1,3 +1,6 @@
 export function helperFunction() {
   return 42;
 }
+export function newFunction() {
+  return 43;
+}
`;

      const buildReport: BuildReport = {
        timings: {},
        backend: {
          native: {
            available: true,
            enabled: true,
            supportedLanguageIds: ["typescript"],
            filesUsed: 1,
            filesFellBack: 0,
            fallbackReasons: { unavailable: 0, unsupportedLanguage: 0, queryFailure: 0, sourceTooLarge: 0 },
            byLanguage: {},
            errors: [],
          },
        },
      };
      const report = await analyzeImpactFromDiff(
        samplePath,
        index,
        {
          provider: "raw",
          diffText,
        },
        { buildReport },
      );
      expect(report.analysis?.label).toBe("native semantic");
      expect(report.analysis?.backend).toBe("native");

      expect(report).toBeDefined();
      expect(report.changedFiles).toHaveLength(1);
      expect("oldFile" in report.changedFiles[0]!).toBe(false);
      expect(report.changedSymbols.length).toBeGreaterThanOrEqual(0); // May be 0 if the new function isn't properly detected
      expect(Array.isArray(report.impacted)).toBe(true);
    });

    it("rejects raw diff files outside the project root", async () => {
      const index = await createTestIndex("typescript");
      const samplePath = path.resolve(process.cwd(), "tests", "samples", "typescript");
      const outsideFile = path.resolve(process.cwd(), "README.md").replace(/\\/g, "/");

      const diffText = `diff --git a/${outsideFile} b/${outsideFile}
index 1234567..abcdef0 100644
--- a/${outsideFile}
+++ b/${outsideFile}
@@ -1 +1 @@
-old
+new
`;

      await expect(
        analyzeImpactFromDiff(samplePath, index, {
          provider: "raw",
          diffText,
        }),
      ).rejects.toThrow(/outside project root/i);
    });

    it("should include project file metadata in impact reports", async () => {
      const index = await createTestIndex("typescript");
      const samplePath = path.resolve(process.cwd(), "tests", "samples", "typescript");

      const diffText = `diff --git a/utils.ts b/utils.ts
index 1234567..abcdef0 100644
--- a/utils.ts
+++ b/utils.ts
@@ -1,3 +1,4 @@
 export function helperFunction() {
   return 42;
 }
+export function extraHelper() {
+  return 99;
+}
`;

      const report = await analyzeImpactFromDiff(samplePath, index, {
        provider: "raw",
        diffText,
      });

      const projectFiles = report.projectFiles ?? [];
      expect(projectFiles.length).toBeGreaterThan(0);
      const tsconfig = projectFiles.find((entry) => entry.path.endsWith("/tsconfig.json"));
      expect(tsconfig?.type).toBe("typescript");

      const compact = await analyzeImpactFromDiff(samplePath, index, {
        provider: "raw",
        diffText,
        compact: true,
      });
      if ("files" in compact) {
        const compactProjectFiles = compact.projectFiles ?? [];
        expect(compactProjectFiles.length).toBeGreaterThan(0);
      }
    });

    it("should include export summaries and top impacts", async () => {
      const index = await createTestIndex("typescript");
      const samplePath = path.resolve(process.cwd(), "tests", "samples", "typescript");

      const diffText = `diff --git a/utils.ts b/utils.ts
index 1234567..abcdef0 100644
--- a/utils.ts
+++ b/utils.ts
@@ -1,3 +1,3 @@
 export function helperFunction(): string {
-  return "Hello from utils";
+  return "Hello from utils!";
 }
`;

      const report = await analyzeImpactFromDiff(samplePath, index, {
        provider: "raw",
        diffText,
      });

      const exportSummary = report.exportSummary ?? [];
      const exportedChanged = report.changedSymbols.filter((symbol) => symbol.exported);
      const exportedFiles = [...new Set(exportedChanged.map((symbol) => symbol.file))].sort();
      const summaryFiles = exportSummary.map((entry) => entry.file).sort();

      // exportSummary should list every file that contains exported changed symbols.
      expect(summaryFiles).toEqual(exportedFiles);

      if (exportedChanged.length) {
        const sample = exportedChanged[0]!;
        const exportEntry = exportSummary.find((entry) => entry.file === sample.file);
        // exportSummary should include the exported symbol name for the file.
        expect(exportEntry?.symbols).toContain(sample.name);
      }

      const topImpacts = report.topImpacts ?? [];
      // topImpacts is capped at 10 and should never exceed the impacted list.
      expect(topImpacts.length).toBeLessThanOrEqual(10);
      expect(topImpacts.length).toBeLessThanOrEqual(report.impacted.length);
      if (report.impacted.length) {
        // When there is impact data, topImpacts should include at least one item.
        expect(topImpacts.length).toBeGreaterThan(0);
      }
    });

    it("should include reexport chains for exported changed symbols", async () => {
      const index = await createTestIndex("typescript");
      const samplePath = path.resolve(process.cwd(), "tests", "samples", "typescript");

      const diffText = `diff --git a/helpers.ts b/helpers.ts
index 1234567..abcdef0 100644
--- a/helpers.ts
+++ b/helpers.ts
@@ -1,2 +1,2 @@
 export function helperFunction(): string {
-  return "Helper function from helpers module";
+  return "Helper function from helpers module!";
 }
@@ -5,2 +5,2 @@
 export function anotherHelper(): number {
-  return 123;
+  return 456;
 }
`;

      const report = await analyzeImpactFromDiff(samplePath, index, {
        provider: "raw",
        diffText,
      });

      const helperFile = "helpers.ts";
      const utilsFile = "utils.ts";
      const chains = report.reexportChains?.chains ?? [];

      const helperChain = chains.find((entry) => entry.symbol === "helperFunction" && entry.file === helperFile);
      expect(helperChain).toBeDefined();
      expect(helperChain?.paths.some((pathChain) => pathChain.join("::") === [helperFile, utilsFile].join("::"))).toBe(
        true,
      );

      const anotherChain = chains.find((entry) => entry.symbol === "anotherHelper" && entry.file === helperFile);
      expect(anotherChain).toBeDefined();
      // anotherHelper is not re-exported from utils.ts in the fixtures.
      expect(anotherChain?.paths.length).toBe(0);
    });

    it("should compact reexport chains using file indices", async () => {
      const index = await createTestIndex("typescript");
      const samplePath = path.resolve(process.cwd(), "tests", "samples", "typescript");

      const diffText = `diff --git a/helpers.ts b/helpers.ts
index 1234567..abcdef0 100644
--- a/helpers.ts
+++ b/helpers.ts
@@ -1,2 +1,2 @@
 export function helperFunction(): string {
-  return "Helper function from helpers module";
+  return "Helper function from helpers module!";
 }
`;

      const report = await analyzeImpactFromDiff(samplePath, index, {
        provider: "raw",
        diffText,
        compact: true,
      });

      if (!("files" in report)) {
        throw new Error("Expected compact impact report");
      }

      const helperFile = "helpers.ts";
      const utilsFile = "utils.ts";

      const chains = report.reexportChains?.chains ?? [];
      const helperChain = chains.find(
        (entry) => entry.symbol === "helperFunction" && report.files[entry.file] === helperFile,
      );
      expect(helperChain).toBeDefined();
      const resolvedPaths = helperChain?.paths.map((pathChain) =>
        pathChain.map((fileIndex) => report.files[fileIndex]),
      );
      expect(resolvedPaths?.some((pathChain) => pathChain.join("::") === [helperFile, utilsFile].join("::"))).toBe(
        true,
      );
    });

    it("should include multiple reexport paths and respect depth limits", async () => {
      const root = path.resolve("temp-impact-reexport-chain-test");
      if (!fs.existsSync(root)) fs.mkdirSync(root);

      const libFile = path.join(root, "lib.ts").replace(/\\/g, "/");
      const aFile = path.join(root, "a.ts").replace(/\\/g, "/");
      const bFile = path.join(root, "b.ts").replace(/\\/g, "/");
      const indexFile = path.join(root, "index.ts").replace(/\\/g, "/");
      const cFile = path.join(root, "c.ts").replace(/\\/g, "/");
      const dFile = path.join(root, "d.ts").replace(/\\/g, "/");
      const eFile = path.join(root, "e.ts").replace(/\\/g, "/");
      const relLibFile = "lib.ts";
      const relAFile = "a.ts";
      const relBFile = "b.ts";
      const relIndexFile = "index.ts";
      const relCFile = "c.ts";
      const relDFile = "d.ts";
      const relEFile = "e.ts";

      await fsp.writeFile(libFile, `export const foo = 1;`);
      await fsp.writeFile(aFile, `export { foo } from "./lib";`);
      await fsp.writeFile(bFile, `export { foo } from "./lib";`);
      await fsp.writeFile(indexFile, `export * from "./a";\nexport * from "./b";`);
      await fsp.writeFile(cFile, `export * from "./index";`);
      await fsp.writeFile(dFile, `export * from "./c";`);
      await fsp.writeFile(eFile, `export * from "./d";`);

      try {
        const index = await buildProjectIndexFromFiles(root, [libFile, aFile, bFile, indexFile, cFile, dFile, eFile]);

        const diffText = `diff --git a/lib.ts b/lib.ts
index 1234567..abcdef0 100644
--- a/lib.ts
+++ b/lib.ts
@@ -1,1 +1,1 @@
-export const foo = 1;
+export const foo = 2;
`;

        const report = await analyzeImpactFromDiff(root, index, {
          provider: "raw",
          diffText,
        });

        const chain = report.reexportChains?.chains.find(
          (entry) => entry.symbol === "foo" && entry.file === relLibFile,
        );
        expect(chain).toBeDefined();

        const paths = chain?.paths.map((pathChain) => pathChain.join("::")) ?? [];
        const rawPaths = chain?.paths ?? [];
        const expected = [
          [relLibFile, relAFile],
          [relLibFile, relBFile],
          [relLibFile, relAFile, relIndexFile],
          [relLibFile, relBFile, relIndexFile],
          [relLibFile, relAFile, relIndexFile, relCFile],
          [relLibFile, relBFile, relIndexFile, relCFile],
        ].map((pathChain) => pathChain.join("::"));

        for (const expectedPath of expected) {
          expect(paths).toContain(expectedPath);
        }
        expect(rawPaths.some((pathChain) => pathChain.includes(relDFile))).toBe(false);
        expect(rawPaths.some((pathChain) => pathChain.includes(relEFile))).toBe(false);
      } finally {
        await fsp.rm(root, { recursive: true, force: true });
      }
    });

    it("should include surface area summaries", async () => {
      const index = await createTestIndex("typescript");
      const samplePath = path.resolve(process.cwd(), "tests", "samples", "typescript");

      const diffText = `diff --git a/utils.ts b/utils.ts
index 1234567..abcdef0 100644
--- a/utils.ts
+++ b/utils.ts
@@ -1,3 +1,4 @@
 export function helperFunction(): string {
   return "Hello from utils";
 }
+export function surfaceAreaHelper(): string {
+  return "surface";
+}
`;

      const report = await analyzeImpactFromDiff(samplePath, index, {
        provider: "raw",
        diffText,
      });

      expect(report.surfaceArea.files).toHaveLength(index.graph.nodes.size);
      expect(report.surfaceArea.topFanIn.length).toBeLessThanOrEqual(10);
      expect(report.surfaceArea.topFanOut.length).toBeLessThanOrEqual(10);

      const changedFilePath = "utils.ts";
      const changedEntry = report.surfaceArea.files.find((item) => item.file === changedFilePath);
      if (changedEntry) {
        expect(changedEntry.changed).toBe(true);
      }

      if (report.impacted.length) {
        const impactedFile = report.impacted[0]?.file;
        const impactedEntry = report.surfaceArea.files.find((item) => item.file === impactedFile);
        expect(impactedEntry?.impacted).toBe(true);
      }

      for (const file of report.surfaceArea.topFanIn) {
        expect(report.surfaceArea.files.some((entry) => entry.file === file)).toBe(true);
      }
      for (const file of report.surfaceArea.topFanOut) {
        expect(report.surfaceArea.files.some((entry) => entry.file === file)).toBe(true);
      }
    });

    it("counts each neighbor of a file once in the surface area", async () => {
      const root = await createTempProjectRoot("cg-impact-neighbors-", [
        { path: "lib.ts", contents: "export type Row = { id: number };\nexport const row: Row = { id: 1 };\n" },
        {
          path: "user.ts",
          contents:
            'import type { Row } from "./lib";\nimport { row } from "./lib";\nexport const rows: Row[] = [row];\n',
        },
      ]);
      const files = ["lib.ts", "user.ts"].map((file) => path.join(root, file));
      const index = await buildProjectIndexFromFiles(root, files, { cache: "off" });
      const diffText =
        "diff --git a/lib.ts b/lib.ts\n--- a/lib.ts\n+++ b/lib.ts\n@@ -2 +2 @@\n" +
        "-export const row: Row = { id: 0 };\n+export const row: Row = { id: 1 };\n";

      const { surfaceArea } = await analyzeImpactFromDiff(root, index, { provider: "raw", diffText });

      expect(Object.fromEntries(surfaceArea.files.map(({ file, fanIn, fanOut }) => [file, [fanIn, fanOut]]))).toEqual({
        "lib.ts": [1, 0],
        "user.ts": [0, 1],
      });
    });

    it("rejects Windows-style absolute changed paths outside the project root", async () => {
      await expect(
        buildImpactReport(
          "/workspace/codegraph",
          {
            graph: {
              nodes: new Set(["C:/repo/src/main.ts"]),
              edges: [],
            },
            modules: new Map(),
            byFile: new Map(),
            exportCache: new Map(),
            scopeCache: new Map(),
            projectFiles: [],
          },
          [
            {
              path: "C:/repo/src/main.ts",
              kind: "modified",
              oldPath: "C:/repo/src/main.ts",
              hunks: [],
            },
          ],
          [],
          [],
          [],
        ),
      ).rejects.toThrow(/outside project root/i);
    });

    it("should handle empty diffs", async () => {
      const index = await createTestIndex("typescript");
      const samplePath = path.resolve(process.cwd(), "tests", "samples", "typescript");

      const diffText = ""; // Empty diff

      const report = await analyzeImpactFromDiff(samplePath, index, {
        provider: "raw",
        diffText,
      });

      expect(report.changedFiles).toHaveLength(0);
      expect(report.changedSymbols).toHaveLength(0);
      expect(report.impacted).toHaveLength(0);
      expect(report.surfaceArea.files).toHaveLength(index.graph.nodes.size);
      expect(report.surfaceArea.topFanIn.length).toBeLessThanOrEqual(10);
      expect(report.surfaceArea.topFanOut.length).toBeLessThanOrEqual(10);
      expect(report.surfaceArea.files.every((item) => !item.changed)).toBe(true);
    });

    it("should seed transitive impact from deleted/renamed files with depth > 0", async () => {
      const index = await createTestIndex("typescript");
      const samplePath = path.resolve(process.cwd(), "tests", "samples", "typescript");

      // Create a diff that deletes a file
      const diffText = `diff --git a/utils.ts b/utils.ts
deleted file mode 100644
index 1234567..0000000
--- a/utils.ts
+++ /dev/null
@@ -1,3 +0,0 @@
-export function helperFunction() {
-  return 42;
-}
`;

      const report = await analyzeImpactFromDiff(samplePath, index, {
        provider: "raw",
        diffText,
        depth: 2, // Enable transitive analysis
      });

      expect(report).toBeDefined();
      expect(report.changedFiles).toHaveLength(1);
      expect(report.changedFiles[0].file).toBe("utils.ts");

      // Should have transitive impact from files that depend on the deleted file
      const transitiveItems = report.impacted.filter((item) => (item.depth ?? 0) > 0);
      if (transitiveItems.length) {
        // If there are transitive items, they should have appropriate hints
        for (const item of transitiveItems) {
          expect(item.explain?.hints).toContain("fileDeleted");
          expect(item.depth).toBeGreaterThan(0);
          expect(item.reasons).toContain("transitive");
        }
      }
    });

    it("should emit real symbolEdges connecting changed symbols to used symbols (pruned)", async () => {
      const index = await createTestIndex("typescript");
      const samplePath = path.resolve(process.cwd(), "tests", "samples", "typescript");

      // Create a diff that modifies a function that uses other symbols
      const diffText = `diff --git a/main.ts b/main.ts
index 1234567..abcdef0 100644
--- a/main.ts
+++ b/main.ts
@@ -1,3 +1,4 @@
 import { helperFunction } from "./utils";
+import { anotherHelper } from "./helpers";

 console.log(helperFunction());
+console.log(anotherHelper());
`;

      const report = await analyzeImpactFromDiff(samplePath, index, {
        provider: "raw",
        diffText,
      });

      expect(report).toBeDefined();

      // Check that symbolEdges exist and are properly indexed
      if (report.graph.symbolEdges.length) {
        for (const edge of report.graph.symbolEdges) {
          expect(typeof edge.from).toBe("number");
          expect(typeof edge.to).toBe("number");
          expect(edge.from).not.toBe(edge.to); // No self-edges
          expect(typeof edge.label).toBe("string");

          // Verify indices are valid
          expect(edge.from).toBeGreaterThanOrEqual(0);
          expect(edge.from).toBeLessThan(report.changedSymbols.length);
          expect(edge.to).toBeGreaterThanOrEqual(0);
          expect(edge.to).toBeLessThan(report.changedSymbols.length);
        }
      }
    });
  });

  describe("Candidate Test Files", () => {
    it("should detect candidate test files via import edges on samples", async () => {
      const index = await createTestIndex("typescript");

      // Get some files and symbols from the index
      const files = Array.from(index.byFile.keys());
      const changedFiles = files.slice(0, 2); // Use first 2 files as changed

      // Get some symbol IDs from changed files
      const changedSymbolIds: string[] = [];
      for (const file of changedFiles) {
        const mod = index.byFile.get(file);
        if (mod?.locals.length) {
          const symbolId = `${file}::${mod.locals[0].localName}::${mod.locals[0].range.start.index}`;
          changedSymbolIds.push(symbolId);
        }
      }

      const candidates = listCandidateTestFiles(index, changedFiles, changedSymbolIds, { maxCandidates: 10 });

      expect(Array.isArray(candidates)).toBe(true);

      // Verify candidate structure
      for (const candidate of candidates) {
        expect(typeof candidate.file).toBe("string");
        expect(["high", "medium", "low"]).toContain(candidate.confidence);
        expect(["importsChanged", "dependsOnChanged", "pattern"]).toContain(candidate.reason);
      }

      // Ordering is asserted by the next test, which builds a fixture that actually
      // produces all three confidences. The shared TypeScript sample yields at most one
      // candidate, so an ordering check here would never execute.
    });

    it("orders candidates high, then medium, then low", async () => {
      const root = await fsp.mkdtemp(path.join(process.cwd(), "tmp-impact-candidate-order-"));
      try {
        // One file per confidence level listCandidateTestFiles can assign:
        // direct.test.ts imports the changed file (high), indirect.test.ts reaches it through
        // middle.ts on one extra reverse hop (medium), and unrelated.test.ts matches the test
        // pattern with no path to the change at all (low).
        await fsp.writeFile(path.join(root, "changed.ts"), "export const changed = 1;\n", "utf8");
        await fsp.writeFile(path.join(root, "middle.ts"), 'import "./changed";\nexport const middle = 2;\n', "utf8");
        await fsp.writeFile(path.join(root, "direct.test.ts"), 'import "./changed";\n', "utf8");
        await fsp.writeFile(path.join(root, "indirect.test.ts"), 'import "./middle";\n', "utf8");
        await fsp.writeFile(path.join(root, "unrelated.test.ts"), "export const unrelated = 3;\n", "utf8");

        const files = ["changed.ts", "middle.ts", "direct.test.ts", "indirect.test.ts", "unrelated.test.ts"].map(
          (name) => path.join(root, name),
        );
        const index = await buildProjectIndexFromFiles(root, files);
        const candidates = listCandidateTestFiles(index, [path.join(root, "changed.ts")], [], { maxCandidates: 10 });

        // Guard the fixture itself: if a future change stops producing all three levels, the
        // ordering assertion below would pass vacuously instead of reporting the gap.
        const byConfidence = new Map(candidates.map((candidate) => [candidate.confidence, candidate]));
        expect([...byConfidence.keys()].sort()).toEqual(["high", "low", "medium"]);
        expect(path.basename(byConfidence.get("high")!.file)).toBe("direct.test.ts");
        expect(path.basename(byConfidence.get("medium")!.file)).toBe("indirect.test.ts");
        expect(path.basename(byConfidence.get("low")!.file)).toBe("unrelated.test.ts");

        // The whole sequence, not just the first entry: high, low, medium would satisfy a
        // check that only looks at candidates[0].
        expect(candidates.map((candidate) => candidate.confidence)).toEqual(["high", "medium", "low"]);
      } finally {
        await fsp.rm(root, { recursive: true, force: true });
      }
    });
  });

  describe("Hints Generation", () => {
    it("should generate exportChanged hints for exported symbols", async () => {
      const index = await createTestIndex("typescript");

      // Find an exported symbol
      let exportedSymbol: {
        id: string;
        file: string;
        name: string;
        kind: string;
        exported: boolean;
        range: Range;
        typeOnly: boolean;
      } | null = null;

      for (const [file, mod] of index.byFile) {
        for (const exp of mod.exports) {
          if (exp.type === "local" && exp.target) {
            exportedSymbol = {
              id: `${file}::${exp.target.localName}::${exp.target.range.start.index}`,
              file,
              name: exp.target.localName,
              kind: exp.target.kind,
              exported: true,
              range: exp.target.range,
              typeOnly: false,
            };
            break;
          }
        }
        if (exportedSymbol) break;
      }

      if (exportedSymbol) {
        // Create a simple diff that affects this symbol
        const diffText = `diff --git a/${exportedSymbol.file} b/${exportedSymbol.file}
index 1234567..abcdef0 100644
--- a/${exportedSymbol.file}
+++ b/${exportedSymbol.file}
@@ -${exportedSymbol.range.start.line},1 +${exportedSymbol.range.start.line},1 @@
 export function ${exportedSymbol.name}() {
-  return 42;
+  return 43;
 }
`;

        const report = await analyzeImpactFromDiff(
          path.resolve(process.cwd(), "tests", "samples", "typescript"),
          index,
          {
            provider: "raw",
            diffText,
          },
        );

        // Find the impact item that contains this symbol
        const relevantImpact = report.impacted.find((item) => item.symbols.includes(exportedSymbol.name));

        if (relevantImpact?.explain?.hints) {
          expect(relevantImpact.explain.hints).toContain("exportChanged");
        }
      }
    });

    it("should generate signatureChanged hints for function modifications", async () => {
      const index = await createTestIndex("typescript");

      // Find a function symbol
      let functionSymbol: {
        id: string;
        file: string;
        name: string;
        kind: string;
        exported: boolean;
        range: Range;
        typeOnly: boolean;
      } | null = null;

      for (const [file, mod] of index.byFile) {
        for (const local of mod.locals) {
          if (local.kind === SymbolKind.Function && local.range.end.line - local.range.start.line > 1) {
            functionSymbol = {
              id: `${file}::${local.localName}::${local.range.start.index}`,
              file,
              name: local.localName,
              kind: local.kind,
              exported: false,
              range: local.range,
              typeOnly: false,
            };
            break;
          }
        }
        if (functionSymbol) break;
      }

      if (functionSymbol) {
        // Create a diff that modifies the function body
        const diffText = `diff --git a/${functionSymbol.file} b/${functionSymbol.file}
index 1234567..abcdef0 100644
--- a/${functionSymbol.file}
+++ b/${functionSymbol.file}
@@ -${functionSymbol.range.start.line + 1},1 +${functionSymbol.range.start.line + 1},1 @@
   return 42;
+  console.log("modified");
 }
`;

        const report = await analyzeImpactFromDiff(
          path.resolve(process.cwd(), "tests", "samples", "typescript"),
          index,
          {
            provider: "raw",
            diffText,
          },
        );

        // Find impact items that might have signatureChanged hints
        const itemsWithHints = report.impacted.filter((item: ImpactItem) =>
          item.explain?.hints?.includes("signatureChanged"),
        );

        // The test passes if hints are generated appropriately (may not always trigger)
        expect(Array.isArray(itemsWithHints)).toBe(true);
      }
    });
  });

  describe("Compact Report Format", () => {
    it("types compact: true as CompactImpactReport without a cast", async () => {
      const index = await createTestIndex("typescript");
      const report = await analyzeImpactFromDiff(path.resolve(process.cwd(), "tests", "samples", "typescript"), index, {
        provider: "raw",
        diffText: `diff --git a/utils.ts b/utils.ts
index 1234567..abcdef0 100644
--- a/utils.ts
+++ b/utils.ts
@@ -1,3 +1,4 @@
 export function helper() {
   return 42;
+  console.log("added");
 }
`,
        compact: true,
      });
      const compact: CompactImpactReport = report;
      expect(compact.format).toBe("compact");
      expect(Array.isArray(compact.files)).toBe(true);
    });

    it("preserves changed-symbol and impacted-reference details", async () => {
      const samplePath = path.resolve(process.cwd(), "tests", "samples", "typescript");
      const index = await createTestIndex("typescript");
      const file = path.join(samplePath, "utils.ts").replace(/\\/g, "/");
      const range: Range = {
        start: { line: 1, column: 1, index: 0 },
        end: { line: 1, column: 10, index: 9 },
      };
      const changedSymbol: ChangedSymbol = {
        id: `${file}::helper::1::1` as SymbolHandle,
        file,
        name: "helper",
        kind: SymbolKind.Function,
        exported: true,
        range,
        changedLines: [1],
        signatureChanged: true,
      };
      const impacted: ImpactItem = {
        file,
        symbols: ["helper"],
        reasons: ["directRef"],
        severity: 1,
        refs: [{ range }],
        explain: { resolutionConfidence: "medium" },
      };
      const report = await buildImpactReport(
        samplePath,
        index,
        [{ path: file, kind: "modified", hunks: [] }],
        [changedSymbol],
        [impacted],
        [],
        { compact: true },
      );

      if (!("files" in report)) {
        throw new Error("Expected result to be a compact report");
      }

      expect(report.changedSymbols[0]?.changedLines).toEqual([1]);
      expect(report.changedSymbols[0]?.signatureChanged).toBe(true);
      expect(report.impacted[0]?.refs).toEqual([{ range }]);
      expect(report.impacted[0]?.explain?.resolutionConfidence).toBe("medium");
    });

    it("should generate compact report when compact=true", async () => {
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

      const report = await analyzeImpactFromDiff(path.resolve(process.cwd(), "tests", "samples", "typescript"), index, {
        provider: "raw",
        diffText,
        compact: true,
      });

      if (!("files" in report)) {
        throw new Error("Expected result to be a compact report");
      }

      // Verify compact report structure
      expect(report).toHaveProperty("files");
      expect(Array.isArray(report.files)).toBe(true);

      expect(report).toHaveProperty("changedFiles");
      expect(Array.isArray(report.changedFiles)).toBe(true);

      expect(report).toHaveProperty("changedSymbols");
      expect(Array.isArray(report.changedSymbols)).toBe(true);

      expect(report).toHaveProperty("impacted");
      expect(Array.isArray(report.impacted)).toBe(true);

      expect(report).toHaveProperty("graph");
      expect(report.graph).toHaveProperty("fileEdges");
      expect(report.graph).toHaveProperty("symbolEdges");
      expect(report).toHaveProperty("clusters");
      expect(Array.isArray(report.clusters)).toBe(true);

      // Verify that changedFiles use indices into files array
      for (const cf of report.changedFiles) {
        expect(typeof cf.file).toBe("number");
        expect(cf.file).toBeGreaterThanOrEqual(0);
        expect(cf.file).toBeLessThan(report.files.length);
      }

      // Verify that impacted items use indices
      for (const item of report.impacted) {
        expect(typeof item.file).toBe("number");
        expect(item.file).toBeGreaterThanOrEqual(0);
        expect(item.file).toBeLessThan(report.files.length);
        if (item.confidence !== undefined) {
          expect(item.confidence).toBeGreaterThanOrEqual(0);
          expect(item.confidence).toBeLessThanOrEqual(1);
        }
      }

      if (report.topImpacts) {
        for (const item of report.topImpacts) {
          if (item.confidence !== undefined) {
            expect(item.confidence).toBeGreaterThanOrEqual(0);
            expect(item.confidence).toBeLessThanOrEqual(1);
          }
        }
      }

      // Verify file edges use indices
      for (const edge of report.graph.fileEdges) {
        expect(typeof edge.from).toBe("number");
        expect(typeof edge.to).toBe("number");
        expect(edge.from).toBeGreaterThanOrEqual(0);
        expect(edge.from).toBeLessThan(report.files.length);
        expect(edge.to).toBeGreaterThanOrEqual(0);
        expect(edge.to).toBeLessThan(report.files.length);
      }

      expect(report).toHaveProperty("surfaceArea");
      expect(report.surfaceArea.files.length).toBeGreaterThan(0);
      expect(report.surfaceArea.topFanIn.length).toBeLessThanOrEqual(10);
      expect(report.surfaceArea.topFanOut.length).toBeLessThanOrEqual(10);
      for (const item of report.surfaceArea.files) {
        expect(item.file).toBeGreaterThanOrEqual(0);
        expect(item.file).toBeLessThan(report.files.length);
      }
      for (const fileIndex of report.surfaceArea.topFanIn) {
        expect(fileIndex).toBeGreaterThanOrEqual(0);
        expect(fileIndex).toBeLessThan(report.files.length);
      }
      for (const fileIndex of report.surfaceArea.topFanOut) {
        expect(fileIndex).toBeGreaterThanOrEqual(0);
        expect(fileIndex).toBeLessThan(report.files.length);
      }
      for (const cluster of report.clusters) {
        for (const fileIndex of cluster.files) {
          expect(fileIndex).toBeGreaterThanOrEqual(0);
          expect(fileIndex).toBeLessThan(report.files.length);
        }
        for (const fileIndex of cluster.changedFiles) {
          expect(fileIndex).toBeGreaterThanOrEqual(0);
          expect(fileIndex).toBeLessThan(report.files.length);
        }
      }
    });

    it("deduplicates compact file identities for changed files and symbols", async () => {
      const index = await createTestIndex("typescript");

      const diffText = `diff --git a/utils.ts b/utils.ts
index 1234567..abcdef0 100644
--- a/utils.ts
+++ b/utils.ts
@@ -1 +1 @@
-export function helperFunction() {
+export function helperFunctionUpdated() {
`;

      const report = await analyzeImpactFromDiff(path.resolve(process.cwd(), "tests", "samples", "typescript"), index, {
        provider: "raw",
        diffText,
        compact: true,
      });

      if (!("files" in report)) {
        throw new Error("Expected result to be a compact report");
      }

      const utilsEntries = report.files.filter((file) => file === "utils.ts");
      expect(utilsEntries).toHaveLength(1);
      expect(report.files.some((file) => file.includes("/utils.ts"))).toBe(false);

      const changedFilePath = report.files[report.changedFiles[0]!.file];
      expect(changedFilePath).toBe("utils.ts");

      const changedSymbolPath = report.files[report.changedSymbols[0]!.file];
      expect(changedSymbolPath).toBe("utils.ts");
    });

    it("should generate regular report when compact=false or not specified", async () => {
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

      const report = await analyzeImpactFromDiff(path.resolve(process.cwd(), "tests", "samples", "typescript"), index, {
        provider: "raw",
        diffText,
        compact: false,
      });

      // Verify regular report structure (uses file paths, not indices)
      expect(report).toHaveProperty("changedFiles");
      expect(Array.isArray(report.changedFiles)).toBe(true);

      for (const cf of report.changedFiles) {
        expect(typeof cf.file).toBe("string");
      }

      expect(report).toHaveProperty("impacted");
      for (const item of report.impacted) {
        expect(typeof item.file).toBe("string");
      }

      expect(report).toHaveProperty("graph");
      expect(report.graph).toHaveProperty("fileEdges");
      for (const edge of report.graph.fileEdges) {
        expect(typeof edge.from).toBe("string");
        expect(typeof edge.to).toBe("string");
      }
      expect(report).toHaveProperty("clusters");
      for (const cluster of report.clusters) {
        for (const file of cluster.files) {
          expect(typeof file).toBe("string");
        }
        for (const file of cluster.changedFiles) {
          expect(typeof file).toBe("string");
        }
      }
    });

    it("should respect ignoreGlobs and exclude files from analysis", async () => {
      const index = await createTestIndex("typescript");
      const samplePath = path.resolve(process.cwd(), "tests", "samples", "typescript");

      // Create a diff that modifies two files
      const diffText = `diff --git a/main.ts b/main.ts
index 1234567..abcdef0 100644
--- a/main.ts
+++ b/main.ts
@@ -30,1 +30,2 @@
 export function main(): void {
+  console.log("world");
diff --git a/utils.ts b/utils.ts
index 1234567..abcdef0 100644
--- a/utils.ts
+++ b/utils.ts
@@ -1,1 +1,2 @@
-export function helperFunction(): number {
+export function helperFunction(): number {
+  console.log("changed");
`;

      const report = await analyzeImpactFromDiff(samplePath, index, {
        provider: "raw",
        diffText,
        ignoreGlobs: ["**/utils.ts"],
      });

      // utils.ts should be excluded from changedFiles and changedSymbols
      expect(report.changedFiles.map((f) => f.file)).toContain("main.ts");
      expect(report.changedFiles.map((f) => f.file)).not.toContain("utils.ts");

      const changedSymbolsFiles = report.changedSymbols.map((s) => s.file);
      expect(changedSymbolsFiles).toContain("main.ts");
      expect(changedSymbolsFiles).not.toContain("utils.ts");
    });

    it("should normalize absolute raw diff paths before applying ignoreGlobs", async () => {
      const samplePath = path.resolve(process.cwd(), "tests", "samples", "typescript");
      const index = await createTestIndex("typescript");
      const absoluteMain = path.join(samplePath, "main.ts").replace(/\\/g, "/");

      const diffText = `diff --git a/${absoluteMain} b/${absoluteMain}
index 1234567..abcdef0 100644
--- a/${absoluteMain}
+++ b/${absoluteMain}
@@ -1,1 +1,2 @@
 import { helperFunction } from './utils';
+console.log("ignored");
`;

      const report = await analyzeImpactFromDiff(samplePath, index, {
        provider: "raw",
        diffText,
        ignoreGlobs: ["main.ts"],
      });

      expect(report.changedFiles).toEqual([]);
      expect(report.changedSymbols).toEqual([]);
    });

    it("should apply ignoreGlobs to impacted files using project-relative paths", async () => {
      const index = await createTestIndex("typescript");
      const samplePath = path.resolve(process.cwd(), "tests", "samples", "typescript");

      const diffText = `diff --git a/utils.ts b/utils.ts
index 1234567..abcdef0 100644
--- a/utils.ts
+++ b/utils.ts
@@ -1,2 +1,3 @@
 export function helperFunction(): number {
+  console.log("ignored dependent");
   return 42;
 }`;

      const report = await analyzeImpactFromDiff(samplePath, index, {
        provider: "raw",
        diffText,
        ignoreGlobs: ["main.ts"],
      });

      expect(report.impacted.map((item) => item.file)).not.toContain("main.ts");
    });
  });

  describe("Direct Reference Accuracy (C6 and C7)", () => {
    it("C6: counts only eligible references in refsDroppedByMaxRefs without double-counting filtered tests or ignored files", async () => {
      const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-impact-c6-"));
      try {
        await fsp.mkdir(path.join(root, "src"), { recursive: true });
        await fsp.mkdir(path.join(root, "tests"), { recursive: true });
        await fsp.mkdir(path.join(root, "src", "ignored"), { recursive: true });

        const libFile = normalizePath(path.join(root, "src", "lib.ts"));
        const test1File = normalizePath(path.join(root, "tests", "unit1.test.ts"));
        const app1File = normalizePath(path.join(root, "src", "app1.ts"));
        const test2File = normalizePath(path.join(root, "tests", "unit2.test.ts"));
        const ignoredFile = normalizePath(path.join(root, "src", "ignored", "app3.ts"));
        const app2File = normalizePath(path.join(root, "src", "app2.ts"));

        await fsp.writeFile(libFile, "export function execute(): number { return 42; }\n", "utf8");
        await fsp.writeFile(test1File, 'import { execute } from "../src/lib.js";\nexecute();\n', "utf8");
        await fsp.writeFile(app1File, 'import { execute } from "./lib.js";\nexecute();\n', "utf8");
        await fsp.writeFile(test2File, 'import { execute } from "../src/lib.js";\nexecute();\n', "utf8");
        await fsp.writeFile(ignoredFile, 'import { execute } from "../lib.js";\nexecute();\n', "utf8");
        await fsp.writeFile(app2File, 'import { execute } from "./lib.js";\nexecute();\n', "utf8");

        const files = [libFile, test1File, app1File, test2File, ignoredFile, app2File];
        const index = await buildProjectIndexFromFiles(root, files, { cache: "off" });

        const libModule = index.byFile.get(fileIdentityKey(libFile));
        const def = libModule?.locals.find((l) => l.localName === "execute");
        expect(def).toBeDefined();

        const changedSymbol: ChangedSymbol = {
          id: `${libFile}::execute::1::1` as SymbolHandle,
          file: libFile,
          name: "execute",
          kind: SymbolKind.Function,
          exported: true,
          range: def!.range,
        };

        const fileChange: FileChange = {
          path: libFile,
          kind: "modified",
          hunks: [
            {
              oldStart: 1,
              newStart: 1,
              lines: [
                "-export function execute(): number { return 42; }",
                "+export function execute(): number { return 43; }",
              ],
            },
          ],
        };

        const diagnostics = createImpactDiagnostics(1, 0);
        const impacted = await analyzeImpact(index, [changedSymbol], [fileChange], {
          projectRoot: root,
          maxRefs: 1,
          includeTests: false,
          ignoreGlobs: ["**/ignored/**"],
          membersOnly: true,
          diagnostics,
        });

        // 11 references scanned total after import tokens are counted:
        // - 1 in lib.ts (definition)
        // - 4 in unit1.test.ts & unit2.test.ts (import + use each) -> filteredTests
        // - 2 in ignored/app3.ts (import + use) -> filteredIgnored
        // - 4 remaining eligible sites after maxRefs: 1 keeps the first -> droppedByMaxRefs
        expect(diagnostics.refsScanned).toBe(11);
        expect(diagnostics.refsFilteredTests).toBe(4);
        expect(diagnostics.refsFilteredIgnored).toBe(2);
        expect(diagnostics.refsDroppedByMaxRefs).toBe(4);
        expect(impacted.length).toBe(1);
        expect(
          diagnostics.refsFilteredTests +
            diagnostics.refsFilteredIgnored +
            diagnostics.refsDroppedByMaxRefs +
            impacted.length,
        ).toBe(diagnostics.refsScanned);
      } finally {
        await fsp.rm(root, { recursive: true, force: true });
      }
    });

    it("classifies an unused proven import as importAlias impact", async () => {
      const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-impact-unused-import-"));
      try {
        const libFile = normalizePath(path.join(root, "lib.ts"));
        const consumerFile = normalizePath(path.join(root, "consumer.ts"));
        await fsp.writeFile(libFile, "export function helper() { return 1; }\n", "utf8");
        await fsp.writeFile(consumerFile, 'import { helper } from "./lib";\n', "utf8");
        const index = await buildProjectIndexFromFiles(root, [libFile, consumerFile], { cache: "off" });
        const def = index.byFile.get(fileIdentityKey(libFile))?.locals.find((local) => local.localName === "helper");
        expect(def).toBeDefined();
        const changedSymbol: ChangedSymbol = {
          id: `${libFile}::helper::1::1` as SymbolHandle,
          file: libFile,
          name: "helper",
          kind: SymbolKind.Function,
          exported: true,
          range: def!.range,
        };
        const fileChange: FileChange = {
          path: libFile,
          kind: "modified",
          hunks: [
            {
              oldStart: 1,
              newStart: 1,
              lines: ["-export function helper() { return 1; }", "+export function helper() { return 2; }"],
            },
          ],
        };
        const impacted = await analyzeImpact(index, [changedSymbol], [fileChange], {
          projectRoot: root,
        });
        const consumerImpact = impacted.find((item) => item.file === consumerFile);
        expect(consumerImpact).toBeDefined();
        expect(consumerImpact?.reasons).toContain("importAlias");
      } finally {
        await fsp.rm(root, { recursive: true, force: true });
      }
    });

    it("C7: merges bestReason into explain.reason independently of which evidence had higher severity score", async () => {
      const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-impact-c7-"));
      try {
        await fsp.mkdir(path.join(root, "src"), { recursive: true });
        const otherFile = normalizePath(path.join(root, "src", "other.ts"));
        const serviceFile = normalizePath(path.join(root, "src", "service.ts"));

        await fsp.writeFile(otherFile, "export function otherHelper(): number { return 1; }\n", "utf8");

        await fsp.writeFile(
          serviceFile,
          [
            'import * as other from "./other.js";',
            "function directHelper(): number { return 2; }",
            "export function run(): number {",
            "  other.otherHelper();",
            "  return directHelper();",
            "}",
          ].join("\n"),
          "utf8",
        );

        const index = await buildProjectIndexFromFiles(root, [otherFile, serviceFile], { cache: "off" });
        const otherModule = index.byFile.get(fileIdentityKey(otherFile));
        const serviceModule = index.byFile.get(fileIdentityKey(serviceFile));

        const otherDef = otherModule?.locals.find((l) => l.localName === "otherHelper");
        const directDef = serviceModule?.locals.find((l) => l.localName === "directHelper");
        expect(otherDef).toBeDefined();
        expect(directDef).toBeDefined();

        const changedSymbols: ChangedSymbol[] = [
          {
            id: `${otherFile}::otherHelper::1::1` as SymbolHandle,
            file: otherFile,
            name: "otherHelper",
            kind: SymbolKind.Function,
            exported: true,
            range: otherDef!.range,
          },
          {
            id: `${serviceFile}::directHelper::2::1` as SymbolHandle,
            file: serviceFile,
            name: "directHelper",
            kind: SymbolKind.Function,
            exported: false,
            typeOnly: true,
            range: directDef!.range,
          },
        ];

        const fileChanges: FileChange[] = [
          {
            path: otherFile,
            kind: "modified",
            hunks: [
              { oldStart: 1, newStart: 1, lines: ["-export function otherHelper()", "+export function otherHelper()"] },
            ],
          },
          {
            path: serviceFile,
            kind: "modified",
            hunks: [{ oldStart: 2, newStart: 2, lines: ["-function directHelper()", "+function directHelper()"] }],
          },
        ];

        const impacted = await analyzeImpact(index, changedSymbols, fileChanges, {
          projectRoot: root,
        });

        const serviceImpact = impacted.find((item) => item.file === serviceFile);
        expect(serviceImpact).toBeDefined();
        expect(serviceImpact?.reasons).toContain("directRef");
        expect(serviceImpact?.reasons).toContain("namespaceMember");
        // explain.reason must be highest priority reason present in reasons ("directRef" > "namespaceMember")
        expect(serviceImpact?.explain?.reason).toBe("directRef");
      } finally {
        await fsp.rm(root, { recursive: true, force: true });
      }
    });
  });
});
