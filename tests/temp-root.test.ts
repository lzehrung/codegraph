import { execFileSync } from "node:child_process";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { mkTmpDir } from "./helpers/filesystem.js";
import setupTempRoot, { removeAbandonedRunRoots } from "./setup/temp-root.js";

const RUN_ROOT_NAME = /^cg-t\d+-[A-Za-z0-9]{6}$/;

describe("per-run temporary directory", () => {
  it("contains the files of this worker and of the processes it starts", () => {
    const childTemp = execFileSync(process.execPath, ["-p", "require('node:os').tmpdir()"], {
      encoding: "utf8",
      windowsHide: true,
    }).trim();

    expect(path.basename(os.tmpdir())).toMatch(RUN_ROOT_NAME);
    expect(childTemp).toBe(os.tmpdir());
  });

  it("points the user state and cache folders below the run root", () => {
    for (const name of ["LOCALAPPDATA", "XDG_STATE_HOME", "XDG_CACHE_HOME"]) {
      expect(path.dirname(process.env[name] ?? "")).toBe(os.tmpdir());
    }
  });

  it("deletes everything a run left behind and restores the variables", async () => {
    const outer = os.tmpdir();
    const outerLocalAppData = process.env.LOCALAPPDATA;
    const teardown = setupTempRoot();
    const runRoot = os.tmpdir();
    const leftover = await mkTmpDir("leftover-");
    await fsp.writeFile(path.join(leftover, "file.txt"), "content");
    expect(path.dirname(leftover)).toBe(runRoot);
    expect(path.dirname(process.env.LOCALAPPDATA ?? "")).toBe(runRoot);

    teardown();

    expect(os.tmpdir()).toBe(outer);
    expect(process.env.LOCALAPPDATA).toBe(outerLocalAppData);
    await expect(fsp.access(runRoot)).rejects.toThrow();
  });

  it("keeps the directory on request", async () => {
    vi.stubEnv("CODEGRAPH_KEEP_TEST_TEMP", "1");
    onTestFinished(() => void vi.unstubAllEnvs());
    vi.spyOn(console, "log").mockImplementationOnce(() => undefined);
    const teardown = setupTempRoot();
    const runRoot = os.tmpdir();

    teardown();

    await expect(fsp.access(runRoot)).resolves.toBeUndefined();
  });

  it("removes only the directories of ended runs", async () => {
    const directory = await mkTmpDir("sweep-");
    const names = ["cg-t101-abcdef", "cg-t202-abcdef", "cg-t101-short", "cg-other-abcdef", "my-cg-t101-abcdef"];
    for (const name of names) await fsp.mkdir(path.join(directory, name, "nested"), { recursive: true });

    removeAbandonedRunRoots(directory, (pid) => pid === 202);

    expect((await fsp.readdir(directory)).sort()).toEqual(names.slice(1).sort());
  });
});
