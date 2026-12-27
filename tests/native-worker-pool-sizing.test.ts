import { existsSync } from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import type { Piscina } from "piscina";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import { buildProjectIndexFromFiles, buildProjectIndexIncremental, findReferences } from "../src/index.js";
import {
  emptyWorkerPoolSetup,
  NATIVE_WORKER_AUTO_BYTES,
  NATIVE_WORKER_AUTO_FILE_THRESHOLD,
  prepareFileContextForBuild,
  setupWorkerPool,
  shouldEnableNativeWorkers,
  teardownWorkerPool,
} from "../src/indexer/build-workers.js";
import type { PreparedFileContext } from "../src/indexer/parse-context.js";
import { supportForFile } from "../src/languages.js";
import { isNativeTreeSitterAvailable } from "../src/native/tree-sitter-native.js";
import * as nativeWorkerPool from "../src/worker/native-worker-pool.js";
import {
  createNativeWorkerPool,
  defaultNativeWorkerThreadCount,
  resolveNativeWorkerPath,
  resolveNativeWorkerThreadCount,
} from "../src/worker/native-worker-pool.js";
import type { BuildOptions, BuildReport, ProjectIndex } from "../src/indexer/types.js";
import { useTypeScriptEngine, withTypeScriptEngine } from "./helpers/engine.js";

async function makeProject(fileCount: number, extension = ".ts", paddingBytes = 0): Promise<string> {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-pool-sizing-"));
  const padding = paddingBytes ? `\n/*${"x".repeat(paddingBytes)}*/\n` : "";
  for (let index = 0; index < fileCount; index += 1) {
    const source =
      extension === ".vue"
        ? `<script lang="ts">export const value${index} = ${index};</script>\n`
        : `export const value${index} = ${index};\n`;
    await fsp.writeFile(path.join(root, `file-${index}${extension}`), source + padding, "utf8");
  }
  return root;
}

function filesIn(root: string, fileCount: number, extension = ".ts"): string[] {
  return Array.from({ length: fileCount }, (_, index) => path.join(root, `file-${index}${extension}`));
}

/** Every Piscina pool opened through `createNativeWorkerPool`, in order. */
function trackWorkerPools(): Piscina[] {
  const create = nativeWorkerPool.createNativeWorkerPool;
  const opened: Piscina[] = [];
  vi.spyOn(nativeWorkerPool, "createNativeWorkerPool").mockImplementation((options) => {
    const pool = create(options);
    opened.push(pool);
    return pool;
  });
  return opened;
}

const CHAIN_FILES = 64;
const CHAIN_PADDING_BYTES = 40 * 1024;
// More than five times the 512,000 source bytes a worker is sized for, so the work itself would allow six workers.
const CHAIN_WORK = { fileCount: CHAIN_FILES, sourceBytes: 2_600_000 };

/**
 * Each file imports its predecessor and declares a `helper` of its own, so the graph has edges and name resolution
 * has same-named decoys to tell apart. A `trailer` after the padding edits every file without changing what it exports.
 */
async function writeChainFiles(root: string, fileCount: number, paddingBytes: number, trailer = ""): Promise<void> {
  const padding = `\n/*${"x".repeat(paddingBytes)}*/\n${trailer}`;
  for (let index = 0; index < fileCount; index += 1) {
    let source = "export function helper(x: number): number { return x; }\nexport const value0 = 0;\n";
    if (index > 0) {
      source =
        `import { value${index - 1}, helper as previousHelper } from "./file-${index - 1}";\n` +
        `export function helper(x: number): number { return x + ${index}; }\n` +
        `export const value${index} = value${index - 1} + previousHelper(${index});\n`;
    }
    await fsp.writeFile(path.join(root, `file-${index}.ts`), source + padding, "utf8");
  }
}

async function makeChainProject(fileCount: number, paddingBytes: number): Promise<string> {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-pool-chain-"));
  await writeChainFiles(root, fileCount, paddingBytes);
  return root;
}

