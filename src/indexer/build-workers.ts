import { performance, type EventLoopUtilization } from "node:perf_hooks";
import type { Piscina } from "piscina";
import { isGraphOnlyLanguage } from "../document-links.js";
import {
  supportById,
  supportForFileWithoutHeaderSample,
  type LanguageExtensionMap,
  type LanguageSupport,
} from "../languages.js";
import { isJsTsLanguage } from "../languages/js-family.js";
import { stringifyUnknown } from "../util/strings.js";
import { readConfinedUtf8File } from "../util/confined-file.js";
import { hasExplicitWorkerThreadCount } from "../util/worker-threads.js";
import { recordNativeExecutionOutcome, recordParserBackendDegradation } from "../native/native-backend-report.js";
import {
  getNativeWorkerBindingHandoff,
  isNativeRequiredUnavailableError,
  isNativeTreeSitterAvailable,
} from "../native/tree-sitter-native.js";
import type {
  NativeExtractBatchResult,
  NativeExtractResult,
  NativeExtractTask,
} from "../worker/native-extract-worker.js";
import { NATIVE_WORKER_BATCH_SIZE } from "../worker/native-extract-worker.js";
import { DEFAULT_NATIVE_SOURCE_MAX_BYTES } from "../native/source-limits.js";
import { ProjectedSyntaxTree } from "../native/projected-tree.js";
import { collectProjectFileFacts } from "../util/project-file-facts.js";
import type { ProjectFileFacts } from "../util/project-file-facts-types.js";
import { parseSyntaxTree, readsSyntaxTree } from "../util/syntax-tree.js";
import { indexLanguagePolicyFor } from "./index-language-policies/index.js";
import { attemptParsePreparedFileContext, prepareFileForIndexing, type PreparedFileContext } from "./parse-context.js";
import { decodeModuleRecord, isModuleRecordLanguage } from "./module-record.js";
import type { ModuleRecordTask } from "./module-record-types.js";
import type {
  PreparedBuildFile,
  PreparedFileContextWithWorkerBloomFilter,
  PreparedModuleRecordFile,
} from "./build-file-types.js";
import type { BuildOptions, BuildReport, ModuleIndex, WorkerPoolReport } from "./types.js";

/**
 * Files below which the pool costs more than it saves, so auto mode stays single-threaded.
 *
 * Measured on this repository (4 cores, 3 pool threads), cold builds of a fixed file list,
 * median of 3, workers on versus off:
 *
 * | files |  on |  off | delta  |
 * | ----- | --- | ---- | ------ |
 * |     4 | 264 |  165 | -60.0% |
 * |    16 | 413 |  327 | -26.3% |
 * |    24 | 456 |  455 |  -0.2% |
 * |    32 | 515 |  578 | +10.9% |
 * |    64 | 841 | 1124 | +25.2% |
 * |   256 | 2990| 4635 | +35.5% |
 *
 * The crossover is 24; 32 is the first size that is clearly past it. The plan's suggested 16
 * would have been 26% slower than no pool at all. The previous value, 250, was chosen when this
 * count meant "files in the project"; it now means "files this build will parse", and anything
 * from 32 up is measurably better with the pool than without.
 */
export const NATIVE_WORKER_AUTO_FILE_THRESHOLD = 32;

// Median cold builds, three alternating rounds, explicit pool sizes on TypeScript fixtures:
// | parse-miss source | 2 workers | best measured |
// | 0.5 MiB           | 2-6 workers comparable |
// | 1.5 MiB           | 1,094 ms  | 4: 879 ms     |
// | 2.4 MiB           | 1,420 ms  | 6: 1,020 ms   |
// | 2.9 MiB           | 1,638 ms  | 6: 1,094 ms   |
// Aim for roughly half a MiB per worker, while keeping at least two for parallel extraction.
const NATIVE_WORKER_BYTES_PER_THREAD = 500 * 1024;

