import fsp from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { searchCodegraphWithSession } from "../src/agent/search.js";
import { createAgentSession, type AgentSession, type AgentSessionOptions } from "../src/agent/session.js";
import { isAnalysisComplete, summarizeAnalysis, type AnalysisSummary } from "../src/analysis-summary.js";
import {
  buildProjectIndexFromFiles,
  buildProjectIndexIncremental,
  type BackendReport,
  type BuildOptions,
  type BuildReport,
  type NativeBackendReport,
} from "../src/index.js";
import type { ProjectIndex } from "../src/indexer.js";
import { __resetNativeTreeSitterBindingForTests } from "../src/native/tree-sitter-native.js";
import { fileIdentityKey, normalizePath } from "../src/util/paths.js";
import { cacheFolder, useTypeScriptEngine } from "./helpers/engine.js";
import { createTempRootRegistry } from "./helpers/filesystem.js";
import { failNativeTreeReconstructionFor } from "./helpers/native-tree.js";

const roots = createTempRootRegistry();
const sessions: AgentSession[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  __resetNativeTreeSitterBindingForTests();
  for (const session of sessions.splice(0)) session.invalidate();
  await roots.cleanup();
});

function cacheDir(root: string): string {
  return cacheFolder(root);
}

async function createProject(prefix: string, files: Record<string, string>): Promise<string> {
  const root = await roots.create(prefix);
  for (const [file, text] of Object.entries(files)) {
    await fsp.mkdir(path.dirname(path.join(root, file)), { recursive: true });
    await fsp.writeFile(path.join(root, file), text, "utf8");
  }
  return root;
}

function projectFiles(): Record<string, string> {
  return {
    "src/auth.ts": "export function validateUser(token: string) {\n  return token.length > 2;\n}\n",
    "src/other.ts": "export const betaMarker = 'beta only';\n",
    "docs/guide.md": "# Security guide\n\nValidate user sessions before issuing credentials.\n",
    "package.json": '{"name":"analysis-summary-fixture"}\n',
  };
}

/** A TypeScript file past the native source limit, so native skips it with `sourceTooLarge`. */
function oversizedSource(): string {
  return `export const big = 1;\n// ${"x".repeat(9 * 1024 * 1024)}\n`;
}

/** A file whose syntax tree is unavailable once `fail` has broken native handling of sources containing `marker`. */
type TreeFailureScenario = {
  degradedFile: string;
  source: string;
  marker: string;
  fail: (marker: string) => void;
  counts: Pick<AnalysisSummary, "nativeFilesUsed" | "nativeFilesFellBack">;
  retriesExtraction?: true;
};

/** What one build of a test project yields: its index, its report, and the analysis summary read from both. */
type BuildStage = { analysis: AnalysisSummary; report: BuildReport; index: ProjectIndex };

async function build(root: string, options: Pick<BuildOptions, "logLevel" | "discovery"> = {}): Promise<BuildStage> {
  const report: BuildReport = { timings: {} };
  const index = await buildProjectIndexIncremental(root, { cache: "disk", threads: 1, report, ...options });
  return { analysis: summarizeAnalysis({ index, report }), report, index };
}

/** The analysis summary a new agent process reads when it loads the project. */
async function analysisInFreshSession(
  root: string,
  discovery?: AgentSessionOptions["discovery"],
): Promise<AnalysisSummary> {
  const session = createAgentSession({ root, ...(discovery ? { discovery } : {}), buildOptions: { cache: "disk" } });
  sessions.push(session);
  return (await session.loadProject({ symbolGraph: "skip" })).analysis;
}

/** Searches in a fresh session, as a new agent process would, and reports the backend each layer names. */
async function searchInFreshSession(root: string): Promise<{ analysisBackend: string; resultBackends: string[] }> {
  const session = createAgentSession({ root, buildOptions: { cache: "disk" } });
  sessions.push(session);
  const response = await searchCodegraphWithSession(session, { root, query: "validate user", mode: "text", limit: 10 });
  const snapshot = await session.loadProject({ symbolGraph: "skip" });
  return {
    analysisBackend: snapshot.analysis.backend,
    resultBackends: response.results.map((result) => result.provenance.backend),
  };
}

