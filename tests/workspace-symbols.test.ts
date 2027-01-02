import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { buildSymbolGraphDetailed } from "../src/graphs.js";
import { workspaceSymbolsInSnapshot, workspaceSymbolsWithSession } from "../src/agent/workspace-symbols.js";
import { resolveSemanticSymbol } from "../src/agent/semantic-symbols.js";
import { tool_workspaceSymbols } from "../src/agent-tools.js";
import { buildProjectIndexFromFiles } from "../src/indexer/build-index.js";
import {
  buildProjectIndex,
  findReferences,
  findReferencesById,
  getApiSurface,
  goToDefinitionById,
  listSymbols,
  resolveSymbolTarget,
} from "../src/indexer.js";
import { searchCodegraph } from "../src/agent/search.js";
import { ensureParsedContextForIndex } from "../src/indexer/parsed-cache.js";
import {
  __resetNativeTreeSitterBindingForTests,
  __setNativeTreeSitterBindingForTests,
} from "../src/native/tree-sitter-native.js";
import { loadBinding } from "../src/native/runtime.js";
import {
  MAX_WORKSPACE_SYMBOL_LIMIT,
  workspaceSymbols,
  type WorkspaceSymbolsRequest,
} from "../src/indexer/workspace-symbols.js";
import { SymbolKind, type ProjectIndex } from "../src/indexer/types.js";
import { createAgentSession, type AgentProjectSnapshot, type AgentSession } from "../src/agent/session.js";
import {
  fileIdentityKey,
  isFileIdentityCaseInsensitive,
  resetFileIdentityCaseSensitivityForTests,
} from "../src/util/paths.js";
import { useTypeScriptEngine } from "./helpers/engine.js";
const SEMANTIC_ANALYSIS = {
  mode: "semantic" as const,
  backend: "unknown" as const,
  parserDegradedFiles: 0,
  nativeFilesUsed: 0,
  nativeFilesFellBack: 0,
  label: "semantic",
};

let root = "";
let index: ProjectIndex;
let files: string[] = [];
let snapshot: AgentProjectSnapshot;

beforeAll(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), "codegraph-workspace-symbols-"));
  const sourceDir = path.join(root, "src");
  const surfaceSourceDir = path.join(root, "zsrc");
  const testDir = path.join(root, "tests");
  const uppercaseTestDir = path.join(root, "TESTS");
  await fs.mkdir(sourceDir, { recursive: true });
  await fs.mkdir(surfaceSourceDir, { recursive: true });
  await fs.mkdir(testDir, { recursive: true });
  await fs.mkdir(uppercaseTestDir, { recursive: true });
  const serviceFile = path.join(sourceDir, "service.ts");
  const otherFile = path.join(sourceDir, "other.ts");
  const importerFile = path.join(sourceDir, "importer.ts");
  const namespaceFile = path.join(sourceDir, "namespace.ts");
  const shadowFile = path.join(sourceDir, "shadow.ts");
  const sqlFile = path.join(root, "schema.sql");
  const testFile = path.join(testDir, "service.test.ts");
  const surfaceFile = path.join(surfaceSourceDir, "surface.ts");
  const uppercaseTestFile = path.join(uppercaseTestDir, "surface.ts");
  const unicodeFirstFile = path.join(sourceDir, "\u00e4.ts");
  const unicodeSecondFile = path.join(sourceDir, "\u00e5.ts");
  await fs.writeFile(
    serviceFile,
    [
      "export class Service {}",
      "export function buildReviewReport() { return 'report'; }",
      "export function IndexSummary() { return 'index'; }",
      "export const reviewReportText = 'review report';",
      "function internalHelper() { return 1; }",
      "export interface ReviewContract { run(): void; }",
      "",
    ].join("\n"),
  );
  await fs.writeFile(
    otherFile,
    "export class Service {}\nexport function serviceFactory() { return new Service(); }\n",
  );
  await fs.writeFile(
    importerFile,
    "import { Service as LocalService } from './service.js';\nexport function useService() { return LocalService; }\n",
  );
  await fs.writeFile(namespaceFile, "import * as ServiceAPI from './service.js';\nexport { ServiceAPI };\n");
  await fs.writeFile(
    shadowFile,
    [
      "export function outer() {",
      "  const scopedValue = 1;",
      "  function inner() {",
      "    const scopedValue = 2;",
      "    return scopedValue;",
      "  }",
      "  return scopedValue + inner();",
      "}",
    ].join("\n"),
  );
  await fs.writeFile(surfaceFile, "export function SurfaceTie() { return 'source'; }\n");
  await fs.writeFile(uppercaseTestFile, "export function SurfaceTie() { return 'test'; }\n");
  await fs.writeFile(unicodeFirstFile, "export function UnicodeTie() { return 'first'; }\n");
  await fs.writeFile(unicodeSecondFile, "export function UnicodeTie() { return 'second'; }\n");
  await fs.writeFile(sqlFile, "CREATE TABLE workspace_audit (id INTEGER PRIMARY KEY);\n");
  await fs.writeFile(testFile, "export class ServiceTest {}\nexport function IndexSummary() { return 'test'; }\n");
  files = [
    serviceFile,
    otherFile,
    importerFile,
    namespaceFile,
    shadowFile,
    sqlFile,
    testFile,
    surfaceFile,
    uppercaseTestFile,
    unicodeFirstFile,
    unicodeSecondFile,
  ];
  index = await buildProjectIndexFromFiles(root, files, { cache: "off", keepParsed: true });
  snapshot = {
    root,
    files,
    index,
    fileGraph: index.graph,
    symbolGraph: { nodes: new Map(), edges: [] },
    analysis: SEMANTIC_ANALYSIS,
  };
});

