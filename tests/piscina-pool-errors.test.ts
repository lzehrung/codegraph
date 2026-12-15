import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";

import { DestroyTrackingPiscina, listenForPoolErrors } from "../src/worker/piscina-pool-errors.js";

// No worker thread starts: the pool only needs to exist, because the listener reacts to what the pool emits.
function createIdlePool(): DestroyTrackingPiscina {
  return new DestroyTrackingPiscina({ filename: fileURLToPath(import.meta.url), minThreads: 0, maxThreads: 1 });
}

describe("listenForPoolErrors", () => {
  it("hands the error of a live pool to the caller's callback", async () => {
    const pool = createIdlePool();
    const onError = vi.fn();
    listenForPoolErrors(pool, "test", { onError });
    const error = new Error("worker died while idle");

    pool.emit("error", error);

    expect(onError).toHaveBeenCalledExactlyOnceWith(error);
    await pool.destroy();
  });

  it("throws the error of a live pool when no callback takes it", async () => {
    const pool = createIdlePool();
    listenForPoolErrors(pool, "test");
    const error = new Error("worker died while idle");

    expect(() => pool.emit("error", error)).toThrow(error);
    await pool.destroy();
  });

  it("drops the error of a destroyed pool without calling the callback", async () => {
    const pool = createIdlePool();
    const onError = vi.fn();
    listenForPoolErrors(pool, "test", { onError });
    await pool.destroy();

    expect(() => pool.emit("error", new Error("late result"))).not.toThrow();
    expect(onError).not.toHaveBeenCalled();
  });
});