const NATIVE_WORKER_PILOT_THREADS = 4;
const NATIVE_WORKER_WARMUP_TASKS = 8;
const NATIVE_WORKER_SAMPLE_TASKS = 16;

export function nativeWorkerThreadLimit(
  ceiling: number,
  files: number,
  opts: BuildOptions | undefined,
  mainUtilization = 1,
): number {
  if (ceiling <= NATIVE_WORKER_PILOT_THREADS) return ceiling;
  // A short build cannot recover the cost of starting new workers after the probe.
  if (files < 2 * (NATIVE_WORKER_WARMUP_TASKS + NATIVE_WORKER_SAMPLE_TASKS)) return ceiling;
  const explicit = hasExplicitWorkerThreadCount(opts?.threads) || hasExplicitWorkerThreadCount(opts?.nativeThreads);
  if (explicit) return ceiling;
  return mainUtilization >= 0.9 ? NATIVE_WORKER_PILOT_THREADS : ceiling;
}

type NativeWorkerPool = {
  readonly maxThreads?: number;
  run(task: NativeExtractTask | { tasks: NativeExtractTask[] }): Promise<unknown>;
  destroy(): Promise<void>;
};

/**
 * Piscina grows its fixed-size pool as soon as tasks queue. Keep the trial pool and, if the
 * main thread had time to spare, open just the remaining slots in a second pool. This bounds
 * worker startup without shrinking the file pipeline or restarting already warm workers.
 */
class AdaptiveNativeWorkerPool implements NativeWorkerPool {
  private additional: Piscina | undefined;
  private baseline: EventLoopUtilization | undefined;
  private sampleAt = NATIVE_WORKER_WARMUP_TASKS;
  private initialSubmitted = 0;
  private additionalSubmitted = 0;
  private destroyed = false;

  constructor(
    private readonly initial: Piscina,
    private readonly selectLimit: (utilization: number) => number,
    private readonly createPool: (threads: number) => Piscina,
    private readonly report: WorkerPoolReport | undefined,
  ) {}

  get maxThreads(): number {
    return this.initial.maxThreads + (this.additional?.maxThreads ?? 0);
  }

  run(task: NativeExtractTask | { tasks: NativeExtractTask[] }): Promise<unknown> {
    if (this.sampleAt && !this.destroyed && this.initial.completed >= this.sampleAt) {
      if (!this.baseline) {
        this.baseline = performance.eventLoopUtilization();
        this.sampleAt = this.initial.completed + NATIVE_WORKER_SAMPLE_TASKS;
      } else {
        this.sampleAt = 0;
        const utilization = performance.eventLoopUtilization(this.baseline).utilization;
        const spare = this.selectLimit(utilization) - this.initial.maxThreads;
        if (spare > 0) {
          try {
            this.additional = this.createPool(spare);
          } catch (error) {
            if (this.report) this.report.startupError = stringifyUnknown(error);
          }
        }
      }
    }
    const additional = this.additional;
    if (!additional) {
      if (this.sampleAt) this.initialSubmitted++;
      return this.initial.run(task);
    }
    const initial = this.initial;
    const initialThreads = initial.maxThreads;
    const additionalThreads = additional.maxThreads;
    const initialCompleted = initial.completed;
    const additionalCompleted = additional.completed;
    // Include running tasks, not just queued ones. Submissions refused by Piscina do not count
    // as completed, so bound the counters by the slots and queue entries the pool can hold.
    const initialPending = Math.min(this.initialSubmitted - initialCompleted, initialThreads + initial.queueSize);
    const additionalPending = Math.min(
      this.additionalSubmitted - additionalCompleted,
      additionalThreads + additional.queueSize,
    );
    this.initialSubmitted = initialCompleted + initialPending;
    this.additionalSubmitted = additionalCompleted + additionalPending;
    if (initialPending * additionalThreads <= additionalPending * initialThreads) {
      this.initialSubmitted++;
      return initial.run(task);
    }
    this.additionalSubmitted++;
    return additional.run(task);
  }

