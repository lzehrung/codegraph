import { performance } from "node:perf_hooks";
import { setExportCutObserver } from "../indexer/export-cut-observer.js";
import type { DetailedGraphReuseRecord, DetailedGraphShadowRecord } from "./detailed-graph-shadow-record.js";

/**
 * Debug-only measurements of the detailed symbol graph build, read by `scripts/benchmarks/profile-operation.mjs`. Each
 * build, snapshot load, and snapshot write checks its environment flags once; with them unset nothing is allocated and
 * nothing else is called.
 *
 * - `CODEGRAPH_DEBUG_DETAILED_GRAPH_TIMINGS=1`: CPU and wall time per build stage, wall time per per-file pass summed
 *   over files, wall time per file, the persisted snapshot's load and write, and what each session build reused.
 * - `CODEGRAPH_DEBUG_EXPORT_CUTS=1`: `resolveExport` walks that a repeated module visit cut short, per build stage, the
 *   distinct root lookups that cut one, and the files whose per-file passes cut one.
 *
 * Records collect here until `takeDetailedGraphDebugRecords` returns them. Concurrent builds mix their measurements.
 */

const TIMINGS_FLAG = "CODEGRAPH_DEBUG_DETAILED_GRAPH_TIMINGS";
const EXPORT_CUTS_FLAG = "CODEGRAPH_DEBUG_EXPORT_CUTS";

export type DetailedGraphStage =
  | "setup"
  | "base"
  | "files"
  | "kotlinProperties"
  | "pythonReceivers"
  | "typeScriptOverloads"
  | "memberIdentities"
  | "inheritedSignatures"
  | "receiverEdges"
  | "aliasReconciliation"
  | "implementations";

/** Per-file work between two laps. `other` is a file's time outside the named laps: skipped files and failures. */
export type DetailedGraphPass =
  | "parse"
  | "scope"
  | "aliases"
  | "declarations"
  | "preload"
  | "beforeModule"
  | "functionBodies"
  | "ownership"
  | "inheritance"
  | "afterModule"
  | "pythonReceivers"
  | "other";

export type DetailedGraphTiming = { cpuMs: number; wallMs: number };

export type DetailedGraphExportCuts = {
  /** Cut walks. */
  events: number;
  /** Distinct root lookups (file and exported name) with at least one cut walk. */
  roots: number;
  byStage: Partial<Record<DetailedGraphStage, number>>;
  /** Files whose per-file passes cut a walk, in build order. */
  files: string[];
};

export type DetailedGraphBuildCounts = {
  nodes: number;
  edges: number;
  receiverCandidates: number;
  callableReceiverCandidates: number;
  pythonInstanceReceivers: number;
  nodeAliases: number;
};

export type DetailedGraphBuildRecord = DetailedGraphBuildCounts & {
  kind: "build";
  /** Modules the per-file loop visited, skipped ones included. */
  files: number;
  stages?: Partial<Record<DetailedGraphStage, DetailedGraphTiming>>;
  /** Wall milliseconds per pass, summed over files. */
  passes?: Partial<Record<DetailedGraphPass, number>>;
  fileWallMs?: Record<string, number>;
  exportCuts?: DetailedGraphExportCuts;
};

export type DetailedGraphSnapshotRecord =
  | { kind: "snapshot-write"; encodeMs: number; writeMs: number; bytes: number }
  | { kind: "snapshot-load"; wallMs: number; hit: boolean };

export type DetailedGraphDebugRecord =
  | DetailedGraphBuildRecord
  | DetailedGraphSnapshotRecord
  | DetailedGraphReuseRecord
  | DetailedGraphShadowRecord;

const records: DetailedGraphDebugRecord[] = [];

/** Returns and clears the records collected since the previous call. */
export function takeDetailedGraphDebugRecords(): DetailedGraphDebugRecord[] {
  return records.splice(0);
}

/** Keeps one shadow comparison (`detailed-graph-shadow.ts`), which runs only while its own debug flag is set. */
export function pushDetailedGraphShadowRecord(record: DetailedGraphShadowRecord): void {
  records.push(record);
}

/** Keeps what one session build reused (`detailed-graph-reuse.ts`) while timings are on. */
export function pushDetailedGraphReuseRecord(record: DetailedGraphReuseRecord): void {
  if (flagSet(TIMINGS_FLAG)) records.push(record);
}

function flagSet(name: string): boolean {
  return process.env[name] === "1";
}

function round(value: number): number {
  return Math.round(value * 100) / 100;
}

/** One build's measurements. The build calls it only through optional chaining, so a build without flags pays nothing. */
export class DetailedGraphBuildDebug {
  private stage: DetailedGraphStage = "setup";
  private stageWall = performance.now();
  private stageCpu = process.cpuUsage();
  private readonly stages: Partial<Record<DetailedGraphStage, DetailedGraphTiming>> = {};
  private readonly passes: Partial<Record<DetailedGraphPass, number>> = {};
  private readonly fileWallMs: Record<string, number> = {};
  private files = 0;
  private file: string | undefined;
  private fileStart = 0;
  private lapStart = 0;
  private fileCut = false;
  private readonly cuts: DetailedGraphExportCuts | undefined;
  private readonly cutRoots = new Set<string>();
  private closed = false;

