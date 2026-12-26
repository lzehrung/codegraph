import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  createNativeExtractor,
  DEFAULT_NATIVE_MAX_PROJECTED_DEPTH,
  DEFAULT_NATIVE_MAX_PROJECTED_NODES,
  runExtractionBatch,
} from "../src/worker/native-extract-worker.js";
import { DEFAULT_NATIVE_SOURCE_MAX_BYTES } from "../src/native/source-limits.js";
import { buildProjectIndex, buildProjectIndexFromFiles } from "../src/indexer/build-index.js";
import { contentSignatureForFile, fileSignature } from "../src/indexer/build-cache/module-cache.js";
import { moduleSignatureEnvironment, moduleSignatureFor } from "../src/indexer/build-cache/module-signature.js";
import { isNativeTreeSitterAvailable } from "../src/native/tree-sitter-native.js";
import { fileIdentityKey, normalizePath } from "../src/util/paths.js";
import { TS_SUPPORT } from "../src/languages.js";
import { BloomFilter, buildBloomFilterFromSource } from "../src/util/bloom-filter.js";

import type { NativeBinding, NativeSyntaxTree } from "../src/native/contracts.js";
import { useTypeScriptEngine } from "./helpers/engine.js";
import { createStubNativeSyntaxTree } from "./helpers/native.js";
import { writeToCache } from "./helpers/module-cache.js";
import type { BuildReport } from "../src/indexer/types.js";

afterEach(() => {
  vi.restoreAllMocks();
});

function emptyResults() {
  return { imports: [], exports: [], locals: [], importBindings: [] };
}