  async destroy(): Promise<void> {
    // A task submitted from here on must not open a growth pool, because nothing would be left to destroy it.
    this.destroyed = true;
    const initial = this.initial.destroy();
    if (this.additional) await Promise.all([initial, this.additional.destroy()]);
    else await initial;
  }
}

export type WorkerPoolSetupResult = {
  pool: NativeWorkerPool | null;
  report: WorkerPoolReport | undefined;
  startTime: number;
  batchSize: number;
};

export function shouldEnableNativeWorkers(opts: BuildOptions | undefined, fileCount?: number): boolean {
  // Piscina starts a worker eagerly, so even an explicit request needs no pool without work.
  if (fileCount === 0) return false;
  if (!isNativeTreeSitterAvailable()) return false;
  if (opts?.useNativeWorkers === false) return false;
  if (opts?.useNativeWorkers === true) return true;
  return (fileCount ?? 0) >= NATIVE_WORKER_AUTO_FILE_THRESHOLD;
}

/**
 * A setup carrying no pool, for the window before one is created. Teardown accepts it, so the
 * caller can install its `finally` before deciding whether any worker is warranted.
 */
export function emptyWorkerPoolSetup(): WorkerPoolSetupResult {
  return { pool: null, report: undefined, startTime: 0, batchSize: NATIVE_WORKER_BATCH_SIZE };
}

function isSFCFile(filePath: string): boolean {
  return filePath.endsWith(".vue") || filePath.endsWith(".svelte") || filePath.endsWith(".astro");
}

export function isNativeWorkerEligibleFile(
  filePath: string,
  support: LanguageSupport | undefined,
): support is LanguageSupport {
  return !!support && !isSFCFile(filePath) && !isGraphOnlyLanguage(support.id);
}

/**
 * Eligibility never separates C from C++, so this classifies by extension and skips the header
 * sample read that `supportForFile` would perform for every `.h` file in the project.
 */
export function nativeWorkerWork(
  files: readonly string[],
  languageExtensions: LanguageExtensionMap | undefined,
  signatures: ReadonlyMap<string, { size: number }>,
): { fileCount: number; sourceBytes: number } {
  let fileCount = 0;
  let sourceBytes = 0;
  for (const file of files) {
    if (!isNativeWorkerEligibleFile(file, supportForFileWithoutHeaderSample(file, languageExtensions))) continue;
    fileCount++;
    sourceBytes += signatures.get(file)?.size ?? 0;
  }
  return { fileCount, sourceBytes };
}

function buildWorkerTask(
  filePath: string,
  sup: LanguageSupport,
  source?: string,
  includeBloomFilter = false,
  moduleRecord?: ModuleRecordTask,
): NativeExtractTask {
  return {
    filePath,
    languageId: sup.id,
    ...(source !== undefined ? { source, includeSourceInResult: false } : {}),
    ...(includeBloomFilter ? { includeBloomFilter: true } : {}),
    ...(moduleRecord && isModuleRecordLanguage(sup.id) ? { moduleRecord } : {}),
  };
}

function workerResultToPrepared(
  result: NativeExtractResult,
  sup: LanguageSupport,
  filePath: string,
  ownedSource?: string,
): PreparedFileContextWithWorkerBloomFilter {
  const source = result.source ?? ownedSource;
  if (source === undefined) {
    throw new Error(`Native worker omitted source for ${filePath} without caller-owned content.`);
  }
  return {
    file: filePath,
    source,
    sup,
    nativeQueries: result.nativeResults,
    syntaxTree: result.syntaxTree,
    ...(result.fallbackReason ? { nativeFallbackReason: result.fallbackReason } : {}),
    ...(result.error ? { nativeError: result.error } : {}),
    ...(result.bloomFilter ? { workerBloomFilter: result.bloomFilter } : {}),
    ...(result.moduleRecordFallback ? { moduleRecordFallback: result.moduleRecordFallback } : {}),
    ...(result.projectFacts ? { projectFacts: result.projectFacts } : {}),
  };
}

