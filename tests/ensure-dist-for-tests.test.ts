import path from "node:path";
import os from "node:os";
import fsp from "node:fs/promises";
import { describe, expect, test, vi } from "vitest";
import { inspectDistForTests, runEnsureDistForTests } from "../scripts/ensure-dist-for-tests-lib.mjs";

async function createTempRoot(): Promise<string> {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), "dg-dist-check-"));
  await fsp.mkdir(path.join(root, "src"), { recursive: true });
  await fsp.mkdir(path.join(root, "dist"), { recursive: true });
  await fsp.writeFile(path.join(root, "package.json"), "{\n}\n", "utf8");
  await fsp.writeFile(path.join(root, "tsconfig.json"), "{\n}\n", "utf8");
  return root;
}

async function setFileMtime(filePath: string, timestamp: Date, contents = "export const value = 1;\n"): Promise<void> {
  await fsp.writeFile(filePath, contents, "utf8");
  await fsp.utimes(filePath, timestamp, timestamp);
}

async function setFreshnessInputsTimestamp(root: string, timestamp: Date): Promise<void> {
  await fsp.utimes(path.join(root, "package.json"), timestamp, timestamp);
  await fsp.utimes(path.join(root, "tsconfig.json"), timestamp, timestamp);
  await fsp.utimes(path.join(root, "src"), timestamp, timestamp);
}

