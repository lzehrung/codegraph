import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import path from "node:path";
import fsp from "node:fs/promises";
import * as codegraph from "../src/index.js";
import {
  tool_listProjectFiles,
  tool_getGraph,
  tool_getDependencies,
  tool_getReverseDependencies,
  tool_getHotspots,
  tool_getFileOverview,
  tool_goToDefinition,
  tool_findReferences,
  tool_findSymbol,
  tool_impactJSON,
  tool_impactFromDiffText,
} from "../src/agent-tools.js";
import { EngineDeclarations } from "../src/engine/modules.js";
import { copyFixtureSubset, mkTmpDir, readOnlySamplePath } from "./helpers/filesystem.js";
import { byEngine, RUST_ENGINE } from "./helpers/engine.js";
import * as projectFilesModule from "../src/util/project-files.js";
import * as loadCurrentIndexModule from "../src/indexer/load-current-index.js";
import * as navigationModule from "../src/indexer/navigation.js";

describe("Agent Tools", () => {
  let samplePath = "";
  beforeAll(async () => {
    samplePath = await mkTmpDir("dg-agent-tools-fixture-");
    await copyFixtureSubset(readOnlySamplePath("typescript"), samplePath);
  });
  afterAll(async () => {
    if (process.env.CODEGRAPH_KEEP_FIXTURE_TEMP === "1") {
      console.error(`Retained fixture copy: ${samplePath}`);
    } else {
      await fsp.rm(samplePath, { recursive: true, force: true });
    }
  });

  it("tool_listProjectFiles should list files", async () => {
    const result = await tool_listProjectFiles(samplePath);
    expect(result.status).toBe("ok");
    expect(result.files).toBeDefined();
    expect(result.files?.every((file) => !path.isAbsolute(file))).toBe(true);
    expect(result.files!.some((f) => f.replace(/\\/g, "/").endsWith("main.ts"))).toBe(true);
  });

  it("formats non-Error wrapper failures with useful messages", async () => {
    const thrown = { code: "synthetic", detail: "failure" };
    const listSpy = vi.spyOn(projectFilesModule, "listProjectFiles").mockRejectedValue(thrown);
    try {
      for (const result of [await tool_listProjectFiles(samplePath), await tool_getGraph(samplePath)]) {
        expect(result).toEqual({ status: "error", error: JSON.stringify(thrown) });
      }
    } finally {
      listSpy.mockRestore();
    }

    const loadSpy = vi.spyOn(loadCurrentIndexModule, "loadCurrentProjectIndex").mockRejectedValue(thrown);
    try {
      for (const result of [
        await tool_getDependencies(samplePath, "main.ts"),
        await tool_getReverseDependencies(samplePath, "main.ts"),
        await tool_getHotspots(samplePath),
        await tool_findSymbol(samplePath, "helperFunction"),
        await tool_getFileOverview(samplePath, "main.ts"),
        await tool_impactJSON(samplePath, { provider: "raw", diffText: "" }),
      ]) {
        expect(result).toEqual({ status: "error", error: JSON.stringify(thrown) });
      }
    } finally {
      loadSpy.mockRestore();
    }

    const index = await codegraph.buildProjectIndex(samplePath, { threads: 1 });
    const goToSpy = vi.spyOn(navigationModule, "goToDefinition").mockRejectedValue(thrown);
    const referencesSpy = vi.spyOn(navigationModule, "findReferences").mockRejectedValue(thrown);
    try {
      await expect(tool_goToDefinition(samplePath, "main.ts", 7, 25, index)).resolves.toEqual({
        status: "error",
        error: JSON.stringify(thrown),
      });
      await expect(tool_findReferences(samplePath, "utils.ts", 1, 17, index)).resolves.toEqual({
        status: "error",
        error: JSON.stringify(thrown),
      });
    } finally {
      goToSpy.mockRestore();
      referencesSpy.mockRestore();
    }
  });

  const expectedTypescriptEdges = [
    {
      from: ".regressions/unicode_nfd_consumer.ts",
      to: { type: "file" as const, path: ".regressions/unicode_nfc_def.ts" },
    },
    { from: "dynamic-import.ts", to: { type: "file" as const, path: "helpers.ts" } },
    { from: "main.ts", to: { type: "file" as const, path: "utils.ts" } },
    {
      from: "triple-slash-reference.ts",
      to: { type: "file" as const, path: "triple-slash-globals.d.ts" },
    },
    { from: "utils.ts", to: { type: "file" as const, path: "helpers.ts" } },
  ];

  const edgeKey = (edge: { from: string; to: { type: string; path?: string; name?: string } }) => {
    if (edge.to.type === "external") return `${edge.from}|external|${edge.to.name}`;
    return `${edge.from}|file|${edge.to.path}`;
  };

  const expectExactTypescriptEdges = (
    edges: Array<{ from: string; to: { type: string; path?: string; name?: string } }>,
  ) => {
    expect([...edges.map(edgeKey)].sort()).toEqual([...expectedTypescriptEdges.map(edgeKey)].sort());
  };

  it("tool_getGraph should return graph", async () => {
    const result = await tool_getGraph(samplePath);
    expect(result.status).toBe("ok");
    expect(result.graph).toBeDefined();
    expect(result.graph!.nodes.length).toBeGreaterThan(0);
    expect(result.graph!.edges).toBeDefined();
    expect(result.graph?.nodes.every((node) => !path.isAbsolute(node))).toBe(true);
    expect(
      result.graph?.edges.every(
        (edge) => !path.isAbsolute(edge.from) && (edge.to.type !== "file" || !path.isAbsolute(edge.to.path)),
      ),
    ).toBe(true);
    expectExactTypescriptEdges(result.graph!.edges);
  });

  it("tool_getDependencies returns bounded normalized dependencies", async () => {
    const result = await tool_getDependencies(samplePath, "main.ts", { depth: 1, limit: 5 });
    expect(result.status).toBe("ok");
    if (result.status === "ok") {
      expect(result.file).toBe("main.ts");
      expect(result.dependencies.some((entry) => entry.file === "utils.ts" && entry.depth === 1)).toBe(true);
      expect(result.dependencies.every((entry) => !path.isAbsolute(entry.file))).toBe(true);
      expect(result.truncated).toBe(false);
    }
  });

  it("tool_getDependencies distinguishes existing but unindexed files", async () => {
    const root = await mkTmpDir("dg-agent-deps-unindexed-");
    await fsp.writeFile(path.join(root, "main.ts"), "export const value = 1;\n", "utf8");
    await fsp.writeFile(path.join(root, "notes.txt"), "plain text\n", "utf8");

    const result = await tool_getDependencies(root, "notes.txt");
    expect(result.status).toBe("not_found");
    if (result.status === "not_found") {
      expect(result.file).toBe("notes.txt");
      expect(result.reason).toBe("file_not_indexed");
      expect(result.error).toContain("not indexed");
    }
  });

  it("tool_getDependencies clamps non-positive limits to empty bounded results", async () => {
    const dependenciesResult = await tool_getDependencies(samplePath, "main.ts", { depth: 1, limit: -1 });
    expect(dependenciesResult.status).toBe("ok");
    if (dependenciesResult.status === "ok") {
      expect(dependenciesResult.dependencies).toEqual([]);
      expect(dependenciesResult.truncated).toBe(true);
    }

    const reverseDependenciesResult = await tool_getReverseDependencies(samplePath, "utils.ts", {
      depth: 1,
      limit: -1,
    });
    expect(reverseDependenciesResult.status).toBe("ok");
    if (reverseDependenciesResult.status === "ok") {
      expect(reverseDependenciesResult.dependents).toEqual([]);
      expect(reverseDependenciesResult.truncated).toBe(true);
    }
  });

  it("tool_getDependencies and tool_getReverseDependencies ignore non-finite limits", async () => {
    const baselineDependencies = await tool_getDependencies(samplePath, "main.ts", { depth: 1 });
    const nanDependencies = await tool_getDependencies(samplePath, "main.ts", { depth: 1, limit: Number.NaN });
    const infiniteDependencies = await tool_getDependencies(samplePath, "main.ts", {
      depth: 1,
      limit: Number.POSITIVE_INFINITY,
    });
    expect(nanDependencies).toEqual(baselineDependencies);
    expect(infiniteDependencies).toEqual(baselineDependencies);

    const baselineDependents = await tool_getReverseDependencies(samplePath, "utils.ts", { depth: 1 });
    const nanDependents = await tool_getReverseDependencies(samplePath, "utils.ts", {
      depth: 1,
      limit: Number.NaN,
    });
    const infiniteDependents = await tool_getReverseDependencies(samplePath, "utils.ts", {
      depth: 1,
      limit: Number.POSITIVE_INFINITY,
    });
    expect(nanDependents).toEqual(baselineDependents);
    expect(infiniteDependents).toEqual(baselineDependents);
  });

  it("tool_getReverseDependencies returns bounded normalized dependents", async () => {
    const result = await tool_getReverseDependencies(samplePath, "utils.ts", { depth: 1, limit: 5 });
    expect(result.status).toBe("ok");
    if (result.status === "ok") {
      expect(result.file).toBe("utils.ts");
      expect(result.dependents.some((entry) => entry.file === "main.ts" && entry.depth === 1)).toBe(true);
      expect(result.dependents.every((entry) => !path.isAbsolute(entry.file))).toBe(true);
      expect(result.truncated).toBe(false);
    }
  });

  it("tool_getHotspots returns ranked bounded hotspots", async () => {
    const result = await tool_getHotspots(samplePath, { limit: 3 });
    expect(result.status).toBe("ok");
    if (result.status === "ok") {
      expect(result.hotspots!.length).toBeLessThanOrEqual(3);
      expect(result.hotspots!.every((entry) => !path.isAbsolute(entry.file))).toBe(true);
      expect(result.hotspots!.every((entry) => typeof entry.score === "number")).toBe(true);
      expect(result.hotspots!.some((entry) => entry.file === "utils.ts")).toBe(true);
    }
  });

  it("tool_getHotspots ignores non-finite limits", async () => {
    const baseline = await tool_getHotspots(samplePath);
    const withNaN = await tool_getHotspots(samplePath, { limit: Number.NaN });
    const withInfinity = await tool_getHotspots(samplePath, { limit: Number.POSITIVE_INFINITY });
    expect(baseline).toEqual(withNaN);
    expect(baseline).toEqual(withInfinity);
  });

  it("tool_getFileOverview returns structured overviews", async () => {
    const result = await tool_getFileOverview(samplePath, "main.ts");
    expect(result.status).toBe("ok");
    if (result.status === "ok") {
      expect(result.file).toBe("main.ts");
      expect(result.hasSymbols).toBe(true);
      expect(Array.isArray(result.overview.imports)).toBe(true);
      expect(Array.isArray(result.overview.definitions)).toBe(true);
      expect(result.overview.imports.length).toBeGreaterThan(0);
      expect(result.overview.imports.some((entry) => entry.from === "./utils")).toBe(true);
      expect(result.overview.imports.every((entry) => !entry.resolved || !path.isAbsolute(entry.resolved))).toBe(true);
      expect(result.overview.imports.some((entry) => entry.resolved === "utils.ts")).toBe(true);
      expect(result.overview.definitions.some((entry) => entry.name === "main")).toBe(true);
      expect(typeof result.renderedOverview).toBe("string");
      expect(result.renderedOverview).toContain("# Overview of main.ts");
    }
  });

  it("tool_getFileOverview distinguishes files with no symbols", async () => {
    const root = await mkTmpDir("dg-agent-overview-");
    await fsp.writeFile(path.join(root, "empty.ts"), "\n", "utf8");

    const result = await tool_getFileOverview(root, "empty.ts");
    expect(result.status).toBe("ok");
    if (result.status === "ok") {
      expect(result.file).toBe("empty.ts");
      expect(result.hasSymbols).toBe(false);
      expect(result.overview.imports).toEqual([]);
      expect(result.overview.definitions).toEqual([]);
      expect(result.renderedOverview).toContain("No symbols found.");
    }
  });

  it("tool_getFileOverview and tool_findSymbol keep shadowed locals distinct from exported definitions", async () => {
    const root = await mkTmpDir("dg-agent-shadowed-exports-");
    await fsp.writeFile(
      path.join(root, "main.ts"),
      "export const value = 1;\nfunction demo() { const value = 2; return value; }\n",
      "utf8",
    );

    const overview = await tool_getFileOverview(root, "main.ts");
    expect(overview.status).toBe("ok");
    if (overview.status === "ok") {
      const exportedValue = overview.overview.definitions.find((entry) => entry.name === "value" && entry.line === 1);
      const shadowedValue = overview.overview.definitions.find((entry) => entry.name === "value" && entry.line === 2);
      expect(exportedValue?.exported).toBe(true);
      expect(shadowedValue?.exported).toBe(false);
    }

    const symbols = await tool_findSymbol(root, "value");
    expect(symbols.status).toBe("ok");
    if (symbols.status === "ok") {
      const exportedValue = symbols.matches!.find((entry) => entry.name === "value" && entry.line === 1);
      const shadowedValue = symbols.matches!.find((entry) => entry.name === "value" && entry.line === 2);
      expect(exportedValue?.exported).toBe(true);
      expect(shadowedValue?.exported).toBe(false);
    }
  });

  it("tool_getFileOverview returns not_found for missing files", async () => {
    const result = await tool_getFileOverview(samplePath, "missing.ts");
    expect(result.status).toBe("not_found");
    if (result.status === "not_found") {
      expect(result.file).toBe("missing.ts");
      expect(result.reason).toBe("file_not_found");
    }
  });

  it("tool_getFileOverview returns structured errors for invalid roots", async () => {
    const result = await tool_getFileOverview("Z:/definitely-missing-codegraph-root", "main.ts");
    expect(result.status).toBe("error");
    if (result.status === "error") {
      expect(result.error).toContain("Project root does not exist or is not readable");
    }
  });

  it("tool_getFileOverview rejects files outside the project root", async () => {
    const buildSpy = vi.spyOn(codegraph, "buildProjectIndex");
    try {
      const result = await tool_getFileOverview(samplePath, path.resolve("README.md"));
      expect(result.status).toBe("error");
      if (result.status === "error") {
        expect(result.reason).toBe("outside_project_root");
        expect(result.error).toContain("outside project root");
      }
      expect(buildSpy).not.toHaveBeenCalled();
    } finally {
      buildSpy.mockRestore();
    }
  });

  it("tool_goToDefinition should find definition", async () => {
    const mainFile = path.join(samplePath, "main.ts");
    // Line 7, column 27 is the name behind the dot in utils.helperFunction().
    const result = await tool_goToDefinition(samplePath, mainFile, 7, 27);
    expect(result.status).toBe("ok");
    if (result.status === "ok") {
      expect(result.definition!.file).toBe("utils.ts");
      expect(result.definition!.range.start.line).toBe(1);
      expect(path.isAbsolute(result.definition!.file)).toBe(false);
      expect(path.isAbsolute(result.via?.importedFrom ?? "")).toBe(false);
      expect(typeof result.via?.exportedName).toBe("string");
      expect(result.provenance?.resolution).toBe("member-access");
      expect(result.provenance?.confidence).toBe(byEngine("the confidence of a proof", "medium", "high"));
    }
  });

  it("tool_findReferences should find references", async () => {
    const utilsFile = path.join(samplePath, "utils.ts");
    // Line 1, column 17 is helperFunction definition
    const result = await tool_findReferences(samplePath, utilsFile, 1, 17);
    expect(result.status).toBe("ok");
    if (result.status === "ok") {
      expect(result.definition?.file).toBe("utils.ts");
      expect(result.references!.length).toBeGreaterThan(0);
      expect(result.references!.every((reference) => !path.isAbsolute(reference.file))).toBe(true);
      const firstImportReference = result.references!.find((reference) => reference.via?.import);
      expect(firstImportReference?.via?.import?.resolved).toBe("utils.ts");
      expect(result.references!.every((reference) => typeof reference.range.start.line === "number")).toBe(true);
      expect(result.provenance?.resolution).toBe("exact");
      expect(result.provenance?.confidence).toBe("high");
      // Import declaration sites now carry an explicit role instead of being silently omitted.
      const importedRoleRefs = result.references!.filter((reference) => reference.via?.importBinding === "imported");
      expect(importedRoleRefs.length).toBeGreaterThan(0);
      expect(result.referenceCoverage?.scope).toBe("indexed_candidates");
    }
  });

  it("tool_findReferences preserves imported/local import-binding roles for an unused aliased import", async () => {
    const root = await mkTmpDir("dg-agent-import-roles-");
    await fsp.writeFile(path.join(root, "service.ts"), "export function service(): number { return 1; }\n", "utf8");
    await fsp.writeFile(
      path.join(root, "used.ts"),
      'import { service } from "./service.js";\nexport const value = service();\n',
      "utf8",
    );
    await fsp.writeFile(
      path.join(root, "unused.ts"),
      'import { service as unusedAlias } from "./service.js";\nexport const marker = true;\n',
      "utf8",
    );
    const serviceFile = path.join(root, "service.ts");
    // Line 1, column 17 is the `service` definition.
    const result = await tool_findReferences(root, serviceFile, 1, 17);
    expect(result.status).toBe("ok");
    if (result.status !== "ok") return;
    const usedFileRefs = result.references!.filter((reference) => reference.file === "used.ts");
    const unusedFileRefs = result.references!.filter((reference) => reference.file === "unused.ts");
    // used.ts: an unaliased import dedupes the "imported" and "local" roles to a single
    // "imported" site, plus the actual `service()` call occurrence.
    expect(usedFileRefs.filter((reference) => reference.via?.importBinding === "imported")).toHaveLength(1);
    expect(usedFileRefs.filter((reference) => reference.via?.importBinding === "local")).toHaveLength(0);
    expect(
      usedFileRefs.filter((reference) => reference.via?.import && reference.via.importBinding === undefined),
    ).toHaveLength(1);
    // unused.ts: an aliased import with no other use still reports both the "imported" source
    // token and the "local" alias declaration, but has no occurrence.
    expect(unusedFileRefs.filter((reference) => reference.via?.importBinding === "imported")).toHaveLength(1);
    expect(unusedFileRefs.filter((reference) => reference.via?.importBinding === "local")).toHaveLength(1);
    expect(
      unusedFileRefs.filter((reference) => reference.via?.import && reference.via.importBinding === undefined),
    ).toHaveLength(0);
    expect(result.referenceCoverage).toMatchObject({ scope: "indexed_candidates", state: "complete" });
  });

  it("tool_goToDefinition handles relative paths", async () => {
    const result = await tool_goToDefinition(samplePath, "main.ts", 7, 27);
    expect(result.status).toBe("ok");
    if (result.status === "ok") {
      expect(result.definition!.file).toBe("utils.ts");
    }
  });

  it("tool_goToDefinition rejects files outside the project root", async () => {
    const buildSpy = vi.spyOn(codegraph, "buildProjectIndex");
    try {
      const result = await tool_goToDefinition(samplePath, path.resolve("README.md"), 1, 1);
      expect(result.status).toBe("error");
      if (result.status === "error") {
        expect(result.reason).toBe("outside_project_root");
        expect(result.error).toContain("outside project root");
      }
      expect(buildSpy).not.toHaveBeenCalled();
    } finally {
      buildSpy.mockRestore();
    }
  });

  it("tool_findReferences rejects files outside the project root", async () => {
    const buildSpy = vi.spyOn(codegraph, "buildProjectIndex");
    try {
      const result = await tool_findReferences(samplePath, path.resolve("README.md"), 1, 1);
      expect(result.status).toBe("error");
      if (result.status === "error") {
        expect(result.reason).toBe("outside_project_root");
        expect(result.error).toContain("outside project root");
      }
      expect(buildSpy).not.toHaveBeenCalled();
    } finally {
      buildSpy.mockRestore();
    }
  });

  it("tool_findSymbol returns structured matches", async () => {
    const result = await tool_findSymbol(samplePath, "helperFunction");
    expect(result.status).toBe("ok");
    if (result.status === "ok") {
      expect(result.matches!.length).toBeGreaterThan(0);
      expect(result.matches!.some((match) => match.name === "helperFunction")).toBe(true);
      const firstMatch = result.matches![0];
      expect(firstMatch?.name).toBe("helperFunction");
      expect(firstMatch?.kind).toBe("function");
      expect(["helpers.ts", "utils.ts"]).toContain(firstMatch?.file);
      expect(typeof firstMatch?.line).toBe("number");
      expect(path.isAbsolute(firstMatch?.file ?? "")).toBe(false);
      expect(typeof firstMatch?.id).toBe("string");
      expect(firstMatch?.range?.start.line).toBe(firstMatch?.line);
      expect(typeof firstMatch?.exported).toBe("boolean");
      expect(firstMatch?.exactMatch).toBe(true);
      expect(firstMatch?.matchKind).toBe("exact");
    }
  });

  it.runIf(RUST_ENGINE)("finds hidden declarations without decoding unrelated names on repeat lookup", async () => {
    const root = await mkTmpDir("dg-agent-find-symbol-work-");
    await fsp.writeFile(
      path.join(root, "main.ts"),
      [
        "export function read(input: { success: boolean }) { return input.success; }",
        "export function success() { return true; }",
        "export const onSuccess = success;",
        "export const unrelated = 1;",
      ].join("\n"),
    );
    await fsp.writeFile(path.join(root, "other.ts"), "export const marker = 2;\nexport const unrelated = 3;");
    const index = await codegraph.buildProjectIndex(root, { cache: "off", logLevel: "silent" });
    const first = await tool_findSymbol(root, "success", { index });
    expect(first.matches?.map(({ name, line, exported, matchKind }) => [name, line, exported, matchKind])).toEqual([
      ["success", 1, false, "exact"],
      ["success", 2, true, "exact"],
      ["onSuccess", 3, true, "substring"],
    ]);

    const decoded: string[] = [];
    const look = EngineDeclarations.prototype.look;
    const spy = vi.spyOn(EngineDeclarations.prototype, "look").mockImplementation(function (
      this: EngineDeclarations,
      place,
    ) {
      decoded.push(this.nameAt(place));
      return look.call(this, place);
    });
    try {
      expect((await tool_findSymbol(root, "marker", { index })).matches).toMatchObject([
        { file: "other.ts", name: "marker", exported: true },
      ]);
      expect(decoded).toEqual(["marker"]);
      decoded.length = 0;
      expect(await tool_findSymbol(root, "SUCCESS", { index })).toEqual(first);
      expect(decoded.sort()).toEqual(["onSuccess", "success", "success"]);
    } finally {
      spy.mockRestore();
    }
  });

  it("tool_findSymbol clamps non-positive maxResults and ignores non-finite values", async () => {
    const baseline = await tool_findSymbol(samplePath, "helperFunction");
    const withNegative = await tool_findSymbol(samplePath, "helperFunction", { maxResults: -1 });
    const withNaN = await tool_findSymbol(samplePath, "helperFunction", { maxResults: Number.NaN });
    const withInfinity = await tool_findSymbol(samplePath, "helperFunction", { maxResults: Number.POSITIVE_INFINITY });

    expect(withNegative.status).toBe("ok");
    if (withNegative.status === "ok") {
      expect(withNegative.matches).toEqual([]);
    }

    expect(withNaN).toEqual(baseline);
    expect(withInfinity).toEqual(baseline);
  });

  it("tool_impactFromDiffText returns full impact reports for agents", async () => {
    const diffText = `diff --git a/utils.ts b/utils.ts
index 1111111..2222222 100644
--- a/utils.ts
+++ b/utils.ts
@@ -1,3 +1,3 @@
-export function helperFunction() {
+export function helperFunction() {
   return "Hello from helper";
 }
`;

    const result = await tool_impactFromDiffText(samplePath, diffText);
    expect(result.status).toBe("ok");
    if (result.status === "ok") {
      expect(result.report).toBeDefined();
      expect("changedFiles" in result.report!).toBe(true);
      expect("changedSymbols" in result.report!).toBe(true);
      expect("impacted" in result.report!).toBe(true);
      expect("surfaceArea" in result.report!).toBe(true);
      expect("graph" in result.report!).toBe(true);
      expect(result.report?.schemaVersion).toBe(1);
      expect(result.report?.format).toBe("full");
    }
  });

  it("reuses a shared index across agent tool wrappers without rebuilding", async () => {
    const diffText = `diff --git a/utils.ts b/utils.ts
index 1111111..2222222 100644
--- a/utils.ts
+++ b/utils.ts
@@ -1,3 +1,3 @@
-export function helperFunction() {
+export function helperFunction() {
   return "Hello from helper";
 }`;
    const buildSpy = vi.spyOn(codegraph, "buildProjectIndex");
    try {
      const index = await codegraph.buildProjectIndex(samplePath);
      expect(buildSpy).toHaveBeenCalledTimes(1);

      const overview = await tool_getFileOverview(samplePath, "main.ts", { index });
      const matches = await tool_findSymbol(samplePath, "helperFunction", { index });
      const deps = await tool_getDependencies(samplePath, "main.ts", { depth: 1, index });
      const reverseDeps = await tool_getReverseDependencies(samplePath, "utils.ts", { depth: 1, index });
      const hotspots = await tool_getHotspots(samplePath, { limit: 5, index });
      const graph = await tool_getGraph(samplePath, { index });
      const impact = await tool_impactJSON(samplePath, { provider: "raw", diffText }, { index });
      const definition = await tool_goToDefinition(samplePath, "main.ts", 7, 27, index);
      const references = await tool_findReferences(samplePath, "utils.ts", 1, 17, index);

      expect(overview.status).toBe("ok");
      expect(matches.status).toBe("ok");
      expect(deps.status).toBe("ok");
      expect(reverseDeps.status).toBe("ok");
      expect(hotspots.status).toBe("ok");
      expect(graph.status).toBe("ok");
      expect(impact.status).toBe("ok");
      expect(definition.status).toBe("ok");
      expect(references.status).toBe("ok");
      expect(buildSpy).toHaveBeenCalledTimes(1);
    } finally {
      buildSpy.mockRestore();
    }
  });

  it("tool_impactFromDiffText returns compact impact reports with explicit format metadata", async () => {
    const diffText = `diff --git a/utils.ts b/utils.ts
index 1111111..2222222 100644
--- a/utils.ts
+++ b/utils.ts
@@ -1,3 +1,3 @@
-export function helperFunction() {
+export function helperFunction() {
   return "Hello from helper";
 }
`;

    const result = await tool_impactFromDiffText(samplePath, diffText, { compact: true });
    expect(result.status).toBe("ok");
    if (result.status === "ok") {
      expect(result.report).toBeDefined();
      expect(result.report?.schemaVersion).toBe(1);
      expect(result.report?.format).toBe("compact");
      expect("files" in result.report!).toBe(true);
    }
  });

  it("tool_findSymbol returns structured errors for invalid roots", async () => {
    const result = await tool_findSymbol("Z:/definitely-missing-codegraph-root", "helperFunction");
    expect(result.status).toBe("error");
    if (result.status === "error") {
      expect(result.error).toContain("Project root does not exist or is not readable");
    }
  });
});