describe("native extraction resource limits", () => {
  it("documents exact default byte/node/depth caps", () => {
    // 8 MiB: above ordinary source, below sizes that routinely OOM workers.
    expect(DEFAULT_NATIVE_SOURCE_MAX_BYTES).toBe(8 * 1024 * 1024);
    // 250k nodes / depth 512: far above normal ASTs; fail closed on generated trees.
    expect(DEFAULT_NATIVE_MAX_PROJECTED_NODES).toBe(250_000);
    expect(DEFAULT_NATIVE_MAX_PROJECTED_DEPTH).toBe(512);
  });

  it("serializes batch extraction to bound source residency", async () => {
    let active = 0;
    let maximumActive = 0;
    const task = {
      filePath: "sample.ts",
      languageId: "ts",
    };

    const result = await runExtractionBatch({ tasks: [task, task] }, async (currentTask) => {
      active += 1;
      maximumActive = Math.max(maximumActive, active);
      await Promise.resolve();
      active -= 1;
      return {
        filePath: currentTask.filePath,
        languageId: currentTask.languageId,
        nativeResults: null,
        compactResults: null,
        syntaxTree: null,
      };
    });

    expect(result.results).toHaveLength(2);
    expect(maximumActive).toBe(1);
  });

  it("returns a structured fallback when provided source exceeds the byte cap", async () => {
    const extractLanguage = vi.fn(() => ({ results: emptyResults(), syntaxTree: createStubNativeSyntaxTree() }));
    const extractor = createNativeExtractor({
      loadBinding: () => ({
        binding: {
          registerQuerySet: () => 1,
          supportedLanguageIds: () => ["ts"],
          runLanguageQueries: () => emptyResults(),
          extractLanguage,
        } satisfies NativeBinding,
        origin: { mode: "workspace" as const, packageName: "@lzehrung/codegraph-native" },
      }),
      readFile: async () => {
        throw new Error("should not read");
      },
    });

    const oversized = "x".repeat(DEFAULT_NATIVE_SOURCE_MAX_BYTES + 1);
    const result = await extractor({
      filePath: "huge.ts",
      languageId: "ts",
      source: oversized,
      includeBloomFilter: true,
    });

    expect(result.nativeResults).toBeNull();
    expect(result.compactResults).toBeNull();
    expect(result.syntaxTree).toBeNull();
    expect(result.fallbackReason).toBe("sourceTooLarge");
    expect(result.error).toMatch(/source exceeds native byte limit/i);
    expect(result.error).toContain(String(DEFAULT_NATIVE_SOURCE_MAX_BYTES));
    expect(extractLanguage).not.toHaveBeenCalled();
    expect(result.source).toBe(oversized);
    expect(result.bloomFilter).toBeUndefined();
  });

  it("returns a bloom filter equivalent to main-thread construction when requested", async () => {
    const source = "export const workerBloomIdentifier = 1;\n";
    const extractor = createNativeExtractor({
      loadBinding: () => ({
        binding: {
          registerQuerySet: () => 1,
          supportedLanguageIds: () => ["ts"],
          runLanguageQueries: () => emptyResults(),
          extractLanguage: () => ({ results: emptyResults(), syntaxTree: createStubNativeSyntaxTree() }),
        } satisfies NativeBinding,
        origin: { mode: "workspace" as const, packageName: "@lzehrung/codegraph-native" },
      }),
      readFile: async () => source,
    });

    const result = await extractor({
      filePath: "worker-bloom.ts",
      languageId: "ts",
      includeBloomFilter: true,
    });
    expect(result.bloomFilter).toBeDefined();
    if (!result.bloomFilter) throw new Error("Expected worker bloom filter.");

    const workerFilter = BloomFilter.fromBuffer(
      Buffer.from(result.bloomFilter.bits),
      result.bloomFilter.size,
      result.bloomFilter.hashCount,
      result.bloomFilter.itemCount,
    );
    const mainFilter = buildBloomFilterFromSource(source, TS_SUPPORT);

    expect(workerFilter.toBuffer()).toEqual(mainFilter.toBuffer());
    expect(workerFilter.getMetadata()).toEqual(mainFilter.getMetadata());
    expect(workerFilter.getItemCount()).toBe(mainFilter.getItemCount());
    expect(workerFilter.mightContain("workerBloomIdentifier")).toBe(mainFilter.mightContain("workerBloomIdentifier"));
    expect(workerFilter.mightContain("notInWorkerBloomSource")).toBe(mainFilter.mightContain("notInWorkerBloomSource"));
  });

  it("uses the main-thread bloom path when native workers are disabled", async () => {
    useTypeScriptEngine("snapshot files");
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "codegraph-main-thread-bloom-"));
    const file = path.join(root, "main-thread.ts");
    await fsp.writeFile(file, "export const mainThreadBloomIdentifier = 1;\n", "utf8");

    try {
      const index = await buildProjectIndexFromFiles(root, [file], {
        useNativeWorkers: false,
      });
      const filter = index.bloomFilters?.get(fileIdentityKey(normalizePath(file)));

      expect(filter).toBeDefined();
      expect(filter?.mightContain("mainThreadBloomIdentifier")).toBe(true);
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it("stats the file before reading when the on-disk size exceeds the configurable cap", async () => {
    const readFile = vi.fn(async () => "should not load");
    const extractLanguage = vi.fn(() => ({ results: emptyResults(), syntaxTree: createStubNativeSyntaxTree() }));
    const extractor = createNativeExtractor({
      loadBinding: () => ({
        binding: {
          registerQuerySet: () => 1,
          supportedLanguageIds: () => ["ts"],
          runLanguageQueries: () => emptyResults(),
          extractLanguage,
        } satisfies NativeBinding,
        origin: { mode: "workspace" as const, packageName: "@lzehrung/codegraph-native" },
      }),
      readFile,
      statFile: async () => ({ size: 64 }),
    });

    const result = await extractor({
      filePath: "on-disk.ts",
      languageId: "ts",
      limits: { maxSourceBytes: 32 },
    });

    expect(result.fallbackReason).toBe("sourceTooLarge");
    expect(result.error).toMatch(/source exceeds native byte limit \(64 > 32\)/);
    expect(readFile).not.toHaveBeenCalled();
    expect(extractLanguage).not.toHaveBeenCalled();
  });

  it("surfaces native projection depth/node limit errors as structured fallbacks", async () => {
    const source = "export const projectionFallbackBloom = 1;\n";
    const extractor = createNativeExtractor({
      loadBinding: () => ({
        binding: {
          registerQuerySet: () => 1,
          supportedLanguageIds: () => ["ts"],
          runLanguageQueries: () => emptyResults(),
          extractLanguage: () => {
            throw new Error(`syntax tree projection exceeded max depth limit (${DEFAULT_NATIVE_MAX_PROJECTED_DEPTH})`);
          },
        } satisfies NativeBinding,
        origin: { mode: "workspace" as const, packageName: "@lzehrung/codegraph-native" },
      }),
      readFile: async () => source,
    });

    const result = await extractor({
      filePath: "deep.ts",
      languageId: "ts",
      includeBloomFilter: true,
    });

    expect(result.fallbackReason).toBe("queryFailure");
    expect(result.nativeResults).toBeNull();
    expect(result.syntaxTree).toBeNull();
    expect(result.error).toMatch(/max depth limit/i);
    expect(result.bloomFilter).toBeDefined();
    if (!result.bloomFilter) throw new Error("Expected a projection-fallback bloom filter.");
    const expectedFilter = buildBloomFilterFromSource(source, TS_SUPPORT);
    expect(
      BloomFilter.fromBuffer(
        Buffer.from(result.bloomFilter.bits),
        result.bloomFilter.size,
        result.bloomFilter.hashCount,
        result.bloomFilter.itemCount,
      ).toBuffer(),
    ).toEqual(expectedFilter.toBuffer());
  });

  it("keeps ordinary in-budget extraction successful", async () => {
    const tree: NativeSyntaxTree = createStubNativeSyntaxTree();
    const extractor = createNativeExtractor({
      loadBinding: () => ({
        binding: {
          registerQuerySet: () => 1,
          supportedLanguageIds: () => ["ts"],
          runLanguageQueries: () => emptyResults(),
          extractLanguage: () => ({ results: emptyResults(), syntaxTree: tree }),
        } satisfies NativeBinding,
        origin: { mode: "workspace" as const, packageName: "@lzehrung/codegraph-native" },
      }),
      readFile: async () => "export const value = 1;\n",
    });

    const result = await extractor({
      filePath: "ok.ts",
      languageId: "ts",
    });

    expect(result.fallbackReason).toBeUndefined();
    expect(result.nativeResults).toEqual(emptyResults());
    expect(result.syntaxTree).toBe(tree);
    expect(result.error).toBeUndefined();
  });
});

describe.runIf(isNativeTreeSitterAvailable())("resource-limited worker cache behavior", () => {
  it("skips oversized source without extracting imports or symbols and reports sourceTooLarge", async () => {
    useTypeScriptEngine("native workers");
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "codegraph-oversized-source-skip-"));
    const file = path.join(root, "oversized.ts");
    const dependency = path.join(root, "dependency.ts");
    const source =
      'import { target } from "./dependency";\nexport const retained = target;\n' +
      "// filler\n".repeat(Math.ceil(DEFAULT_NATIVE_SOURCE_MAX_BYTES / 10));
    await Promise.all([
      fsp.writeFile(file, source, "utf8"),
      fsp.writeFile(dependency, "export const target = 1;\n", "utf8"),
    ]);

    try {
      const report: BuildReport = { timings: {} };
      const index = await buildProjectIndexFromFiles(root, [file, dependency], { cache: "off", report });
      const skipped = index.byFile.get(fileIdentityKey(normalizePath(file)));
      const indexedDependency = index.byFile.get(fileIdentityKey(normalizePath(dependency)));

      expect(skipped).toBeDefined();
      expect(skipped?.imports).toEqual([]);
      expect(skipped?.locals).toEqual([]);
      expect(skipped?.exports).toEqual([]);
      expect(indexedDependency?.locals.map((symbol) => symbol.localName)).toContain("target");
      expect(report.backend?.native.fallbackReasons.sourceTooLarge).toBe(1);
      expect(report.backend?.native.errors).toContainEqual(
        expect.objectContaining({ file: normalizePath(file), reason: "sourceTooLarge" }),
      );
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  }, 30_000);

  it("does not persist or reuse an empty module after a byte-limit fallback", async () => {
    useTypeScriptEngine("native workers");
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "codegraph-resource-limit-cache-"));
    const file = path.join(root, "oversized.ts");
    const normalizedFile = normalizePath(file);
    const source = `export const retained = 1;\n${"// filler\n".repeat(Math.ceil(DEFAULT_NATIVE_SOURCE_MAX_BYTES / 10))}`;
    await fsp.writeFile(file, source, "utf8");

    try {
      const firstReport: BuildReport = { timings: {} };
      const first = await buildProjectIndex(root, {
        cache: "disk",
        nativeThreads: 1,
        useNativeWorkers: true,
        report: firstReport,
      });
      expect(first.byFile.get(fileIdentityKey(normalizedFile))?.locals).toEqual([]);
      expect(firstReport.backend?.native.filesFellBack).toBe(1);
      expect(first.bloomFilters?.get(fileIdentityKey(normalizedFile))).toBeUndefined();
      expect(firstReport.backend?.native.errors[0]?.file).toBe(normalizedFile);
      expect(firstReport.workerPool?.tasksSubmitted).toBe(1);

      const databasePath = path.join(root, ".codegraph", "cache", "index-v1", "index-cache.sqlite");
      await expect(fsp.stat(databasePath)).rejects.toMatchObject({ code: "ENOENT" });

      const secondReport: BuildReport = { timings: {} };
      await buildProjectIndex(root, {
        cache: "disk",
        nativeThreads: 1,
        useNativeWorkers: true,
        report: secondReport,
      });
      expect(secondReport.cache?.hits).toBe(0);
      expect(secondReport.workerPool?.tasksSubmitted).toBe(1);
      await expect(fsp.stat(databasePath)).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  }, 30_000);

  it("hydrates a worker-built bloom filter through Piscina", async () => {
    useTypeScriptEngine("snapshot files");
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "codegraph-worker-bloom-"));
    const file = path.join(root, "worker-bloom.ts");
    const source = "export const workerPiscinaBloom = 1;\n";
    await fsp.writeFile(file, source, "utf8");

    try {
      const report: BuildReport = { timings: {} };
      const index = await buildProjectIndexFromFiles(root, [file], {
        cache: "off",
        nativeThreads: 1,
        useNativeWorkers: true,
        report,
      });
      const filter = index.bloomFilters?.get(fileIdentityKey(normalizePath(file)));
      if (!filter) throw new Error("Expected a worker-built bloom filter.");
      const expected = buildBloomFilterFromSource(source, TS_SUPPORT);

      expect(report.workerPool?.enabled).toBe(true);
      expect(report.workerPool?.tasksSubmitted).toBe(1);
      expect(filter.toBuffer()).toEqual(expected.toBuffer());
      expect(filter.getMetadata()).toEqual(expected.getMetadata());
      expect(filter.getItemCount()).toBe(expected.getItemCount());
      expect(filter.mightContain("workerPiscinaBloom")).toBe(expected.mightContain("workerPiscinaBloom"));
      expect(filter.mightContain("notInWorkerPiscinaBloom")).toBe(expected.mightContain("notInWorkerPiscinaBloom"));
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  }, 30_000);
});

