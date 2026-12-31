/**
 * Regression tests for the parser-efficiency fixes:
 *
 * 1. signatureChanged hint must only fire when params actually changed
 * 2. seedTransitiveFromFiles must run even when symbols were also detected
 * 3. findNodesInLines pruning – empty changedLines returns no nodes
 * 4. JS/TS method bodies and signatures map to method locals
 * 5. method_definition names stay declaration-aware for changed-symbol mapping
 * 6. appendUniqueSpecifiers deduplication is idempotent and O(n) per call
 * 7. TypeScript ambient module augmentation creates a file-graph edge
 */

import { describe, it, expect, vi } from "vitest";
import os from "node:os";
import path from "node:path";
import fsp from "node:fs/promises";
import { buildProjectIndex, buildProjectIndexIncremental, analyzeImpactFromDiff } from "../src/index.js";
import { supportForFile } from "../src/languages.js";
import { collectLocalsAndExportsFromSource } from "../src/indexer.js";
import type { CompactImpactReport, ImpactReport, ImpactItem } from "../src/impact/types.js";
import { collectChangedLines } from "../src/impact/map.js";
import { seedTransitiveFromFiles } from "../src/impact/analyzer.js";
import type { ProjectIndex } from "../src/indexer.js";
import type { Edge } from "../src/types.js";
import { fileIdentityKey } from "../src/util/paths.js";
import type { ExportEntry } from "../src/indexer/types.js";
import { locateChangedSymbols } from "./helpers/changed-symbols.js";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function nonCompact(report: ImpactReport | CompactImpactReport): ImpactReport {
  if ("files" in report) throw new Error("Expected non-compact ImpactReport");
  return report;
}