describe("inspectDistForTests", () => {
  test("should require a build when required dist entries are missing", async () => {
    const root = await createTempRoot();

    try {
      await setFreshnessInputsTimestamp(root, new Date("2026-04-27T12:00:00.000Z"));
      await setFileMtime(path.join(root, "src", "index.ts"), new Date("2026-04-27T12:00:00.000Z"));

      expect(inspectDistForTests(root)).toMatchObject({
        needsBuild: true,
        reason: "missing",
      });
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  test("should require a build when sources are newer than dist artifacts", async () => {
    const root = await createTempRoot();
    const distTime = new Date("2026-04-27T12:00:00.000Z");
    const srcTime = new Date("2026-04-27T12:01:00.000Z");

    try {
      await setFreshnessInputsTimestamp(root, distTime);
      await setFileMtime(path.join(root, "dist", "index.js"), distTime, "export {};\n");
      await setFileMtime(path.join(root, "dist", "cli.js"), distTime, "export {};\n");
      await fsp.mkdir(path.join(root, "dist", "bin"), { recursive: true });
      await setFileMtime(path.join(root, "dist", "bin", "cli.js"), distTime, "export {};\n");
      await setFileMtime(path.join(root, "dist", "bin", "cli-commands.js"), distTime, "export {};\n");
      await setFileMtime(path.join(root, "dist", "bin", "query-index-worker.js"), distTime, "export {};\n");
      await setFileMtime(path.join(root, "dist", "bin", "raw-query-worker.js"), distTime, "export {};\n");
      await setFileMtime(path.join(root, "src", "index.ts"), srcTime);

      expect(inspectDistForTests(root)).toMatchObject({
        needsBuild: true,
        reason: "stale",
      });
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  test("should skip the build when dist artifacts are newer than inputs", async () => {
    const root = await createTempRoot();
    const srcTime = new Date("2026-04-27T12:00:00.000Z");
    const distTime = new Date("2026-04-27T12:01:00.000Z");

    try {
      await setFileMtime(path.join(root, "src", "nested.ts"), srcTime);
      await setFreshnessInputsTimestamp(root, srcTime);
      await setFileMtime(path.join(root, "dist", "index.js"), distTime, "export {};\n");
      await setFileMtime(path.join(root, "dist", "cli.js"), distTime, "export {};\n");
      await fsp.mkdir(path.join(root, "dist", "bin"), { recursive: true });
      await setFileMtime(path.join(root, "dist", "bin", "cli.js"), distTime, "export {};\n");
      await setFileMtime(path.join(root, "dist", "bin", "cli-commands.js"), distTime, "export {};\n");
      await setFileMtime(path.join(root, "dist", "bin", "query-index-worker.js"), distTime, "export {};\n");
      await setFileMtime(path.join(root, "dist", "bin", "raw-query-worker.js"), distTime, "export {};\n");

      expect(inspectDistForTests(root)).toMatchObject({
        needsBuild: false,
        reason: "fresh",
      });
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  test("should require a build when a build script changes after dist was built", async () => {
    const root = await createTempRoot();
    const srcTime = new Date("2026-04-27T12:00:00.000Z");
    const distTime = new Date("2026-04-27T12:01:00.000Z");
    const scriptEditTime = new Date("2026-04-27T12:02:00.000Z");

    try {
      await setFileMtime(path.join(root, "src", "nested.ts"), srcTime);
      await setFreshnessInputsTimestamp(root, srcTime);
      await setFileMtime(path.join(root, "dist", "index.js"), distTime, "export {};\n");
      await setFileMtime(path.join(root, "dist", "cli.js"), distTime, "export {};\n");
      await fsp.mkdir(path.join(root, "dist", "bin"), { recursive: true });
      await setFileMtime(path.join(root, "dist", "bin", "cli.js"), distTime, "export {};\n");
      await setFileMtime(path.join(root, "dist", "bin", "cli-commands.js"), distTime, "export {};\n");
      await setFileMtime(path.join(root, "dist", "bin", "query-index-worker.js"), distTime, "export {};\n");
      await setFileMtime(path.join(root, "dist", "bin", "raw-query-worker.js"), distTime, "export {};\n");

      expect(inspectDistForTests(root)).toMatchObject({ needsBuild: false, reason: "fresh" });

      await fsp.mkdir(path.join(root, "scripts"), { recursive: true });
      await setFileMtime(path.join(root, "scripts", "bundle-cli.mjs"), scriptEditTime, "// edited bundler logic\n");

      expect(inspectDistForTests(root)).toMatchObject({
        needsBuild: true,
        reason: "stale",
      });
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  test("should require a build when native addon inputs change after dist was built", async () => {
    const root = await createTempRoot();
    const srcTime = new Date("2026-04-27T12:00:00.000Z");
    const distTime = new Date("2026-04-27T12:01:00.000Z");
    const nativeEditTime = new Date("2026-04-27T12:02:00.000Z");

    try {
      await setFileMtime(path.join(root, "src", "nested.ts"), srcTime);
      await setFreshnessInputsTimestamp(root, srcTime);
      await setFileMtime(path.join(root, "dist", "index.js"), distTime, "export {};\n");
      await setFileMtime(path.join(root, "dist", "cli.js"), distTime, "export {};\n");
      await fsp.mkdir(path.join(root, "dist", "bin"), { recursive: true });
      await setFileMtime(path.join(root, "dist", "bin", "cli.js"), distTime, "export {};\n");
      await setFileMtime(path.join(root, "dist", "bin", "cli-commands.js"), distTime, "export {};\n");
      await setFileMtime(path.join(root, "dist", "bin", "query-index-worker.js"), distTime, "export {};\n");
      await setFileMtime(path.join(root, "dist", "bin", "raw-query-worker.js"), distTime, "export {};\n");

      expect(inspectDistForTests(root)).toMatchObject({ needsBuild: false, reason: "fresh" });

      await fsp.mkdir(path.join(root, "packages", "codegraph-native", "src"), { recursive: true });
      await setFileMtime(
        path.join(root, "packages", "codegraph-native", "src", "lib.rs"),
        nativeEditTime,
        "// edited native source\n",
      );

      expect(inspectDistForTests(root)).toMatchObject({
        needsBuild: true,
        reason: "stale",
      });
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });
});
describe("ensure-dist-for-tests wrapper", () => {
  test("does not spawn a build when dist is fresh", () => {
    const spawn = vi.fn();
    const result = runEnsureDistForTests("/repo", {
      inspect: () => ({ needsBuild: false, reason: "fresh" }),
      spawnSyncImpl: spawn,
    });
    expect(result).toBe(0);
    expect(spawn).not.toHaveBeenCalled();
  });

  test("returns a nonzero build status and reports stale dist", () => {
    const warn = vi.fn();
    const spawn = vi.fn().mockReturnValue({ status: 7 });
    const result = runEnsureDistForTests("/repo", {
      inspect: () => ({ needsBuild: true, reason: "stale" }),
      spawnSyncImpl: spawn,
      logger: { warn },
      platform: "linux",
    });
    expect(result).toBe(7);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("stale"));
    expect(spawn).toHaveBeenCalledWith("npm", ["run", "build"], expect.objectContaining({ shell: false }));
  });

  test("surfaces spawn errors and enables the Windows shell", () => {
    const failure = new Error("spawn failed");
    const spawn = vi.fn().mockReturnValue({ status: null, error: failure });
    expect(() =>
      runEnsureDistForTests("C:/repo", {
        inspect: () => ({ needsBuild: true, reason: "missing" }),
        spawnSyncImpl: spawn,
        platform: "win32",
      }),
    ).toThrow(failure);
    expect(spawn).toHaveBeenCalledWith("npm", ["run", "build"], expect.objectContaining({ shell: true }));
  });
});