/**
 * Piscina rejects the tasks of a worker that fails, and raises a pool error only for a failure no task was waiting on,
 * such as a worker that died while idle. No file was lost, so the build goes on; the failure is reported like a failed
 * task, with no file.
 */
function recordWorkerPoolError(report: WorkerPoolReport | undefined, error: Error): void {
  if (!report) return;
  report.errors ??= [];
  if (report.errors.length < 20) report.errors.push({ file: "", message: stringifyUnknown(error) });
}

export async function setupWorkerPool(
  opts: BuildOptions | undefined,
  work: { fileCount: number; sourceBytes: number },
  concurrency: number,
): Promise<WorkerPoolSetupResult> {
  const shouldUseWorkers = shouldEnableNativeWorkers(opts, work.fileCount);
  const report: WorkerPoolReport | undefined =
    shouldUseWorkers || opts?.useNativeWorkers !== undefined
      ? {
          enabled: shouldUseWorkers,
          threads: 0,
          tasksSubmitted: 0,
          tasksFailed: 0,
        }
      : undefined;
  let pool: NativeWorkerPool | null = null;
  if (shouldUseWorkers) {
    try {
      // Keep Piscina loading inside the startup error boundary so a failed pool can fall back.
      const { createNativeWorkerPool, resolveNativeWorkerThreadCount } =
        await import("../worker/native-worker-pool.js");
      // shouldEnableNativeWorkers has already resolved the binding on this thread, so the
      // handoff is available here and saves every worker from repeating that resolution.
      const handoff = getNativeWorkerBindingHandoff();
      let workLimit = work.fileCount;
      if (!hasExplicitWorkerThreadCount(opts?.nativeThreads)) {
        const workSizedThreads = Math.max(2, Math.ceil(work.sourceBytes / NATIVE_WORKER_BYTES_PER_THREAD));
        workLimit = Math.min(workLimit, workSizedThreads);
      }
      const requestedThreads = resolveNativeWorkerThreadCount(opts?.nativeThreads);
      const ceiling = Math.min(workLimit, requestedThreads);
      const initialThreads = nativeWorkerThreadLimit(ceiling, work.fileCount, opts);
      const poolOptions = {
        threads: initialThreads,
        maxQueue: Math.max(concurrency, 2 * requestedThreads),
        ...(handoff ? { workerData: { nativeBinding: handoff } } : {}),
        onError: (error: Error) => recordWorkerPoolError(report, error),
        logLevel: opts?.logLevel,
      };
      const initialPool = createNativeWorkerPool(poolOptions);
      pool =
        initialThreads === ceiling
          ? initialPool
          : new AdaptiveNativeWorkerPool(
              initialPool,
              (utilization) => nativeWorkerThreadLimit(ceiling, work.fileCount, opts, utilization),
              (threads) => createNativeWorkerPool({ ...poolOptions, threads }),
              report,
            );
      // The file pipeline can feed the ceiling even before every slot has been opened.
      if (report) report.threads = ceiling;
    } catch (error) {
      pool = null;
      if (report) {
        report.enabled = false;
        report.startupError = stringifyUnknown(error);
      }
    }
  }
  return {
    pool,
    report,
    startTime: pool ? performance.now() : 0,
    batchSize: NATIVE_WORKER_BATCH_SIZE,
  };
}

export async function teardownWorkerPool(
  setup: WorkerPoolSetupResult,
  buildReport: BuildReport | undefined,
): Promise<void> {
  if (setup.pool) {
    if (setup.report) {
      setup.report.threads = setup.pool.maxThreads ?? setup.report.threads;
      setup.report.wallClockMs = Math.round(performance.now() - setup.startTime);
    }
    try {
      await setup.pool.destroy();
    } catch {
      // non-fatal
    }
    setup.pool = null;
  }
  if (buildReport && setup.report) {
    buildReport.workerPool = setup.report;
  }
}