afterAll(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

describe("workspace symbol lookup", () => {
  it("ranks exact and qualified identities ahead of token and prefix matches", async () => {
    const exact = await workspaceSymbols(index, { query: "Service" });
    expect(exact.symbols[0]?.name).toBe("Service");
    expect(exact.symbols[1]?.name).toBe("Service");
    expect(exact.symbols.findIndex((symbol) => symbol.name === "ServiceTest")).toBeGreaterThan(1);

    const qualified = await workspaceSymbols(index, { query: "src/other.ts::Service" });
    expect(qualified.symbols[0]).toMatchObject({ file: "src/other.ts", name: "Service" });

    const tokenized = await workspaceSymbols(index, { query: "review report" });
    expect(tokenized.symbols[0]?.name).toBe("buildReviewReport");
  });

  it("keeps matching and ranking stable when the host locale has different casing rules", async () => {
    const originalToLocaleLowerCase = String.prototype.toLocaleLowerCase;
    const localeSpy = vi.spyOn(String.prototype, "toLocaleLowerCase").mockImplementation(function (this: string) {
      return originalToLocaleLowerCase.call(this, "tr");
    });
    try {
      const insensitive = await workspaceSymbols(index, { query: "indexsummary" });
      expect(insensitive.symbols.map((symbol) => symbol.file)).toEqual(["src/service.ts", "tests/service.test.ts"]);

      const tokenized = await workspaceSymbols(index, { query: "index summary" });
      expect(tokenized.symbols.map((symbol) => symbol.file)).toEqual(["src/service.ts", "tests/service.test.ts"]);
    } finally {
      localeSpy.mockRestore();
    }
  });

  it("classifies file surfaces independently of locale-sensitive casing", async () => {
    const localeSpy = vi.spyOn(String.prototype, "toLocaleLowerCase").mockImplementation(function (this: string) {
      return this.toString();
    });
    try {
      const result = await workspaceSymbols(index, { query: "SurfaceTie" });
      expect(result.symbols.map((symbol) => symbol.file)).toEqual(["zsrc/surface.ts", "TESTS/surface.ts"]);
    } finally {
      localeSpy.mockRestore();
    }
  });

  it("orders tied Unicode file paths by deterministic code units", async () => {
    const localeCompareSpy = vi.spyOn(String.prototype, "localeCompare").mockImplementation(function (
      this: string,
      other: string,
    ) {
      const left = this.toString();
      if (left < other) return 1;
      if (left > other) return -1;
      return 0;
    });
    try {
      const result = await workspaceSymbols(index, { query: "UnicodeTie" });
      expect(result.symbols.map((symbol) => symbol.file)).toEqual(["src/\u00e4.ts", "src/\u00e5.ts"]);
    } finally {
      localeCompareSpy.mockRestore();
    }
  });

  it("excludes import aliases by default and includes them explicitly", async () => {
    const defaultResult = await workspaceSymbols(index, { query: "LocalService" });
    expect(defaultResult.symbols).toEqual([]);

    const withImports = await workspaceSymbols(index, { query: "LocalService", includeImports: true });
    expect(withImports.symbols).toHaveLength(1);
    expect(withImports.symbols[0]).toMatchObject({ name: "LocalService", imported: true, exported: false });
    const withKindFilter = await workspaceSymbols(index, {
      query: "LocalService",
      kinds: [SymbolKind.Class],
      includeImports: true,
    });
    expect(withKindFilter.symbols).toHaveLength(1);
    expect(withKindFilter.symbols[0]).toMatchObject({
      name: "LocalService",
      kind: SymbolKind.Class,
      imported: true,
    });
    const mismatchedKind = await workspaceSymbols(index, {
      query: "LocalService",
      kinds: [SymbolKind.Function],
      includeImports: true,
    });
    expect(mismatchedKind.symbols).toEqual([]);
  });

  it("shares a disk-cached file parse between workspace symbols and references", async () => {
    useTypeScriptEngine("query syntax cache");
    const project = await fs.mkdtemp(path.join(os.tmpdir(), "cg-workspace-reference-"));
    try {
      const source = path.join(project, "source.php").replace(/\\/g, "/");
      const consumer = path.join(project, "consumer.php").replace(/\\/g, "/");
      await fs.writeFile(
        source,
        "<?php namespace App;\nfunction first() { return 1; }\nfunction other() { return 2; }\n",
      );
      await fs.writeFile(
        consumer,
        "<?php require_once './source.php';\nuse function App\\first as localFirst;\nlocalFirst();\n",
      );
      const cacheDir = path.join(project, "cache");
      await buildProjectIndex(project, { cache: "disk", cacheDir });
      const diskIndex = await buildProjectIndex(project, { cache: "disk", cacheDir });
      expect(diskIndex.parsed).toBeUndefined();

      const state = loadBinding();
      if (!state.loaded) throw new Error("Native addon required for workspace/reference reuse test");
      const originalExtract = state.binding.extractLanguage;
      const originalParse = state.binding.parseSyntaxTree;
      if (!originalParse) throw new Error("Native syntax-tree parser required for workspace/reference reuse test");
      let extractions = 0;
      const reads = new Map<string, number>();
      __setNativeTreeSitterBindingForTests({
        ...state,
        binding: {
          ...state.binding,
          extractLanguage: (text, querySetId) => {
            extractions += 1;
            return originalExtract(text, querySetId);
          },
          parseSyntaxTree: (text, languageId) => {
            const file = text.includes("function first()") ? "source" : "consumer";
            reads.set(file, (reads.get(file) ?? 0) + 1);
            return originalParse(text, languageId);
          },
        },
      });
      try {
        const symbols = await workspaceSymbols(diskIndex, { query: "localFirst", includeImports: true });
        expect(symbols.symbols.map((symbol) => symbol.name)).toEqual(["localFirst"]);
        const result = await findReferences(diskIndex, { file: source, line: 2, column: 10 });
        expect(result.status).toBe("ok");
        if (result.status === "ok") {
          expect(result.references.some((ref) => ref.file === consumer && ref.range.start.line === 3)).toBe(true);
          expect(result.references.some((ref) => ref.file === consumer && ref.range.start.line === 4)).toBe(false);
        }
        expect(reads.get("source")).toBe(1);
        expect(reads.get("consumer")).toBe(1);
        expect(extractions).toBe(0);
        const parsed = await ensureParsedContextForIndex(diskIndex, consumer);
        expect(diskIndex.scopeCache.get(fileIdentityKey(consumer))?.allScopes[0]?.node).toBe(parsed.tree.rootNode);
      } finally {
        __resetNativeTreeSitterBindingForTests();
      }
    } finally {
      await fs.rm(project, { recursive: true, force: true });
    }
  });

  it("shares the parsed tree with every scope-cache entry across query consumers", async () => {
    useTypeScriptEngine("query syntax cache");
    const project = await fs.mkdtemp(path.join(os.tmpdir(), "cg-scope-parsed-identity-"));
    try {
      const source = path.join(project, "source.php").replace(/\\/g, "/");
      const consumer = path.join(project, "consumer.php").replace(/\\/g, "/");
      const decoy = path.join(project, "decoy.php").replace(/\\/g, "/");
      await fs.writeFile(source, "<?php namespace App;\nfunction first() { return 1; }\n");
      await fs.writeFile(
        consumer,
        "<?php require_once './source.php';\nuse function App\\first as localFirst;\nlocalFirst();\n",
      );
      await fs.writeFile(decoy, "<?php function first() { return 2; }\nfirst();\n");
      const cacheDir = path.join(project, "cache");
      await buildProjectIndex(project, { cache: "disk", cacheDir });
      const diskIndex = await buildProjectIndex(project, { cache: "disk", cacheDir });
      const symbols = await workspaceSymbols(diskIndex, { query: "localFirst", includeImports: true });
      expect(symbols.symbols.map((symbol) => symbol.name)).toEqual(["localFirst"]);
      const refs = await findReferences(diskIndex, { file: source, line: 2, column: 10 });
      expect(refs.status).toBe("ok");
      if (refs.status === "ok") {
        expect(refs.references.some((ref) => ref.file === consumer && ref.range.start.line === 3)).toBe(true);
        expect(refs.references.some((ref) => ref.file === decoy && ref.range.start.line === 2)).toBe(false);
      }
      await buildSymbolGraphDetailed(diskIndex);
      expect([...diskIndex.scopeCache.keys()].sort()).toEqual(
        [source, consumer, decoy].map((file) => fileIdentityKey(file)).sort(),
      );
      for (const [fileKey, scope] of diskIndex.scopeCache) {
        const file = diskIndex.byFile.get(fileKey)?.file;
        if (!file) throw new Error("Scope cache contains a file absent from the project index");
        const parsed = await ensureParsedContextForIndex(diskIndex, file);
        expect(scope.allScopes[0]?.node).toBe(parsed.tree.rootNode);
      }
    } finally {
      await fs.rm(project, { recursive: true, force: true });
    }
  });

  it("reports namespace imports as unsupported omissions rather than returning stale handles", async () => {
    const result = await workspaceSymbols(index, { query: "ServiceAPI", includeImports: true });
    expect(result.symbols).toEqual([]);
    expect(result.omittedImports).toBeGreaterThan(0);
  });

  it("keeps shadowed locals distinct and exposes only SQL objects modeled as SymbolDef", async () => {
    const shadowed = await workspaceSymbolsInSnapshot(snapshot, { query: "scopedValue" });
    expect(shadowed.symbols).toHaveLength(2);
    expect(new Set(shadowed.symbols.map((symbol) => symbol.handle)).size).toBe(2);
    expect(shadowed.symbols.map((symbol) => symbol.location.range.start.line)).toEqual([2, 4]);

    const sql = await workspaceSymbolsInSnapshot(snapshot, { query: "workspace_audit" });
    expect(sql.symbols).toHaveLength(1);
    expect(sql.symbols[0]).toMatchObject({ name: "workspace_audit", kind: "table" });
    expect(resolveSemanticSymbol(snapshot, sql.symbols[0]!.handle)?.def).toMatchObject({
      localName: "workspace_audit",
      kind: "table",
    });
  });
  it("returns import aliases at their binding location with handles for the imported definition", async () => {
    const response = await workspaceSymbolsInSnapshot(snapshot, {
      query: "LocalService",
      includeImports: true,
    });
    expect(response.symbols).toHaveLength(1);
    const alias = response.symbols[0]!;
    expect(alias).toMatchObject({
      name: "LocalService",
      location: { file: "src/importer.ts" },
    });
    const resolved = resolveSemanticSymbol(snapshot, alias.handle);
    expect(resolved?.def.localName).toBe("Service");
    expect(resolved?.def.file.replace(/\\/g, "/")).toMatch(/\/src\/service\.ts$/);
  });

  it("keeps import symbol paths display-cased when identity keys are lowercased", async () => {
    const originalCaseSensitivity = isFileIdentityCaseInsensitive();
    const isolatedRoot = await fs.mkdtemp(path.join(os.tmpdir(), "codegraph-workspace-symbols-case-"));
    try {
      const sourceDir = path.join(isolatedRoot, "Src");
      const targetFile = path.join(sourceDir, "Service.ts");
      const importerFile = path.join(sourceDir, "Importer.ts");
      await fs.mkdir(sourceDir, { recursive: true });
      await fs.writeFile(targetFile, "export class Service {}\n");
      await fs.writeFile(
        importerFile,
        "import { Service as LocalService } from './Service';\nexport function useService() { return LocalService; }\n",
      );
      const built = await buildProjectIndexFromFiles(isolatedRoot, [targetFile, importerFile], {
        cache: "off",
        keepParsed: true,
      });
      // The first read of a list looks its file up by the key of the platform that built the index.
      expect([...built.byFile.values()].map(({ locals, exports }) => [locals.length, exports.length])).toHaveLength(2);

      resetFileIdentityCaseSensitivityForTests(true);
      const byFile = new Map(
        Array.from(built.byFile.values(), (moduleIndex) => [fileIdentityKey(moduleIndex.file), moduleIndex] as const),
      );
      const isolatedIndex: ProjectIndex = {
        ...built,
        modules: byFile,
        byFile,
      };
      const result = await workspaceSymbols(isolatedIndex, { query: "LocalService", includeImports: true });

      expect(result.symbols[0]?.file).toBe("Src/Importer.ts");
      expect(result.symbols[0]?.id).toContain("Src/Importer.ts");
      expect(result.symbols[0]?.file).not.toContain("src/importer.ts");
    } finally {
      resetFileIdentityCaseSensitivityForTests(originalCaseSensitivity);
      await fs.rm(isolatedRoot, { recursive: true, force: true });
    }
  });

  it("resolves import bindings in files with a custom configured extension", async () => {
    const isolatedRoot = await fs.mkdtemp(path.join(os.tmpdir(), "codegraph-workspace-symbols-customext-"));
    try {
      const sourceDir = path.join(isolatedRoot, "src");
      const targetFile = path.join(sourceDir, "service.ts");
      const importerFile = path.join(sourceDir, "importer.mylang");
      await fs.mkdir(sourceDir, { recursive: true });
      await fs.writeFile(targetFile, "export class Service {}\n");
      await fs.writeFile(
        importerFile,
        "import { Service as LocalService } from './service';\nexport function useService() { return LocalService; }\n",
      );
      const languageExtensions = { ".mylang": "ts" };
      const isolatedIndex = await buildProjectIndexFromFiles(isolatedRoot, [targetFile, importerFile], {
        cache: "off",
        languageExtensions,
      });

      const result = await workspaceSymbols(isolatedIndex, { query: "LocalService", includeImports: true });

      expect(result.importScanFailures).toBe(0);
      expect(result.symbols).toHaveLength(1);
      expect(result.symbols[0]).toMatchObject({ name: "LocalService", imported: true });
    } finally {
      await fs.rm(isolatedRoot, { recursive: true, force: true });
    }
  });

  it("reports failed import scans and omitted aliases instead of silently dropping them", async () => {
    const importerEntry = [...index.byFile.entries()].find(([file]) => file.endsWith("/src/importer.ts"));
    expect(importerEntry).toBeDefined();
    const missingFile = path.join(root, "src", "missing.ts");
    const byFile = new Map(index.byFile);
    const missingModule = { ...importerEntry![1], file: missingFile };
    byFile.set(fileIdentityKey(missingFile), missingModule);
    const failingIndex: ProjectIndex = {
      ...index,
      modules: new Map(byFile),
      byFile,
      parsed: new Map(index.parsed),
      exportCache: new Map(),
      scopeCache: new Map(),
    };
    const result = await workspaceSymbols(failingIndex, { query: "LocalService", includeImports: true });

    expect(result.importScanFailures).toBe(1);
    expect(result.omittedImports).toBeGreaterThan(0);

    const response = await workspaceSymbolsInSnapshot(
      { ...snapshot, index: failingIndex },
      { query: "LocalService", includeImports: true },
    );
    expect(response.omittedCounts).toMatchObject({
      imports: expect.any(Number),
      importScanFailures: 1,
    });
    expect(response.omittedCounts.imports).toBeGreaterThan(0);
  });

  it("composes exported, kind, and file-glob filters", async () => {
    const result = await workspaceSymbols(index, {
      query: "",
      kinds: [SymbolKind.Class],
      exportedOnly: true,
      fileGlob: "src/other.ts",
    });

    expect(result.symbols).toHaveLength(1);
    expect(result.symbols[0]).toMatchObject({ name: "Service", kind: SymbolKind.Class, exported: true });
  });

  it("applies limits after ranking and reports omissions", async () => {
    const result = await workspaceSymbols(index, { query: "Service", limit: 1 });

    expect(result.symbols).toHaveLength(1);
    expect(result.symbols[0]?.name).toBe("Service");
    expect(result.totalCandidates).toBeGreaterThan(1);
    expect(result.omitted).toBe(result.totalCandidates - 1);
  });

  it("rejects a negative or fractional limit by name and clamps a limit above the maximum", async () => {
    await expect(workspaceSymbols(index, { query: "Service", limit: -1 })).rejects.toThrow(
      "Workspace symbol limit must be a non-negative integer.",
    );
    await expect(workspaceSymbols(index, { query: "Service", limit: 1.5 })).rejects.toThrow(
      "Workspace symbol limit must be a non-negative integer.",
    );
    const clamped = await workspaceSymbols(index, { query: "Service", limit: Number.MAX_SAFE_INTEGER });
    expect(clamped.limit).toBe(MAX_WORKSPACE_SYMBOL_LIMIT);
  });

  it("returns deterministic project-relative public symbols with portable handles", async () => {
    const first = await workspaceSymbolsInSnapshot(snapshot, { query: "Service", limit: 10 });
    const second = await workspaceSymbolsInSnapshot(snapshot, { query: "Service", limit: 10 });

    expect(second.symbols).toEqual(first.symbols);
    expect(first.symbols.length).toBeGreaterThan(1);
    for (const symbol of first.symbols) {
      expect(path.isAbsolute(symbol.location.file)).toBe(false);
      expect(symbol.handle).toMatch(/^symbol:/);
      expect(symbol.location.range.start.line).toBeGreaterThan(0);
      expect(symbol.provenance).toMatchObject({ capability: "semantic", confidence: "high" });
    }
  });

  it("lets the agent-tool wrapper reuse a caller-owned session", async () => {
    const loadProject = vi.fn(async () => snapshot);
    const session: AgentSession = {
      root,
      loadProject,
      checkFreshness: async () => ({ state: "fresh" }),
      invalidate: () => undefined,
    };

    const response = await tool_workspaceSymbols(
      root,
      { query: "Service", kinds: [SymbolKind.Class], limit: 1 },
      { session },
    );

    expect(loadProject).toHaveBeenCalledWith({ symbolGraph: "skip" });
    expect(response.symbols[0]).toMatchObject({
      name: "Service",
      kind: "class",
      location: { file: "src/other.ts" },
    });
    await expect(
      tool_workspaceSymbols(root, { query: "Service" }, { session, buildOptions: { cache: "off" } }),
    ).rejects.toThrow("cannot combine a prebuilt session with buildOptions");
  });
  it("pins omission counts at and just past the limit for workspace symbols", async () => {
    const all = await workspaceSymbols(index, { query: "Service", limit: 50 });
    const total = all.symbols.length;
    expect(total).toBeGreaterThanOrEqual(2);
    expect(all.omitted).toBe(0);

    const atLimit = await workspaceSymbols(index, { query: "Service", limit: total });
    expect(atLimit.symbols).toHaveLength(total);
    expect(atLimit.omitted).toBe(0);

    const pastLimit = await workspaceSymbols(index, { query: "Service", limit: total - 1 });
    expect(pastLimit.symbols).toHaveLength(total - 1);
    expect(pastLimit.omitted).toBe(1);
  });

  it("returns matches that a caller can change without affecting later answers", async () => {
    const imported = await workspaceSymbols(index, { query: "LocalService", includeImports: true });
    const local = await workspaceSymbols(index, { query: "Service", limit: 1 });
    for (const symbol of [...imported.symbols, ...local.symbols]) {
      symbol.name = "Changed";
      symbol.file = "changed.ts";
      symbol.exported = !symbol.exported;
    }

    const importedAgain = await workspaceSymbols(index, { query: "LocalService", includeImports: true });
    const localAgain = await workspaceSymbols(index, { query: "Service", limit: 1 });
    expect(importedAgain.symbols).toHaveLength(1);
    expect(importedAgain.symbols[0]).toMatchObject({ name: "LocalService", file: "src/importer.ts", exported: false });
    expect(localAgain.symbols[0]).toMatchObject({ name: "Service", file: "src/other.ts", exported: true });
  });
});

describe("workspace symbol candidates per index snapshot", () => {
  const symbolNames = (result: { symbols: readonly { name: string }[] }): string[] =>
    result.symbols.map((symbol) => symbol.name);

  it("answers a warm session after an edit, a delete, and an add as a fresh session does", async () => {
    const project = await fs.mkdtemp(path.join(os.tmpdir(), "codegraph-workspace-snapshots-"));
    const sourceDir = path.join(project, "src");
    const original = {
      "alpha.ts": "export function alphaHelper() { return 1; }\nexport class AlphaService {}\n",
      "beta.ts": "export function betaWorker() { return 2; }\nfunction betaInternal() { return 3; }\n",
      "gamma.ts": "export const gammaValue = 4;\n",
    };
    const requests: WorkspaceSymbolsRequest[] = [
      { query: "alpha" },
      { query: "beta" },
      { query: "src/beta.ts::betaWorker" },
      { query: "delta" },
      { query: "", kinds: [SymbolKind.Function] },
      { query: "", fileGlob: "src/**" },
    ];
    const buildOptions = { cache: "disk" as const, cacheDir: path.join(project, ".cache") };
    const writeSources = async (sources: Record<string, string>): Promise<void> => {
      for (const [name, text] of Object.entries(sources)) await fs.writeFile(path.join(sourceDir, name), text);
    };
    const answer = async (session: AgentSession) => {
      const answers = [];
      for (const request of requests) {
        const response = await workspaceSymbolsWithSession(session, { root: project, ...request });
        const { query, symbols, totalCandidates, omittedCounts } = response;
        answers.push({ query, symbols, totalCandidates, omittedCounts });
      }
      return answers;
    };
    try {
      await fs.mkdir(sourceDir);
      await writeSources(original);
      const warm = createAgentSession({ root: project, buildOptions, freshness: { policy: "auto" } });
      const before = await answer(warm);
      expect(symbolNames(before[0]!)).toEqual(["alphaHelper", "AlphaService"]);
      expect(symbolNames(before[2]!)).toEqual(["betaWorker"]);
      expect(symbolNames(before[3]!)).toEqual([]);
      expect(symbolNames(before[4]!)).toEqual(["alphaHelper", "betaWorker", "betaInternal"]);

      await writeSources({
        "alpha.ts":
          "export function alphaRenamed() { return 1; }\nexport class AlphaService {}\n" +
          "export function deltaFromAlpha() { return 5; }\n",
        "delta.ts": "export class DeltaService {}\nexport function betaWorker() { return 6; }\n",
      });
      await fs.rm(path.join(sourceDir, "beta.ts"));
      warm.markChanged?.();
      const edited = await answer(warm);
      const fresh = createAgentSession({ root: project, buildOptions, freshness: { policy: "auto" } });
      expect(edited).toEqual(await answer(fresh));
      expect(symbolNames(edited[0]!)).toEqual(["alphaRenamed", "AlphaService", "deltaFromAlpha"]);
      expect(edited[1]!.symbols.map((symbol) => `${symbol.location.file}:${symbol.name}`)).toEqual([
        "src/delta.ts:betaWorker",
      ]);
      expect(symbolNames(edited[2]!)).toEqual([]);
      expect(symbolNames(edited[3]!)).toEqual(["deltaFromAlpha", "DeltaService"]);
      expect(symbolNames(edited[4]!)).toEqual(["alphaRenamed", "deltaFromAlpha", "betaWorker"]);

      await fs.rm(path.join(sourceDir, "delta.ts"));
      await writeSources(original);
      warm.markChanged?.();
      expect(await answer(warm)).toEqual(before);
      warm.invalidate();
      fresh.invalidate();
    } finally {
      await fs.rm(project, { recursive: true, force: true });
    }
  });

  it("keeps the candidates of each index snapshot apart", async () => {
    const project = await fs.mkdtemp(path.join(os.tmpdir(), "codegraph-workspace-index-snapshots-"));
    try {
      const file = path.join(project, "service.ts");
      await fs.writeFile(file, "export function firstName() { return 1; }\n");
      const first = await buildProjectIndexFromFiles(project, [file], { cache: "off" });
      expect(symbolNames(await workspaceSymbols(first, { query: "Name" }))).toEqual(["firstName"]);

      await fs.writeFile(file, "export function secondName() { return 2; }\n");
      const second = await buildProjectIndexFromFiles(project, [file], { cache: "off" });
      expect(symbolNames(await workspaceSymbols(second, { query: "Name" }))).toEqual(["secondName"]);
      expect(symbolNames(await workspaceSymbols(first, { query: "Name" }))).toEqual(["firstName"]);
    } finally {
      await fs.rm(project, { recursive: true, force: true });
    }
  });

  it("compares qualified names ignoring case over the whole name and tokens over both alias names", async () => {
    const project = await fs.mkdtemp(path.join(os.tmpdir(), "codegraph-workspace-symbol-casing-"));
    try {
      const greek = path.join(project, "src", "greek.ts");
      const alias = path.join(project, "src", "alias.ts");
      await fs.mkdir(path.dirname(greek), { recursive: true });
      await fs.writeFile(greek, "export const \u03a3 = 1;\n");
      await fs.writeFile(alias, "function internalName() { return 1; }\nexport { internalName as PublicName };\n");
      const casingIndex = await buildProjectIndexFromFiles(project, [greek, alias], { cache: "off" });
      const names = async (query: string): Promise<string[]> =>
        symbolNames(await workspaceSymbols(casingIndex, { query }));

      // A capital sigma (U+03A3) that ends a word lowercases to a final sigma (U+03C2), so the lowercase qualified name
      // ends in one while the name alone lowercases to a plain sigma (U+03C3).
      expect(await names("src/greek.ts::\u03c2")).toEqual(["\u03a3"]);
      expect(await names("src/greek.ts::\u03c3")).toEqual([]);
      expect(await names("internal public")).toEqual(["PublicName"]);
      expect(await names("internal private")).toEqual([]);
    } finally {
      await fs.rm(project, { recursive: true, force: true });
    }
  });
});

describe("lowercase mappings that workspace symbol ranking relies on", () => {
  // Ranking skips work on three facts about `String.prototype.toLowerCase` in the running Node: no code point lowercases
  // to a shorter string, none but `:` lowercases to text holding `:` (so only a query holding `::` can equal a qualified
  // name in any case), and only the capital sigma lowercases differently next to other characters (so a file's
  // lowercase `path::` prefix starts the lowercase qualified name of every symbol in it). A Unicode or ICU update that
  // breaks one of them must fail here rather than change answers.
  it("never shortens a code point, never produces a colon, and depends on context only for the capital sigma", () => {
    // A NUL ends every casing context, so each code point between two NULs lowercases as it does alone.
    const separator = "\0";
    const capitalSigma = "\u03a3";
    const codePoints: string[] = [];
    for (let codePoint = 0; codePoint <= 0x10ffff; codePoint += 1) {
      if (codePoint >= 0xd800 && codePoint <= 0xdfff) continue;
      codePoints.push(String.fromCodePoint(codePoint));
    }
    const lowered = codePoints.map((codePoint) => codePoint.toLowerCase());
    const shortened: string[] = [];
    const colonProducing: string[] = [];
    const scanned: string[] = [];
    const scannedLowered: string[] = [];
    for (let at = 0; at < codePoints.length; at += 1) {
      const codePoint = codePoints[at]!;
      const lowercase = lowered[at]!;
      if (lowercase.length < codePoint.length) shortened.push(codePoint);
      if (codePoint !== ":" && lowercase.includes(":")) colonProducing.push(codePoint);
      if (codePoint === separator || codePoint === capitalSigma) continue;
      scanned.push(codePoint);
      scannedLowered.push(lowercase);
    }
    expect(codePoints).toHaveLength(0x110000 - 0x800);
    expect(shortened).toEqual([]);
    expect(colonProducing).toEqual([]);
    expect(":".toLowerCase()).toBe(":");

    // The code points whose lowercase between `before` and `after` differs from their lowercase alone.
    const contextDependent = (
      pieces: readonly string[],
      lowercases: readonly string[],
      before: string,
      after: string,
    ): string[] => {
      const actual = `${before}${pieces.join(`${after}${separator}${before}`)}${after}${separator}`.toLowerCase();
      const lowerBefore = before.toLowerCase();
      const lowerAfter = after.toLowerCase();
      const expected = `${lowerBefore}${lowercases.join(`${lowerAfter}${separator}${lowerBefore}`)}${lowerAfter}${separator}`;
      if (actual === expected) return [];
      const actualParts = actual.split(separator);
      const expectedParts = expected.split(separator);
      return pieces.filter((_, at) => actualParts[at] !== expectedParts[at]);
    };
    // A cased letter before, a cased letter after, and both across the `::` of a qualified name.
    const contexts: [string, string][] = [
      ["A", ""],
      ["", "b"],
      ["A::", ""],
      ["", "::b"],
    ];
    for (const [before, after] of contexts) {
      expect(contextDependent(scanned, scannedLowered, before, after)).toEqual([]);
    }
    // The same comparison finds the capital sigma: after a cased letter, also across a `::`, and with no cased letter
    // after it, it lowercases to a final sigma.
    const sigmaInContext = (before: string, after: string): string[] =>
      contextDependent([capitalSigma], [capitalSigma.toLowerCase()], before, after);
    expect(sigmaInContext("A", "")).toEqual([capitalSigma]);
    expect(sigmaInContext("A::", "")).toEqual([capitalSigma]);
    expect(sigmaInContext("", "b")).toEqual([]);
    expect(sigmaInContext("", "::b")).toEqual([]);
  });
});

describe("Swift extension headers in public symbol surfaces", () => {
  it("lists the nominal type once and keeps handles, search, and API counts consistent", async () => {
    const swiftRoot = await fs.mkdtemp(path.join(os.tmpdir(), "codegraph-swift-extension-symbols-"));
    try {
      await fs.writeFile(
        path.join(swiftRoot, "Types.swift"),
        "struct Widget {}\nextension Widget { func inFile() {} }\n",
      );
      await fs.writeFile(
        path.join(swiftRoot, "Extension.swift"),
        "extension Widget { func added() {} }\nextension URL { func custom() {} }\n",
      );
      const swiftIndex = await buildProjectIndex(swiftRoot, { cache: "off" });
      const types = path.join(swiftRoot, "Types.swift");
      const extension = path.join(swiftRoot, "Extension.swift");
      const shown = (symbols: readonly { file: string; name: string; kind: string }[]): string[] =>
        symbols.map((symbol) => `${path.basename(symbol.file)}:${symbol.name}:${symbol.kind}`).sort();

      const widgets = await workspaceSymbols(swiftIndex, { query: "Widget" });
      expect(shown(widgets.symbols)).toEqual(["Types.swift:Widget:class"]);
      expect(shown((await workspaceSymbols(swiftIndex, { query: "URL" })).symbols)).toEqual([]);
      expect(
        shown((await workspaceSymbols(swiftIndex, { query: "", fileGlob: "**/Extension.swift" })).symbols),
      ).toEqual(["Extension.swift:added:function", "Extension.swift:custom:function"]);

      // The published handle names the nominal type and its references, like the header position does.
      const id = widgets.symbols[0]!.id;
      const byId = goToDefinitionById(swiftIndex, id);
      if (byId.status !== "ok") throw new Error("Expected the nominal type handle to resolve");
      expect(path.basename(byId.definition.file)).toBe("Types.swift");
      const refsById = await findReferencesById(swiftIndex, id);
      const refsAtHeader = await findReferences(swiftIndex, { file: extension, line: 1, column: 11 });
      if (refsById.status !== "ok" || refsAtHeader.status !== "ok") throw new Error("Expected type references");
      expect(refsById.references).toEqual(refsAtHeader.references);
      expect(refsById.referenceCoverage).toEqual({ scope: "indexed_candidates", state: "complete" });
      expect(
        refsById.references.map((reference) => `${path.basename(reference.file)}:${reference.range.start.line}`).sort(),
      ).toEqual(["Extension.swift:1", "Types.swift:1", "Types.swift:2"]);

      expect(
        listSymbols(swiftIndex, { file: extension })
          .map((symbol) => symbol.name)
          .sort(),
      ).toEqual(["added", "custom"]);
      expect(
        listSymbols(swiftIndex, { file: types })
          .map((symbol) => `${symbol.name}:${symbol.kind}`)
          .sort(),
      ).toEqual(["Widget:class", "inFile:function"]);
      expect(resolveSymbolTarget(swiftIndex, "Types.swift::Widget").status).toBe("exact");
      expect(resolveSymbolTarget(swiftIndex, "Widget").status).toBe("exact");
      expect(resolveSymbolTarget(swiftIndex, "Extension.swift::URL").status).toBe("not_found");

      const surface = getApiSurface(swiftIndex)
        .flatMap((entry) => entry.exports.map((exported) => `${path.basename(entry.file)}:${exported.name}`))
        .sort();
      expect(surface).toEqual([
        "Extension.swift:added",
        "Extension.swift:custom",
        "Types.swift:Widget",
        "Types.swift:inFile",
      ]);
      // The other declarations have no use: each list holds only its declaration and is complete.
      const unused: string[] = [];
      for (const target of ["Extension.swift::added", "Extension.swift::custom", "Types.swift::inFile"]) {
        const resolved = resolveSymbolTarget(swiftIndex, target);
        if (resolved.status !== "exact") throw new Error(`Expected ${target}`);
        const refs = await findReferencesById(swiftIndex, resolved.target.handle);
        if (refs.status !== "ok") throw new Error(`Expected references of ${target}`);
        const sites = refs.references.map((ref) => `${path.basename(ref.file)}:${ref.range.start.line}`);
        unused.push(`${refs.referenceCoverage.state} ${sites.join(",")}`);
      }
      expect(unused).toEqual(["complete Extension.swift:1", "complete Extension.swift:2", "complete Types.swift:2"]);

      const search = await searchCodegraph({
        root: swiftRoot,
        query: "Widget",
        mode: "symbol",
        buildOptions: { cache: "off" },
      });
      expect(
        search.results
          .filter((result) => result.kind === "symbol" && result.label === "Widget")
          .map((result) => result.file),
      ).toEqual(["Types.swift"]);
    } finally {
      await fs.rm(swiftRoot, { recursive: true, force: true });
    }
  });
});
