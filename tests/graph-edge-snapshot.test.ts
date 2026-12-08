import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { createTempRootRegistry } from "./helpers/filesystem.js";

const rootDir = path.resolve(fileURLToPath(new URL("..", import.meta.url)));
const script = path.join(rootDir, "scripts", "graph-edge-snapshot.mjs");
const roots = createTempRootRegistry();
afterEach(async () => {
  await roots.cleanup();
});

function runSnapshot(args: string[]) {
  return spawnSync(process.execPath, [script, ...args], { cwd: rootDir, encoding: "utf8", windowsHide: true });
}

function snapshotFiles(directory: string) {
  return new Map(
    fs
      .readdirSync(directory)
      .sort()
      .map((name) => [name, fs.readFileSync(path.join(directory, name))]),
  );
}

describe("graph edge snapshot --dist", () => {
  it("records the same bytes from an explicit dist as from the checkout's default dist", async () => {
    const defaultOutput = await roots.create("cg-graph-default-");
    const explicitOutput = await roots.create("cg-graph-dist-");
    const defaultRun = runSnapshot(["--dir", defaultOutput]);
    expect(defaultRun.status, defaultRun.stderr).toBe(0);
    const explicitRun = runSnapshot(["--dir", explicitOutput, "--dist", path.join(rootDir, "dist")]);
    expect(explicitRun.status, explicitRun.stderr).toBe(0);

    const expected = snapshotFiles(defaultOutput);
    expect(expected.size).toBeGreaterThan(1);
    expect(snapshotFiles(explicitOutput)).toEqual(expected);
  }, 300_000);

  it("names a dist path without a build and fails before indexing or writing", async () => {
    const scratch = await roots.create("cg-graph-missing-dist-");
    const missingDist = path.join(scratch, "missing", "dist");
    const output = path.join(scratch, "edges");
    const result = runSnapshot(["--dir", output, "--dist", missingDist]);

    expect(result.status).toBe(1);
    expect(result.stderr).toContain(`--dist ${missingDist} has no built Codegraph`);
    expect(result.stdout).not.toContain("Indexing");
    expect(fs.existsSync(output)).toBe(false);
  });
});
