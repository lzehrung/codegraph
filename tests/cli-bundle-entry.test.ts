import { describe, it, expect } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/client";
import { mkTmpDirSync } from "./helpers/filesystem.js";
import { createStdioTransport } from "./helpers/stdio.js";
import { NATIVE_WORKER_AUTO_BYTES, NATIVE_WORKER_AUTO_FILE_THRESHOLD } from "../src/indexer/build-workers.js";
import { isNativeTreeSitterAvailable } from "../src/native/tree-sitter-native.js";
import { useTypeScriptEngine } from "./helpers/engine.js";

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const bundledCli = path.join(rootDir, "dist", "bin", "cli.js");
const bundledCommands = path.join(rootDir, "dist", "bin", "cli-commands.js");
const bundledRawQueryWorker = path.join(rootDir, "dist", "bin", "raw-query-worker.js");
const unbundledCli = path.join(rootDir, "dist", "cli.js");

function run(entry: string, args: string[], cwd: string = rootDir, env: NodeJS.ProcessEnv = process.env) {
  return spawnSync(process.execPath, [entry, ...args], {
    windowsHide: true,
    cwd,
    encoding: "utf8",
    env,
    maxBuffer: 32 * 1024 * 1024,
  });
}

describe("bundled CLI entry", () => {
  it("ships an ESM bin entry that matches unbundled --version", () => {
    expect(fs.existsSync(bundledCli)).toBe(true);
    expect(fs.existsSync(bundledRawQueryWorker)).toBe(true);
    expect(fs.existsSync(unbundledCli)).toBe(true);

    const bundled = run(bundledCli, ["--version"]);
    const unbundled = run(unbundledCli, ["--version"]);

    expect(bundled.status).toBe(0);
    expect(unbundled.status).toBe(0);
    expect(bundled.stdout).toBe(unbundled.stdout);
  });

  it("produces identical orient --json output for a tiny fixture", () => {
    const fixtureRoot = fs.mkdtempSync(path.join(os.tmpdir(), "codegraph-bundle-test-"));
    try {
      fs.writeFileSync(path.join(fixtureRoot, "package.json"), JSON.stringify({ name: "bundle-test", type: "module" }));
      fs.mkdirSync(path.join(fixtureRoot, "src"), { recursive: true });
      fs.writeFileSync(path.join(fixtureRoot, "src", "main.ts"), "export const ok = true;\n");

      const bundled = run(bundledCli, ["orient", "--root", fixtureRoot, "--budget", "small", "--json"]);
      const unbundled = run(unbundledCli, ["orient", "--root", fixtureRoot, "--budget", "small", "--json"]);

      expect(bundled.status, bundled.stderr).toBe(0);
      expect(unbundled.status, unbundled.stderr).toBe(0);
      expect(bundled.stdout).toBe(unbundled.stdout);
      expect(bundled.stdout.length).toBeGreaterThan(20);
    } finally {
      fs.rmSync(fixtureRoot, { recursive: true, force: true });
    }
  });

  it("loads externalized installer dependencies from the bundled entry", () => {
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "codegraph-bundle-install-"));
    try {
      const env = {
        ...process.env,
        HOME: homeDir,
        USERPROFILE: homeDir,
        XDG_CONFIG_HOME: path.join(homeDir, ".config"),
      };
      const bundled = run(bundledCli, ["install", "--target", "cursor", "--dry-run", "--json"], rootDir, env);

      expect(bundled.status, bundled.stderr).toBe(0);
      expect(JSON.parse(bundled.stdout)).toMatchObject({
        dryRun: true,
        targets: ["cursor"],
      });
    } finally {
      fs.rmSync(homeDir, { recursive: true, force: true });
    }
  });

  it("ships the startup code, the commands and each worker as one self-contained file", () => {
    const binDir = path.dirname(bundledCli);
    const outputs = fs
      .readdirSync(binDir)
      .filter((name) => name.endsWith(".js"))
      .sort();
    // An upgrade can replace these files under a running MCP server, so no command may load a further chunk later.
    expect(outputs).toEqual(["cli-commands.js", "cli.js", "query-index-worker.js", "raw-query-worker.js"]);
    expect(fs.readFileSync(bundledCommands, "utf8")).toContain("query-index-worker.js");
  });

  it("keeps a leading shebang so package managers can exec the bin directly", () => {
    // `node entry.js` ignores a missing shebang; npm/pnpm bin links do not.
    // Guard against the createRequire banner (or future banners) displacing it.
    const firstLine = fs.readFileSync(bundledCli, "utf8").split(/\r?\n/, 1)[0] ?? "";
    expect(firstLine).toBe("#!/usr/bin/env node");
  });

  it("serves MCP from the bundled entry as from the unbundled one", async () => {
    const root = mkTmpDirSync("codegraph-bundle-mcp-");
    fs.writeFileSync(path.join(root, "main.ts"), "export function start(): void {}\n");
    const session = async (entry: string) => {
      // The legacy negotiation is the `initialize` handshake.
      const client = new Client(
        { name: "bundle-consumer", version: "1.0.0" },
        { versionNegotiation: { mode: "legacy" } },
      );
      const transport = createStdioTransport({
        command: process.execPath,
        args: [entry, "mcp", "serve", "--stdio", "--root", root, "--no-warmup", "--no-watch"],
        stderr: "pipe",
      });
      try {
        await client.connect(transport);
        const result = await client.callTool({ name: "goto", arguments: { handle: "main.ts::start" } });
        return { server: client.getServerVersion(), capabilities: client.getServerCapabilities(), result };
      } finally {
        await client.close();
        // The stdio process is a bridge to an owner process that would outlive the test.
        const stopped = run(unbundledCli, ["server", "stop", "--root", root]);
        expect(stopped.status, stopped.stderr).toBe(0);
      }
    };

    const bundled = await session(bundledCli);

    expect(bundled.result.isError).not.toBe(true);
    expect(JSON.stringify(bundled.result.content)).toContain("main.ts");
    expect(bundled).toEqual(await session(unbundledCli));
  }, 60_000);
  // Dist must exist before worker-pool assertions are trusted: resolveNativeWorkerPath falls
  // back to dist/worker/native-extract-worker.js, and a bare vitest run does not build it.
  it.runIf(isNativeTreeSitterAvailable() && fs.existsSync(bundledCli))(
    "starts a Piscina pool from the built bundle and submits native extract work",
    () => {
      useTypeScriptEngine("native workers");
      expect(fs.existsSync(path.join(rootDir, "dist", "worker", "native-extract-worker.js"))).toBe(true);

      const fixtureRoot = fs.mkdtempSync(path.join(os.tmpdir(), "codegraph-bundle-workers-"));
      const reportFile = path.join(fixtureRoot, "report.json");
      try {
        fs.writeFileSync(
          path.join(fixtureRoot, "package.json"),
          JSON.stringify({ name: "bundle-workers", type: "module" }),
        );
        for (let index = 0; index < NATIVE_WORKER_AUTO_FILE_THRESHOLD; index += 1) {
          const padding = `/*${"x".repeat(NATIVE_WORKER_AUTO_BYTES / NATIVE_WORKER_AUTO_FILE_THRESHOLD)}*/`;
          const source = `<?php function value${index}() { return ${index}; }\n${padding}\n`;
          fs.writeFileSync(path.join(fixtureRoot, `file-${index}.php`), source);
        }

        const bundled = run(bundledCli, [
          "index",
          "--root",
          fixtureRoot,
          "--cache",
          "off",
          "--report-file",
          reportFile,
        ]);
        expect(bundled.status, bundled.stderr || bundled.stdout).toBe(0);

        const report = JSON.parse(fs.readFileSync(reportFile, "utf8")) as {
          index?: {
            workerPool?: {
              enabled?: boolean;
              threads?: number;
              tasksSubmitted?: number;
              startupError?: string;
            };
            timings?: { parseMs?: number };
          };
        };
        const workerPool = report.index?.workerPool;
        expect(workerPool?.startupError).toBeUndefined();
        expect(workerPool?.enabled).toBe(true);
        expect(workerPool?.threads ?? 0).toBeGreaterThanOrEqual(1);
        expect(workerPool?.tasksSubmitted ?? 0).toBeGreaterThan(0);
      } finally {
        fs.rmSync(fixtureRoot, { recursive: true, force: true });
      }
    },
    60_000,
  );
});
