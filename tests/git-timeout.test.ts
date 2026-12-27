import { afterEach, describe, expect, it } from "vitest";
import os from "node:os";
import path from "node:path";
import fsp from "node:fs/promises";

import { analyzeArchitectureDrift } from "../src/drift/git.js";
import { getDiff } from "../src/impact/providers/base.js";
import { buildReviewReport } from "../src/review.js";
import {
  DEFAULT_GIT_TIMEOUT_MS,
  getGitHead,
  isGitRepo,
  isGitTimeoutError,
  runGit,
  setGitExecutableForTests,
} from "../src/util/git.js";
import { runGit as runRealGitHelper } from "./helpers/git.js";

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitForPidExit(pid: number, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!pidAlive(pid)) return true;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  return !pidAlive(pid);
}

afterEach(() => {
  setGitExecutableForTests(null);
});

describe("bounded Git execution", () => {
  it("documents the default timeout used to unbound hung helpers", () => {
    expect(DEFAULT_GIT_TIMEOUT_MS).toBe(30_000);
  });

  it("classifies Git timeout errors without treating ordinary Git failures as timeouts", () => {
    expect(isGitTimeoutError(new Error("git ls-files -z failed in /repo: timed out after 30000ms"))).toBe(true);
    expect(isGitTimeoutError(new Error("git ls-files -z failed in /repo: not a git repository"))).toBe(false);
  });

  it("terminates a hung fake Git child and rejects within the controlled timeout", async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-git-timeout-"));
    let childPid: number | undefined;
    const timeoutMs = 250;
    const started = Date.now();

    setGitExecutableForTests(process.execPath);
    try {
      await expect(
        runGit(root, ["-e", "setInterval(() => {}, 1000)"], {
          timeoutMs,
          onSpawn: (child) => {
            childPid = child.pid;
          },
        }),
      ).rejects.toThrow(/timed out after 250ms/i);

      const elapsed = Date.now() - started;
      expect(elapsed).toBeGreaterThanOrEqual(timeoutMs - 50);
      expect(elapsed).toBeLessThan(timeoutMs + 5_000);
      expect(childPid).toEqual(expect.any(Number));
      expect(await waitForPidExit(childPid!, 5_000)).toBe(true);
    } finally {
      if (childPid && pidAlive(childPid)) {
        try {
          process.kill(childPid, "SIGKILL");
        } catch {
          // ignore cleanup races
        }
      }
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it.each(["diff", "cat-file", "clone", "rev-parse", "checkout"])(
    "bounds a hung %s from impact, review or drift",
    async (command) => {
      const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-git-consumer-timeout-"));
      const pidFile = path.join(root, "pid");
      const script = path.join(root, "git.cjs");
      try {
        runRealGitHelper(root, ["init"]);
        await fsp.writeFile(path.join(root, "a.ts"), "export const a = 1;\n");
        runRealGitHelper(root, ["add", "a.ts"]);
        runRealGitHelper(root, ["commit", "-m", "initial"]);
        if (command === "cat-file") {
          runRealGitHelper(root, ["mv", "a.ts", "renamed.ts"]);
          runRealGitHelper(root, ["commit", "-m", "rename"]);
        }
        await fsp.writeFile(
          script,
          [
            'const { spawnSync } = require("node:child_process");',
            'const fs = require("node:fs");',
            "const args = process.argv.slice(2);",
            `if (args[0] === ${JSON.stringify(command)}) {`,
            `  fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));`,
            '  process.on("SIGTERM", () => {});',
            '  process.stderr.write("waiting for test helper\\n");',
            "  setInterval(() => {}, 1000);",
            "} else {",
            '  process.exitCode = spawnSync("git", args, { stdio: "inherit", windowsHide: true }).status ?? 1;',
            "}",
          ].join("\n"),
        );
        setGitExecutableForTests(process.execPath, [script], 0.01);
        const expectedMs = command === "rev-parse" ? 300 : 3_000;
        const timeout = `timed out after ${expectedMs}ms`;
        if (command === "diff") {
          await expect(getDiff({ provider: "git", cwd: root, base: "HEAD", head: "WORKTREE" })).rejects.toThrow(
            timeout,
          );
        } else if (command === "cat-file") {
          await expect(
            buildReviewReport(root, { gitBase: "HEAD~1", gitHead: "HEAD", cache: "off", threads: 1 }),
          ).rejects.toThrow(timeout);
        } else {
          await expect(analyzeArchitectureDrift(root, { base: "HEAD" })).rejects.toThrow(timeout);
        }
        const childPid = Number(await fsp.readFile(pidFile, "utf8"));
        expect(pidAlive(childPid)).toBe(false);
      } finally {
        await fsp.rm(root, { recursive: true, force: true });
      }
    },
  );

  it("finishes a streaming impact diff that exceeds the ordinary Git budget", async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-git-slow-diff-"));
    try {
      const script = path.join(root, "git.cjs");
      await fsp.writeFile(
        script,
        [
          'process.stdout.write("diff --git a/one.ts b/one.ts\\n--- a/one.ts\\n+++ b/one.ts\\n");',
          'setTimeout(() => process.stdout.write("@@ -1 +1 @@\\n-before\\n+after\\n"), 600);',
        ].join("\n"),
      );
      setGitExecutableForTests(process.execPath, [script], 0.01);
      await expect(runGit(root, ["diff"])).rejects.toThrow("timed out after 300ms");
      await expect(getDiff({ provider: "git", cwd: root, base: "HEAD", head: "WORKTREE" })).resolves.toMatchObject({
        files: [{ path: "one.ts", kind: "modified", hunks: [{ lines: ["-before", "+after"] }] }],
      });
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it("keeps the original import of an exact rename when cat-file writes more than 64 KiB of warnings", async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-git-batch-stderr-"));
    try {
      runRealGitHelper(root, ["init"]);
      await fsp.writeFile(path.join(root, "lib.ts"), "export const lib = 1;\n");
      await fsp.writeFile(path.join(root, "consumer.ts"), 'import { lib } from "./lib";\nexport const seen = lib;\n');
      runRealGitHelper(root, ["add", "."]);
      runRealGitHelper(root, ["commit", "-m", "initial"]);
      await fsp.mkdir(path.join(root, "moved"));
      runRealGitHelper(root, ["mv", "consumer.ts", "moved/consumer.ts"]);
      runRealGitHelper(root, ["commit", "-m", "move"]);
      const script = path.join(root, "git.cjs");
      await fsp.writeFile(
        script,
        [
          'const { spawnSync } = require("node:child_process");',
          "const args = process.argv.slice(2);",
          'if (args[0] === "cat-file") process.stderr.write("warning!\\n".repeat(10_000));',
          'process.exitCode = spawnSync("git", args, { stdio: "inherit", windowsHide: true }).status ?? 1;',
        ].join("\n"),
      );
      setGitExecutableForTests(process.execPath, [script]);
      const report = await buildReviewReport(root, { gitBase: "HEAD~1", gitHead: "HEAD", cache: "off", threads: 1 });
      expect(report.status).toBe("ok");
      expect(report.graphDelta).toContainEqual({
        from: "consumer.ts",
        to: { type: "file", path: "lib.ts" },
        raw: "./lib",
      });
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it("preserves ordinary Git success paths under the bounded runner", async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-git-ok-"));
    try {
      runRealGitHelper(root, ["init"]);
      runRealGitHelper(root, ["config", "user.email", "test@example.com"]);
      runRealGitHelper(root, ["config", "user.name", "Test"]);
      await fsp.writeFile(path.join(root, "README.md"), "hello\n", "utf8");
      runRealGitHelper(root, ["add", "README.md"]);
      runRealGitHelper(root, ["commit", "-m", "init"]);

      expect(await isGitRepo(root)).toBe(true);
      const head = await getGitHead(root);
      expect(head).toMatch(/^[0-9a-f]{40}$/i);

      const { stdout } = await runGit(root, ["rev-parse", "--is-inside-work-tree"]);
      expect(stdout.trim()).toBe("true");
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });
});