/** An index as JSON text per module, node and edge: equal output is equal byte for byte, and a mismatch names its file. */
type SerializedIndex = { modules: Record<string, string>; nodes: string[]; edges: string[] };

function serializeIndex(index: ProjectIndex): SerializedIndex {
  return {
    modules: Object.fromEntries([...index.byFile].map(([file, module]) => [file, JSON.stringify(module)])),
    nodes: [...index.graph.nodes].sort(),
    edges: index.graph.edges.map((edge) => JSON.stringify(edge)).sort(),
  };
}

/** What `findReferences` answers for file 4's `helper`, whose same-named decoys sit in every other file. */
type HelperReferences = { coverage: "complete" | "partial"; sites: string[]; occurrence: string | undefined };

async function referencesToHelper(index: ProjectIndex): Promise<HelperReferences> {
  const module = [...index.byFile.values()].find((candidate) => candidate.file.endsWith("/file-4.ts"));
  const helper = module?.locals.find((local) => local.localName === "helper");
  if (!module || !helper) throw new Error("Expected file-4.ts to declare helper.");
  const { line, column } = helper.range.start;
  const answer = await findReferences(index, { file: module.file, line, column });
  if (answer.status !== "ok") throw new Error(answer.reason);
  const sites = answer.references.map((reference) => `${path.basename(reference.file)}:${reference.range.start.line}`);
  const doubted = answer.referenceCoverage.unaccountedOccurrence;
  return {
    coverage: answer.referenceCoverage.state,
    sites: sites.sort(),
    occurrence: doubted && `${path.basename(doubted.file)}:${doubted.range.start.line}:${doubted.range.start.column}`,
  };
}

describe("native worker pool enablement", () => {
  it("declines when there is nothing to parse, even under an explicit request", () => {
    // Piscina starts minThreads eagerly, so an explicit request with no work spawns a pool that
    // is torn down without ever receiving a task.
    const nothing = { fileCount: 0, sourceBytes: 0 };
    expect(shouldEnableNativeWorkers({ useNativeWorkers: true }, nothing)).toBe(false);
    expect(shouldEnableNativeWorkers({}, nothing)).toBe(false);
  });

  it("auto-enables from the measured thresholds, not from an arbitrary project size", () => {
    if (!isNativeTreeSitterAvailable()) return;
    const enough = { fileCount: NATIVE_WORKER_AUTO_FILE_THRESHOLD, sourceBytes: NATIVE_WORKER_AUTO_BYTES };
    expect(shouldEnableNativeWorkers({}, enough)).toBe(true);
    expect(shouldEnableNativeWorkers({}, { ...enough, fileCount: enough.fileCount - 1 })).toBe(false);
    expect(shouldEnableNativeWorkers({}, { ...enough, sourceBytes: enough.sourceBytes - 1 })).toBe(false);
  });

  it("honors an explicit request below the threshold", () => {
    if (!isNativeTreeSitterAvailable()) return;
    expect(shouldEnableNativeWorkers({ useNativeWorkers: true }, { fileCount: 1, sourceBytes: 1 })).toBe(true);
    const much = { fileCount: 10_000, sourceBytes: 100 * NATIVE_WORKER_AUTO_BYTES };
    expect(shouldEnableNativeWorkers({ useNativeWorkers: false }, much)).toBe(false);
  });

  it("uses the compiled worker from this checkout", () => {
    const worker = resolveNativeWorkerPath();
    expect(worker).toBe(path.resolve("dist", "worker", "native-extract-worker.js"));
    expect(existsSync(worker)).toBe(true);
  });

  it("clamps a positive fractional thread bound to one worker", async () => {
    const pool = createNativeWorkerPool({ maxThreads: 0.5 });
    try {
      expect(pool).toBeDefined();
    } finally {
      await pool.destroy();
    }
  });

  it("reserves capacity for automatic native worker sizing", () => {
    expect(defaultNativeWorkerThreadCount(1)).toBe(1);
    expect(defaultNativeWorkerThreadCount(2)).toBe(1);
    expect(defaultNativeWorkerThreadCount(4)).toBe(3);
    expect(defaultNativeWorkerThreadCount(6)).toBe(4);
    expect(defaultNativeWorkerThreadCount(8)).toBe(4);
    expect(defaultNativeWorkerThreadCount(32)).toBe(4);
  });

  it("keeps explicit native thread overrides available", () => {
    expect(resolveNativeWorkerThreadCount(24, 32)).toBe(24);
    expect(resolveNativeWorkerThreadCount(0, 32)).toBe(4);
  });
});