function recordPreparedNativeExecutionOutcome(report: BuildReport | undefined, prepared: PreparedFileContext): void {
  if (isGraphOnlyLanguage(prepared.sup.id)) return;
  recordNativeExecutionOutcome(report, {
    file: prepared.file,
    support: prepared.sup,
    languageId: prepared.sup.id,
    results: prepared.nativeQueries,
    ...(prepared.nativeFallbackReason ? { fallbackReason: prepared.nativeFallbackReason } : {}),
    ...(prepared.nativeError ? { error: prepared.nativeError } : {}),
  });
}

/**
 * The native outcome a module is indexed with. It mirrors what `recordPreparedNativeExecutionOutcome` counts for the
 * file, so a summary read from the modules agrees with the build report: native query results mean native parsed the
 * file, a fallback reason means native skipped it, and graph-only languages are neither.
 */
export function preparedNativeOutcome(
  prepared: Pick<PreparedFileContext, "sup" | "nativeQueries" | "nativeFallbackReason">,
): ModuleIndex["nativeOutcome"] {
  if (isGraphOnlyLanguage(prepared.sup.id)) return undefined;
  if (prepared.nativeQueries) return "used";
  return prepared.nativeFallbackReason ? "skipped" : undefined;
}

function createOversizedNativeSourceSkip(file: string, support: LanguageSupport, source: string): PreparedFileContext {
  const bytes = Buffer.byteLength(source, "utf8");
  return {
    file,
    source,
    sup: support,
    nativeQueries: null,
    nativeFallbackReason: "sourceTooLarge",
    nativeError: `source exceeds native byte limit (${bytes} > ${DEFAULT_NATIVE_SOURCE_MAX_BYTES})`,
  };
}

export async function prepareFileContextForBuild(
  file: string,
  support: LanguageSupport,
  opts: BuildOptions | undefined,
  workerSetup: WorkerPoolSetupResult,
  report: BuildReport | undefined,
  confinedRoot?: string,
  lexicalRoot?: string,
  trustedSource?: string,
  includeBloomFilter?: boolean,
): Promise<PreparedFileContextWithWorkerBloomFilter>;
/** With `moduleRecord`, a worker builds the module record of a file whose language has them. */
export async function prepareFileContextForBuild(
  file: string,
  support: LanguageSupport,
  opts: BuildOptions | undefined,
  workerSetup: WorkerPoolSetupResult,
  report: BuildReport | undefined,
  confinedRoot: string | undefined,
  lexicalRoot: string | undefined,
  trustedSource: string | undefined,
  includeBloomFilter: boolean,
  moduleRecord: ModuleRecordTask | undefined,
): Promise<PreparedBuildFile>;
export async function prepareFileContextForBuild(
  file: string,
  support: LanguageSupport,
  opts: BuildOptions | undefined,
  workerSetup: WorkerPoolSetupResult,
  report: BuildReport | undefined,
  confinedRoot?: string,
  lexicalRoot?: string,
  trustedSource?: string,
  includeBloomFilter = false,
  moduleRecord?: ModuleRecordTask,
): Promise<PreparedBuildFile> {
  const source =
    trustedSource ??
    (confinedRoot ? await readConfinedUtf8File(confinedRoot, lexicalRoot ?? confinedRoot, file) : undefined);
  if (
    source &&
    !isGraphOnlyLanguage(support.id) &&
    Buffer.byteLength(source, "utf8") > DEFAULT_NATIVE_SOURCE_MAX_BYTES
  ) {
    const prepared = createOversizedNativeSourceSkip(file, support, source);
    recordPreparedNativeExecutionOutcome(report, prepared);
    return prepared;
  }
  let prepared: PreparedFileContextWithWorkerBloomFilter;
  if (workerSetup.pool && isNativeWorkerEligibleFile(file, support)) {
    if (workerSetup.report) workerSetup.report.tasksSubmitted++;
    try {
      const workerResult = (await workerSetup.pool.run(
        buildWorkerTask(file, support, source, includeBloomFilter, moduleRecord),
      )) as NativeExtractResult;
      if (workerResult.moduleRecord) {
        const recorded: PreparedModuleRecordFile = {
          file,
          sup: support,
          moduleRecord: decodeModuleRecord(workerResult.moduleRecord),
          ...(workerResult.bloomFilter ? { workerBloomFilter: workerResult.bloomFilter } : {}),
        };
        if (workerSetup.report) workerSetup.report.moduleRecords = (workerSetup.report.moduleRecords ?? 0) + 1;
        // A worker builds a module record only from native query results.
        recordNativeExecutionOutcome(report, { file, support, languageId: support.id, results: recorded.moduleRecord });
        return recorded;
      }
      const needsFrameworkSource = workerResult.fallbackReason === "sourceTooLarge" && isJsTsLanguage(support.id);
      if (needsFrameworkSource) {
        // The worker omits oversized source; the main-thread fallback still needs it for regex-only framework facts.
        prepared = await prepareFileForIndexing(file, opts?.languageExtensions, source, support);
      } else {
        prepared = workerResultToPrepared(workerResult, support, file, source);
      }
    } catch (error) {
      if (isNativeRequiredUnavailableError(error) && error instanceof Error) throw error;
      if (workerSetup.report) workerSetup.report.tasksFailed++;
      if (workerSetup.report) {
        workerSetup.report.errors ??= [];
        if (workerSetup.report.errors.length < 20) {
          workerSetup.report.errors.push({ file, message: stringifyUnknown(error) });
        }
      }
      prepared = await prepareFileForIndexing(file, opts?.languageExtensions, source, support);
    }
  } else {
    prepared = await prepareFileForIndexing(file, opts?.languageExtensions, source, support);
  }
  recordPreparedNativeExecutionOutcome(report, prepared);
  return prepared;
}