describe.runIf(isNativeTreeSitterAvailable())("module cache upgrade behavior", () => {
  it("rejects an older empty cache artifact whose implementation fingerprint differs", async () => {
    useTypeScriptEngine("native workers");
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "codegraph-resource-limit-upgrade-"));
    const file = path.join(root, "sample.ts");
    const normalizedFile = normalizePath(file);
    await fsp.writeFile(file, "export const retained = 1;\n", "utf8");

    try {
      const signature = await fileSignature(file, true);
      const currentCacheSignature = moduleSignatureFor(
        await contentSignatureForFile(file, signature),
        moduleSignatureEnvironment(undefined, undefined),
        undefined,
      );
      const separator = currentCacheSignature.lastIndexOf(":");
      expect(separator).toBeGreaterThan(0);
      const legacyCacheSignature = `${currentCacheSignature.slice(0, separator)}:${"0".repeat(64)}`;
      writeToCache(
        root,
        normalizedFile,
        legacyCacheSignature,
        { file: normalizedFile, exports: [], imports: [], locals: [] },
        { cache: "disk" },
      );

      const report: BuildReport = { timings: {} };
      const index = await buildProjectIndexFromFiles(root, [file], {
        cache: "disk",
        nativeThreads: 1,
        useNativeWorkers: true,
        report,
      });

      expect(report.cache?.hits).toBe(0);
      expect(index.byFile.get(fileIdentityKey(normalizedFile))?.locals.map((symbol) => symbol.localName)).toContain(
        "retained",
      );
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  }, 30_000);
});