describe.runIf(isNativeTreeSitterAvailable())("native worker pool sizing", () => {
  it.each([
    [500, 0, 0],
    [50, 24, 3],
    [500, 3, 4],
  ])("sizes an automatic pool for %i parse misses of %i KB", async (fileCount, kilobytes, workLimit) => {
    useTypeScriptEngine("native workers");
    const root = await makeProject(fileCount, ".ts", kilobytes * 1024);
    try {
      const report: BuildReport = { timings: {} };
      await buildProjectIndexFromFiles(root, filesIn(root, fileCount), { cache: "off", report });
      expect(report.workerPool?.threads ?? 0).toBe(Math.min(defaultNativeWorkerThreadCount(), workLimit));
      expect(report.workerPool?.tasksSubmitted ?? 0).toBe(workLimit ? fileCount : 0);
      expect(report.workerPool?.tasksFailed ?? 0).toBe(0);
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it.each(["full", "incremental"] as const)("sizes the %s pool from parse-miss bytes", async (mode) => {
    useTypeScriptEngine("native workers");
    const parallelism = vi.spyOn(os, "availableParallelism").mockReturnValue(8);
    const root = await makeProject(100, ".ts", 16 * 1024);
    const cacheDir = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-pool-sizing-heavy-cache-"));
    try {
      const report: BuildReport = { timings: {} };
      if (mode === "full") {
        await buildProjectIndexFromFiles(root, filesIn(root, 100), { cache: "off", report });
      } else {
        await buildProjectIndexIncremental(root, { cache: "disk", cacheDir, report });
      }
      expect(report.workerPool?.threads).toBe(4);
      expect(report.workerPool?.tasksSubmitted).toBe(100);
      expect(report.workerPool?.tasksFailed).toBe(0);
    } finally {
      parallelism.mockRestore();
      await Promise.all([
        fsp.rm(root, { recursive: true, force: true }),
        fsp.rm(cacheDir, { recursive: true, force: true }),
      ]);
    }
  });

  it("sizes a warm incremental update from the bytes of changed files", async () => {
    useTypeScriptEngine("native workers");
    const parallelism = vi.spyOn(os, "availableParallelism").mockReturnValue(8);
    const root = await makeProject(100);
    const cacheDir = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-pool-sizing-incremental-cache-"));
    try {
      await buildProjectIndexIncremental(root, { cache: "disk", cacheDir });
      const padding = `\n/*${"x".repeat(16 * 1024)}*/\n`;
      await Promise.all(
        filesIn(root, 100).map((file, index) =>
          fsp.writeFile(file, `export const value${index} = ${index + 1000};\n${padding}`, "utf8"),
        ),
      );
      const report: BuildReport = { timings: {} };
      await buildProjectIndexIncremental(root, { cache: "disk", cacheDir, report });
      expect(report.manifest?.reused).toBe(true);
      expect(report.files?.changed).toBe(100);
      expect(report.workerPool?.threads).toBe(4);
      expect(report.workerPool?.tasksSubmitted).toBe(100);
      expect(report.workerPool?.tasksFailed).toBe(0);
    } finally {
      parallelism.mockRestore();
      await Promise.all([
        fsp.rm(root, { recursive: true, force: true }),
        fsp.rm(cacheDir, { recursive: true, force: true }),
      ]);
    }
  });

  it.each([
    { name: "automatic", useNativeWorkers: undefined, nativeThreads: undefined },
    { name: "forced", useNativeWorkers: true, nativeThreads: undefined },
    { name: "two explicit workers", useNativeWorkers: true, nativeThreads: 2 },
  ])("runs 16 build tasks through the $name pool without a failure", async ({ useNativeWorkers, nativeThreads }) => {
    useTypeScriptEngine("native workers");
    const root = await makeProject(150, ".ts", 7 * 1024);
    try {
      const report: BuildReport = { timings: {} };
      await buildProjectIndexFromFiles(root, filesIn(root, 150), {
        cache: "off",
        threads: 16,
        ...(useNativeWorkers === undefined ? {} : { useNativeWorkers }),
        ...(nativeThreads === undefined ? {} : { nativeThreads }),
        report,
      });
      const expectedThreads = nativeThreads ?? Math.min(defaultNativeWorkerThreadCount(), 3);
      expect(report.workerPool?.threads).toBe(expectedThreads);
      expect(report.workerPool?.tasksSubmitted).toBe(150);
      expect(report.workerPool?.tasksFailed).toBe(0);
      expect(report.workerPool?.errors ?? []).toEqual([]);
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it.each(["full", "incremental"] as const)("excludes cached source bytes when sizing a %s pool", async (mode) => {
    useTypeScriptEngine("native workers");
    const parallelism = vi.spyOn(os, "availableParallelism").mockReturnValue(8);
    const root = await makeProject(100, ".ts", 16 * 1024);
    const cacheDir = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-pool-sizing-partial-cache-"));
    const files = filesIn(root, 100);
    try {
      if (mode === "full") {
        await buildProjectIndexFromFiles(root, files, { cache: "disk", cacheDir });
      } else {
        await buildProjectIndexIncremental(root, { cache: "disk", cacheDir });
      }
      await Promise.all(
        files.slice(0, 32).map((file, index) => fsp.writeFile(file, `export const value${index} = ${index};\n`)),
      );
      const report: BuildReport = { timings: {} };
      if (mode === "full") {
        await buildProjectIndexFromFiles(root, files, { cache: "disk", cacheDir, report });
      } else {
        await buildProjectIndexIncremental(root, { cache: "disk", cacheDir, report });
      }
      // The cached files alone have enough source for a pool.
      expect(report.files?.cached).toBe(68);
      expect(report.workerPool?.threads ?? 0).toBe(0);
    } finally {
      parallelism.mockRestore();
      await Promise.all([
        fsp.rm(root, { recursive: true, force: true }),
        fsp.rm(cacheDir, { recursive: true, force: true }),
      ]);
    }
  });

  it("honors an explicit native thread count above the automatic work limit", async () => {
    useTypeScriptEngine("native workers");
    const root = await makeProject(3);
    try {
      const report: BuildReport = { timings: {} };
      await buildProjectIndexFromFiles(root, filesIn(root, 3), {
        cache: "off",
        useNativeWorkers: true,
        nativeThreads: 3,
        report,
      });
      expect(report.workerPool?.threads).toBe(3);
      expect(report.workerPool?.tasksSubmitted).toBe(3);
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it("creates no worker threads for a warm run with nothing changed", async () => {
    useTypeScriptEngine("native workers");
    const root = await makeProject(NATIVE_WORKER_AUTO_FILE_THRESHOLD + 8, ".ts", 32 * 1024);
    const cacheDir = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-pool-sizing-cache-"));
    try {
      const cold: BuildReport = { timings: {} };
      await buildProjectIndexIncremental(root, { cache: "disk", cacheDir, report: cold });
      expect(cold.workerPool?.threads ?? 0).toBeGreaterThan(0);

      const warm: BuildReport = { timings: {} };
      await buildProjectIndexIncremental(root, { cache: "disk", cacheDir, report: warm });
      // Nothing changed, so nothing should have been spawned to parse it.
      expect(warm.workerPool?.threads ?? 0).toBe(0);
      expect(warm.workerPool?.tasksSubmitted ?? 0).toBe(0);
    } finally {
      await Promise.all([
        fsp.rm(root, { recursive: true, force: true }),
        fsp.rm(cacheDir, { recursive: true, force: true }),
      ]);
    }
  }, 60_000);

  it("skips workers for fully cached full builds", async () => {
    const fileCount = NATIVE_WORKER_AUTO_FILE_THRESHOLD + 8;
    const root = await makeProject(fileCount, ".ts", 32 * 1024);
    const cacheDir = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-pool-sizing-full-cache-"));
    try {
      const files = filesIn(root, fileCount);
      await buildProjectIndexFromFiles(root, files, { cache: "disk", cacheDir });

      const warm: BuildReport = { timings: {} };
      await buildProjectIndexFromFiles(root, files, { cache: "disk", cacheDir, report: warm });

      expect(warm.workerPool?.threads ?? 0).toBe(0);
      expect(warm.workerPool?.tasksSubmitted ?? 0).toBe(0);
    } finally {
      await Promise.all([
        fsp.rm(root, { recursive: true, force: true }),
        fsp.rm(cacheDir, { recursive: true, force: true }),
      ]);
    }
  }, 60_000);

  it("bounds an explicitly enabled full build pool to cache misses", async () => {
    useTypeScriptEngine("native workers");
    const fileCount = NATIVE_WORKER_AUTO_FILE_THRESHOLD + 8;
    const root = await makeProject(fileCount);
    const cacheDir = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-pool-sizing-full-partial-"));
    try {
      const files = filesIn(root, fileCount);
      await buildProjectIndexFromFiles(root, files, { cache: "disk", cacheDir });
      await fsp.writeFile(path.join(root, "file-0.ts"), "export const value0 = 1000;\n", "utf8");

      const partial: BuildReport = { timings: {} };
      await buildProjectIndexFromFiles(root, files, {
        cache: "disk",
        cacheDir,
        useNativeWorkers: true,
        report: partial,
      });

      expect(partial.workerPool?.enabled).toBe(true);
      expect(partial.workerPool?.threads).toBe(1);
    } finally {
      await Promise.all([
        fsp.rm(root, { recursive: true, force: true }),
        fsp.rm(cacheDir, { recursive: true, force: true }),
      ]);
    }
  }, 60_000);

  it("never creates more threads than there are files to parse", async () => {
    useTypeScriptEngine("native workers");
    const root = await makeProject(3);
    try {
      const report: BuildReport = { timings: {} };
      // Explicitly requested, so the pool is created despite being under the threshold; the
      // point here is that it is sized by the work rather than by the machine.
      await buildProjectIndexFromFiles(root, filesIn(root, 3), {
        cache: "off",
        useNativeWorkers: true,
        report,
      });
      expect(report.workerPool?.enabled).toBe(true);
      expect(report.workerPool?.threads).toBeGreaterThan(0);
      expect(report.workerPool?.threads).toBeLessThanOrEqual(3);
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  }, 60_000);

  it("skips the pool when every changed file stays on the main thread", async () => {
    const fileCount = NATIVE_WORKER_AUTO_FILE_THRESHOLD + 8;
    const root = await makeProject(fileCount, ".vue", 32 * 1024);
    try {
      const report: BuildReport = { timings: {} };
      await buildProjectIndexFromFiles(root, filesIn(root, fileCount, ".vue"), {
        cache: "off",
        report,
      });
      expect(report.workerPool?.threads ?? 0).toBe(0);
      expect(report.workerPool?.tasksSubmitted ?? 0).toBe(0);
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  }, 60_000);
});

describe.runIf(isNativeTreeSitterAvailable())("native worker pool errors", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("throws what a live pool raises unless a callback takes it, and ignores what a destroyed pool raises", async () => {
    const debug = vi.spyOn(console, "debug").mockImplementation(() => undefined);
    const pool = createNativeWorkerPool({ threads: 1 });
    try {
      // Node's rule for an `error` event that nobody listens for, so that a failing worker stays loud.
      expect(() => pool.emit("error", new Error("worker died"))).toThrow("worker died");
    } finally {
      await pool.destroy();
    }
    // Piscina rejected the tasks of the destroyed pool, so the late result of a terminated worker is no failure.
    expect(() => pool.emit("error", new Error("Unexpected message from Worker"))).not.toThrow();
    expect(debug).not.toHaveBeenCalled();
  });

  it("reports what a live pool raises in the build report, and only logs what a destroyed pool raises", async () => {
    vi.spyOn(os, "availableParallelism").mockReturnValue(8);
    const debug = vi.spyOn(console, "debug").mockImplementation(() => undefined);
    const opened = trackWorkerPools();
    const setup = await setupWorkerPool({ logLevel: "debug" }, CHAIN_WORK);
    if (!setup.pool) throw new Error("Expected native workers to start.");
    const report: BuildReport = { timings: {} };
    try {
      expect(opened.map((piscina) => piscina.maxThreads)).toEqual([4]);
      // Piscina rejects the tasks of a worker that fails, and raises an error on the pool only when none was waiting.
      opened[0]!.emit("error", new Error("the pool lost an idle worker"));
    } finally {
      await teardownWorkerPool(setup, report);
    }
    expect(report.workerPool?.errors).toEqual([{ file: "", message: "the pool lost an idle worker" }]);
    expect(debug).not.toHaveBeenCalled();

    expect(() => opened[0]!.emit("error", new Error("late result"))).not.toThrow();
    expect(report.workerPool?.errors).toHaveLength(1);
    expect(debug).toHaveBeenCalledTimes(1);
  });
});

describe.runIf(isNativeTreeSitterAvailable())("native worker pool builds", () => {
  const scratch: string[] = [];
  let root = "";
  let updateRoot = "";

  beforeAll(async () => {
    root = await makeChainProject(CHAIN_FILES, CHAIN_PADDING_BYTES);
    // A warm update edits its files, so it has a project of its own.
    updateRoot = await makeChainProject(CHAIN_FILES, CHAIN_PADDING_BYTES);
    scratch.push(root, updateRoot);
  }, 60_000);

  afterAll(async () => {
    await Promise.all(scratch.map((directory) => fsp.rm(directory, { recursive: true, force: true })));
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  // The first two modes build without a manifest, where `buildProjectIndexIncremental` hands off to the full builder.
  // A warm update reuses the manifest of an earlier build without workers and parses only the files edited since.
  async function buildChain(
    mode: "full" | "incremental" | "warm update",
    options: BuildOptions,
  ): Promise<ProjectIndex> {
    if (mode === "full") {
      return buildProjectIndexFromFiles(root, filesIn(root, CHAIN_FILES), { cache: "off", ...options });
    }
    const cacheDir = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-pool-chain-cache-"));
    scratch.push(cacheDir);
    if (mode === "incremental") {
      return buildProjectIndexIncremental(root, { cache: "disk", cacheDir, ...options });
    }
    await writeChainFiles(updateRoot, CHAIN_FILES, CHAIN_PADDING_BYTES);
    await buildProjectIndexIncremental(updateRoot, { cache: "disk", cacheDir, useNativeWorkers: false });
    await writeChainFiles(updateRoot, CHAIN_FILES, CHAIN_PADDING_BYTES, "// edited\n");
    return buildProjectIndexIncremental(updateRoot, { cache: "disk", cacheDir, ...options });
  }

  describe.each(["full", "incremental", "warm update"] as const)("%s build", (mode) => {
    let serial: { output: SerializedIndex; references: HelperReferences };

    beforeAll(async () => {
      const index = await withTypeScriptEngine("native workers", () => buildChain(mode, { useNativeWorkers: false }));
      serial = { output: serializeIndex(index), references: await referencesToHelper(index) };
    }, 60_000);

    it("parses on four workers and gives the output of a build without workers", async () => {
      useTypeScriptEngine("native workers");
      vi.spyOn(os, "availableParallelism").mockReturnValue(8);
      const opened = trackWorkerPools();
      const report: BuildReport = { timings: {} };
      const index = await buildChain(mode, { report });
      if (mode === "warm update") {
        // The update path ran: it reused the manifest and parsed every edited file again.
        expect(report.manifest?.reused).toBe(true);
        expect(report.files?.changed).toBe(CHAIN_FILES);
      }
      expect(opened.map((pool) => pool.maxThreads)).toEqual([4]);
      expect(report.workerPool).toMatchObject({ enabled: true, threads: 4, tasksSubmitted: 64, tasksFailed: 0 });
      expect(report.workerPool?.startupError).toBeUndefined();
      expect(opened.map((pool) => pool.completed)).toEqual([64]);
      expect(opened.map((pool) => pool.threads.length)).toEqual([0]);

      expect(serializeIndex(index)).toEqual(serial.output);
      const references = await referencesToHelper(index);
      expect(references).toEqual(serial.references);
      // The imported side of `helper as previousHelper` names file 3, not file 4's declaration.
      // Positioned lookup does not prove that distinction, so the sites stay exact but coverage is partial.
      expect(references.coverage).toBe("partial");
      expect(references.occurrence).toBe("file-4.ts:1:18");
      expect([...new Set(references.sites.map((site) => site.split(":")[0]))]).toEqual(["file-4.ts", "file-5.ts"]);
    });
  });

  /** What a build keeps of an extraction, without the syntax tree that only a worker hands over. */
  function extractionOutcome(prepared: PreparedFileContext) {
    const { file, source, nativeQueries, nativeFallbackReason, nativeError } = prepared;
    return { file, source, nativeQueries, nativeFallbackReason, nativeError };
  }

  // A build submits more tasks than its file pipeline holds: PHP import proofs and project scans each read a file
  // through the pool beside it. Piscina refused a task once the queue behind the workers was full, and the build then
  // parsed that file itself, on a main thread that is busy already.
  it("queues a burst of extractions past what the pool holds instead of parsing them on the main thread", async () => {
    vi.spyOn(os, "availableParallelism").mockReturnValue(8);
    const opened = trackWorkerPools();
    const files = filesIn(root, CHAIN_FILES);
    const support = supportForFile(files[0]!);
    if (!support) throw new Error("Expected TypeScript support.");
    const setup = await setupWorkerPool({}, CHAIN_WORK);
    if (!setup.pool) throw new Error("Expected native workers to start.");
    try {
      // Sixty-four at once, where a pool of four workers and its queue held sixteen.
      const prepared = await Promise.all(
        files.map((file) => prepareFileContextForBuild(file, support, {}, setup, undefined)),
      );
      expect(opened.map((piscina) => piscina.maxThreads)).toEqual([4]);
      expect(setup.report).toMatchObject({ tasksSubmitted: CHAIN_FILES, tasksFailed: 0 });
      expect(setup.report?.errors).toBeUndefined();
      expect(opened.map((piscina) => piscina.completed)).toEqual([CHAIN_FILES]);

      const serial = await Promise.all(
        files.map((file) => prepareFileContextForBuild(file, support, {}, emptyWorkerPoolSetup(), undefined)),
      );
      expect(prepared.map(extractionOutcome)).toEqual(serial.map(extractionOutcome));
    } finally {
      await teardownWorkerPool(setup, undefined);
    }
  });
});

describe.runIf(isNativeTreeSitterAvailable())("native worker pool starting size", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  // The work and the eight-CPU host would both allow six workers.
  it.each([
    { setting: "an explicit build concurrency", options: { threads: 16 }, threads: 4 },
    { setting: "an explicit native thread count", options: { nativeThreads: 6 }, threads: 6 },
    { setting: "native workers requested without a count", options: { useNativeWorkers: true }, threads: 4 },
    { setting: "no setting", options: {}, threads: 4 },
  ])("starts $threads workers with $setting", async ({ options, threads }) => {
    vi.spyOn(os, "availableParallelism").mockReturnValue(8);
    const opened = trackWorkerPools();
    const setup = await setupWorkerPool(options, CHAIN_WORK);
    const report: BuildReport = { timings: {} };
    await teardownWorkerPool(setup, report);
    expect(opened.map((pool) => pool.maxThreads)).toEqual([threads]);
    expect(report.workerPool).toMatchObject({ enabled: true, threads });
  });
});