/** Uses a worker's facts, or the same extraction tree when workers are disabled or failed. */
export function preparedProjectFileFacts(
  prepared: PreparedFileContextWithWorkerBloomFilter,
): ProjectFileFacts | undefined {
  if (prepared.projectFacts && prepared.syntaxTree) return prepared.projectFacts;
  if (!readsSyntaxTree(prepared.sup.id)) return undefined;
  let tree = prepared.syntaxTree ? new ProjectedSyntaxTree(prepared.source, prepared.syntaxTree) : null;
  if (!tree && prepared.nativeFallbackReason !== "sourceTooLarge") {
    prepared.projectFactsParse ??= attemptParsePreparedFileContext(prepared);
    const parsedTree = prepared.projectFactsParse.parsed?.tree;
    if (parsedTree instanceof ProjectedSyntaxTree) tree = parsedTree;
  }
  if (!tree && prepared.projectFacts) return prepared.projectFacts;
  const facts = collectProjectFileFacts(
    prepared.source,
    prepared.sup.id,
    tree,
    (head, languageId) => parseSyntaxTree(head, supportById(languageId)!).tree,
  );
  if (facts) prepared.projectFacts = facts;
  return facts;
}

/** Project scans also see ignored or out-of-scope files, whose facts need no module or transferred tree. */
export async function readProjectFileFactsWithWorker(
  file: string,
  languageId: string,
  setup: WorkerPoolSetupResult,
  report: BuildReport | undefined,
): Promise<ProjectFileFacts | undefined> {
  const support = supportById(languageId);
  if (!support || !setup.pool) throw new Error("Project facts require an active native worker pool.");
  const degradationFact = indexLanguagePolicyFor(languageId).module?.projectFacts?.degradationFact;
  let result: NativeExtractResult | undefined;
  if (setup.report) setup.report.tasksSubmitted++;
  try {
    result = (await setup.pool.run({
      filePath: file,
      languageId,
      projectFactsOnly: true,
      includeSourceInResult: false,
    })) as NativeExtractResult;
  } catch (error) {
    if (isNativeRequiredUnavailableError(error)) throw error;
    if (setup.report) {
      setup.report.tasksFailed++;
      setup.report.errors ??= [];
      if (setup.report.errors.length < 20) setup.report.errors.push({ file, message: stringifyUnknown(error) });
    }
  }
  if (!result || result.fallbackReason === "unavailable" || result.fallbackReason === "unsupportedLanguage") {
    const prepared = await prepareFileForIndexing(file, undefined, undefined, support);
    const facts = preparedProjectFileFacts(prepared);
    if (degradationFact && !facts?.[degradationFact]) {
      recordParserBackendDegradation(report, {
        file,
        languageId,
        ...(prepared.nativeFallbackReason ? { nativeFallbackReason: prepared.nativeFallbackReason } : {}),
        ...(prepared.nativeError ? { nativeError: prepared.nativeError } : {}),
      });
    }
    return facts;
  }
  if (degradationFact && !result.projectFacts?.[degradationFact]) {
    recordParserBackendDegradation(report, {
      file,
      languageId,
      ...(result.fallbackReason ? { nativeFallbackReason: result.fallbackReason } : {}),
      ...(result.error ? { nativeError: result.error } : {}),
    });
  }
  return result.projectFacts;
}