  constructor(
    private readonly timings: boolean,
    countCuts: boolean,
  ) {
    this.cuts = countCuts ? { events: 0, roots: 0, byStage: {}, files: [] } : undefined;
    if (countCuts)
      setExportCutObserver((rootFileKey, rootExportedName) => this.recordCut(rootFileKey, rootExportedName));
  }

  /** Ends the current stage and starts `next`. */
  enterStage(next: DetailedGraphStage): void {
    this.closeFile();
    this.recordStage();
    this.stage = next;
  }

  /** Starts the per-file work of `file` and ends the previous file's. */
  beginFile(file: string): void {
    this.closeFile();
    this.files += 1;
    this.file = file;
    this.fileCut = false;
    if (!this.timings) return;
    this.fileStart = performance.now();
    this.lapStart = this.fileStart;
  }

  /** Charges the current file's time since its previous lap to `pass`. */
  lap(pass: DetailedGraphPass): void {
    if (!this.timings) return;
    const now = performance.now();
    this.passes[pass] = (this.passes[pass] ?? 0) + (now - this.lapStart);
    this.lapStart = now;
  }

  finish(counts: DetailedGraphBuildCounts): void {
    this.closeFile();
    this.recordStage();
    const record: DetailedGraphBuildRecord = {
      kind: "build",
      files: this.files,
      ...counts,
    };
    if (this.timings) {
      const passes: Partial<Record<DetailedGraphPass, number>> = {};
      for (const [pass, wallMs] of Object.entries(this.passes) as Array<[DetailedGraphPass, number]>) {
        passes[pass] = round(wallMs);
      }
      record.stages = this.stages;
      record.passes = passes;
      record.fileWallMs = this.fileWallMs;
    }
    if (this.cuts) record.exportCuts = this.cuts;
    records.push(record);
    this.close();
  }

  /** Removes the cut observer. A build that throws closes here without a record; safe to call more than once. */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    if (this.cuts) setExportCutObserver(undefined);
  }

  private recordStage(): void {
    if (!this.timings) return;
    const now = performance.now();
    const cpu = process.cpuUsage(this.stageCpu);
    this.stages[this.stage] = { cpuMs: round((cpu.user + cpu.system) / 1000), wallMs: round(now - this.stageWall) };
    this.stageWall = now;
    this.stageCpu = process.cpuUsage();
  }

  private closeFile(): void {
    const file = this.file;
    if (file === undefined) return;
    this.file = undefined;
    if (this.fileCut) this.cuts?.files.push(file);
    if (!this.timings) return;
    const now = performance.now();
    this.passes.other = (this.passes.other ?? 0) + (now - this.lapStart);
    this.fileWallMs[file] = round((this.fileWallMs[file] ?? 0) + (now - this.fileStart));
  }

  private recordCut(rootFileKey: string, rootExportedName: string): void {
    const cuts = this.cuts;
    if (!cuts) return;
    cuts.events += 1;
    cuts.byStage[this.stage] = (cuts.byStage[this.stage] ?? 0) + 1;
    const root = `${rootFileKey}\0${rootExportedName}`;
    if (!this.cutRoots.has(root)) {
      this.cutRoots.add(root);
      cuts.roots += 1;
    }
    if (this.file !== undefined) this.fileCut = true;
  }
}

/** The measurements of one build, or `undefined` when neither flag is set. */
export function startDetailedGraphDebug(): DetailedGraphBuildDebug | undefined {
  const timings = flagSet(TIMINGS_FLAG);
  const countCuts = flagSet(EXPORT_CUTS_FLAG);
  if (!timings && !countCuts) return undefined;
  return new DetailedGraphBuildDebug(timings, countCuts);
}

export class SnapshotWriteTimer {
  private readonly start = performance.now();
  private encodedAt: number | undefined;

  encoded(): void {
    this.encodedAt = performance.now();
  }

  written(bytes: number): void {
    const now = performance.now();
    const encodedAt = this.encodedAt ?? now;
    records.push({
      kind: "snapshot-write",
      encodeMs: round(encodedAt - this.start),
      writeMs: round(now - encodedAt),
      bytes,
    });
  }
}

/** A timer for one snapshot write, or `undefined` when timings are off. */
export function startSnapshotWriteTimer(): SnapshotWriteTimer | undefined {
  return flagSet(TIMINGS_FLAG) ? new SnapshotWriteTimer() : undefined;
}

export class SnapshotLoadTimer {
  private readonly start = performance.now();

  finish(hit: boolean): void {
    records.push({ kind: "snapshot-load", wallMs: round(performance.now() - this.start), hit });
  }
}

/** A timer for one snapshot load, or `undefined` when timings are off. */
export function startSnapshotLoadTimer(): SnapshotLoadTimer | undefined {
  return flagSet(TIMINGS_FLAG) ? new SnapshotLoadTimer() : undefined;
}
