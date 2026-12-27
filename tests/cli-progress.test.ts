import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { createCliProgressHandler, runWithCliRuntime } from "../src/cli/context.js";
import { createCliProgressDisplay, resolveCliProgressPresentation } from "../src/cli/progress.js";
import { buildProjectIndex } from "../src/index.js";
import * as configModule from "../src/config.js";
import { captureCli } from "./helpers/cli.js";
import { cacheFolder } from "./helpers/engine.js";
import { runGit } from "./helpers/git.js";

describe("CLI index progress", () => {
  it.each([
    ["auto", true, true, "interactive"],
    ["auto", false, false, "log"],
    ["always", true, true, "interactive"],
    ["always", false, false, "log"],
    ["never", true, true, "off"],
    ["auto", true, false, "log"],
  ] as const)("resolves %s policy for terminal capabilities", (policy, stderrIsTTY, controlSequences, expected) => {
    expect(
      resolveCliProgressPresentation({
        policy,
        stderrIsTTY,
        terminalSupportsControlSequences: controlSequences,
      }),
    ).toBe(expected);
  });

  it("delays automatic redirected progress and emits a heartbeat for slow index work", async () => {
    const chunks: string[] = [];
    vi.useFakeTimers();

    try {
      const display = createCliProgressDisplay({
        presentation: "log",
        write: (chunk) => chunks.push(chunk),
        delayMs: 1_000,
      });
      display.update({
        type: "progress",
        phase: "start",
        mode: "check",
        message: "Checking project index",
        current: 0,
        total: 10,
      });
      await vi.advanceTimersByTimeAsync(999);
      expect(chunks).toEqual([]);

      await vi.advanceTimersByTimeAsync(1_001);
      expect(chunks.join("")).toContain("[Progress] Checking project index.");
      expect(chunks.join("")).toContain("[Progress] Checking project index: 0/10 files.");

      display.update({
        type: "progress",
        phase: "complete",
        mode: "check",
        message: "Index checked",
        current: 10,
        total: 10,
        elapsedMs: 2_000,
      });
      expect(chunks.join("")).toContain("[Progress] Checked project index: 10 files in 2.0s.");
    } finally {
      vi.useRealTimers();
    }
  });

  it("renders stable discovery activity without rendering file messages", () => {
    const chunks: string[] = [];
    const display = createCliProgressDisplay({ presentation: "log", write: (chunk) => chunks.push(chunk) });
    display.update({
      type: "progress",
      phase: "start",
      mode: "check",
      message: "Checking project index",
      current: 0,
      total: 0,
    });
    display.update({
      type: "progress",
      phase: "update",
      mode: "check",
      message: "Discovering source files",
      activity: "Discovering source files",
      current: 0,
      total: 0,
    });
    display.update({
      type: "progress",
      phase: "update",
      mode: "check",
      message: "Checking source file paths",
      activity: "Checking source file paths",
      current: 100,
      total: 200,
    });
    display.update({
      type: "progress",
      phase: "update",
      mode: "build",
      message: "Indexed /private/project/secret.ts",
      current: 1,
      total: 1,
    });
    const output = chunks.join("");
    expect(output).toContain("[Progress] Discovering source files.\n");
    expect(output).toMatch(/\[Progress\] Checking source file paths: 100\/200 files\. \(\d+(\.\d+)?(ms|s)\)\n/);
    expect(output).not.toContain("0 files processed.\n");
    expect(output).not.toContain("secret.ts");
  });

  it("omits unknown counts from discovery activity heartbeats", async () => {
    const chunks: string[] = [];
    vi.useFakeTimers();

    try {
      const display = createCliProgressDisplay({ presentation: "log", write: (chunk) => chunks.push(chunk) });
      display.update({
        type: "progress",
        phase: "start",
        mode: "check",
        message: "Checking project index",
        current: 0,
        total: 0,
      });
      display.update({
        type: "progress",
        phase: "update",
        mode: "check",
        message: "Discovering source files",
        activity: "Discovering source files",
        current: 0,
        total: 0,
      });
      await vi.advanceTimersByTimeAsync(1_000);

      const output = chunks.join("");
      expect(output).toMatch(
        /^\[Progress\] Checking project index\.\n\[Progress\] Discovering source files\.\n\[Progress\] Discovering source files\. \(\d+(\.\d+)?(ms|s)\)\n$/,
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    ["a single file", 1, "0/1 file", "1 file"],
    ["multiple files", 2, "0/2 files", "2 files"],
    ["an unknown total", 0, "0 files processed", "no files"],
  ] as const)("renders %s correctly in log mode", async (_description, total, progressCount, completionCount) => {
    const chunks: string[] = [];
    vi.useFakeTimers();

    try {
      const display = createCliProgressDisplay({
        presentation: "log",
        write: (chunk) => chunks.push(chunk),
      });
      display.update({
        type: "progress",
        phase: "start",
        mode: "build",
        message: "Building project index",
        current: 0,
        total,
      });
      await vi.advanceTimersByTimeAsync(1_000);
      display.update({
        type: "progress",
        phase: "complete",
        mode: "build",
        message: "Index ready",
        current: total,
        total,
      });

      const output = chunks.join("");
      const prefix = `[Progress] Building project index.\n[Progress] Building project index: ${progressCount}. (`;
      const suffix = `)\n[Progress] Built project index: ${completionCount}.\n`;
      expect(output.startsWith(prefix)).toBe(true);
      expect(output.endsWith(suffix)).toBe(true);
      expect(output.slice(prefix.length, output.length - suffix.length)).toMatch(/^\d+(\.\d+)?(ms|s)$/);
      if (!total) expect(output).not.toContain("0/0");
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    ["a single file", 1, "0/1 file", "1 file"],
    ["multiple files", 2, "0/2 files", "2 files"],
    ["an unknown total", 0, "0 files processed", "no files"],
  ] as const)("renders %s correctly in interactive mode", (_description, total, progressCount, completionCount) => {
    const chunks: string[] = [];
    const display = createCliProgressDisplay({
      presentation: "interactive",
      write: (chunk) => chunks.push(chunk),
    });

    display.update({
      type: "progress",
      phase: "start",
      mode: "build",
      message: "Building project index",
      current: 0,
      total,
    });
    display.update({
      type: "progress",
      phase: "complete",
      mode: "build",
      message: "Index ready",
      current: total,
      total,
    });

    const output = chunks.join("");
    const prefix = `\r\u001b[2KBuilding project index... - ${progressCount} (`;
    const suffix = `)\r\u001b[2KBuilt project index: ${completionCount}.\n`;
    expect(output.startsWith(prefix)).toBe(true);
    expect(output.endsWith(suffix)).toBe(true);
    expect(output.slice(prefix.length, output.length - suffix.length)).toMatch(/^\d+(\.\d+)?(ms|s)$/);
    if (!total) expect(output).not.toContain("0/0");
  });

  it("omits unknown counts from interactive discovery activity", async () => {
    const chunks: string[] = [];
    vi.useFakeTimers();

    try {
      const display = createCliProgressDisplay({ presentation: "interactive", write: (chunk) => chunks.push(chunk) });
      display.update({
        type: "progress",
        phase: "start",
        mode: "check",
        message: "Checking project index",
        current: 0,
        total: 0,
      });
      display.update({
        type: "progress",
        phase: "update",
        mode: "check",
        message: "Discovering source files",
        activity: "Discovering source files",
        current: 0,
        total: 0,
      });
      await vi.advanceTimersByTimeAsync(100);

      expect(chunks.join("")).toContain("\r\u001b[2KDiscovering source files... \\");
      expect(chunks.join("")).not.toContain("0 files processed");
    } finally {
      vi.useRealTimers();
    }
  });

  it("repaints an interactive display when the activity changes, without waiting for the refresh timer", () => {
    const chunks: string[] = [];
    vi.useFakeTimers();

    try {
      const display = createCliProgressDisplay({ presentation: "interactive", write: (chunk) => chunks.push(chunk) });
      display.update({
        type: "progress",
        phase: "start",
        mode: "check",
        message: "Scoring candidate pairs",
        activity: "Scoring candidate pairs",
        current: 0,
        total: 100,
        unit: "pair",
      });
      chunks.length = 0;

      // The next stage runs without yielding, so no timer fires until it ends: the change has to paint now.
      display.update({
        type: "progress",
        phase: "update",
        mode: "check",
        message: "Grouping duplicate findings",
        activity: "Grouping duplicate findings",
        current: 0,
        total: 0,
      });
      const painted = chunks.join("");
      expect(painted.startsWith("\r\u001b[2KGrouping duplicate findings... ")).toBe(true);
      expect(painted).toMatch(/Grouping duplicate findings\.\.\. [-\\|/] \(\d+ms\)$/);

      // A new count for the same activity waits for the timer, so a busy stage does not flood the terminal.
      chunks.length = 0;
      display.update({
        type: "progress",
        phase: "update",
        mode: "check",
        message: "Grouping duplicate findings",
        activity: "Grouping duplicate findings",
        current: 5,
        total: 10,
      });
      expect(chunks).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps the display delay when the activity changes before anything was shown", async () => {
    const chunks: string[] = [];
    vi.useFakeTimers();

    try {
      const display = createCliProgressDisplay({
        presentation: "interactive",
        write: (chunk) => chunks.push(chunk),
        delayMs: 1_000,
      });
      display.update({
        type: "progress",
        phase: "start",
        mode: "check",
        message: "Finding candidate pairs",
        activity: "Finding candidate pairs",
        current: 0,
        total: 0,
      });
      await vi.advanceTimersByTimeAsync(500);
      display.update({
        type: "progress",
        phase: "update",
        mode: "check",
        message: "Scoring candidate pairs",
        activity: "Scoring candidate pairs",
        current: 0,
        total: 0,
      });
      expect(chunks).toEqual([]);

      await vi.advanceTimersByTimeAsync(500);
      expect(chunks.join("")).toContain("Scoring candidate pairs... ");
      expect(chunks.join("")).not.toContain("Finding candidate pairs");

      chunks.length = 0;
      display.update({
        type: "progress",
        phase: "update",
        mode: "check",
        message: "Grouping duplicate findings",
        activity: "Grouping duplicate findings",
        current: 0,
        total: 0,
      });
      expect(chunks.join("")).toContain("Grouping duplicate findings... ");
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not write file paths in interactive mode", () => {
    const chunks: string[] = [];
    const display = createCliProgressDisplay({ presentation: "interactive", write: (chunk) => chunks.push(chunk) });

    display.update({
      type: "progress",
      phase: "start",
      mode: "build",
      message: "Building project index",
      current: 0,
      total: 2,
    });
    display.update({
      type: "progress",
      phase: "update",
      mode: "build",
      message: "Indexed /private/project/secret.ts",
      current: 1,
      total: 2,
    });
    display.update({
      type: "progress",
      phase: "complete",
      mode: "build",
      message: "Index ready",
      current: 2,
      total: 2,
    });

    expect(chunks.join("")).not.toContain("secret.ts");
  });

  it("does not render negative elapsed time", () => {
    const chunks: string[] = [];
    const display = createCliProgressDisplay({
      presentation: "log",
      write: (chunk) => chunks.push(chunk),
    });

    display.update({
      type: "progress",
      phase: "start",
      mode: "build",
      message: "Building project index",
      current: 0,
      total: 1,
    });
    display.update({
      type: "progress",
      phase: "complete",
      mode: "build",
      message: "Index ready",
      current: 1,
      total: 1,
      elapsedMs: -1_000,
    });

    expect(chunks.join("")).toBe(
      "[Progress] Building project index.\n[Progress] Built project index: 1 file in 0ms.\n",
    );
  });

  it("uses newline-delimited output without control sequences in log mode", () => {
    const chunks: string[] = [];
    const display = createCliProgressDisplay({ presentation: "log", write: (chunk) => chunks.push(chunk) });

    display.update({
      type: "progress",
      phase: "start",
      mode: "update",
      message: "Updating project index",
      current: 0,
      total: 1,
    });
    display.update({
      type: "progress",
      phase: "update",
      mode: "update",
      message: "Indexed main.ts",
      current: 1,
      total: 1,
    });
    display.update({
      type: "progress",
      phase: "complete",
      mode: "update",
      message: "Index ready",
      current: 3,
      total: 3,
      elapsedMs: 25,
    });

    const output = chunks.join("");
    expect(output).toContain("[Progress] Updating project index.\n");
    expect(output).toMatch(/\[Progress\] 1 file processed\. \(\d+(\.\d+)?(ms|s)\)\n/);
    expect(output).toContain("[Progress] Updated project index: 3 files in 25ms.\n");
    expect(output).not.toContain("\u001b[");
    expect(output).not.toContain("\r");
  });

  it("renders truthful index-check progress for warm cache validation", () => {
    const chunks: string[] = [];
    const display = createCliProgressDisplay({ presentation: "log", write: (chunk) => chunks.push(chunk) });

    display.update({
      type: "progress",
      phase: "start",
      mode: "check",
      message: "Checking project index",
      current: 0,
      total: 0,
    });
    display.update({
      type: "progress",
      phase: "complete",
      mode: "check",
      message: "Checked project index",
      current: 2,
      total: 2,
      elapsedMs: 125,
    });

    expect(chunks.join("")).toBe(
      "[Progress] Checking project index.\n[Progress] Checked project index: 2 files in 125ms.\n",
    );
  });

  it("does not render delayed automatic progress when the CLI runtime fails quickly", async () => {
    const chunks: string[] = [];

    await expect(
      runWithCliRuntime(
        {
          stderr: (chunk) => chunks.push(chunk),
          stderrIsTTY: () => true,
          terminalSupportsControlSequences: () => true,
        },
        async () => {
          const progress = createCliProgressHandler("auto");
          if (!progress) throw new Error("Expected interactive progress");
          progress({
            type: "progress",
            phase: "start",
            mode: "build",
            message: "Building project index",
            current: 0,
            total: 1,
          });
          throw new Error("synthetic build failure");
        },
      ),
    ).rejects.toThrow("synthetic build failure");

    expect(chunks).toEqual([]);
  });

  it("keeps fast automatic redirected JSON commands quiet", async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "codegraph-cli-progress-"));
    await fsp.writeFile(path.join(root, "main.ts"), "export const value = 1;\n", "utf8");

    try {
      const interactive = await captureCli(["orient", "--root", root, "--cache", "off", "--json"], {
        stderrIsTTY: true,
        terminalSupportsControlSequences: true,
      });
      expect(() => JSON.parse(interactive.stdout)).not.toThrow();
      expect(interactive.stderr).toBe("");

      const redirected = await captureCli(["orient", "--root", root, "--cache", "off", "--json"]);
      expect(() => JSON.parse(redirected.stdout)).not.toThrow();
      expect(redirected.stderr).toBe("");

      const forced = await captureCli(["orient", "--root", root, "--cache", "off", "--json", "--progress"]);
      expect(forced.stderr).toContain("[Progress]");
      expect(forced.stderr).not.toContain("\u001b[");
      expect(() => JSON.parse(forced.stdout)).not.toThrow();
      expect(forced.stdout).not.toContain("[Progress]");

      const suppressed = await captureCli(["orient", "--root", root, "--cache", "off", "--json", "--no-progress"], {
        stderrIsTTY: true,
        terminalSupportsControlSequences: true,
      });
      expect(suppressed.stderr).toBe("");
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it("does not claim index work while project config loading is delayed", async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "codegraph-cli-config-progress-"));
    await fsp.writeFile(path.join(root, "main.ts"), "export const value = 1;\n", "utf8");
    const enteredConfigLoad = Promise.withResolvers<void>();
    const releaseConfigLoad = Promise.withResolvers<void>();
    const loadCodegraphConfig = configModule.loadCodegraphConfig;
    const configSpy = vi.spyOn(configModule, "loadCodegraphConfig").mockImplementation(async (projectRoot) => {
      enteredConfigLoad.resolve();
      await releaseConfigLoad.promise;
      return await loadCodegraphConfig(projectRoot);
    });
    let liveStderr = "";
    vi.useFakeTimers();

    try {
      const resultPromise = captureCli(["index", "--root", root, "--cache", "off"], {
        stderrIsTTY: true,
        terminalSupportsControlSequences: true,
        onStderr: (chunk) => {
          liveStderr += chunk;
        },
      });
      await enteredConfigLoad.promise;
      await vi.advanceTimersByTimeAsync(100);
      expect(liveStderr).not.toContain("Preparing project index");
      expect(liveStderr).not.toContain("Building project index");

      vi.useRealTimers();
      releaseConfigLoad.resolve();
      const result = await resultPromise;
      expect(result.stderr).toBe("");
    } finally {
      releaseConfigLoad.resolve();
      vi.useRealTimers();
      configSpy.mockRestore();
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it("reports real index work and honors progress policy", async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "codegraph-cli-real-progress-"));
    await fsp.writeFile(path.join(root, "main.ts"), "export const value = 1;\n", "utf8");

    try {
      // The display opens after a second. On a busy machine this build can take longer.
      vi.useFakeTimers({ toFake: ["setTimeout"] });
      const interactive = await captureCli(["index", "--root", root, "--cache", "off"], {
        stderrIsTTY: true,
        terminalSupportsControlSequences: true,
        progressPreparationDelayMs: 0,
      }).finally(() => vi.useRealTimers());
      expect(interactive.stderr).not.toContain("Preparing project index");
      expect(interactive.stderr).toBe("");

      // Cache-off builds are hermetic: the prior call did not persist a manifest,
      // so every invocation reports a fresh build.
      const forced = await captureCli(["index", "--root", root, "--cache", "off", "--progress"], {
        progressPreparationDelayMs: 0,
      });
      expect(forced.stderr).not.toContain("Preparing project index");
      expect(forced.stderr).toContain("[Progress] Building project index.");

      const suppressed = await captureCli(["index", "--root", root, "--cache", "off", "--no-progress"], {
        stderrIsTTY: true,
        terminalSupportsControlSequences: true,
        progressPreparationDelayMs: 0,
      });
      expect(suppressed.stderr).toBe("");

      const directGraph = await captureCli(["graph", "--root", root, "--json"], {
        stderrIsTTY: true,
        terminalSupportsControlSequences: true,
        progressPreparationDelayMs: 0,
      });
      expect(directGraph.stderr).not.toContain("project index");
      expect(() => JSON.parse(directGraph.stdout)).not.toThrow();

      const plainFile = await captureCli(["file", "main.ts", "--root", root, "--json"], {
        stderrIsTTY: true,
        terminalSupportsControlSequences: true,
        progressPreparationDelayMs: 0,
      });
      expect(plainFile.stderr).not.toContain("project index");
      expect(() => JSON.parse(plainFile.stdout)).not.toThrow();

      const graphFile = await captureCli(
        ["file", "main.ts", "--root", root, "--json", "--include-graph-context", "--cache", "off"],
        {
          stderrIsTTY: true,
          terminalSupportsControlSequences: true,
          progressPreparationDelayMs: 0,
        },
      );
      expect(graphFile.stderr).not.toContain("Preparing project index");
      expect(graphFile.stderr).not.toContain("project index");
      expect(() => JSON.parse(graphFile.stdout)).not.toThrow();

      const pathSearch = await captureCli(["search", "main", "--root", root, "--mode", "path", "--json"], {
        stderrIsTTY: true,
        terminalSupportsControlSequences: true,
        progressPreparationDelayMs: 0,
      });
      expect(pathSearch.stderr).not.toContain("project index");
      expect(() => JSON.parse(pathSearch.stdout)).not.toThrow();

      const textSearch = await captureCli(["search", "value", "--root", root, "--mode", "text", "--json"], {
        stderrIsTTY: true,
        terminalSupportsControlSequences: true,
        progressPreparationDelayMs: 0,
      });
      expect(textSearch.stderr).not.toContain("Preparing project index");
      expect(() => JSON.parse(textSearch.stdout)).not.toThrow();
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it("reports index checks without build/update progress for representative warm cache hits", async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "codegraph-cli-warm-progress-"));
    const file = path.join(root, "main.ts");
    await fsp.writeFile(file, "export const value = 1;\n", "utf8");

    try {
      await captureCli(["orient", "--root", root, "--cache", "disk", "--json"], {
        stderrIsTTY: true,
        terminalSupportsControlSequences: true,
      });

      const commands = [
        ["orient", "--root", root, "--cache", "disk", "--json", "--progress"],
        ["inspect", "--root", root, "--cache", "disk", "--json", "--progress"],
        ["search", "value", "--root", root, "--cache", "disk", "--mode", "text", "--json", "--progress"],
        ["symbols", "value", "--root", root, "--cache", "disk", "--json", "--progress"],
      ];

      for (const command of commands) {
        const cached = await captureCli(command, { progressPreparationDelayMs: 0 });
        expect(() => JSON.parse(cached.stdout)).not.toThrow();
        expect(cached.stderr, command.join(" ")).toContain("Checking project index");
        expect(cached.stderr, command.join(" ")).toContain("Checked project index");
        expect(cached.stderr, command.join(" ")).not.toContain("Preparing project index");
        expect(cached.stderr, command.join(" ")).not.toContain("Updating project index");
        expect(cached.stderr, command.join(" ")).not.toContain("Building project index");
      }
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it.each([
    ["inspect", "child"],
    ["hotspots", "child"],
    ["inspect", "--include-glob", "src/**"],
    ["hotspots", "--include-glob", "src/**"],
    ["inspect", "--ignore-glob", "outside.ts"],
    ["hotspots", "--ignore-glob", "outside.ts"],
  ] as const)("%s keeps a %s query separate from the shared project cache", async (command, scope, glob?) => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), `codegraph-cli-${command}-child-snapshot-`));
    const srcDir = path.join(root, "src");
    const sourceFile = path.join(srcDir, "a.ts");
    await fsp.mkdir(srcDir, { recursive: true });
    await fsp.writeFile(sourceFile, "import { b } from './b';\nexport const a = b;\n", "utf8");
    await fsp.writeFile(path.join(srcDir, "b.ts"), "export const b = 1;\n", "utf8");
    await fsp.writeFile(
      path.join(root, "outside.ts"),
      "import { a } from './src/a';\nexport const outside = a;\n",
      "utf8",
    );
    runGit(root, ["init"]);
    runGit(root, ["add", "."]);
    runGit(root, ["commit", "-m", "initial"]);

    const filters = scope === "child" ? [srcDir] : [scope, glob!];
    const commandArgs = (cache: "off" | "disk", progress = false): string[] => [
      command,
      "--root",
      root,
      ...filters,
      "--limit",
      "10",
      "--cache",
      cache,
      "--json",
      ...(progress ? ["--progress"] : []),
    ];
    const cacheDir = cacheFolder(root);
    const manifestPath = path.join(cacheDir, "manifest.json");
    const readCache = async () =>
      await Promise.all(
        ["manifest.json", "project-index-snapshot.json"].map((file) => fsp.readFile(path.join(cacheDir, file), "utf8")),
      );

    try {
      await buildProjectIndex(root, { cache: "disk" });
      const saved = await readCache();
      const cold = await captureCli(commandArgs("off"));

      const scopedReport = path.join(root, ".codegraph", "scoped-report.json");
      const firstArgs = commandArgs("disk", true);
      if (command === "inspect") firstArgs.push("--report-file", scopedReport);
      const firstWarm = await captureCli(firstArgs, { progressPreparationDelayMs: 0 });
      const secondWarm = await captureCli(commandArgs("disk", true), { progressPreparationDelayMs: 0 });

      expect(await readCache()).toEqual(saved);
      if (command === "inspect") {
        expect(JSON.parse(await fsp.readFile(scopedReport, "utf8"))).toMatchObject({
          index: { files: { total: 2, parsed: 2 } },
        });
      }
      expect(firstWarm.stdout).toBe(cold.stdout);
      expect(secondWarm.stdout).toBe(firstWarm.stdout);
      expect(firstWarm.stderr).toContain("[Progress] Building project index.");
      expect(firstWarm.stderr).toContain("[Progress] Built project index: 2 files");
      expect(firstWarm.stderr).not.toContain("Index cache: manifest=");
      expect(firstWarm.stderr).not.toContain("Checked project index");
      const reportFile = path.join(root, ".codegraph", "reopen.json");
      const reloaded = await captureCli(["index", "--root", root, "--json", "--report-file", reportFile]);
      expect(reloaded.exitCode).toBeUndefined();
      expect(JSON.parse(await fsp.readFile(reportFile, "utf8"))).toMatchObject({
        index: { files: { total: 3, parsed: 0 } },
      });
      if (scope !== "child") return;
      const legacyManifest = JSON.parse(await fsp.readFile(manifestPath, "utf8")) as {
        buildOptions?: { nativeRuntimeFingerprint?: string };
      };
      if (!legacyManifest.buildOptions) throw new Error("Expected persisted build options");
      delete legacyManifest.buildOptions.nativeRuntimeFingerprint;
      await fsp.writeFile(manifestPath, JSON.stringify(legacyManifest), "utf8");
      const legacyCache = await readCache();
      const reopened = await captureCli(commandArgs("disk", true), { progressPreparationDelayMs: 0 });
      expect(reopened.stdout).toBe(firstWarm.stdout);

      await fsp.writeFile(sourceFile, "export const a = 2;\n", "utf8");
      const stale = await captureCli(commandArgs("disk", true), { progressPreparationDelayMs: 0 });
      expect(await readCache()).toEqual(legacyCache);
      expect(stale.stdout).not.toBe(firstWarm.stdout);

      const changedCold = await captureCli(commandArgs("off"));
      expect(stale.stdout).toBe(changedCold.stdout);
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it("reports a warm cache check and a stale-index update", async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "codegraph-cli-update-progress-"));
    const file = path.join(root, "main.ts");
    const command = ["inspect", "--root", root, "--cache", "disk", "--json"];
    await fsp.writeFile(file, "export const value = 1;\n", "utf8");

    try {
      await buildProjectIndex(root, { cache: "disk" });

      // A warm cache hit reports cache validation without claiming build/update work.
      const cached = await captureCli(command, {
        stderrIsTTY: true,
        terminalSupportsControlSequences: true,
        progressPreparationDelayMs: 2000,
      });
      expect(() => JSON.parse(cached.stdout)).not.toThrow();
      expect(cached.stderr).not.toContain("Checking project index");
      expect(cached.stderr).not.toContain("Checked project index");
      expect(cached.stderr).not.toContain("Building project index");
      expect(cached.stderr).not.toContain("Updating project index");

      await fsp.writeFile(file, "export const changedValue = 22;\n", "utf8");
      const stale = await captureCli(command, {
        stderrIsTTY: true,
        terminalSupportsControlSequences: true,
      });
      expect(() => JSON.parse(stale.stdout)).not.toThrow();
      expect(stale.stderr).not.toContain("Updating project index");
      expect(stale.stderr).not.toContain("Updated project index");
      expect(stale.stderr).not.toContain("Building project index");
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it.each(["log", "interactive"] as const)(
    "names the counted unit and the finished activity instead of the project index in %s mode",
    (presentation) => {
      const chunks: string[] = [];
      const display = createCliProgressDisplay({ presentation, write: (chunk) => chunks.push(chunk) });
      display.update({
        type: "progress",
        phase: "start",
        mode: "check",
        message: "Scoring candidate pairs",
        activity: "Scoring candidate pairs",
        current: 0,
        total: 1_000,
        unit: "pair",
      });
      display.update({
        type: "progress",
        phase: "update",
        mode: "check",
        message: "Scoring candidate pairs",
        activity: "Scoring candidate pairs",
        current: 1_000,
        total: 1_000,
        unit: "pair",
      });
      display.update({
        type: "progress",
        phase: "complete",
        mode: "check",
        message: "Detected duplicates",
        activity: "Detected duplicates",
        current: 1,
        total: 1,
        unit: "unit",
        elapsedMs: 74_100,
      });

      const output = chunks.join("");
      expect(output).toMatch(/\d+\/1000 pairs/);
      expect(output).toContain("Detected duplicates: 1 unit in 74.1s.");
      expect(output).not.toContain("project index");
      expect(output).not.toContain("files");
    },
  );
});