export async function prepareFileContextsForBuildBatch(
  files: readonly { file: string; support: LanguageSupport }[],
  opts: BuildOptions | undefined,
  workerSetup: WorkerPoolSetupResult,
  report: BuildReport | undefined,
): Promise<PreparedFileContext[]> {
  if (!workerSetup.pool || files.length === 0) {
    const out: PreparedFileContext[] = [];
    for (const entry of files) {
      out.push(await prepareFileContextForBuild(entry.file, entry.support, opts, workerSetup, report));
    }
    return out;
  }

  const results: PreparedFileContext[] = new Array(files.length);
  const batchable: Array<{ index: number; file: string; support: LanguageSupport; task: NativeExtractTask }> = [];
  for (const [index, entry] of files.entries()) {
    if (isSFCFile(entry.file) || isGraphOnlyLanguage(entry.support.id)) {
      results[index] = await prepareFileContextForBuild(entry.file, entry.support, opts, workerSetup, report);
      continue;
    }
    batchable.push({
      index,
      file: entry.file,
      support: entry.support,
      task: buildWorkerTask(entry.file, entry.support),
    });
  }

  for (let offset = 0; offset < batchable.length; offset += workerSetup.batchSize) {
    const slice = batchable.slice(offset, offset + workerSetup.batchSize);
    if (workerSetup.report) workerSetup.report.tasksSubmitted += slice.length;
    let batchResult: NativeExtractBatchResult | undefined;
    let batchError: unknown;
    try {
      batchResult = (await workerSetup.pool.run({
        tasks: slice.map((entry) => entry.task),
      })) as NativeExtractBatchResult;
    } catch (error) {
      batchError = error;
    }
    for (const [index, entry] of slice.entries()) {
      const result = batchResult?.results[index];
      if (batchError !== undefined || result === undefined) {
        const error = batchError ?? new Error("Native worker returned no result for batch task.");
        if (isNativeRequiredUnavailableError(error) && error instanceof Error) throw error;
        if (workerSetup.report) {
          workerSetup.report.tasksFailed++;
          workerSetup.report.errors ??= [];
          if (workerSetup.report.errors.length < 20) {
            workerSetup.report.errors.push({ file: entry.file, message: stringifyUnknown(error) });
          }
        }
        const prepared = await prepareFileForIndexing(entry.file, opts?.languageExtensions, undefined, entry.support);
        recordPreparedNativeExecutionOutcome(report, prepared);
        results[entry.index] = prepared;
        continue;
      }
      const prepared = workerResultToPrepared(result, entry.support, entry.file);
      recordPreparedNativeExecutionOutcome(report, prepared);
      results[entry.index] = prepared;
    }
  }

  return results;
}