describe("analysis summary", () => {
  it("keeps the native backend for a cold build, a warm session, and a rebuild after editing only docs", async () => {
    const root = await createProject("cg-analysis-session-", projectFiles());

    const cold = await searchInFreshSession(root);
    const warm = await searchInFreshSession(root);
    await fsp.writeFile(
      path.join(root, "docs", "guide.md"),
      "# Security guide\n\nValidate user sessions before issuing credentials, then revoke them.\n",
      "utf8",
    );
    const afterDocsEdit = await searchInFreshSession(root);

    for (const stage of [cold, warm, afterDocsEdit]) {
      expect(stage.analysisBackend).toBe("native");
      expect(stage.resultBackends.length).toBeGreaterThan(0);
      expect(new Set(stage.resultBackends)).toEqual(new Set(["native"]));
    }
  });

  it("counts files whose modules the build reused from the module cache", async () => {
    const root = await createProject("cg-analysis-module-cache-", projectFiles());
    const cold = await build(root);
    expect(cold.analysis).toMatchObject({ backend: "native", nativeFilesUsed: 2, nativeFilesFellBack: 0 });

    // Remove the snapshot to exercise module rows directly, keeping the manifest that proves their owners.
    await fsp.rm(path.join(cacheDir(root), "project-index-snapshot.json"));
    const cached = await build(root);

    expect(cached.report.cache?.hits).toBeGreaterThan(0);
    expect(cached.report.backend?.native.filesUsed).toBe(0);
    expect(cached.analysis).toMatchObject({
      backend: "native",
      nativeFilesUsed: 2,
      nativeFilesFellBack: 0,
      label: "native semantic",
    });
  });

  it("keeps the native backend when a rebuild parses only a docs file", async () => {
    const root = await createProject("cg-analysis-docs-edit-", projectFiles());
    await build(root);

    await fsp.writeFile(path.join(root, "docs", "guide.md"), "# Security guide\n\nEdited.\n", "utf8");
    const rebuilt = await build(root);

    expect(rebuilt.report.backend?.native.filesUsed).toBe(0);
    expect(rebuilt.analysis).toMatchObject({ backend: "native", nativeFilesUsed: 2, label: "native semantic" });
  });

  it("keeps a skipped oversized file counted when a rebuild reuses its module", async () => {
    const root = await createProject("cg-analysis-skipped-", {
      "src/big.ts": oversizedSource(),
      "src/small.ts": "export const small = 1;\n",
      "docs/guide.md": "# Guide\n",
    });

    const cold = await build(root);
    await fsp.writeFile(path.join(root, "src", "small.ts"), "export const small = 2;\n", "utf8");
    const afterCodeEdit = await build(root);
    await fsp.writeFile(path.join(root, "docs", "guide.md"), "# Guide\n\nEdited.\n", "utf8");
    const afterDocsEdit = await build(root);

    for (const stage of [cold, afterCodeEdit, afterDocsEdit]) {
      expect(stage.analysis).toMatchObject({
        backend: "native",
        nativeFilesUsed: 1,
        nativeFilesFellBack: 1,
        label: "native semantic (1 file(s) skipped)",
      });
      expect(isAnalysisComplete(stage.analysis)).toBe(false);
    }
  });

  it("keeps a file counted as skipped when it passed the native limit after the cache held its parsed module", async () => {
    const root = await createProject("cg-analysis-skipped-after-parse-", {
      "src/big.ts": "export const big = 1;\n",
      "src/small.ts": "export const small = 1;\n",
      "docs/guide.md": "# Guide\n",
    });
    const bigKey = fileIdentityKey(normalizePath(path.join(root, "src", "big.ts")));

    const parsed = await build(root);
    expect(parsed.index.byFile.get(bigKey)?.locals.map((local) => local.localName)).toEqual(["big"]);

    // The module cache keeps the row from big.ts's last parse, and native now skips the file. Only the project
    // snapshot can record the skip, so a rebuild that reuses the snapshot must still find it there.
    await fsp.writeFile(path.join(root, "src", "big.ts"), oversizedSource(), "utf8");
    const afterGrowth = await build(root);
    const afterNoChange = await build(root);
    await fsp.writeFile(path.join(root, "docs", "guide.md"), "# Guide\n\nEdited.\n", "utf8");
    const afterDocsEdit = await build(root);

    for (const stage of [afterGrowth, afterNoChange, afterDocsEdit]) {
      expect(stage.analysis).toMatchObject({
        backend: "native",
        nativeFilesUsed: 1,
        nativeFilesFellBack: 1,
        label: "native semantic (1 file(s) skipped)",
      });
      expect(isAnalysisComplete(stage.analysis)).toBe(false);
      // The skipped file keeps none of the symbols from before it grew.
      expect(stage.index.byFile.get(bigKey)).toMatchObject({ nativeOutcome: "skipped", locals: [] });
    }

    // A session that loads the project next reads the same summary.
    const session = createAgentSession({ root, buildOptions: { cache: "disk" } });
    sessions.push(session);
    const snapshot = await session.loadProject({ symbolGraph: "skip" });
    expect(snapshot.analysis).toMatchObject({ nativeFilesFellBack: 1 });
    expect(isAnalysisComplete(snapshot.analysis)).toBe(false);
  });

  it.each<[string, TreeFailureScenario]>([
    [
      "a SQL file's extraction carries no syntax tree",
      {
        degradedFile: "db/schema.sql",
        source: "CREATE TABLE sqlTreelessMarker (id integer);\n",
        marker: "sqlTreelessMarker",
        fail: failNativeTreeReconstructionFor,
        counts: { nativeFilesUsed: 2, nativeFilesFellBack: 0 },
      },
    ],
  ])("reports degradation when %s and checks it again on rebuild", async (_title, scenario) => {
    useTypeScriptEngine("parser fault injection");
    const root = await createProject("cg-analysis-parser-degraded-sites-", {
      [scenario.degradedFile]: scenario.source,
      "src/small.ts": "export const small = 1;\n",
      "docs/guide.md": "# Guide\n",
    });
    const degradedKey = fileIdentityKey(normalizePath(path.join(root, scenario.degradedFile)));
    // A file native skipped that also lacks a syntax tree is both counted as fallen back and as degraded, and is one file.
    const degraded = {
      backend: "native",
      parserDegradedFiles: 1,
      label: "native semantic (1 file(s) skipped)",
      ...scenario.counts,
    };

    scenario.fail(scenario.marker);
    const cold = await build(root, { logLevel: "silent" });
    expect(cold.index.byFile.get(degradedKey)).toMatchObject({ parserDegraded: true });
    expect(cold.analysis).toMatchObject(degraded);

    __resetNativeTreeSitterBindingForTests();
    await fsp.writeFile(path.join(root, "docs", "guide.md"), "# Guide\n\nEdited.\n", "utf8");
    const afterDocsEdit = await build(root, { logLevel: "silent" });
    expect(afterDocsEdit.report.backend?.parser).toBeUndefined();
    const expected = scenario.retriesExtraction
      ? {
          backend: "native",
          label: "native semantic",
          nativeFilesUsed: 2,
          nativeFilesFellBack: 0,
          parserDegradedFiles: 0,
        }
      : degraded;
    expect(afterDocsEdit.analysis).toMatchObject(expected);
    expect(afterDocsEdit.index.byFile.get(degradedKey)?.parserDegraded).toBe(
      scenario.retriesExtraction ? undefined : true,
    );
    expect(await analysisInFreshSession(root)).toMatchObject(expected);
  });

  it("adds a file the build report names that the index holds no module for, and counts an indexed file once", async () => {
    useTypeScriptEngine("parser fault injection");
    const root = await createProject("cg-analysis-report-only-file-", {
      "src/big.ts": oversizedSource(),
      "src/ready.php": "<?php\nclass Ready {}\n",
      "src/hidden.php": "<?php\n// REPORT_ONLY_DEGRADED\nclass Hidden {}\n",
    });
    const [big, ready, hidden] = ["big.ts", "ready.php", "hidden.php"].map((file) => path.join(root, "src", file));
    const hiddenKey = fileIdentityKey(normalizePath(hidden));
    const options = { threads: 1, logLevel: "silent" } as const;
    failNativeTreeReconstructionFor("REPORT_ONLY_DEGRADED");
    const report: BuildReport = { timings: {} };
    const inside = await buildProjectIndexFromFiles(root, [big, ready, hidden], { ...options, report });
    expect(inside.byFile.get(hiddenKey)).toMatchObject({ parserDegraded: true });
    expect(report.backend?.parser?.files.map(({ file }) => fileIdentityKey(file))).toEqual([hiddenKey]);

    const outside = await buildProjectIndexFromFiles(root, [big, ready], options);
    expect(outside.byFile.has(hiddenKey)).toBe(false);
    const incomplete = {
      backend: "native",
      parserDegradedFiles: 1,
      nativeFilesFellBack: 1,
      label: "native semantic (2 file(s) skipped)",
    };
    expect(summarizeAnalysis({ index: outside, report })).toMatchObject(incomplete);
    expect(summarizeAnalysis({ index: inside, report })).toMatchObject(incomplete);
    expect(summarizeAnalysis({ index: outside })).toMatchObject({
      parserDegradedFiles: 0,
      nativeFilesFellBack: 1,
      label: "native semantic (1 file(s) skipped)",
    });

    // One file can appear in both lists, but still has only one entry in the total.
    const fallback = { file: hidden, languageId: "php", reason: "queryFailure", message: "forced" } as const;
    report.backend?.native.errors.push(fallback, fallback);
    expect(summarizeAnalysis({ index: outside, report })).toMatchObject({ ...incomplete, nativeFilesFellBack: 2 });
  });

  it("flags skipped and degraded files from the build report alone when no index is given", () => {
    const native: NativeBackendReport = {
      available: true,
      enabled: true,
      supportedLanguageIds: ["ts"],
      filesUsed: 3,
      filesFellBack: 0,
      fallbackReasons: { unavailable: 0, unsupportedLanguage: 0, queryFailure: 0, sourceTooLarge: 0 },
      byLanguage: {},
      errors: [],
    };
    const summarize = (backend: BackendReport): AnalysisSummary =>
      summarizeAnalysis({ report: { timings: {}, backend } });

    const clean = summarize({ native });
    expect(clean).toMatchObject({ backend: "native", label: "native semantic" });
    expect(isAnalysisComplete(clean)).toBe(true);

    const skipped = summarize({ native: { ...native, filesFellBack: 1 } });
    const degraded = summarize({ native, parser: { total: 1, byLanguage: { ts: 1 }, files: [] } });
    for (const summary of [skipped, degraded]) {
      expect(summary).toMatchObject({ backend: "native", label: "native semantic (1 file(s) skipped)" });
      expect(isAnalysisComplete(summary)).toBe(false);
    }
    expect(summarizeAnalysis({})).toMatchObject({ backend: "unknown", label: "semantic" });
  });

  it("reports an unknown backend when no native-supported file is indexed", async () => {
    const root = await createProject("cg-analysis-graph-only-", {
      "README.md": "# Readme\n\nSee [guide](docs/guide.md).\n",
      "docs/guide.md": "# Guide\n",
    });

    const cold = await build(root);
    const warm = await build(root);

    for (const stage of [cold, warm]) {
      expect(stage.analysis).toMatchObject({ backend: "unknown", nativeFilesUsed: 0, label: "semantic" });
    }
  });
});
