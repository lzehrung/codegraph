import { spawnSync } from "node:child_process";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";

import { isNativeTreeSitterAvailable } from "../src/native/tree-sitter-native.js";

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const builtPool = path.join(rootDir, "dist", "worker", "native-worker-pool.js");
const builtWorkers = path.join(rootDir, "dist", "indexer", "build-workers.js");

const ROUNDS = 300;

// Piscina destroys a pool by terminating every worker thread, including one that is still loading its module. On
// Node 22.16 that aborted the whole process (`FATAL ERROR: v8::Module::IsGraphAsync must be used on an instantiated
// module`), so the pool runs in a process of its own here: in a test worker, the abort would end the worker.
// The delays are real on purpose. The race is between the teardown and the startup of operating system threads, which
// no fake clock reaches, and it only shows when the teardown lands in a short part of that startup. Where that part
// lies depends on the machine, so the rounds measure the startup first and spread the teardown over all of it.
const script = `
import { performance } from "node:perf_hooks";
import { setTimeout as sleep } from "node:timers/promises";
import { createNativeWorkerPool } from ${JSON.stringify(pathToFileURL(builtPool).href)};

let startupMs = 0;
for (let warmup = 0; warmup < 3; warmup += 1) {
  const pool = createNativeWorkerPool({ threads: 1 });
  const started = performance.now();
  await pool.run({ tasks: [] });
  startupMs = performance.now() - started;
  await pool.destroy();
}

for (let round = 0; round < ${ROUNDS}; round += 1) {
  const pool = createNativeWorkerPool({ threads: 2 });
  const tasks = [0, 1].map(() => pool.run({ tasks: [] }).catch(() => undefined));
  await sleep(Math.round((startupMs * (round % 30)) / 30));
  await pool.destroy();
  await Promise.all(tasks);
}
console.log("all pools destroyed");
`;

describe("worker pool teardown", () => {
  it("survives a pool that is destroyed while its worker threads are still starting", () => {
    expect(fs.existsSync(builtPool), "run `npm run build` first").toBe(true);

    const result = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
      windowsHide: true,
      cwd: rootDir,
      encoding: "utf8",
      timeout: 120_000,
    });

    expect(result.stderr).not.toMatch(/FATAL ERROR/);
    expect(result.signal).toBeNull();
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("all pools destroyed");
  }, 150_000);
});

const BUSY_POOL_ROUNDS = 20;
const BUSY_POOL_BLOCK_MS = 200;

// A build that stops while its workers are parsing destroys its pool with tasks in flight. Piscina forgets those tasks
// when it destroys a pool, but a result a worker had already posted still reaches the pool afterwards, and Piscina
// raises it as an `error` event: an uncaught exception unless the pool listens for it. Whether a result is late
// depends on how the main thread is scheduled, so each round blocks the main thread between the submissions and the
// teardown. The workers finish their tasks meanwhile, and their results are late in every round on any machine.
function busyPoolScript(taskFile: string): string {
  return `
import { Piscina } from "piscina";
import { setupWorkerPool, teardownWorkerPool } from ${JSON.stringify(pathToFileURL(builtWorkers).href)};

let poolErrors = 0;
const emit = Piscina.prototype.emit;
Piscina.prototype.emit = function (event, ...args) {
  if (event === "error") poolErrors += 1;
  return emit.call(this, event, ...args);
};

const task = { filePath: ${JSON.stringify(taskFile)}, languageId: "ts" };
const work = { fileCount: 64, sourceBytes: 2_600_000 };
const block = new Int32Array(new SharedArrayBuffer(4));

for (let round = 0; round < ${BUSY_POOL_ROUNDS}; round += 1) {
  const setup = await setupWorkerPool({}, work);
  const pool = setup.pool;
  if (!pool) throw new Error("Native workers did not start.");
  // One finished batch starts every worker, so the burst below is parsed while the main thread is blocked.
  await Promise.all(Array.from({ length: 12 }, () => pool.run(task)));
  const inflight = Array.from({ length: 21 }, () => pool.run(task).catch(() => undefined));
  Atomics.wait(block, 0, 0, ${BUSY_POOL_BLOCK_MS});
  await teardownWorkerPool(setup, undefined);
  await Promise.all(inflight);
}
console.log(JSON.stringify({ poolErrors }));
`;
}

describe.runIf(isNativeTreeSitterAvailable())("busy worker pool teardown", () => {
  it("survives tearing down a pool while its workers' results are still queued", async () => {
    expect(fs.existsSync(builtWorkers), "run `npm run build` first").toBe(true);
    const scratch = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-pool-busy-teardown-"));
    try {
      const taskFile = path.join(scratch, "file.ts");
      await fsp.writeFile(taskFile, `export const value = 1;\n/*${"x".repeat(40 * 1024)}*/\n`, "utf8");

      const result = spawnSync(process.execPath, ["--input-type=module", "-e", busyPoolScript(taskFile)], {
        windowsHide: true,
        cwd: rootDir,
        encoding: "utf8",
        timeout: 120_000,
      });

      expect(result.stderr).not.toMatch(/Unexpected message from Worker/);
      expect(result.signal).toBeNull();
      expect(result.status).toBe(0);
      const outcome: { poolErrors: number } = JSON.parse(result.stdout.trim().split("\n").pop() ?? "");
      // Piscina did raise late results, so the pool handled them rather than never receiving any.
      expect(outcome.poolErrors).toBeGreaterThan(0);
    } finally {
      await fsp.rm(scratch, { recursive: true, force: true });
    }
  }, 150_000);
});