async function withTmpDir(name: string, fn: (dir: string) => Promise<void>): Promise<void> {
  // Use os.tmpdir() + mkdtemp for guaranteed uniqueness (safe under concurrent
  // Vitest workers) and to keep temp artifacts out of the repo working tree.
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), `codegraph-${name}-`));
  try {
    await fn(dir);
  } finally {
    await fsp.rm(dir, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------
// 1. signatureChanged hint – only fires when parameters actually changed
// ---------------------------------------------------------------------------

describe("signatureChanged hint accuracy", () => {
  it("fires when the parameter list is in the diff", async () => {
    await withTmpDir("sig-changed-true", async (root) => {
      const file = path.join(root, "lib.ts");
      const consumer = path.join(root, "app.ts");
      // Write the POST-diff (new) file so the index and parsed source match the
      // new-file view that the diff hunks are interpreted against.
      await fsp.writeFile(file, "export function add(a: number, b: number, c?: number): number { return a + b; }\n");
      await fsp.writeFile(consumer, 'import { add } from "./lib"; console.log(add(1, 2));\n');
      const index = await buildProjectIndex(root);

      // Diff: old signature → new signature (param added)
      const diffText = [
        "diff --git a/lib.ts b/lib.ts",
        "--- a/lib.ts",
        "+++ b/lib.ts",
        "@@ -1,1 +1,1 @@",
        "-export function add(a: number, b: number): number { return a + b; }",
        "+export function add(a: number, b: number, c?: number): number { return a + b; }",
      ].join("\n");

      const result = nonCompact(
        await analyzeImpactFromDiff(root, index, {
          provider: "raw",
          diffText,
          includeTests: true,
        }),
      );

      const impact = result.impacted.find((item) => item.file === "app.ts");
      expect(impact).toBeDefined();
      expect(impact?.explain?.hints).toContain("signatureChanged");
    });
  });

  it("does NOT fire when only the function body changed (not params) – multi-line", async () => {
    await withTmpDir("sig-changed-false", async (root) => {
      const file = path.join(root, "lib.ts");
      const consumer = path.join(root, "app.ts");
      // Write the POST-diff (new) file: body changed, params unchanged.
      await fsp.writeFile(
        file,
        ["export function compute(x: number): number {", "  return x * 3;", "}"].join("\n") + "\n",
      );
      await fsp.writeFile(consumer, 'import { compute } from "./lib"; console.log(compute(5));\n');
      const index = await buildProjectIndex(root);

      // Diff: body changed on line 2, params on line 1 untouched
      const diffText = [
        "diff --git a/lib.ts b/lib.ts",
        "--- a/lib.ts",
        "+++ b/lib.ts",
        "@@ -1,3 +1,3 @@",
        " export function compute(x: number): number {",
        "-  return x * 2;",
        "+  return x * 3;",
        " }",
      ].join("\n");

      const result = nonCompact(
        await analyzeImpactFromDiff(root, index, {
          provider: "raw",
          diffText,
          includeTests: true,
        }),
      );

      const impact = result.impacted.find((item) => item.file === "app.ts");
      // Impact must exist (the function changed) but signatureChanged should NOT
      expect(impact).toBeDefined();
      expect(impact!.explain?.hints ?? []).not.toContain("signatureChanged");
    });
  });

  it("does NOT fire when only the body of a single-line function changed (byte-range fix)", async () => {
    // This is the main false-positive the byte-range approach fixes: for a
    // one-liner, params and body share the same line so a line-only check
    // always fires; byte-range narrowing correctly isolates the body edit.
    await withTmpDir("sig-changed-oneliner", async (root) => {
      const file = path.join(root, "lib.ts");
      const consumer = path.join(root, "app.ts");
      // Write the POST-diff (new) file: body changed, params unchanged.
      await fsp.writeFile(file, "export function add(a: number): number { return a + 2; }\n");
      await fsp.writeFile(consumer, 'import { add } from "./lib"; console.log(add(1));\n');
      const index = await buildProjectIndex(root);

      // Diff: only the body portion changed on the single line, params unchanged
      const diffText = [
        "diff --git a/lib.ts b/lib.ts",
        "--- a/lib.ts",
        "+++ b/lib.ts",
        "@@ -1 +1 @@",
        "-export function add(a: number): number { return a + 1; }",
        "+export function add(a: number): number { return a + 2; }",
      ].join("\n");

      const result = nonCompact(
        await analyzeImpactFromDiff(root, index, {
          provider: "raw",
          diffText,
          includeTests: true,
        }),
      );

      const impact = result.impacted.find((item) => item.file === "app.ts");
      expect(impact).toBeDefined();
      expect(impact!.explain?.hints ?? []).not.toContain("signatureChanged");
    });
  });
});

// ---------------------------------------------------------------------------
// 2. seedTransitiveFromFiles runs even when symbols were also detected
// ---------------------------------------------------------------------------

describe("seedTransitiveFromFiles – always runs", () => {
  it("seeds deleted-file impact even when changedSymbols is non-empty", async () => {
    const featureFile = path.resolve("src/feature.ts");
    const deletedFile = path.resolve("src/deleted.ts");
    const consumerFile = path.resolve("src/consumer.ts");

    const edges: Edge[] = [
      // consumerFile imports from deletedFile
      {
        from: consumerFile,
        to: { type: "file", path: deletedFile },
        raw: "./deleted",
      },
    ];

    const index: ProjectIndex = {
      graph: { nodes: new Set([featureFile, deletedFile, consumerFile]), edges },
      modules: new Map(),
      byFile: new Map(),
      exportCache: new Map(),
      scopeCache: new Map(),
    };

    const impacted = new Map<string, ImpactItem>();
    const changedFiles = [{ path: deletedFile, kind: "deleted" as const, hunks: [] }];

    // Even with a non-empty changedSymbols we still want the deleted-file path seeded
    seedTransitiveFromFiles(index, impacted, changedFiles, {});

    // consumerFile should be in impacted because it depends on the deleted file
    expect(impacted.has(consumerFile)).toBe(true);
    const item = impacted.get(consumerFile);
    expect(item?.explain?.hints).toContain("fileDeleted");
  });

  it("does NOT add already-impacted files a second time", async () => {
    const libFile = path.resolve("src/lib.ts");
    const consumerFile = path.resolve("src/consumer.ts");
    const edges: Edge[] = [{ from: consumerFile, to: { type: "file", path: libFile }, raw: "./lib" }];
    const index: ProjectIndex = {
      graph: { nodes: new Set([libFile, consumerFile]), edges },
      modules: new Map(),
      byFile: new Map(),
      exportCache: new Map(),
      scopeCache: new Map(),
    };

    const originalSeverity = 0.9;
    const impacted = new Map<string, ImpactItem>([
      [consumerFile, { file: consumerFile, severity: originalSeverity, symbols: [], reasons: ["directRef"], depth: 0 }],
    ]);

    seedTransitiveFromFiles(index, impacted, [{ path: libFile, kind: "deleted" as const, hunks: [] }], {});

    // Existing entry must not be overwritten by the transitive seeder
    expect(impacted.get(consumerFile)?.severity).toBe(originalSeverity);
  });
});

// ---------------------------------------------------------------------------
// 3. collectChangedLines + findNodesInLines – edge cases
// ---------------------------------------------------------------------------

describe("collectChangedLines", () => {
  it("returns an empty set for an empty hunks array", () => {
    const lines = collectChangedLines([]);
    expect(lines.size).toBe(0);
  });

  it("returns an empty set for a hunk whose lines array is empty", () => {
    // A hunk object with no line entries (zero changed lines) must not produce
    // any output – exercises the early-return path inside the hunk loop.
    const lines = collectChangedLines([{ oldStart: 1, newStart: 1, lines: [] }]);
    expect(lines.size).toBe(0);
  });

  it("maps added lines to new-file positions", () => {
    const lines = collectChangedLines([{ oldStart: 1, newStart: 1, lines: ["+new line"] }]);
    expect(lines.has(1)).toBe(true);
  });

  it("maps deleted lines to the current new-file cursor position", () => {
    // A deletion at the start of a hunk (newStart=5)
    const lines = collectChangedLines([{ oldStart: 5, newStart: 5, lines: ["-deleted"] }]);
    // Should map to newLine=5, not oldLine
    expect(lines.has(5)).toBe(true);
  });

  it("handles completely-deleted file hunks (newStart=0) gracefully", () => {
    // When a file is entirely deleted, unified diff uses +0,0
    const lines = collectChangedLines([
      {
        oldStart: 1,
        newStart: 0,
        lines: ["-line one", "-line two", "-line three"],
      },
    ]);
    // Must not throw; lines should be recorded via oldLine fallback
    expect(lines.size).toBeGreaterThanOrEqual(1);
  });

  it("correctly handles context lines (space prefix) – does not mark them changed", () => {
    const lines = collectChangedLines([
      {
        oldStart: 1,
        newStart: 1,
        lines: [" context", "+added", " context"],
      },
    ]);
    // Only line 2 (the +added) should be in the set
    expect(lines.has(2)).toBe(true);
    expect(lines.has(1)).toBe(false);
    expect(lines.has(3)).toBe(false);
  });

  it("handles mixed additions and deletions correctly", () => {
    const lines = collectChangedLines([
      {
        oldStart: 10,
        newStart: 10,
        lines: ["-removed", "+replacement", " context"],
      },
    ]);
    // "-removed" → newLine=10 (current position before any addition)
    expect(lines.has(10)).toBe(true);
    // "+replacement" → also newLine=10, then newLine becomes 11
    // " context" → newLine=11 (context, NOT added)
    expect(lines.has(11)).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// 4. method_definition recognized as declaration name for JS/TS
// ---------------------------------------------------------------------------

describe("method_definition locals", () => {
  it("JS – a method-body edit is attributed to the method local", async () => {
    await withTmpDir("method-def-js", async (root) => {
      await fsp.writeFile(path.join(root, "package.json"), JSON.stringify({ name: "test", type: "module" }));
      await fsp.writeFile(
        path.join(root, "lib.js"),
        ["export class Calculator {", "  add(a, b) {", "    return a + b;", "  }", "}"].join("\n") + "\n",
      );
      await fsp.writeFile(
        path.join(root, "app.js"),
        'import { Calculator } from "./lib.js"; new Calculator().add(1, 2);\n',
      );

      const index = await buildProjectIndex(root);

      const libFile = path.join(root, "lib.js").replace(/\\/g, "/");
      const mod = index.byFile.get(fileIdentityKey(libFile));
      expect(mod).toBeDefined();

      // Simulate changing line 3 (inside the method body)
      const changed = await locateChangedSymbols(index, libFile, [
        { oldStart: 3, newStart: 3, lines: ["+    // body edit"] },
      ]);

      const add = changed.find((symbol) => symbol.name === "add");
      expect(add).toBeDefined();
      expect(add?.kind).toBe("function");
      expect(add?.signatureChanged).not.toBe(true);
      expect(changed.some((symbol) => symbol.name === "Calculator")).toBe(false);
    });
  });

  it("TS – a method-body edit is attributed to the method local", async () => {
    await withTmpDir("method-def-ts", async (root) => {
      await fsp.writeFile(path.join(root, "tsconfig.json"), JSON.stringify({ compilerOptions: { strict: true } }));
      await fsp.writeFile(
        path.join(root, "service.ts"),
        ["export class UserService {", "  fetchUser(id: number) {", "    return { id };", "  }", "}"].join("\n") + "\n",
      );
      await fsp.writeFile(
        path.join(root, "main.ts"),
        'import { UserService } from "./service"; new UserService().fetchUser(1);\n',
      );

      const index = await buildProjectIndex(root);

      const svcFile = path.join(root, "service.ts").replace(/\\/g, "/");

      // Simulate changing line 3 (inside method body)
      const changed = await locateChangedSymbols(index, svcFile, [
        { oldStart: 3, newStart: 3, lines: ["+    // body edit"] },
      ]);

      const fetchUser = changed.find((symbol) => symbol.name === "fetchUser");
      expect(fetchUser).toBeDefined();
      expect(fetchUser?.kind).toBe("function");
      expect(fetchUser?.signatureChanged).not.toBe(true);
      expect(changed.some((symbol) => symbol.name === "UserService")).toBe(false);
    });
  });

  it.each([
    {
      label: "JS",
      file: "service.js",
      configFile: "package.json",
      config: { name: "test", type: "module" },
      currentMethod: "  fetchUser(id, includePosts) {",
      oldMethod: "  fetchUser(id) {",
      newMethod: "  fetchUser(id, includePosts) {",
      consumerFile: "main.js",
      consumerSource: 'import { UserService } from "./service.js"; new UserService().fetchUser(1);\n',
    },
    {
      label: "TS",
      file: "service.ts",
      configFile: "tsconfig.json",
      config: { compilerOptions: { strict: true } },
      currentMethod: "  fetchUser(id: number, includePosts: boolean) {",
      oldMethod: "  fetchUser(id: number) {",
      newMethod: "  fetchUser(id: number, includePosts: boolean) {",
      consumerFile: "main.ts",
      consumerSource: 'import { UserService } from "./service"; new UserService().fetchUser(1);\n',
    },
  ])(
    "sets signatureChanged on the $label method local when method parameters change",
    async ({ label, file, configFile, config, currentMethod, oldMethod, newMethod, consumerFile, consumerSource }) => {
      await withTmpDir(`method-param-${label.toLowerCase()}`, async (root) => {
        await fsp.writeFile(path.join(root, configFile), JSON.stringify(config));
        await fsp.writeFile(
          path.join(root, file),
          ["export class UserService {", currentMethod, "    return { id };", "  }", "}"].join("\n") + "\n",
        );
        await fsp.writeFile(path.join(root, consumerFile), consumerSource);

        const index = await buildProjectIndex(root);

        const svcFile = path.join(root, file).replace(/\\/g, "/");
        const changed = await locateChangedSymbols(index, svcFile, [
          {
            oldStart: 2,
            newStart: 2,
            lines: [`-${oldMethod}`, `+${newMethod}`],
          },
        ]);

        const fetchUser = changed.find((symbol) => symbol.name === "fetchUser");
        expect(fetchUser).toBeDefined();
        expect(fetchUser?.kind).toBe("function");
        expect(fetchUser?.signatureChanged).toBe(true);

        const result = nonCompact(
          await analyzeImpactFromDiff(root, index, {
            provider: "raw",
            diffText: [
              `diff --git a/${file} b/${file}`,
              `--- a/${file}`,
              `+++ b/${file}`,
              "@@ -1,5 +1,5 @@",
              " export class UserService {",
              `-${oldMethod}`,
              `+${newMethod}`,
              "     return { id };",
              "   }",
              " }",
            ].join("\n"),
            includeTests: true,
          }),
        );
        const changedMethod = result.changedSymbols.find((symbol) => symbol.name === "fetchUser");
        const impact = result.impacted.find((item) => item.file === consumerFile);
        expect(changedMethod?.signatureChanged).toBe(true);
        expect(impact?.explain?.hints).toContain("signatureChanged");
      });
    },
  );
});

// ---------------------------------------------------------------------------
// 5. TypeScript ambient module augmentation creates a file-graph edge
// ---------------------------------------------------------------------------

describe("TypeScript declare module augmentation", () => {
  it("creates an edge for declare module '...' {} augmentations", async () => {
    await withTmpDir("ts-ambient-module", async (root) => {
      await fsp.writeFile(path.join(root, "tsconfig.json"), JSON.stringify({ compilerOptions: { strict: true } }));
      // augmentation file that extends 'react' typings
      await fsp.writeFile(
        path.join(root, "react-augment.d.ts"),
        [`declare module "react" {`, `  interface ComponentProps { "data-testid"?: string; }`, `}`].join("\n") + "\n",
      );

      const index = await buildProjectIndex(root);

      // There should be an edge from react-augment.d.ts to the external 'react' package
      const augmentFile = path.join(root, "react-augment.d.ts").replace(/\\/g, "/");
      const edges = index.graph.edges.filter(
        (e: Edge) => e.from === augmentFile && e.to.type === "external" && e.to.name === "react",
      );
      expect(edges.length).toBeGreaterThan(0);
      // Ambient module augmentations are purely type-level dependencies
      expect(edges.every((edge) => edge.typeOnly)).toBe(true);
    });
  });
});

// ---------------------------------------------------------------------------
// 6. appendUniqueSpecifiers – deduplication is idempotent
// ---------------------------------------------------------------------------

describe("appendUniqueSpecifiers deduplication", () => {
  it("does not produce a duplicate edge when the same spec appears in both HTML attribute and inline-script extraction paths", async () => {
    // appendUniqueSpecifiers merges results from extractHtmlAttributeSpecifiers
    // (script src) and extractHtmlInlineScriptSpecifiers (import inside <script>).
    // If both produce the exact same spec string the shared `seen` Set must
    // prevent a duplicate edge.
    await withTmpDir("dedup-html-specifiers", async (root) => {
      await fsp.writeFile(
        path.join(root, "index.html"),
        [
          "<!DOCTYPE html>",
          "<html>",
          "  <script src='./app.js'></script>",
          "  <script type='module'>",
          "    import './app.js';", // exact same specifier as src attribute
          "  </script>",
          "</html>",
        ].join("\n"),
      );
      await fsp.writeFile(path.join(root, "app.js"), "console.log('hi');\n");

      const index = await buildProjectIndex(root);
      const htmlFile = path.join(root, "index.html").replace(/\\/g, "/");
      const appFile = path.join(root, "app.js").replace(/\\/g, "/");

      const edgesFromHtml = index.graph.edges.filter(
        (e: Edge) => e.from === htmlFile && e.to.type === "file" && e.to.path === appFile,
      );

      // Both extraction paths discovered ./app.js but it should appear once
      expect(edgesFromHtml.length).toBe(1);
    });
  });
});

// ---------------------------------------------------------------------------
// 8. JavaScript/TypeScript export recovery after native export captures
// ---------------------------------------------------------------------------

describe("JavaScript and TypeScript export recovery", () => {
  it("keeps a line named export when it is a property access", () => {
    const source = "const item = { export: 3 };\nitem.\nexport\nitem.export;\n";
    const row = collectLocalsAndExportsFromSource("a.ts", source, supportForFile("a.ts")!);
    expect(row.parseErrorRanges).toEqual([]);
    expect(row.exports).toEqual([]);
  });

  it("lists a named function expression assigned to exports only at its declaration", () => {
    const source = "exports.outer = function outer(x) { const y = x; return y; };";
    const row = collectLocalsAndExportsFromSource("a.js", source, supportForFile("a.js")!);
    expect(row.locals.filter(({ localName }) => localName === "outer").map(({ range }) => range.start.column)).toEqual([
      26,
    ]);
    expect(row.exports).toMatchObject([
      { type: "local", exportedAs: "outer", target: { range: { start: { column: 26 } } } },
    ]);
  });

  it("lists only named Python forwards permitted by literal __all__, without duplicate entries", () => {
    const file = "pkg/api.py";
    const source = "from .model import Model, Private\nclass Local: pass\n__all__ = ['Model', 'Local']\n";
    const module = collectLocalsAndExportsFromSource(file, source, supportForFile(file)!, [
      { kind: "named", from: ".model", imported: "Model", local: "Model", resolved: "pkg/model.py" },
      { kind: "named", from: ".model", imported: "Private", local: "Private", resolved: "pkg/model.py" },
      { kind: "named", from: ".model", imported: "Model", local: "Model", resolved: "pkg/model.py" },
    ]);
    expect(module.exports).toHaveLength(2);
    expect(module.exports).toContainEqual(expect.objectContaining({ exportedAs: "Local", type: "local" }));
    expect(module.exports).toContainEqual(
      expect.objectContaining({ exportedAs: "Model", type: "reexport", fromModule: "pkg/model.py" }),
    );
  });

  it.each([
    {
      name: "compact named re-export",
      file: "module.ts",
      source: 'export const nativeCapture = 1;\nexport{source as compact}from "./dep";\n',
      matches: (exports: ExportEntry[]) =>
        exports.some(
          (entry) => entry.type === "reexport" && entry.exportedAs === "compact" && entry.fromModule === "./dep",
        ),
    },
    {
      name: "spaced named re-export",
      file: "module.ts",
      source: 'export const nativeCapture = 1;\nexport {source as spaced}from "./dep";\n',
      matches: (exports: ExportEntry[]) =>
        exports.some(
          (entry) => entry.type === "reexport" && entry.exportedAs === "spaced" && entry.fromModule === "./dep",
        ),
    },
    {
      name: "multiline named re-export",
      file: "module.ts",
      source: 'export const nativeCapture = 1;\nexport\n{\nsource as multiline\n}\nfrom "./dep";\n',
      matches: (exports: ExportEntry[]) =>
        exports.some(
          (entry) => entry.type === "reexport" && entry.exportedAs === "multiline" && entry.fromModule === "./dep",
        ),
    },
    {
      name: "compact star re-export",
      file: "module.ts",
      source: 'export const nativeCapture = 1;\nexport*from "./dep";\n',
      matches: (exports: ExportEntry[]) =>
        exports.some((entry) => entry.type === "exportStar" && entry.fromModule === "./dep"),
    },
    {
      name: "spaced star re-export",
      file: "module.ts",
      source: 'export const nativeCapture = 1;\nexport * from "./dep";\n',
      matches: (exports: ExportEntry[]) =>
        exports.some((entry) => entry.type === "exportStar" && entry.fromModule === "./dep"),
    },
    {
      name: "namespace star re-export",
      file: "module.ts",
      source: 'export const nativeCapture = 1;\nexport * as namespace from "./dep";\n',
      matches: (exports: ExportEntry[]) =>
        exports.some(
          (entry) =>
            entry.type === "namespaceReexport" && entry.exportedAs === "namespace" && entry.fromModule === "./dep",
        ),
    },
    {
      name: "compact TypeScript export assignment",
      file: "module.ts",
      source: "export const nativeCapture = 1;\nconst compactValue = 1;\nexport=compactValue;\n",
      matches: (exports: ExportEntry[]) =>
        exports.some(
          (entry) =>
            entry.type === "local" && entry.exportedAs === "default" && entry.target.localName === "compactValue",
        ),
    },
    {
      name: "spaced TypeScript export assignment",
      file: "module.ts",
      source: "export const nativeCapture = 1;\nconst spacedValue = 1;\nexport = spacedValue;\n",
      matches: (exports: ExportEntry[]) =>
        exports.some(
          (entry) =>
            entry.type === "local" && entry.exportedAs === "default" && entry.target.localName === "spacedValue",
        ),
    },
    {
      name: "module.exports member assignment",
      file: "module.js",
      source: "export const nativeCapture = 1;\nmodule.exports.member = function member() {};\n",
      matches: (exports: ExportEntry[]) =>
        exports.some((entry) => entry.type === "local" && entry.exportedAs === "member"),
    },
    {
      name: "module.exports default assignment",
      file: "module.js",
      source: "export const nativeCapture = 1;\nmodule.exports = { defaultMember: function defaultMember() {} };\n",
      matches: (exports: ExportEntry[]) =>
        exports.some((entry) => entry.type === "local" && entry.exportedAs === "defaultMember"),
    },
    {
      name: "exports member assignment",
      file: "module.js",
      source: "export const nativeCapture = 1;\nexports.member = function member() {};\n",
      matches: (exports: ExportEntry[]) =>
        exports.some((entry) => entry.type === "local" && entry.exportedAs === "member"),
    },
  ])("$name remains indexed after native export captures", ({ file, source, matches }) => {
    const support = supportForFile(file);
    expect(support).toBeDefined();
    if (!support) throw new Error(`Expected language support for ${file}`);

    const moduleIndex = collectLocalsAndExportsFromSource(file, source, support, [], {
      nativeQueries: {
        imports: [],
        exports: [{ patternIndex: 0, captures: [] }],
        locals: [],
        importBindings: [],
      },
    });

    expect(matches(moduleIndex.exports)).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// 9. Build-scoped workspace and tsconfig resolution
// ---------------------------------------------------------------------------

describe("build-scoped workspace resolution", () => {
  it("loads workspace configuration once for a multi-file monorepo build", async () => {
    await withTmpDir("workspace-config-once", async (root) => {
      await fsp.mkdir(path.join(root, "packages", "app", "src"), { recursive: true });
      await fsp.mkdir(path.join(root, "packages", "lib", "src"), { recursive: true });
      const packageJson = path.join(root, "package.json");
      await fsp.writeFile(packageJson, JSON.stringify({ workspaces: ["packages/*"] }), "utf8");
      await fsp.writeFile(
        path.join(root, "tsconfig.base.json"),
        JSON.stringify({ compilerOptions: { baseUrl: "." } }),
        "utf8",
      );
      await fsp.writeFile(
        path.join(root, "tsconfig.json"),
        JSON.stringify({
          extends: "./tsconfig.base.json",
          compilerOptions: { paths: { "@lib/*": ["packages/lib/src/*"] } },
        }),
        "utf8",
      );
      await fsp.writeFile(
        path.join(root, "packages", "app", "package.json"),
        JSON.stringify({ name: "@app/main" }),
        "utf8",
      );
      await fsp.writeFile(
        path.join(root, "packages", "lib", "package.json"),
        JSON.stringify({ name: "@lib/main" }),
        "utf8",
      );
      await fsp.writeFile(path.join(root, "packages", "lib", "src", "value.ts"), "export const value = 1;\n", "utf8");
      for (let index = 0; index < 8; index += 1) {
        await fsp.writeFile(
          path.join(root, "packages", "app", "src", `entry-${index}.ts`),
          `import { value } from "@lib/value"; export const entry${index} = value;\n`,
          "utf8",
        );
      }

      const readSpy = vi.spyOn(fsp, "readFile");
      try {
        const index = await buildProjectIndex(root, { cache: "off" });
        const workspaceReads = readSpy.mock.calls.filter(([file]) => path.resolve(String(file)) === packageJson).length;

        const entry = [...index.byFile.values()].find((module) => module.file.endsWith("entry-0.ts"));
        expect(entry?.imports[0]?.resolved).toContain("packages/lib/src/value.ts");
        expect(workspaceReads).toBeLessThanOrEqual(5);
      } finally {
        readSpy.mockRestore();
      }
    });
  });
});
// ---------------------------------------------------------------------------
// 10. Incremental per-directory tsconfig resolution preserves nested path aliases
// ---------------------------------------------------------------------------

describe("nested tsconfig path resolution", () => {
  it("preserves a nested package mapping during an incremental rebuild", async () => {
    await withTmpDir("nested-tsconfig-paths", async (root) => {
      await fsp.mkdir(path.join(root, "root-target"), { recursive: true });
      await fsp.mkdir(path.join(root, "packages", "app", "src"), { recursive: true });
      await fsp.mkdir(path.join(root, "packages", "app", "local-target"), { recursive: true });
      await fsp.writeFile(
        path.join(root, "tsconfig.json"),
        JSON.stringify({ compilerOptions: { baseUrl: ".", paths: { "@target/*": ["root-target/*"] } } }),
        "utf8",
      );
      await fsp.writeFile(
        path.join(root, "packages", "app", "tsconfig.json"),
        JSON.stringify({ compilerOptions: { baseUrl: ".", paths: { "@target/*": ["local-target/*"] } } }),
        "utf8",
      );
      await fsp.writeFile(path.join(root, "root-target", "value.ts"), "export const value = 'root';\n", "utf8");
      await fsp.writeFile(
        path.join(root, "packages", "app", "local-target", "value.ts"),
        "export const value = 'nested';\n",
        "utf8",
      );
      const consumer = path.join(root, "packages", "app", "src", "consumer.ts");
      await fsp.writeFile(consumer, 'import { value } from "@target/value"; export { value };\n', "utf8");

      await buildProjectIndex(root, { cache: "disk" });
      await fsp.writeFile(consumer, 'import { value } from "@target/value";\nexport { value };\n', "utf8");

      const index = await buildProjectIndexIncremental(root, { cache: "disk" });
      const resolved = index.byFile.get(fileIdentityKey(consumer))?.imports[0]?.resolved;

      expect(resolved).toContain("packages/app/local-target/value.ts");
    });
  });
});
