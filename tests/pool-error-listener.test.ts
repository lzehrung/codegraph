import { spawnSync } from "node:child_process";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const builtQueryIndexPool = path.join(rootDir, "dist", "agent", "query-index", "worker-pool.js");
const builtRawQueryPool = path.join(rootDir, "dist", "sqlite", "raw-query-worker-pool.js");

const FILE_COUNT = 40;
const BLOCK_MS = 500;

// A pool that is destroyed while a worker has already posted a result gets one more message afterwards: Piscina has
// forgotten the task, so it raises that message as an `error` event, and an `error` event that nobody listens for
// ends the process. Whether a result is late depends on how the main thread is scheduled, so each script blocks the
// main thread after a worker started its task and tears the pool down before the main thread reads the result. The
// worker finishes meanwhile, and its result is late on any machine. A worker that started while the main thread was
// blocked would not run yet, so each script warms the worker first. Each pool runs in a process of its own, because an
// unhandled error ends the process that holds the pool.
const commonScript = `
import { Piscina } from "piscina";

let poolErrors = 0;
const emit = Piscina.prototype.emit;
Piscina.prototype.emit = function (event, ...args) {
  if (event === "error") poolErrors += 1;
  return emit.call(this, event, ...args);
};
const block = new Int32Array(new SharedArrayBuffer(4));
const run = Piscina.prototype.run;
`;

// A task of the batch fails once a worker is warm and the others are submitted. The batch then ends with the pool still
// holding work, which the batch destroys.
function queryIndexScript(projectRoot: string): string {
  return `${commonScript}
const { prepareQueryIndexFilesInWorker } = await import(${JSON.stringify(pathToFileURL(builtQueryIndexPool).href)});

let calls = 0;
let warm;
Piscina.prototype.run = function (...args) {
  calls += 1;
  if (calls === 1) {
    warm = run.apply(this, args);
    return warm;
  }
  const isLast = calls === ${FILE_COUNT};
  return warm.then(() => {
    run.apply(this, args).catch(() => undefined);
    if (!isLast) return new Promise(() => undefined);
    Atomics.wait(block, 0, 0, ${BLOCK_MS});
    void this.destroy();
    throw new Error("a worker task failed");
  });
};

const files = Array.from({ length: ${FILE_COUNT} }, (_, index) => ({
  relativePath: "file" + index + ".ts",
  sourceIdentity: "identity",
}));
const prepared = await prepareQueryIndexFilesInWorker(${JSON.stringify(projectRoot)}, files);
await new Promise((resolve) => setTimeout(resolve, 300));
console.log(JSON.stringify({ poolErrors, prepared: prepared?.length ?? null }));
`;
}

// The caller cancels the query once the worker has the answer ready. The pool drops the task and the worker, and the
// answer arrives afterwards.
function rawQueryScript(databasePath: string): string {
  return `${commonScript}
import { DatabaseSync } from "node:sqlite";
const { runRawSqlQueryInWorker, SqliteQueryCancelledError } = await import(${JSON.stringify(pathToFileURL(builtRawQueryPool).href)});

const database = new DatabaseSync(${JSON.stringify(databasePath)});
database.exec("CREATE TABLE t (x INTEGER); INSERT INTO t VALUES (1);");
database.close();

const controller = new AbortController();
Piscina.prototype.run = async function (task, options) {
  await run.call(this, task);
  const pending = run.call(this, task, options);
  pending.catch(() => undefined);
  Atomics.wait(block, 0, 0, ${BLOCK_MS});
  controller.abort();
  return await pending;
};

const task = {
  outputPath: ${JSON.stringify(databasePath)},
  sql: "SELECT x FROM t",
  params: [],
  maxRows: 10,
  maxBytes: undefined,
  maxCellBytes: undefined,
};
let cancelled = false;
try {
  await runRawSqlQueryInWorker(task, 60_000, controller.signal);
} catch (error) {
  cancelled = error instanceof SqliteQueryCancelledError;
}
await new Promise((resolve) => setTimeout(resolve, 300));
console.log(JSON.stringify({ poolErrors, cancelled }));
`;
}

function runInChildProcess(script: string): {
  stderr: string;
  signal: NodeJS.Signals | null;
  status: number | null;
  stdout: string;
} {
  return spawnSync(process.execPath, ["--input-type=module", "-e", script], {
    windowsHide: true,
    cwd: rootDir,
    encoding: "utf8",
    timeout: 120_000,
  });
}

function lastJsonLine<T>(stdout: string): T {
  return JSON.parse(stdout.trim().split("\n").pop() ?? "") as T;
}

describe("pool teardown with a late worker result", () => {
  it("lets the query-index pool end a batch whose worker result is late", async () => {
    expect(fs.existsSync(builtQueryIndexPool), "run `npm run build` first").toBe(true);
    const scratch = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-query-index-pool-teardown-"));
    try {
      for (let index = 0; index < FILE_COUNT; index += 1) {
        await fsp.writeFile(path.join(scratch, `file${index}.ts`), `export const value${index} = ${index};\n`);
      }

      const result = runInChildProcess(queryIndexScript(scratch));

      expect(result.stderr).not.toMatch(/Unexpected message from Worker/);
      expect(result.signal).toBeNull();
      expect(result.status).toBe(0);
      const outcome = lastJsonLine<{ poolErrors: number; prepared: number | null }>(result.stdout);
      // Piscina did raise the late result, so the pool handled it rather than never receiving one. The batch still
      // prepares every file, in the process, after a worker task failed.
      expect(outcome.poolErrors).toBeGreaterThan(0);
      expect(outcome.prepared).toBe(FILE_COUNT);
    } finally {
      await fsp.rm(scratch, { recursive: true, force: true });
    }
  }, 150_000);

  it("lets the raw-query pool end a query that is cancelled while its answer is late", async () => {
    expect(fs.existsSync(builtRawQueryPool), "run `npm run build` first").toBe(true);
    const scratch = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-raw-query-pool-teardown-"));
    try {
      const result = runInChildProcess(rawQueryScript(path.join(scratch, "graph.sqlite")));

      expect(result.stderr).not.toMatch(/Unexpected message from Worker/);
      expect(result.signal).toBeNull();
      expect(result.status).toBe(0);
      const outcome = lastJsonLine<{ poolErrors: number; cancelled: boolean }>(result.stdout);
      expect(outcome.poolErrors).toBeGreaterThan(0);
      expect(outcome.cancelled).toBe(true);
    } finally {
      await fsp.rm(scratch, { recursive: true, force: true });
    }
  }, 150_000);
});
