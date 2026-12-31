import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, test, vi } from "vitest";
import { MAX_FILE_VIEW_BYTES, MAX_FILE_VIEW_LINES } from "../src/agent/file-view.js";
import { handleChunkCommand, type ChunkCommandContext } from "../src/cli/chunk.js";
import type { CliAgentCommandContext } from "../src/cli/context.js";
import { maybeWriteNativeBackendStatus, runWithCliRuntime } from "../src/cli/context.js";
import { buildDoctorReport, findStaleNpmRetirementPaths } from "../src/cli/doctor.js";
import { handleGraphCommand, type CompactFileProjection, type GraphCommandContext } from "../src/cli/graph.js";
import { handleGraphDeltaCommand } from "../src/cli/graph-delta.js";
import { handleGraphQueryCommand, type GraphQueryCommandContext } from "../src/cli/graph-queries.js";
import {
  ADVANCED_HELP_TEXT,
  CLI_HELP_TEXT,
  FILE_HELP_TEXT,
  MCP_SERVE_HELP_TEXT,
  PACKET_HELP_TEXT,
  SQL_HELP_TEXT,
} from "../src/cli/help.js";
import { handleImpactCommand, type ImpactCommandContext } from "../src/cli/impact.js";
import { NATIVE_WORKER_AUTO_FILE_THRESHOLD } from "../src/indexer/build-workers.js";
import { handleIndexCommand, type IndexCommandContext } from "../src/cli/index.js";
import { handleHotspotsCommand, handleInspectCommand, type InspectCommandContext } from "../src/cli/inspect.js";
import {
  handleDumpmodCommand,
  handleGotoCommand,
  handleRefsCommand,
  type NavigationCommandContext,
} from "../src/cli/navigation.js";
import { getCodegraphPackageIdentity, getCodegraphVersion } from "../src/util/package-info.js";
import { handlePacketCommand } from "../src/cli/packet.js";
import { handleGrepCommand } from "../src/cli/grep.js";
import { TEXT_GREP_MAX_HITS, textGrepBounded } from "../src/graphs/grep.js";
import { handleSearchCommand } from "../src/cli/search.js";
import { handleSkillCommand, type SkillCommandContext } from "../src/cli/skill.js";
import { handleSqlCommand } from "../src/cli/sql.js";
import { runCli } from "../src/cli.js";
import { captureCli, stripCliProgressLines } from "./helpers/cli.js";
import { isInRust } from "./helpers/engine.js";
import * as indexerBuild from "../src/indexer/build-index.js";
import { diffBuildOptions, summarizeBuildOptions } from "../src/indexer/build-cache.js";
import type { ProjectIndex } from "../src/indexer.js";
import type { BuildOptions, BuildReport, NativeBackendReport } from "../src/indexer/types.js";
import { SymbolKind } from "../src/indexer/types.js";
import * as navigationModule from "../src/indexer/navigation.js";
import { getNativeRuntimeFingerprint } from "../src/native/tree-sitter-native.js";
import type { Graph } from "../src/types.js";
import { runGit } from "./helpers/git.js";
import { createTwoCommitCycleProject, mkTmpDir, tryCreateFileSymlink } from "./helpers/filesystem.js";
import { SWIFT_EXTENSION_OWNER_FILES } from "./helpers/swift-extension-owner-fixture.js";
import { limitJsonStringLength } from "./helpers/string-limit.js";
import { fileIdentityKey } from "../src/util/paths.js";
import * as projectFilesModule from "../src/util/project-files.js";

function readJsonRecord(value: unknown): Record<string, unknown> {
  expect(value).toBeTypeOf("object");
  expect(value).not.toBeNull();
  return value as Record<string, unknown>;
}

function readJsonArray(value: unknown): unknown[] {
  expect(Array.isArray(value)).toBeTruthy();
  return value as unknown[];
}

function runCliModuleGit(root: string, args: string[]): string {
  return runGit(root, args);
}

function createChunkContext(overrides: Partial<ChunkCommandContext>): ChunkCommandContext {
  return {
    positionals: [],
    getOpt: () => undefined,
    hasFlag: (name) => name === "--json",
    root: process.cwd(),
    writeJSONLine: () => {
      throw new Error("unexpected json output");
    },
    writeStdoutLine: () => {
      throw new Error("unexpected stdout");
    },
    writeStderrLine: () => {
      throw new Error("unexpected stderr");
    },
    exit: (code) => {
      throw new Error(`chunk exit ${code}`);
    },
    ...overrides,
  };
}

function createAgentCommandContext(overrides: Partial<CliAgentCommandContext>): CliAgentCommandContext {
  const root = path.join(os.tmpdir(), "codegraph-agent-command-context").replace(/\\/g, "/");
  return {
    positionals: [],
    root,
    getOpt: () => undefined,
    hasFlag: (name) => name === "--json",
    writeJSONLine: () => {
      throw new Error("unexpected json output");
    },
    writeStdoutLine: () => {
      throw new Error("unexpected stdout");
    },
    writeStderrLine: () => {
      throw new Error("unexpected stderr");
    },
    exit: (code) => {
      throw new Error(`agent command exit ${code}`);
    },
    ...overrides,
  };
}

function createNavigationContext(overrides: Partial<NavigationCommandContext>): NavigationCommandContext {
  const projectRoot = path.join(os.tmpdir(), "codegraph-navigation-context").replace(/\\/g, "/");
  return {
    projectRootFs: projectRoot,
    discoveryOptions: {},
    languageExtensions: undefined,
    positionals: [],
    getOpt: () => undefined,
    hasFlag: (name) => name === "--json",
    workerOpts: {},
    cacheLocation: undefined,
    progressHandler: undefined,
    writeJSONLine: () => {
      throw new Error("unexpected json output");
    },
    writeStdoutLine: () => {
      throw new Error("unexpected stdout");
    },
    writeStderrLine: () => {
      throw new Error("unexpected stderr");
    },
    exit: (code) => {
      throw new Error(`navigation exit ${code}`);
    },
    ...overrides,
  };
}

function createInspectContext(overrides: Partial<InspectCommandContext>): InspectCommandContext {
  const projectRoot = path.join(os.tmpdir(), "codegraph-inspect-context").replace(/\\/g, "/");
  return {
    languageExtensions: undefined,
    projectRootFs: projectRoot,
    includeRootsAbs: [projectRoot],
    discoveryOptions: {},
    graphOptions: undefined,
    workerOpts: {},
    cacheLocation: undefined,
    progressHandler: undefined,
    getOpt: (name) => (name === "--cache" ? "off" : undefined),
    hasFlag: (name) => name === "--json",
    resolveFilesFromRoots: async () => [],
    writeJSONLine: () => undefined,
    writeStdoutLine: () => undefined,
    writeStderrLine: () => undefined,
    ...overrides,
  };
}

function createGraphContext(overrides: Partial<GraphCommandContext>): GraphCommandContext {
  const projectRoot = path.join(os.tmpdir(), "codegraph-graph-context").replace(/\\/g, "/");
  const context = {
    projectRootFs: projectRoot,
    isPart: false,
    discoveryOptions: {},
    projectDiscoveryOptions: {},
    languageExtensions: undefined,
    workerOpts: {},
    cacheLocation: undefined,
    progressHandler: undefined,
    graphFlags: {
      resolveNodeModules: false,
      dynamicImportHeuristics: false,
      resolutionHints: [],
    },
    gitBase: undefined,
    gitHead: undefined,
    changedSince: undefined,
    reportEnabled: false,
    reportFile: undefined,
    showProgress: false,
    getOpt: () => undefined,
    hasFlag: (name: string) => name === "--json",
    cwd: () => projectRoot,
    resolveFiles: () => {
      throw new Error("a whole project is not listed by the command");
    },
    resolveChangedFilesWithDeletes: async () => null,
    writeStdoutLine: () => {
      throw new Error("unexpected stdout");
    },
    setStderrFilePath: () => {},
    writeCommandReport: async () => {},
    maybeWriteNativeBackendStatus: () => {},
    ...overrides,
  };
  // A document goes to stdout through the awaitable writer; unless a test supplies one, it records through
  // `writeStdoutLine`, so a test that captures that still sees every line.
  return {
    ...context,
    writeStdoutLineAndWait: overrides.writeStdoutLineAndWait ?? (async (message) => context.writeStdoutLine(message)),
  };
}

function createIndexContext(overrides: Partial<IndexCommandContext>): IndexCommandContext {
  const projectRoot = path.join(os.tmpdir(), "codegraph-index-context").replace(/\\/g, "/");
  return {
    projectRootFs: projectRoot,
    includeRootsAbs: [projectRoot],
    languageExtensions: undefined,
    gitBase: undefined,
    changedSince: undefined,
    discoveryOptions: {},
    workerOpts: {},
    cacheLocation: undefined,
    progressHandler: undefined,
    graphOptions: undefined,
    reportEnabled: false,
    reportFile: undefined,
    showProgress: false,
    getOpt: (name) => (name === "--cache" ? "off" : undefined),
    hasFlag: () => false,
    resolveFiles: async () => [],
    writeJSONLine: () => {
      throw new Error("unexpected json output");
    },
    writeStdoutLine: () => {
      throw new Error("unexpected stdout");
    },
    writeStderrLine: () => {
      throw new Error("unexpected stderr");
    },
    writeCommandReport: async () => {},
    maybeWriteNativeBackendStatus: () => {},
    ...overrides,
  };
}

function createGraphQueryContext(overrides: Partial<GraphQueryCommandContext>): GraphQueryCommandContext {
  const projectRoot = path.join(os.tmpdir(), "codegraph-graph-query-context").replace(/\\/g, "/");
  return {
    command: "deps",
    positionals: [],
    projectRootFs: projectRoot,
    projectRootAbs: projectRoot,
    getOpt: () => undefined,
    hasFlag: () => false,
    writeJSONLine: () => {
      throw new Error("unexpected json output");
    },
    writeStdoutLine: () => {
      throw new Error("unexpected stdout");
    },
    writeStderrLine: () => {
      throw new Error("unexpected stderr");
    },
    exit: (code) => {
      throw new Error(`graph query exit ${code}`);
    },
    listProjectFilesForScan: async () => [],
    collectGraph: async () => ({ nodes: new Set(), edges: [] }),
    loadCurrentIndex: async () => {
      throw new Error("unexpected index build");
    },
    ...overrides,
  };
}

function createSkillContext(overrides: Partial<SkillCommandContext>): SkillCommandContext {
  return {
    positionals: [],
    getOpt: () => undefined,
    hasFlag: () => false,
    writeJSONLine: () => {
      throw new Error("unexpected json output");
    },
    writeStdoutLine: () => {
      throw new Error("unexpected stdout");
    },
    writeStderrLine: () => {
      throw new Error("unexpected stderr");
    },
    exit: (code) => {
      throw new Error(`skill exit ${code}`);
    },
    ...overrides,
  };
}

function createImpactContext(overrides: Partial<ImpactCommandContext>): ImpactCommandContext {
  const projectRoot = path.join(os.tmpdir(), "codegraph-impact-context").replace(/\\/g, "/");
  return {
    projectRootFs: projectRoot,
    discoveryOptions: {},
    getOpt: (name) => (name === "--provider" ? "raw" : undefined),
    hasFlag: (name) => name === "--json",
    parsedOptions: new Map(),
    workerOpts: {},
    cacheLocation: undefined,
    graphOptions: undefined,
    progressHandler: undefined,
    readStdin: async () => "",
    writeJSONLine: () => {
      throw new Error("unexpected json output");
    },
    writeStdoutLine: () => {
      throw new Error("unexpected stdout");
    },
    writeStderrLine: () => {
      throw new Error("unexpected stderr");
    },
    exit: (code) => {
      throw new Error(`impact exit ${code}`);
    },
    ...overrides,
  };
}

describe("CLI command modules", () => {
  test("builds package identity used by version and doctor commands", () => {
    const identity = getCodegraphPackageIdentity();

    expect(identity.name).toBe("@lzehrung/codegraph");
    expect(getCodegraphVersion()).toBe(identity.version);
    expect(fs.existsSync(path.join(identity.packageRoot, "package.json"))).toBeTruthy();
  });

  test("runs version command in process without exiting", async () => {
    const result = await captureCli(["version"]);

    expect(result.exitCode).toBeUndefined();
    expect(result.stderr).toBe("");
    expect(result.stdout.trim()).toBe(getCodegraphVersion());
  });

  test("lists cache verification and progress as build options in CLI help", () => {
    const buildOptions = CLI_HELP_TEXT.slice(
      CLI_HELP_TEXT.indexOf("Build Options:"),
      CLI_HELP_TEXT.indexOf("Analysis Output Options:"),
    );

    expect(buildOptions).toContain("--cache-strict");
    expect(buildOptions).toContain("--cache-verify");
    expect(buildOptions).toContain("--progress");
  });

  test("lists MCP in advanced CLI help", () => {
    expect(ADVANCED_HELP_TEXT).toContain("  mcp");
    expect(ADVANCED_HELP_TEXT).toContain("Serve MCP tools for agent graph navigation");
  });

  test("documents --pretty for both SQL command forms", () => {
    expect(SQL_HELP_TEXT).toContain('codegraph sql --db <sqlite-path> --query "SELECT ..." [--json | --pretty]');
  });

  test("lists all public top-level commands in advanced CLI help", () => {
    for (const command of ["apisurface", "graph-delta", "grep", "index", "path", "sql", "unresolved"]) {
      expect(ADVANCED_HELP_TEXT).toContain(`  ${command}`);
    }
  });

  test("lists explore before orient in unfamiliar repo guidance", () => {
    const unfamiliarRepoStart = CLI_HELP_TEXT.indexOf("Unfamiliar repo:");
    const examplesStart = CLI_HELP_TEXT.indexOf("Examples:", unfamiliarRepoStart);

    expect(unfamiliarRepoStart).toBeGreaterThanOrEqual(0);
    expect(examplesStart).toBeGreaterThan(unfamiliarRepoStart);

    const unfamiliarRepoGuidance = CLI_HELP_TEXT.slice(unfamiliarRepoStart, examplesStart);
    const exploreIndex = unfamiliarRepoGuidance.indexOf('codegraph explore "how does auth reach db?"');
    const orientIndex = unfamiliarRepoGuidance.indexOf("codegraph orient --root . --budget small");

    expect(exploreIndex).toBeGreaterThanOrEqual(0);
    expect(orientIndex).toBeGreaterThanOrEqual(0);
    expect(exploreIndex).toBeLessThan(orientIndex);
  });

  test("documents HTTP host and port options in MCP serve help", () => {
    expect(MCP_SERVE_HELP_TEXT).toContain("--port <number>");
    expect(MCP_SERVE_HELP_TEXT).toContain("--host <host>");
    expect(MCP_SERVE_HELP_TEXT).toContain("--stdio");
    expect(MCP_SERVE_HELP_TEXT).toMatch(/--warmup\s/);
    expect(MCP_SERVE_HELP_TEXT).toContain("--warmup-symbols");
    expect(MCP_SERVE_HELP_TEXT).toContain("--no-watch");
    expect(MCP_SERVE_HELP_TEXT).toContain("--index-wait-ms");
    expect(MCP_SERVE_HELP_TEXT).toContain("--include-glob");
    expect(MCP_SERVE_HELP_TEXT).toContain("--ignore-glob");
    expect(MCP_SERVE_HELP_TEXT).toContain("orient");
    expect(MCP_SERVE_HELP_TEXT).toContain("packet_get");
    expect(MCP_SERVE_HELP_TEXT).toContain("refresh_index");
    expect(MCP_SERVE_HELP_TEXT).toContain(
      "goto            Go to definition by handle, qualified symbol path, or file position",
    );
    expect(MCP_SERVE_HELP_TEXT).toContain(
      "deps            List file dependencies by file, qualified symbol path, or handle",
    );
  });

  test("packet help documents accepted target shapes", () => {
    expect(PACKET_HELP_TEXT).toContain("file paths, symbol names, SQL object names");
    expect(PACKET_HELP_TEXT).toContain("file:/symbol:/chunk:/sql:/graph: handles");
    expect(PACKET_HELP_TEXT).not.toContain("CLI orient returns file handles");
  });

  test("documents installer output, refresh, and skill collision recovery", async () => {
    for (const command of ["install", "uninstall"]) {
      const result = await captureCli([command, "--help"]);

      expect(result.exitCode, command).toBeUndefined();
      expect(result.stderr, command).toBe("");
      expect(result.stdout, command).toContain(`Usage: codegraph ${command}`);
      expect(result.stdout, command).toContain("--json");
      expect(result.stdout, command).toContain("--pretty");
      if (command === "install") {
        expect(result.stdout).toMatch(/re-run with --force/i);
        expect(result.stdout).toMatch(/--refresh previews .* Use --yes to apply/);
      } else {
        expect(result.stdout).not.toContain("--refresh");
      }
    }
  });

  test("top-level help documents human defaults and JSON opt-in", async () => {
    const result = await captureCli(["--help"]);

    expect(result.exitCode).toBeUndefined();
    expect(result.stderr).toBe("");
    expect(result.stdout).toMatch(/^Analysis Output Options:$/m);
    expect(result.stdout).not.toMatch(/^Output Options:$/m);

    const outputSectionStart = result.stdout.indexOf("Analysis Output Options:");
    const examplesStart = result.stdout.indexOf("Examples:", outputSectionStart);
    expect(outputSectionStart).toBeGreaterThanOrEqual(0);
    expect(examplesStart).toBeGreaterThan(outputSectionStart);

    const outputSection = result.stdout.slice(outputSectionStart, examplesStart);
    expect(outputSection).toContain("--pretty");
    expect(outputSection).toContain("Human-readable output (default)");
    expect(outputSection).toContain("--json");
    expect(outputSection).toContain("Structured JSON output for automation");
    expect(outputSection).not.toContain("JSON (default)");
  });

  test("search command prints usage before running without a query", async () => {
    const stderr: string[] = [];

    await expect(
      handleSearchCommand(
        createAgentCommandContext({
          writeStderrLine: (message) => stderr.push(message),
        }),
      ),
    ).rejects.toThrow("agent command exit 2");

    expect(stderr.join("\n")).toContain("Usage: codegraph search");
  });

  test("search command rejects unsupported modes before searching", async () => {
    await expect(
      handleSearchCommand(
        createAgentCommandContext({
          positionals: ["auth"],
          getOpt: (name) => (name === "--mode" ? "invalid" : undefined),
        }),
      ),
    ).rejects.toThrow("Invalid --mode value");
  });

  test("packet command validates subcommand and target before lookup", async () => {
    const stderr: string[] = [];

    await expect(
      handlePacketCommand(
        createAgentCommandContext({
          positionals: ["show", "target"],
          writeStderrLine: (message) => stderr.push(message),
        }),
      ),
    ).rejects.toThrow("agent command exit 2");

    expect(stderr.join("\n")).toContain("Usage: codegraph packet [get] <target>");
  });

  test("goto command validates a missing target before indexing", async () => {
    const stderr: string[] = [];

    await expect(
      handleGotoCommand(
        createNavigationContext({
          positionals: [],
          writeStderrLine: (message) => stderr.push(message),
        }),
      ),
    ).rejects.toThrow("navigation exit 2");

    expect(stderr).toEqual([
      "Usage: codegraph goto <file|file::symbol|symbol:...> [--root <path>] [--json | --pretty]\n       codegraph goto <file>[:line[:column]] [line] [column] [--root <path>] [--json | --pretty]",
    ]);
  });
  test("refs command documents every accepted target form when target is missing", async () => {
    const stderr: string[] = [];

    await expect(
      handleRefsCommand(
        createNavigationContext({
          positionals: [],
          writeStderrLine: (message) => stderr.push(message),
        }),
      ),
    ).rejects.toThrow("navigation exit 2");

    expect(stderr).toEqual([
      "Usage: codegraph refs <file|file::symbol|symbol:...> [--root <path>] [--json | --pretty]\n       codegraph refs <file>[:line[:column]] [line] [column] [--root <path>] [--json | --pretty]\n       codegraph refs --file <file> [--line <line> --col <column>] [--root <path>] [--json | --pretty]",
    ]);
  });
  test("goto pretty output renders a concise definition summary", async () => {
    const root = await mkTmpDir("codegraph-goto-pretty-");
    const utilsPath = path.join(root, "utils.ts");
    const mainPath = path.join(root, "main.ts");
    await fsp.writeFile(utilsPath, "export function helper() {\n  return 1;\n}\n", "utf8");
    await fsp.writeFile(mainPath, 'import { helper } from "./utils";\nhelper();\n', "utf8");
    const stdout: string[] = [];

    try {
      await handleGotoCommand(
        createNavigationContext({
          projectRootFs: root,
          positionals: [mainPath, "2", "1"],
          getOpt: (name) => (name === "--cache" ? "off" : undefined),
          hasFlag: () => false,
          writeStdoutLine: (message) => stdout.push(message),
        }),
      );

      expect(stdout).toHaveLength(1);
      expect(stdout[0]).toContain("utils.ts:1:");
      expect(stdout[0]).toContain("function helper");
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  test("goto pretty output says when a definition is only likely", async () => {
    const root = await mkTmpDir("codegraph-goto-likely-");
    const file = path.join(root, "shop.cs");
    const lines = [
      "using Outside;",
      "class Log { public void Write(string text) { } public void Write(int code) { } }",
      "class Shop { Log log = new Log(); void Run(Client client) { log.Write(client.Read()); log.Write(2); } }",
    ];
    await fsp.writeFile(file, lines.join("\n"), "utf8");
    const goto = async (text: string) => {
      const stdout: string[] = [];
      const command = handleGotoCommand(
        createNavigationContext({
          projectRootFs: root,
          positionals: [file, "3", String(lines[2]!.indexOf(text) + 5)],
          getOpt: (name) => (name === "--cache" ? "off" : undefined),
          hasFlag: () => false,
          writeStdoutLine: (message) => stdout.push(message),
        }),
      );
      // The TypeScript engine cannot choose between these two one-argument overloads.
      if (isInRust("csharp")) await command;
      else await expect(command).rejects.toThrow("navigation exit 1");
      return stdout.join("\n");
    };

    const likely = await goto("log.Write(client");
    const certain = await goto("log.Write(2)");
    if (isInRust("csharp")) {
      expect(likely).toContain("shop.cs:2:");
      expect(likely).toContain("note: likely definition, not certain");
      expect(certain).toContain("shop.cs:2:");
      expect(certain).not.toContain("note:");
    } else {
      for (const refusal of [likely, certain]) {
        expect(refusal).toContain("No unique receiver member");
        expect(refusal).not.toContain("note:");
      }
    }
  });

  test("goto and refs list the symbols a Swift file declares, never an extension header", async () => {
    const root = await mkTmpDir("codegraph-swift-extension-listing-");
    for (const [file, source] of Object.entries(SWIFT_EXTENSION_OWNER_FILES)) {
      await fsp.writeFile(path.join(root, file), source, "utf8");
    }
    const extensionFile = path.join(root, "Extensions.swift");
    const gotoOutputs: Array<Record<string, unknown>> = [];
    const refsOutputs: Array<Record<string, unknown>> = [];

    try {
      await handleGotoCommand(
        createNavigationContext({
          projectRootFs: root,
          positionals: [extensionFile],
          getOpt: (name) => (name === "--cache" ? "off" : undefined),
          writeJSONLine: (value) => gotoOutputs.push(readJsonRecord(value)),
        }),
      );
      await handleRefsCommand(
        createNavigationContext({
          projectRootFs: root,
          positionals: [extensionFile],
          getOpt: (name) => (name === "--cache" ? "off" : undefined),
          writeJSONLine: (value) => refsOutputs.push(readJsonRecord(value)),
        }),
      );
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }

    // The file declares one symbol, the member it adds, so goto answers with it instead of listing two candidates.
    expect(gotoOutputs).toHaveLength(1);
    expect(gotoOutputs[0]).toMatchObject({ status: "ok", definition: { localName: "added", kind: "function" } });
    expect(refsOutputs).toHaveLength(1);
    expect(refsOutputs[0]).toMatchObject({
      status: "ok",
      symbols: [{ definition: { localName: "added", kind: "function" } }],
    });
  });

  test("navigation commands forward --cache-verify to incremental index builds", async () => {
    const emptyIndex: ProjectIndex = {
      graph: { nodes: new Set<string>(), edges: [] },
      modules: new Map(),
      byFile: new Map(),
      exportCache: new Map(),
      scopeCache: new Map(),
    };
    const root = await mkTmpDir("codegraph-navigation-cache-verify-");
    const buildSpy = vi.spyOn(indexerBuild, "buildProjectIndexIncremental").mockResolvedValue(emptyIndex);
    try {
      await expect(
        handleGotoCommand(
          createNavigationContext({
            projectRootFs: root,
            positionals: [path.join(root, "main.ts"), "1", "1"],
            hasFlag: (name) => name === "--json" || name === "--cache-verify",
            writeJSONLine: () => undefined,
          }),
        ),
      ).rejects.toThrow("navigation exit 1");

      expect(buildSpy.mock.calls[0]?.[1]?.cacheVerify).toBe(true);
    } finally {
      buildSpy.mockRestore();
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  test("goto command reuses the on-disk manifest on a second invocation without a full recursive scan", async () => {
    const root = await mkTmpDir("codegraph-goto-manifest-reuse-");
    const filePath = path.join(root, "main.ts");
    await fsp.writeFile(filePath, "export const value = 1;\n", "utf8");
    runGit(root, ["init"]);
    runGit(root, ["config", "user.email", "tests@example.com"]);
    runGit(root, ["config", "user.name", "Tests"]);
    runGit(root, ["add", "."]);
    runGit(root, ["commit", "-m", "base"]);

    const results: unknown[] = [];
    const context = createNavigationContext({
      projectRootFs: root,
      positionals: [filePath, "1", "14"],
      writeJSONLine: (value) => results.push(value),
    });

    await handleGotoCommand(context);
    const scanSpy = vi.spyOn(projectFilesModule, "listProjectFiles");
    try {
      await handleGotoCommand(context);

      expect(results).toHaveLength(2);
      expect(scanSpy).not.toHaveBeenCalled();
    } finally {
      scanSpy.mockRestore();
    }
  });

  test("refs command reuses the on-disk manifest on a second invocation without a full recursive scan", async () => {
    const root = await mkTmpDir("codegraph-refs-manifest-reuse-");
    const filePath = path.join(root, "main.ts");
    await fsp.writeFile(filePath, "export const value = 1;\n", "utf8");
    runGit(root, ["init"]);
    runGit(root, ["config", "user.email", "tests@example.com"]);
    runGit(root, ["config", "user.name", "Tests"]);
    runGit(root, ["add", "."]);
    runGit(root, ["commit", "-m", "base"]);

    const results: unknown[] = [];
    const context = createNavigationContext({
      projectRootFs: root,
      getOpt: (name) => {
        if (name === "--file") return filePath;
        if (name === "--line") return "1";
        if (name === "--col") return "14";
        return undefined;
      },
      writeJSONLine: (value) => results.push(value),
    });

    await handleRefsCommand(context);
    const scanSpy = vi.spyOn(projectFilesModule, "listProjectFiles");
    try {
      await handleRefsCommand(context);

      expect(results).toHaveLength(2);
      expect(scanSpy).not.toHaveBeenCalled();
    } finally {
      scanSpy.mockRestore();
    }
  });
  test("refs pretty output prints a note only when reference coverage is partial", async () => {
    const root = await mkTmpDir("codegraph-refs-coverage-partial-");
    const filePath = path.join(root, "main.ts");
    await fsp.writeFile(filePath, "export function helper() {\n  return 1;\n}\nhelper();\n", "utf8");
    const stdout: string[] = [];
    const definition = {
      file: filePath,
      localName: "helper",
      kind: SymbolKind.Function,
      range: { start: { line: 1, column: 17 }, end: { line: 3, column: 2 } },
    };
    const findReferencesSpy = vi.spyOn(navigationModule, "findReferences").mockResolvedValue({
      status: "ok",
      definition,
      references: [{ file: filePath, range: { start: { line: 4, column: 1 }, end: { line: 4, column: 7 } } }],
      referenceCoverage: { scope: "indexed_candidates", state: "partial", reasons: ["parser_degraded"] },
    });
    try {
      await handleRefsCommand(
        createNavigationContext({
          projectRootFs: root,
          positionals: [filePath, "1", "17"],
          hasFlag: () => false,
          writeStdoutLine: (message) => stdout.push(message),
        }),
      );
      expect(stdout).toContain("note: reference coverage partial (parser_degraded)");
    } finally {
      findReferencesSpy.mockRestore();
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  test("refs pretty output names up to three skipped files next to the reason, then counts the rest", async () => {
    const root = await mkTmpDir("codegraph-refs-coverage-skipped-");
    const filePath = path.join(root, "main.ts");
    await fsp.writeFile(filePath, "export function helper() {\n  return 1;\n}\nhelper();\n", "utf8");
    const definition = {
      file: filePath,
      localName: "helper",
      kind: SymbolKind.Function,
      range: { start: { line: 1, column: 17 }, end: { line: 3, column: 2 } },
    };
    const noteFor = async (affectedFiles: string[]): Promise<string | undefined> => {
      const stdout: string[] = [];
      const findReferencesSpy = vi.spyOn(navigationModule, "findReferences").mockResolvedValue({
        status: "ok",
        definition,
        references: [{ file: filePath, range: { start: { line: 4, column: 1 }, end: { line: 4, column: 7 } } }],
        referenceCoverage: {
          scope: "indexed_candidates",
          state: "partial",
          reasons: ["strategy_unavailable"],
          affectedFiles: affectedFiles.map((file) => path.join(root, file)),
        },
      });
      try {
        await handleRefsCommand(
          createNavigationContext({
            projectRootFs: root,
            positionals: [filePath, "1", "17"],
            hasFlag: () => false,
            writeStdoutLine: (message) => stdout.push(message),
          }),
        );
      } finally {
        findReferencesSpy.mockRestore();
      }
      return stdout.find((line) => line.startsWith("note:"));
    };
    try {
      await expect(noteFor(["scripts/seed.js"])).resolves.toBe(
        "note: reference coverage partial (strategy_unavailable); skipped scripts/seed.js",
      );
      await expect(noteFor(["a.js", "b.js", "c.js"])).resolves.toBe(
        "note: reference coverage partial (strategy_unavailable); skipped a.js, b.js, c.js",
      );
      await expect(noteFor(["a.js", "b.js", "c.js", "d.js", "e.js"])).resolves.toBe(
        "note: reference coverage partial (strategy_unavailable); skipped a.js, b.js, c.js and 2 more",
      );
      await expect(noteFor([])).resolves.toBe("note: reference coverage partial (strategy_unavailable)");
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  test("refs pretty output omits the coverage note when reference coverage is complete", async () => {
    const root = await mkTmpDir("codegraph-refs-coverage-complete-");
    const filePath = path.join(root, "main.ts");
    await fsp.writeFile(filePath, "export function helper() {\n  return 1;\n}\nhelper();\n", "utf8");
    const stdout: string[] = [];
    const definition = {
      file: filePath,
      localName: "helper",
      kind: SymbolKind.Function,
      range: { start: { line: 1, column: 17 }, end: { line: 3, column: 2 } },
    };
    const findReferencesSpy = vi.spyOn(navigationModule, "findReferences").mockResolvedValue({
      status: "ok",
      definition,
      references: [{ file: filePath, range: { start: { line: 4, column: 1 }, end: { line: 4, column: 7 } } }],
      referenceCoverage: { scope: "indexed_candidates", state: "complete" },
    });
    try {
      await handleRefsCommand(
        createNavigationContext({
          projectRootFs: root,
          positionals: [filePath, "1", "17"],
          hasFlag: () => false,
          writeStdoutLine: (message) => stdout.push(message),
        }),
      );
      expect(stdout.some((line) => line.startsWith("note:"))).toBe(false);
    } finally {
      findReferencesSpy.mockRestore();
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  test("refs JSON output preserves via.importBinding roles and referenceCoverage", async () => {
    const root = await mkTmpDir("codegraph-refs-json-roles-");
    const servicePath = path.join(root, "service.ts");
    const consumerPath = path.join(root, "consumer.ts");
    await fsp.writeFile(servicePath, "export function service(): number { return 1; }\n", "utf8");
    await fsp.writeFile(
      consumerPath,
      'import { service as usedAlias } from "./service.js";\nexport const value = usedAlias();\n',
      "utf8",
    );
    const results: unknown[] = [];
    try {
      await handleRefsCommand(
        createNavigationContext({
          projectRootFs: root,
          positionals: [servicePath, "1", "17"],
          writeJSONLine: (value) => results.push(value),
        }),
      );
      expect(results).toHaveLength(1);
      const result = readJsonRecord(results[0]);
      expect(result.status).toBe("ok");
      const references = readJsonArray(result.references).map((entry) => readJsonRecord(entry));
      const importedRoleRefs = references.filter(
        (reference) => readJsonRecord(reference.via ?? {}).importBinding === "imported",
      );
      const localRoleRefs = references.filter(
        (reference) => readJsonRecord(reference.via ?? {}).importBinding === "local",
      );
      // Aliased import: the source-side "service" token and the "usedAlias" declaration are
      // distinct declaration sites, each carrying its own role.
      expect(importedRoleRefs).toHaveLength(1);
      expect(localRoleRefs).toHaveLength(1);
      expect(readJsonRecord(result.referenceCoverage ?? {})).toMatchObject({
        scope: "indexed_candidates",
        state: "complete",
      });
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  test("dumpmod preserves imports in JSON output", async () => {
    const root = await mkTmpDir("codegraph-dumpmod-json-");
    const mainPath = path.join(root, "main.ts");
    const depPath = path.join(root, "dep.ts");
    await fsp.writeFile(depPath, "export const dep = 1;\n", "utf8");
    await fsp.writeFile(mainPath, 'import { dep } from "./dep";\nexport const value = dep;\n', "utf8");
    const jsonLines: unknown[] = [];

    try {
      await handleDumpmodCommand(
        createNavigationContext({
          projectRootFs: root,
          positionals: [mainPath],
          getOpt: (name) => (name === "--cache" ? "off" : undefined),
          hasFlag: (name) => name === "--json",
          writeJSONLine: (value) => jsonLines.push(value),
        }),
      );

      const output = readJsonRecord(jsonLines[0]);
      const imports = readJsonArray(output.imports);
      expect(imports.length).toBeGreaterThan(0);
      expect(JSON.stringify(imports[0])).toContain("./dep");
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });
  test("grep pretty output streams one hit at a time", async () => {
    const root = await mkTmpDir("codegraph-grep-stream-");
    const mainPath = path.join(root, "main.ts");
    await fsp.writeFile(mainPath, "export function helperFunction() {\n  return 1;\n}\nhelperFunction();\n", "utf8");
    const stdoutLines: string[] = [];

    try {
      await handleGrepCommand({
        positionals: ["helperFunction"],
        projectRootFs: root,
        discoveryOptions: {},
        parsedOptions: new Map(),
        getOpt: () => undefined,
        hasFlag: () => false,
        writeJSONLine: () => {
          throw new Error("unexpected json output");
        },
        writeStdoutLine: (message) => stdoutLines.push(message),
        writeStderrLine: (message) => {
          throw new Error(`unexpected stderr: ${message}`);
        },
        exit: (code) => {
          throw new Error(`unexpected exit ${code}`);
        },
      });

      expect(stdoutLines.length).toBeGreaterThan(1);
      expect(stdoutLines[0]).toContain(".ts:");
      expect(stdoutLines[0]).toContain("helperFunction");
      expect(stdoutLines[0]).toContain("\n  ");
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  test("grep --json wraps text hits in a truncation envelope with an exact truncated flag", async () => {
    const root = await mkTmpDir("codegraph-grep-envelope-");
    const mainPath = path.join(root, "main.ts");
    await fsp.writeFile(
      mainPath,
      "export function needleFn() {\n  return 1;\n}\nneedleFn();\nconst alias = needleFn;\n",
      "utf8",
    );
    const jsonLines: unknown[] = [];
    const runGrep = async (maxHits: string | undefined): Promise<Record<string, unknown>> => {
      jsonLines.length = 0;
      await handleGrepCommand({
        positionals: ["needleFn"],
        projectRootFs: root,
        discoveryOptions: {},
        parsedOptions: new Map(),
        getOpt: (name) => (name === "--max-hits" ? maxHits : undefined),
        hasFlag: (name) => name === "--json",
        writeJSONLine: (value) => jsonLines.push(value),
        writeStdoutLine: () => {
          throw new Error("unexpected stdout");
        },
        writeStderrLine: (message) => {
          throw new Error(`unexpected stderr: ${message}`);
        },
        exit: (code) => {
          throw new Error(`unexpected exit ${code}`);
        },
      });
      return readJsonRecord(jsonLines[0]);
    };

    try {
      const capped = await runGrep("1");
      expect(readJsonArray(capped.items)).toHaveLength(1);
      expect(capped.limit).toBe(1);
      expect(capped.truncated).toBe(true);
      expect(capped.totalSeen).toBe(2);
      expect(capped.omitted).toBe(1);

      // Exactly-at-limit must read as complete: the scan probes one hit past
      // the cap, so a true count equal to the limit is not confused with "more exist".
      const atLimit = await runGrep("3");
      expect(readJsonArray(atLimit.items)).toHaveLength(3);
      expect(atLimit.truncated).toBe(false);
      expect(atLimit.totalSeen).toBe(3);
      expect(atLimit.omitted).toBe(0);

      const complete = await runGrep(undefined);
      const items = readJsonArray(complete.items);
      expect(items).toHaveLength(3);
      expect(complete.limit).toBe(5000);
      expect(complete.truncated).toBe(false);
      expect(complete.totalSeen).toBe(3);
      expect(complete.omitted).toBe(0);
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });
  test("textGrepBounded returns an empty, truncated page for maxHits: 0", async () => {
    const root = await mkTmpDir("codegraph-grep-zero-limit-");
    await fsp.writeFile(path.join(root, "main.ts"), "needle\n", "utf8");
    try {
      const envelope = await textGrepBounded(root, "needle", ["**/*.ts"], { maxHits: 0 });
      expect(envelope).toEqual({
        items: [],
        limit: 0,
        totalSeen: 1,
        truncated: true,
        omitted: 1,
      });
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  test("grep rejects max-hits values above the 200000 cap with exit 2 (usage error)", async () => {
    const root = await mkTmpDir("codegraph-grep-clamped-limit-");
    await fsp.writeFile(path.join(root, "main.ts"), "needle\n", "utf8");
    const stderrLines: string[] = [];
    try {
      await expect(
        handleGrepCommand({
          positionals: ["needle"],
          projectRootFs: root,
          discoveryOptions: {},
          parsedOptions: new Map(),
          getOpt: (name) => (name === "--max-hits" ? String(TEXT_GREP_MAX_HITS + 1) : undefined),
          hasFlag: (name) => name === "--json",
          writeJSONLine: () => {
            throw new Error("unexpected json output");
          },
          writeStdoutLine: () => {
            throw new Error("unexpected stdout");
          },
          writeStderrLine: (message) => stderrLines.push(message),
          exit: (code) => {
            throw new Error(`grep exit ${code}`);
          },
        }),
      ).rejects.toThrow("grep exit 2");

      expect(stderrLines).toEqual(['Invalid --max-hits value "200001". Expected an integer from 1 to 200000.']);
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  test("textGrepBounded treats exactly 200000 hits as complete", async () => {
    const root = await mkTmpDir("codegraph-grep-exact-ceiling-");
    await fsp.writeFile(path.join(root, "main.ts"), "x\n".repeat(TEXT_GREP_MAX_HITS), "utf8");
    try {
      const envelope = await textGrepBounded(root, "^x$", ["**/*.ts"], { maxHits: TEXT_GREP_MAX_HITS });
      expect(envelope.limit).toBe(TEXT_GREP_MAX_HITS);
      expect(envelope.totalSeen).toBe(TEXT_GREP_MAX_HITS);
      expect(envelope.truncated).toBe(false);
      expect(envelope.omitted).toBe(0);
      expect(envelope.items).toHaveLength(TEXT_GREP_MAX_HITS);
      expect(envelope.items[0]).toEqual({
        file: "main.ts",
        line: 1,
        column: 1,
        match: "x",
        snippet: "x",
      });
      expect(envelope.items[TEXT_GREP_MAX_HITS - 1]).toEqual({
        file: "main.ts",
        line: TEXT_GREP_MAX_HITS,
        column: 1,
        match: "x",
        snippet: "x",
      });
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  }, 30_000);

  test("textGrepBounded reports truncated:true at the 200_000 hit ceiling when more hits exist", async () => {
    const root = await mkTmpDir("codegraph-grep-ceiling-");
    const filePath = path.join(root, "main.ts");
    await fsp.writeFile(filePath, `${"x\n".repeat(TEXT_GREP_MAX_HITS + 1)}`, "utf8");
    try {
      const envelope = await textGrepBounded(root, "^x$", ["**/*.ts"], { maxHits: TEXT_GREP_MAX_HITS });
      expect(envelope.limit).toBe(TEXT_GREP_MAX_HITS);
      expect(envelope.truncated).toBe(true);
      expect(envelope.totalSeen).toBe(TEXT_GREP_MAX_HITS + 1);
      expect(envelope.items).toHaveLength(TEXT_GREP_MAX_HITS);
      expect(envelope.omitted).toBe(1);
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  }, 30_000);

  test("grep --json --query wraps AST hits in a complete envelope", async () => {
    const root = await mkTmpDir("codegraph-grep-ast-envelope-");
    const mainPath = path.join(root, "main.ts");
    await fsp.writeFile(mainPath, "export function helperFunction() {\n  return 1;\n}\nhelperFunction();\n", "utf8");
    const jsonLines: unknown[] = [];

    try {
      await handleGrepCommand({
        positionals: [],
        projectRootFs: root,
        discoveryOptions: {},
        parsedOptions: new Map(),
        getOpt: (name) => (name === "--query" ? "(identifier) @id" : undefined),
        hasFlag: (name) => name === "--json",
        writeJSONLine: (value) => jsonLines.push(value),
        writeStdoutLine: () => {
          throw new Error("unexpected stdout");
        },
        writeStderrLine: (message) => {
          throw new Error(`unexpected stderr: ${message}`);
        },
        exit: (code) => {
          throw new Error(`unexpected exit ${code}`);
        },
      });

      const envelope = readJsonRecord(jsonLines[0]);
      const items = readJsonArray(envelope.items);
      expect(items.length).toBeGreaterThan(0);
      // astGrep has no result cap: limit is null and the envelope is always complete.
      expect(envelope.limit).toBeNull();
      expect(envelope.truncated).toBe(false);
      expect(envelope.omitted).toBe(0);
      expect(envelope.totalSeen).toBe(items.length);
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  test("graph --json carries native analysis metadata and backend reporting independent of progress", async () => {
    const root = await mkTmpDir("codegraph-graph-analysis-");
    const entryFile = path.join(root, "entry.ts");
    await fsp.writeFile(entryFile, "export const value = 1;\n", "utf8");
    const stdout: string[] = [];
    const backendCalls: Array<{ report: BuildReport | undefined; showProgress: boolean }> = [];

    await handleGraphCommand(
      createGraphContext({
        projectRootFs: root,
        cwd: () => root,
        hasFlag: (name) => name === "--stdout" || name === "--json",
        writeStdoutLine: (message) => stdout.push(message),
        maybeWriteNativeBackendStatus: (report, showProgress) => {
          backendCalls.push({ report, showProgress });
        },
      }),
    );

    const graph = readJsonRecord(JSON.parse(stdout[0] ?? "{}"));
    const analysis = readJsonRecord(graph.analysis);
    expect(analysis.mode).toBe("semantic");
    expect(analysis.backend).toBe("native");
    expect(typeof analysis.label).toBe("string");
    expect(backendCalls).toHaveLength(1);
    expect(backendCalls[0]?.showProgress).toBe(false);
    expect(backendCalls[0]?.report).toBeDefined();
  });

  test("graph --json writes a document that one string cannot hold, to a file and to stdout", async () => {
    const root = await mkTmpDir("codegraph-graph-json-limit-");
    const files: string[] = [];
    for (let index = 0; index < 30; index += 1) {
      const file = path.join(root, `m${index}.ts`);
      const imported = index ? `import { value${index - 1} } from './m${index - 1}';\n` : "";
      await fsp.writeFile(file, `${imported}export const value${index} = ${index};\n`, "utf8");
      files.push(file.replace(/\\/g, "/"));
    }
    const base = { projectRootFs: root, cwd: () => root };
    const stdout: string[] = [];

    const limit = limitJsonStringLength(3_000, { prettyOnly: true });
    try {
      await handleGraphCommand(
        createGraphContext({
          ...base,
          hasFlag: (name) => name === "--stdout" || name === "--json",
          writeStdoutLine: (message) => stdout.push(message),
        }),
      );
      await handleGraphCommand(
        createGraphContext({
          ...base,
          getOpt: (name) => (name === "--output" ? "graph.json" : undefined),
          hasFlag: (name) => name === "--json",
        }),
      );
    } finally {
      limit.mockRestore();
    }

    const fromStdout = readJsonRecord(JSON.parse(stdout.join("\n")));
    const fromFile = readJsonRecord(JSON.parse(await fsp.readFile(path.join(root, "graph.json"), "utf8")));
    expect(fromFile.files).toHaveLength(30);
    expect(fromFile).toEqual(fromStdout);
    expect((await fsp.readFile(path.join(root, "graph.json"), "utf8")).length).toBeGreaterThan(3_000);
  });

  test("graph --json --output keeps a previous file when the document cannot be written", async () => {
    const root = await mkTmpDir("codegraph-graph-json-keep-");
    const entry = path.join(root, "entry.ts");
    await fsp.writeFile(entry, "export const value = 1;\n", "utf8");
    const output = path.join(root, "graph.json");
    await fsp.writeFile(output, "previous\n", "utf8");
    const run = async (): Promise<void> => {
      await handleGraphCommand(
        createGraphContext({
          projectRootFs: root,
          cwd: () => root,
          getOpt: (name) => (name === "--output" ? "graph.json" : undefined),
          hasFlag: (name) => name === "--json",
        }),
      );
    };

    // No member of the document fits the limit.
    const limit = limitJsonStringLength(20, { prettyOnly: true });
    try {
      await expect(run()).rejects.toThrow(/Invalid string length/);
    } finally {
      limit.mockRestore();
    }

    // The output directory refuses a new file, as when it is read-only: the temporary file cannot be created.
    const realOpen = fsp.open.bind(fsp);
    const open = vi.spyOn(fsp, "open").mockImplementation(async (file, flags, mode) => {
      if (flags === "wx" && path.resolve(path.dirname(String(file))) === path.resolve(root)) {
        throw Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" });
      }
      return await realOpen(file, flags, mode);
    });
    try {
      await expect(run()).rejects.toThrow(/EACCES/);
    } finally {
      open.mockRestore();
    }

    await expect(fsp.readFile(output, "utf8")).resolves.toBe("previous\n");
    expect((await fsp.readdir(root)).filter((name) => name.endsWith(".tmp"))).toEqual([]);
  });

  test("graph --json --output follows a symbolic link at the output path and keeps the link", async () => {
    const root = await mkTmpDir("codegraph-graph-json-link-");
    const entry = path.join(root, "entry.ts");
    await fsp.writeFile(entry, "export const value = 1;\n", "utf8");
    await fsp.mkdir(path.join(root, "reports"));
    await fsp.mkdir(path.join(root, "data"));
    const real = path.join(root, "data", "graph.json");
    const link = path.join(root, "reports", "latest.json");
    await fsp.writeFile(real, "previous\n", "utf8");
    if (!(await tryCreateFileSymlink(real, link))) return;

    await handleGraphCommand(
      createGraphContext({
        projectRootFs: root,
        cwd: () => root,
        getOpt: (name) => (name === "--output" ? path.join("reports", "latest.json") : undefined),
        hasFlag: (name) => name === "--json",
      }),
    );

    // The link is the user's own: it stays, and the file it points to holds the document.
    expect((await fsp.lstat(link)).isSymbolicLink()).toBe(true);
    expect(readJsonRecord(JSON.parse(await fsp.readFile(real, "utf8"))).files).toHaveLength(1);
    expect(await fsp.readdir(path.join(root, "data"))).toEqual(["graph.json"]);
    expect(await fsp.readdir(path.join(root, "reports"))).toEqual(["latest.json"]);
  });

  test("graph --json waits for stdout to take the document before it finishes", async () => {
    const root = await mkTmpDir("codegraph-graph-json-wait-");
    const entry = path.join(root, "entry.ts");
    await fsp.writeFile(entry, "export const value = 1;\n", "utf8");
    const direct: string[] = [];
    const held: Array<{ text: string; release: () => void }> = [];
    let finished = false;

    const running = handleGraphCommand(
      createGraphContext({
        projectRootFs: root,
        cwd: () => root,
        hasFlag: (name) => name === "--stdout" || name === "--json",
        writeStdoutLine: (message) => direct.push(message),
        writeStdoutLineAndWait: (text) => {
          const { promise, resolve } = Promise.withResolvers<void>();
          held.push({ text, release: resolve });
          return promise;
        },
      }),
    ).then(() => {
      finished = true;
    });

    await vi.waitFor(() => expect(held).toHaveLength(1), { timeout: 20_000 });
    // Stdout has not taken the document, so the command has not finished.
    expect(finished).toBe(false);
    held[0]!.release();
    await running;

    expect(direct).toEqual([]);
    expect(readJsonRecord(JSON.parse(held[0]!.text)).files).toHaveLength(1);
  });

  test("graph --json --sql-artifacts writes the lists of the sqlArtifacts section in pieces", async () => {
    const root = await mkTmpDir("codegraph-graph-sql-artifacts-");
    const entry = path.join(root, "entry.ts");
    const schema = path.join(root, "schema.sql");
    await fsp.writeFile(entry, "export const value = 1;\n", "utf8");
    await fsp.writeFile(
      schema,
      Array.from({ length: 60 }, (_, index) => `CREATE TABLE t${index} (id int primary key);`).join("\n"),
      "utf8",
    );
    const toStdout = async (): Promise<Record<string, unknown>> => {
      const stdout: string[] = [];
      await handleGraphCommand(
        createGraphContext({
          projectRootFs: root,
          cwd: () => root,
          hasFlag: (name) => name === "--stdout" || name === "--json" || name === "--sql-artifacts",
          writeStdoutLine: (message) => stdout.push(message),
        }),
      );
      return readJsonRecord(JSON.parse(stdout.join("\n")));
    };

    const expected = await toStdout();
    const sqlArtifacts = readJsonRecord(expected.sqlArtifacts);
    // Each list is longer than the limit below and each record in it is shorter.
    for (const list of ["nodes", "edges", "facts"]) {
      expect(JSON.stringify(sqlArtifacts[list], null, 2).length).toBeGreaterThan(5_000);
    }

    const limit = limitJsonStringLength(5_000, { prettyOnly: true });
    try {
      await expect(toStdout()).resolves.toEqual(expected);
    } finally {
      limit.mockRestore();
    }
  });

  test("graph --symbols --cache disk --cache-verify keeps the native backend when the module cache serves every file", async () => {
    const root = await mkTmpDir("codegraph-graph-cache-verify-analysis-");
    const entryFile = path.join(root, "entry.ts");
    await fsp.writeFile(entryFile, "export const value = 1;\n", "utf8");
    const reports: Array<BuildReport | undefined> = [];
    const runGraph = async (): Promise<Record<string, unknown>> => {
      const stdout: string[] = [];
      await handleGraphCommand(
        createGraphContext({
          projectRootFs: root,
          isPart: true,
          resolveFiles: async () => [entryFile.replace(/\\/g, "/")],
          cwd: () => root,
          getOpt: (name) => (name === "--cache" ? "disk" : undefined),
          hasFlag: (name) => ["--stdout", "--json", "--symbols", "--cache-verify"].includes(name),
          writeStdoutLine: (message) => stdout.push(message),
          maybeWriteNativeBackendStatus: (report) => {
            reports.push(report);
          },
        }),
      );
      return readJsonRecord(readJsonRecord(JSON.parse(stdout[0] ?? "{}")).analysis);
    };

    try {
      const cold = await runGraph();
      const warm = await runGraph();

      expect(reports[0]?.backend?.native.filesUsed).toBe(1);
      // The warm run parses nothing, so its build report alone cannot show that native indexed the file.
      expect(reports[1]?.backend?.native.filesUsed).toBe(0);
      expect(reports[1]?.cache?.hits).toBe(1);
      expect(cold).toMatchObject({ mode: "semantic", backend: "native", nativeFilesUsed: 1, label: "native semantic" });
      expect(warm).toMatchObject({ mode: "semantic", backend: "native", nativeFilesUsed: 1, label: "native semantic" });
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  test("graph takes the saved index of the project, and shows where a part of it leads", async () => {
    const root = await mkTmpDir("codegraph-graph-saved-index-");
    await fsp.mkdir(path.join(root, "app"));
    await fsp.writeFile(path.join(root, "app", "main.ts"), 'import { kit } from "../kit";\nkit();\n', "utf8");
    await fsp.writeFile(path.join(root, "kit.ts"), 'export { kit } from "./deep";\n', "utf8");
    await fsp.writeFile(path.join(root, "deep.ts"), "export function kit() {}\n", "utf8");
    const at = (file: string): string => path.join(root, file).replace(/\\/g, "/");
    const runGraph = async (overrides: Partial<GraphCommandContext> = {}) => {
      const stdout: string[] = [];
      let report: BuildReport | undefined;
      await handleGraphCommand(
        createGraphContext({
          projectRootFs: root,
          cwd: () => root,
          writeStdoutLine: (message) => stdout.push(message),
          maybeWriteNativeBackendStatus: (given) => {
            report = given;
          },
          ...overrides,
        }),
      );
      const { files, fileEdges } = JSON.parse(stdout.join("\n")) as CompactFileProjection;
      const edges = fileEdges.map(({ from, to }) => [files[from], to.type === "file" ? files[to.path] : to.name]);
      return { edges, reused: report?.manifest?.reused, parsed: report?.files?.parsed };
    };

    try {
      const whole = [
        [at("app/main.ts"), at("kit.ts")],
        [at("kit.ts"), at("deep.ts")],
      ];
      expect(await runGraph()).toMatchObject({ edges: whole, parsed: 3 });
      expect(await runGraph()).toEqual({ edges: whole, reused: true, parsed: 0 });
      const part = await runGraph({ isPart: true, resolveFiles: async () => [at("app/main.ts")] });
      expect(part).toEqual({ edges: [whole[0]], reused: true, parsed: 0 });
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  test("graph human output keeps the mermaid contract and backend reporting without progress", async () => {
    const root = await mkTmpDir("codegraph-graph-analysis-human-");
    const entryFile = path.join(root, "entry.ts");
    await fsp.writeFile(entryFile, "export const value = 1;\n", "utf8");
    const stdout: string[] = [];
    const backendCalls: Array<{ report: BuildReport | undefined; showProgress: boolean }> = [];

    await handleGraphCommand(
      createGraphContext({
        projectRootFs: root,
        cwd: () => root,
        hasFlag: () => false,
        writeStdoutLine: (message) => stdout.push(message),
        maybeWriteNativeBackendStatus: (report, showProgress) => {
          backendCalls.push({ report, showProgress });
        },
      }),
    );

    // Human graph output stays mermaid and the backend-status hook runs without --progress.
    expect(stdout[0]).toContain("flowchart");
    expect(backendCalls).toHaveLength(1);
    expect(backendCalls[0]?.showProgress).toBe(false);
    expect(backendCalls[0]?.report?.backend?.native.filesFellBack).toBe(0);
  });

  test("index pretty and JSON output advertise native semantic analysis", async () => {
    const root = await mkTmpDir("codegraph-index-analysis-");
    const entryFile = path.join(root, "entry.ts");
    await fsp.writeFile(entryFile, "export const value = 1;\n", "utf8");
    const resolvedFiles = [entryFile.replace(/\\/g, "/")];
    const backendCalls: Array<{ report: BuildReport | undefined; showProgress: boolean }> = [];
    const recordBackendCall = (report: BuildReport | undefined, showProgress: boolean): void => {
      backendCalls.push({ report, showProgress });
    };

    try {
      const prettyLines: string[] = [];
      await handleIndexCommand(
        createIndexContext({
          projectRootFs: root,
          includeRootsAbs: [root],
          resolveFiles: async () => resolvedFiles,
          writeStdoutLine: (message) => prettyLines.push(message),
          maybeWriteNativeBackendStatus: recordBackendCall,
        }),
      );
      expect(prettyLines[0]).toContain("Indexed 1 file(s)");
      expect(prettyLines[0]).not.toContain("Analysis:");

      const jsonLines: unknown[] = [];
      await handleIndexCommand(
        createIndexContext({
          projectRootFs: root,
          includeRootsAbs: [root],
          resolveFiles: async () => resolvedFiles,
          hasFlag: (name) => name === "--json",
          writeJSONLine: (value) => jsonLines.push(value),
          maybeWriteNativeBackendStatus: recordBackendCall,
        }),
      );
      const output = readJsonRecord(jsonLines[0]);
      const analysis = readJsonRecord(output.analysis);
      expect(analysis.mode).toBe("semantic");
      expect(analysis.backend).toBe("native");

      // Both runs consult backend status with progress disabled.
      expect(backendCalls).toHaveLength(2);
      expect(backendCalls.every((call) => !call.showProgress && call.report !== undefined)).toBe(true);
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  test("index pretty output omits an Analysis line for a healthy native index", async () => {
    const root = await mkTmpDir("codegraph-index-analysis-normal-");
    const entryFile = path.join(root, "entry.ts");
    await fsp.writeFile(entryFile, "export const value = 1;\n", "utf8");
    const resolvedFiles = [entryFile.replace(/\\/g, "/")];

    try {
      const jsonLines: unknown[] = [];
      await handleIndexCommand(
        createIndexContext({
          projectRootFs: root,
          includeRootsAbs: [root],
          resolveFiles: async () => resolvedFiles,
          hasFlag: (name) => name === "--json",
          writeJSONLine: (value) => jsonLines.push(value),
        }),
      );
      const analysis = readJsonRecord(readJsonRecord(jsonLines[0]).analysis);
      expect(analysis.mode).toBe("semantic");

      const prettyLines: string[] = [];
      await handleIndexCommand(
        createIndexContext({
          projectRootFs: root,
          includeRootsAbs: [root],
          resolveFiles: async () => resolvedFiles,
          writeStdoutLine: (message) => prettyLines.push(message),
        }),
      );
      expect(prettyLines[0]).toContain("Indexed 1 file(s)");
      expect(prettyLines[0]).not.toContain("Analysis:");
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  describe("maybeWriteNativeBackendStatus", () => {
    const reportWithNative = (overrides: Partial<NativeBackendReport>): BuildReport => ({
      timings: {},
      backend: {
        native: {
          available: true,
          enabled: true,
          supportedLanguageIds: ["typescript"],
          filesUsed: 3,
          filesFellBack: 0,
          fallbackReasons: { unavailable: 0, unsupportedLanguage: 0, queryFailure: 0, sourceTooLarge: 0 },
          byLanguage: {},
          errors: [],
          ...overrides,
        },
      },
    });

    const captureStderr = async (report: BuildReport, showProgress: boolean): Promise<string> => {
      const chunks: string[] = [];
      await runWithCliRuntime({ stderr: (chunk) => chunks.push(chunk) }, async () => {
        maybeWriteNativeBackendStatus(report, showProgress);
      });
      return chunks.join("");
    };

    test("warns when the native addon is unavailable, even without --progress", async () => {
      const stderr = await captureStderr(
        reportWithNative({ available: false, enabled: false, filesUsed: 0, loadError: "MODULE_NOT_FOUND" }),
        false,
      );
      expect(stderr).toContain("Backend: native addon unavailable");
      expect(stderr).toContain("native addon unavailable");
      expect(stderr).toContain("MODULE_NOT_FOUND");
      expect(stderr).toContain("run codegraph doctor");
    });

    test("warns when native extraction skipped files, even without --progress", async () => {
      const stderr = await captureStderr(reportWithNative({ filesUsed: 5, filesFellBack: 2 }), false);
      expect(stderr).toContain("native tree-sitter used for 5 file(s)");
      expect(stderr).toContain("skipped 2 file(s)");
    });

    test("stays silent for a healthy native backend without --progress", async () => {
      const stderr = await captureStderr(reportWithNative({}), false);
      expect(stderr).toBe("");
    });

    test("prints the backend status line for a healthy native backend with --progress", async () => {
      const stderr = await captureStderr(reportWithNative({}), true);
      expect(stderr).toContain("Backend: native tree-sitter used for 3 file(s)");
    });
  });

  test("impact command reuses the on-disk manifest on a second invocation without a full recursive scan", async () => {
    const root = await mkTmpDir("codegraph-impact-manifest-reuse-");
    const sourcePath = path.join(root, "feature.ts");
    await fsp.writeFile(sourcePath, "export function feature() {\n  return 2;\n}\n", "utf8");
    runGit(root, ["init"]);
    runGit(root, ["config", "user.email", "tests@example.com"]);
    runGit(root, ["config", "user.name", "Tests"]);
    runGit(root, ["add", "."]);
    runGit(root, ["commit", "-m", "base"]);
    const diffText = [
      "diff --git a/feature.ts b/feature.ts",
      "index 1111111..2222222 100644",
      "--- a/feature.ts",
      "+++ b/feature.ts",
      "@@ -1,3 +1,3 @@",
      " export function feature() {",
      "-  return 1;",
      "+  return 2;",
      " }",
      "",
    ].join("\n");

    const context = createImpactContext({
      projectRootFs: root,
      readStdin: async () => diffText,
      writeJSONLine: () => undefined,
    });

    await handleImpactCommand(context);
    const scanSpy = vi.spyOn(projectFilesModule, "listProjectFiles");
    try {
      await handleImpactCommand(context);

      expect(scanSpy).not.toHaveBeenCalled();
    } finally {
      scanSpy.mockRestore();
    }
  });

  test("graph command can write JSON to stdout without default files", async () => {
    const root = await mkTmpDir("dg-cli-graph-module-");
    const entryFile = path.join(root, "entry.ts");
    const stdout: string[] = [];
    const stderrFiles: Array<string | undefined> = [];
    await fsp.writeFile(entryFile, "export const value = 1;\n", "utf8");

    await handleGraphCommand(
      createGraphContext({
        projectRootFs: root,
        cwd: () => root,
        hasFlag: (name) => name === "--stdout" || name === "--json",
        writeStdoutLine: (message) => stdout.push(message),
        setStderrFilePath: (filePath) => stderrFiles.push(filePath),
      }),
    );

    const graph = readJsonRecord(JSON.parse(stdout[0] ?? "{}"));
    expect(readJsonArray(graph.files)).toContain(entryFile.replace(/\\/g, "/"));
    expect(stderrFiles).toEqual([undefined]);
  });

  test("graph --sqlite forwards cache directory options to full index builds", async () => {
    const root = await mkTmpDir("codegraph-graph-sqlite-cache-");
    const entryFile = path.join(root, "entry.ts");
    const sqliteFile = path.join(root, "graph.sqlite");
    const cacheDir = path.join(root, "cache");
    await fsp.writeFile(entryFile, "export const value = 1;\n", "utf8");
    const buildSpy = vi.spyOn(indexerBuild, "buildProjectIndexIncremental");

    try {
      await handleGraphCommand(
        createGraphContext({
          projectRootFs: root,
          cwd: () => root,
          getOpt: (name) => {
            if (name === "--cache") return "memory";
            if (name === "--cache-dir") return cacheDir;
            if (name === "--sqlite") return sqliteFile;
            return undefined;
          },
          hasFlag: (name) => name === "--cache-verify",
        }),
      );

      expect(buildSpy).toHaveBeenCalledOnce();
      expect(buildSpy).toHaveBeenCalledWith(
        root,
        expect.objectContaining({ cache: "memory", cacheDir, cacheVerify: true }),
      );
      expect(fs.existsSync(sqliteFile)).toBe(true);
    } finally {
      buildSpy.mockRestore();
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  test("graph --sqlite uses disk cache for verification without an explicit cache mode", async () => {
    const root = await mkTmpDir("codegraph-graph-sqlite-cache-verify-");
    const entryFile = path.join(root, "entry.ts");
    const sqliteFile = path.join(root, "graph.sqlite");
    await fsp.writeFile(entryFile, "export const value = 1;\n", "utf8");
    const buildSpy = vi.spyOn(indexerBuild, "buildProjectIndexIncremental");

    try {
      await handleGraphCommand(
        createGraphContext({
          projectRootFs: root,
          cwd: () => root,
          getOpt: (name) => (name === "--sqlite" ? sqliteFile : undefined),
          hasFlag: (name) => name === "--cache-verify",
        }),
      );

      expect(buildSpy).toHaveBeenCalledOnce();
      expect(buildSpy).toHaveBeenCalledWith(root, expect.objectContaining({ cache: "disk", cacheVerify: true }));
    } finally {
      buildSpy.mockRestore();
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  test("graph --symbols forwards the requested cache mode to its full index build", async () => {
    const root = await mkTmpDir("codegraph-graph-symbols-cache-");
    const entryFile = path.join(root, "entry.ts");
    await fsp.writeFile(entryFile, "export const value = 1;\n", "utf8");
    const buildSpy = vi.spyOn(indexerBuild, "buildProjectIndexIncremental");

    try {
      await handleGraphCommand(
        createGraphContext({
          projectRootFs: root,
          cwd: () => root,
          getOpt: (name) => (name === "--cache" ? "memory" : undefined),
          hasFlag: (name) => name === "--symbols" || name === "--json",
          writeStdoutLine: () => undefined,
        }),
      );

      expect(buildSpy).toHaveBeenCalledOnce();
      expect(buildSpy).toHaveBeenCalledWith(root, expect.objectContaining({ cache: "memory" }));
    } finally {
      buildSpy.mockRestore();
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  test("graph --symbols uses disk cache by default", async () => {
    const root = await mkTmpDir("codegraph-graph-symbols-default-cache-");
    const entryFile = path.join(root, "entry.ts");
    await fsp.writeFile(entryFile, "export const value = 1;\n", "utf8");
    const buildSpy = vi.spyOn(indexerBuild, "buildProjectIndexIncremental");

    try {
      await handleGraphCommand(
        createGraphContext({
          projectRootFs: root,
          cwd: () => root,
          hasFlag: (name) => name === "--symbols" || name === "--json",
          writeStdoutLine: () => undefined,
        }),
      );

      expect(buildSpy).toHaveBeenCalledOnce();
      expect(buildSpy).toHaveBeenCalledWith(root, expect.objectContaining({ cache: "disk", cacheVerify: false }));
    } finally {
      buildSpy.mockRestore();
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  test("graph uses disk cache for verification without an explicit cache mode", async () => {
    const root = await mkTmpDir("codegraph-graph-default-cache-verify-");
    const entryFile = path.join(root, "entry.ts");
    await fsp.writeFile(entryFile, "export const value = 1;\n", "utf8");
    const buildSpy = vi.spyOn(indexerBuild, "buildProjectIndexIncremental");

    try {
      await handleGraphCommand(
        createGraphContext({
          projectRootFs: root,
          cwd: () => root,
          hasFlag: (name) => name === "--cache-verify",
          writeStdoutLine: () => undefined,
        }),
      );

      expect(buildSpy).toHaveBeenCalledOnce();
      expect(buildSpy).toHaveBeenCalledWith(root, expect.objectContaining({ cache: "disk", cacheVerify: true }));
    } finally {
      buildSpy.mockRestore();
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  test("graph --symbols uses disk cache for verification without an explicit cache mode", async () => {
    const root = await mkTmpDir("codegraph-graph-symbols-cache-verify-");
    const entryFile = path.join(root, "entry.ts");
    await fsp.writeFile(entryFile, "export const value = 1;\n", "utf8");
    const buildSpy = vi.spyOn(indexerBuild, "buildProjectIndexIncremental");

    try {
      await handleGraphCommand(
        createGraphContext({
          projectRootFs: root,
          cwd: () => root,
          hasFlag: (name) => name === "--symbols" || name === "--json" || name === "--cache-verify",
          writeStdoutLine: () => undefined,
        }),
      );

      expect(buildSpy).toHaveBeenCalledOnce();
      expect(buildSpy).toHaveBeenCalledWith(root, expect.objectContaining({ cache: "disk", cacheVerify: true }));
    } finally {
      buildSpy.mockRestore();
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  test("routes agent command help to command-specific usage text", async () => {
    const cases = [
      { args: ["search", "--help"], heading: "codegraph search", usage: 'Usage: codegraph search "<query>"' },
      {
        args: ["orient", "--help"],
        heading: "codegraph orient",
        usage: "Usage: codegraph orient [roots...]",
      },
      {
        args: ["packet", "--help"],
        heading: "codegraph packet",
        usage: "Usage: codegraph packet [get] <target>",
      },
      {
        args: ["explain", "--help"],
        heading: "codegraph explain",
        usage: "Usage: codegraph explain <file|symbol|sql-object|handle>",
      },
      {
        args: ["file", "--help"],
        heading: "codegraph file",
        usage: "Usage: codegraph file <path>",
      },

      { args: ["index", "--help"], heading: "codegraph index", usage: "Usage: codegraph index" },
      { args: ["review", "--help"], heading: "codegraph review", usage: "Usage: codegraph review" },
      {
        args: ["deps", "--help"],
        heading: "codegraph deps",
        usage: "Usage: codegraph deps <file|file::symbol|symbol:...>",
      },
      { args: ["artifact", "--help"], heading: "codegraph artifact", usage: "Usage: codegraph artifact [build]" },
      { args: ["drift", "--help"], heading: "codegraph drift", usage: "Usage: codegraph drift [roots...]" },
      { args: ["mcp", "--help"], heading: "codegraph mcp", usage: "Usage: codegraph mcp [serve]" },
    ];

    for (const entry of cases) {
      const result = await captureCli(entry.args);

      expect([undefined, 0]).toContain(result.exitCode);
      expect(result.stderr).toBe("");
      expect(result.stdout).toContain(entry.heading);
      expect(result.stdout).toContain(entry.usage);
      expect(result.stdout).not.toContain("Graph Options:");
    }
  });

  test("file help documents live-view bounds and opt-in context", async () => {
    const result = await captureCli(["file", "--json", "--help"]);

    expect(result.exitCode).toBeUndefined();
    expect(result.stderr).toBe("");
    expect(result.stdout).toBe(`${FILE_HELP_TEXT.trimEnd()}\n`);
    for (const option of ["--offset", "--limit", "--max-bytes", "--include-graph-context", "--allow-sensitive"]) {
      expect(result.stdout, option).toContain(option);
    }
  });

  test("documents drift-specific flags and head semantics in drift help", async () => {
    const result = await captureCli(["drift", "--json", "--help"]);

    expect(result.stdout).toContain("--limit");
    expect(result.stdout).toContain("--hotspot-jump-threshold");
    expect(result.stdout).toContain("--head <ref>");
    expect(result.stdout).toContain("--graph-edges <mode>");
    expect(result.stdout).toContain("--public-api <mode>");
    expect(result.stdout).not.toContain("--compact-json");
    expect(result.stdout).toContain("with --base-artifact, only the current checkout is supported");
  });

  test("rejects ambiguous MCP serve transport flags before starting a server", async () => {
    const result = await captureCli(["mcp", "serve", "--stdio", "--port", "3000"]);

    expect(result.exitCode).toBe(2);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("Choose either --stdio or --port");
  });

  test("rejects invalid MCP serve port values before starting a server", async () => {
    const result = await captureCli(["mcp", "serve", "--port", "abc"]);

    expect(result.exitCode).toBe(2);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("Invalid --port value");
  });

  test("rejects MCP serve host without HTTP transport", async () => {
    const result = await captureCli(["mcp", "serve", "--host", "127.0.0.1"]);

    expect(result.exitCode).toBe(2);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("--host requires --port");
  });

  test("runs doctor command in process with captured JSON output", async () => {
    const result = await captureCli(["doctor", "--json"]);

    expect(result.exitCode).toBeUndefined();
    expect(result.stderr).toBe("");
    const report = readJsonRecord(JSON.parse(result.stdout));
    expect(report.package).toMatchObject({ name: "@lzehrung/codegraph" });
    expect(report.native).toBeTypeOf("object");
  });

  test("defaults command output to pretty and gives --json precedence", async () => {
    const pretty = await captureCli(["doctor"]);
    const json = await captureCli(["doctor", "--pretty", "--json"]);

    expect(pretty).toMatchObject({ stderr: "", exitCode: undefined });
    expect(pretty.stdout).toContain("Package:\n  Name: @lzehrung/codegraph");
    expect(pretty.stdout).toMatch(/^Package:/m);
    expect(pretty.stdout).toMatch(/^Cache:/m);
    expect(pretty.stdout).toMatch(/^ {2}Path: /m);
    expect(pretty.stdout).toMatch(/^ {2}Anchor: /m);
    expect(pretty.stdout).toMatch(/^ {2}Layer: /m);
    expect(pretty.stdout).toMatch(/^Native:/m);
    expect(pretty.stdout).toMatch(/^ {2}Origin:/m);
    expect(pretty.stdout).toMatch(/^ {2}Update:/m);
    expect(pretty.stdout).not.toMatch(/^Origin:/m);
    expect(pretty.stdout).not.toMatch(/^Update:/m);
    expect(pretty.stdout).not.toContain('"package"');
    const report = readJsonRecord(JSON.parse(json.stdout));
    expect(report.package).toMatchObject({ name: "@lzehrung/codegraph" });
    expect(report.native).toBeTypeOf("object");
  });

  test("captures CLI usage exits in process", async () => {
    const result = await captureCli(["missing-command"]);

    expect(result.exitCode).toBe(2);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain('Unknown command "missing-command".');
  });
  test("rejects unknown command options before execution", async () => {
    const cases = [
      ["graph", "--root", ".", "./src", "--json", "--nonesuch"],
      ["inspect", "--root", ".", "./src", "--json", "--nonesuch"],
      ["duplicates", "--root", ".", "./src", "--nonesuch", "--limit", "0"],
      ["impact", "--provider", "raw", "--nonesuch"],
      ["search", "auth", "--nonesuch"],
      ["explain", "src/cli.ts", "--nonesuch"],
      ["packet", "get", "file:src%2Fcli.ts", "--nonesuch"],
    ];

    for (const args of cases) {
      const result = await captureCli(args);
      const command = args[0];

      expect(result.exitCode, command).toBe(2);
      expect(result.stdout, command).toBe("");
      expect(result.stderr, command).toContain(`Unknown option for ${command}: --nonesuch`);
    }
  });

  test("reports mistyped value options without treating values as roots", async () => {
    const result = await captureCli(["inspect", "--root", ".", "./src", "--limt", "1", "--json"]);

    expect(result.exitCode).toBe(2);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("Unknown option for inspect: --limt");
    expect(result.stderr).not.toContain("project root");
  });

  test("rejects unknown short command flags", async () => {
    const result = await captureCli(["search", "auth", "-z"]);

    expect(result.exitCode).toBe(2);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("Unknown option for search: -z");
  });

  test("file positional validation prints the complete help usage", async () => {
    const expectedUsage =
      "Usage: codegraph file <path> [--root <path>] [--offset <line>] [--limit <lines>] [--max-bytes <bytes>] [--include-graph-context] [--allow-sensitive] [--json | --pretty]";
    const helpUsage = FILE_HELP_TEXT.split("\n").find((line) => line.startsWith("Usage: "));
    const result = await captureCli(["file", "--json", "src/first.ts", "src/second.ts"]);

    expect(helpUsage).toBe(expectedUsage);
    expect(result.exitCode).toBe(2);
    expect(result.stdout).toBe("");
    expect(result.stderr).toBe(`Unexpected positional argument for file: src/second.ts\n${expectedUsage}\n`);
  });

  test("rejects unexpected positionals for commands without include roots", async () => {
    const cases = [
      {
        args: ["impact", "--provider", "raw", "stray-position", "--pretty"],
        expected: "Unexpected positional argument for impact: stray-position",
      },
      {
        args: ["graph-delta", "stray-position"],
        expected: 'Invalid graph-delta project root "stray-position"',
      },
    ];

    for (const entry of cases) {
      const result = await captureCli(entry.args);

      expect(result.exitCode, entry.args[0]).toBe(2);
      expect(result.stdout, entry.args[0]).toBe("");
      expect(result.stderr, entry.args[0]).toContain(entry.expected);
    }
  });

  test("reports impact positional validation when legacy root stat fails", async () => {
    const statSpy = vi.spyOn(fs, "statSync").mockImplementation(() => {
      throw new Error("permission denied");
    });
    try {
      const result = await captureCli(["impact", "src", "--provider", "raw", "--pretty"]);

      expect(result.exitCode).toBe(2);
      expect(result.stdout).toBe("");
      expect(result.stderr).toContain("Unexpected positional argument for impact: src");
    } finally {
      statSpy.mockRestore();
    }
  });

  test("keeps overlapping in-process CLI runs isolated by runtime context", async () => {
    const firstRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "codegraph-runcli-first-"));
    const secondRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "codegraph-runcli-second-"));
    await fsp.writeFile(path.join(firstRoot, "first.ts"), "export const first = 1;\n", "utf8");
    await fsp.writeFile(path.join(secondRoot, "second.ts"), "export const second = 2;\n", "utf8");

    try {
      await Promise.all([
        runCli(["graph", "--json", "--output", "codegraph.json"], {
          cwd: () => firstRoot,
          stdout: () => {
            throw new Error("unexpected first stdout");
          },
        }),
        runCli(["graph", "--json", "--output", "codegraph.json"], {
          cwd: () => secondRoot,
          stdout: () => {
            throw new Error("unexpected second stdout");
          },
        }),
      ]);

      const firstGraph = readJsonRecord(JSON.parse(await fsp.readFile(path.join(firstRoot, "codegraph.json"), "utf8")));
      const secondGraph = readJsonRecord(
        JSON.parse(await fsp.readFile(path.join(secondRoot, "codegraph.json"), "utf8")),
      );
      expect(JSON.stringify(firstGraph)).toContain("first.ts");
      expect(JSON.stringify(firstGraph)).not.toContain("second.ts");
      expect(JSON.stringify(secondGraph)).toContain("second.ts");
      expect(JSON.stringify(secondGraph)).not.toContain("first.ts");
    } finally {
      await Promise.all([
        fsp.rm(firstRoot, { recursive: true, force: true }),
        fsp.rm(secondRoot, { recursive: true, force: true }),
      ]);
    }
  });

  test("doctor reports the effective cache.location from codegraph.config.json", async () => {
    const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), "codegraph-doctor-cache-config-"));
    const cacheLocation = path.join(tempDir, "custom-cache");
    await fsp.mkdir(cacheLocation, { recursive: true });
    await fsp.writeFile(
      path.join(tempDir, "codegraph.config.json"),
      JSON.stringify({ cache: { location: cacheLocation } }),
      "utf8",
    );
    const previousCwd = process.cwd();
    process.chdir(tempDir);
    try {
      const report = buildDoctorReport();
      expect(report.cache.layer).toBe("explicit");
      expect(report.cache.anchor).toBe(cacheLocation.replace(/\\/g, "/"));
    } finally {
      process.chdir(previousCwd);
      await fsp.rm(tempDir, { recursive: true, force: true });
    }
  });

  test("doctor ignores a relative cache.location that would fail real schema validation", async () => {
    const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), "codegraph-doctor-invalid-cache-config-"));
    await fsp.writeFile(
      path.join(tempDir, "codegraph.config.json"),
      JSON.stringify({ cache: { location: "relative-cache-dir" } }),
      "utf8",
    );
    const previousCwd = process.cwd();
    process.chdir(tempDir);
    try {
      const report = buildDoctorReport();
      expect(report.cache.layer).not.toBe("explicit");
      expect(report.cache.anchor).not.toContain("relative-cache-dir");
    } finally {
      process.chdir(previousCwd);
      await fsp.rm(tempDir, { recursive: true, force: true });
    }
  });

  test("doctor falls back to the platform user config when project config has no cache.location", async () => {
    const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), "codegraph-doctor-user-cache-config-"));
    const userConfigRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "codegraph-doctor-user-config-root-"));
    const cacheLocation = path.join(tempDir, "user-custom-cache");
    await fsp.mkdir(path.join(userConfigRoot, "codegraph"), { recursive: true });
    await fsp.writeFile(
      path.join(userConfigRoot, "codegraph", "config.json"),
      JSON.stringify({ cache: { location: cacheLocation } }),
      "utf8",
    );
    const previousCwd = process.cwd();
    process.chdir(tempDir);
    vi.stubEnv("APPDATA", userConfigRoot);
    vi.stubEnv("XDG_CONFIG_HOME", userConfigRoot);
    try {
      const report = buildDoctorReport();
      expect(report.cache.layer).toBe("explicit");
      expect(report.cache.anchor).toBe(cacheLocation.replace(/\\/g, "/"));
    } finally {
      process.chdir(previousCwd);
      vi.unstubAllEnvs();
      await fsp.rm(tempDir, { recursive: true, force: true });
      await fsp.rm(userConfigRoot, { recursive: true, force: true });
    }
  });

  test("builds doctor reports for explicit index artifact paths", async () => {
    const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), "codegraph-doctor-module-"));
    const artifactPath = path.join(tempDir, "codegraph.json");
    await fsp.writeFile(artifactPath, "{}", "utf8");

    try {
      const report = buildDoctorReport(artifactPath);

      expect(report.package.name).toBe("@lzehrung/codegraph");
      expect(report.native.supportedLanguageIds.length).toBeGreaterThan(0);
      expect(report.native.origin).toBeDefined();
      expect(report.native.origin?.updateSafeForCurrentProcess).toBe(report.native.origin?.mode !== "package");
      expect(report.native.update).toMatchObject({
        restartRequired: false,
        runningVersion: report.package.version,
        installedVersion: report.package.version,
        staleRetirementPaths: [],
      });
      expect(report.indexArtifact?.type).toBe("jsonGraph");
      expect(report.indexArtifact?.exists).toBeTruthy();
    } finally {
      await fsp.rm(tempDir, { recursive: true, force: true });
    }
  });

  test("bounds and normalizes stale npm retirement sibling diagnostics", async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "codegraph-doctor-retirement-"));
    const scopeRoot = path.join(root, "node_modules", "@lzehrung");
    const packageRoot = path.join(scopeRoot, "codegraph");
    await Promise.all([
      fsp.mkdir(packageRoot, { recursive: true }),
      fsp.mkdir(path.join(scopeRoot, ".codegraph-z"), { recursive: true }),
      fsp.mkdir(path.join(scopeRoot, ".codegraph-a"), { recursive: true }),
      fsp.mkdir(path.join(scopeRoot, "unrelated"), { recursive: true }),
    ]);

    try {
      expect(findStaleNpmRetirementPaths(packageRoot, 1)).toEqual([
        path.join(scopeRoot, ".codegraph-a").replace(/\\/g, "/"),
      ]);
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });
  test("builds doctor reports for agent artifact bundle directories", async () => {
    const tempRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "codegraph-doctor-artifact-bundle-"));
    const tempDir = path.join(tempRoot, "bundle");
    await fsp.mkdir(tempDir);
    await fsp.writeFile(path.join(tempRoot, "outside.sqlite"), "not in the bundle\n", "utf8");
    await fsp.writeFile(
      path.join(tempDir, "manifest.json"),
      JSON.stringify(
        {
          schemaVersion: 1,
          root: tempDir,
          outDir: tempDir,
          manifestPath: path.join(tempDir, "manifest.json"),
          artifacts: {
            sqlite: "../outside.sqlite",
            graphJson: "graph.json",
            report: "CODEGRAPH_REPORT.md",
            questions: "questions.json",
          },
          graphJsonSchema: "codegraph.graph-json",
        },
        null,
        2,
      ),
      "utf8",
    );
    await fsp.writeFile(path.join(tempDir, "graph.json"), '{"format":"codegraph.graph-json"}\n', "utf8");
    await fsp.writeFile(path.join(tempDir, "CODEGRAPH_REPORT.md"), "# Codegraph Report\n", "utf8");
    await fsp.writeFile(path.join(tempDir, "questions.json"), '{"format":"codegraph.questions"}\n', "utf8");

    try {
      const report = buildDoctorReport(tempDir);

      expect(report.indexArtifact?.type).toBe("artifactBundle");
      expect(report.indexArtifact?.exists).toBeTruthy();
      expect(report.indexArtifact?.details).toMatchObject({
        manifestPresent: true,
        sqlitePresent: false,
        graphJsonPresent: true,
        reportPresent: true,
        questionsPresent: true,
      });
    } finally {
      await fsp.rm(tempRoot, { recursive: true, force: true });
    }
  });

  test("finds a doctor bundle artifact whose file name starts with two dots but not one that leaves the bundle", async () => {
    const tempRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "codegraph-doctor-dotdot-bundle-"));
    const tempDir = path.join(tempRoot, "bundle");
    await fsp.mkdir(tempDir);
    await fsp.writeFile(path.join(tempRoot, "outside.sqlite"), "not in the bundle\n", "utf8");
    await fsp.writeFile(
      path.join(tempDir, "manifest.json"),
      JSON.stringify({
        schemaVersion: 1,
        root: tempDir,
        outDir: tempDir,
        manifestPath: path.join(tempDir, "manifest.json"),
        artifacts: {
          sqlite: "..graph.sqlite",
          graphJson: "../outside.sqlite",
          report: "CODEGRAPH_REPORT.md",
          questions: "..\\outside.sqlite",
        },
        graphJsonSchema: "codegraph.graph-json",
      }),
      "utf8",
    );
    await fsp.writeFile(path.join(tempDir, "..graph.sqlite"), "sqlite placeholder\n", "utf8");
    await fsp.writeFile(path.join(tempDir, "CODEGRAPH_REPORT.md"), "# Codegraph Report\n", "utf8");

    try {
      const report = buildDoctorReport(tempDir);

      expect(report.indexArtifact?.type).toBe("artifactBundle");
      expect(report.indexArtifact?.details).toMatchObject({
        manifestPresent: true,
        sqlitePresent: true,
        graphJsonPresent: false,
        reportPresent: true,
        questionsPresent: false,
      });
    } finally {
      await fsp.rm(tempRoot, { recursive: true, force: true });
    }
  });

  test("runs SQL queries through the extracted sql command handler", async () => {
    const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), "codegraph-sql-module-"));
    const dbPath = path.join(tempDir, "graph.sqlite");
    await fsp.writeFile(path.join(tempDir, "main.ts"), "export function helper() { return 1; }\n", "utf8");
    await captureCli(["graph", "--root", tempDir, "--sqlite", dbPath]);
    const jsonLines: unknown[] = [];

    try {
      await handleSqlCommand({
        positionals: [],
        getOpt: (name) => {
          if (name === "--db") return dbPath;
          if (name === "--query") return "SELECT name FROM symbols WHERE kind = 'function';";
          return undefined;
        },
        hasFlag: (name) => name === "--json",
        cwd: () => process.cwd(),
        writeJSONLine: (value) => jsonLines.push(value),
        writeStdoutLine: () => {
          throw new Error("unexpected stdout");
        },
        writeStderrLine: () => {
          throw new Error("unexpected stderr");
        },
        exit: (code) => {
          throw new Error(`unexpected exit ${code}`);
        },
      });

      const result = readJsonRecord(jsonLines[0]);
      expect(result.columns).toEqual(["name"]);
      expect(result.rows).toEqual([["helper"]]);
    } finally {
      await fsp.rm(tempDir, { recursive: true, force: true });
    }
  });

  test("prints SQL usage and exits when required options are missing", async () => {
    const stderrLines: string[] = [];

    await expect(
      handleSqlCommand({
        positionals: [],
        getOpt: () => undefined,
        hasFlag: () => false,
        cwd: () => process.cwd(),
        writeJSONLine: () => {
          throw new Error("unexpected json output");
        },
        writeStdoutLine: () => {
          throw new Error("unexpected stdout");
        },
        writeStderrLine: (message) => stderrLines.push(message),
        exit: (code) => {
          throw new Error(`sql exit ${code}`);
        },
      }),
    ).rejects.toThrow("sql exit 2");

    expect(stderrLines).toEqual([
      'Usage: codegraph sql <sqlite-path> "SELECT ..." [--json | --pretty] OR codegraph sql --db <sqlite-path> --query "SELECT ..." [--json | --pretty]',
    ]);
  });

  test("resolves relative SQL database paths against the injected runtime cwd", async () => {
    const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), "codegraph-sql-relative-"));
    const dbPath = path.join(tempDir, "graph.sqlite");
    await fsp.writeFile(path.join(tempDir, "main.ts"), "export const answer = 42;\n", "utf8");
    await captureCli(["graph", "--root", tempDir, "--sqlite", dbPath]);
    const jsonLines: unknown[] = [];

    try {
      await handleSqlCommand({
        positionals: [],
        getOpt: (name) => {
          if (name === "--sqlite") return "graph.sqlite";
          if (name === "--query") return "SELECT path FROM files ORDER BY path;";
          return undefined;
        },
        hasFlag: (name) => name === "--json",
        cwd: () => tempDir,
        writeJSONLine: (value) => jsonLines.push(value),
        writeStdoutLine: () => {
          throw new Error("unexpected stdout");
        },
        writeStderrLine: () => {
          throw new Error("unexpected stderr");
        },
        exit: (code) => {
          throw new Error(`unexpected exit ${code}`);
        },
      });

      const result = readJsonRecord(jsonLines[0]);
      expect(result.columns).toEqual(["path"]);
      expect(JSON.stringify(result.rows)).toContain("main.ts");
    } finally {
      await fsp.rm(tempDir, { recursive: true, force: true });
    }
  });

  test("forwards custom language mappings through the graph-delta command handler", async () => {
    const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), "codegraph-delta-module-"));
    const outputPath = path.join(tempDir, "delta.json");
    const sourcePath = path.join(tempDir, "main.tpl");
    const helperPath = path.join(tempDir, "helper.ts");
    await fsp.writeFile(sourcePath, "import { helper } from './helper';\nhelper();\n", "utf8");
    await fsp.writeFile(helperPath, "export function helper() { return 1; }\n", "utf8");
    const languageExtensions = { ".tpl": "ts" };
    const expectedEdge = { from: "main.tpl", to: { type: "file", path: "helper.ts" }, raw: "./helper" };

    try {
      await handleGraphDeltaCommand({
        projectRootFs: tempDir,
        files: [sourcePath, helperPath],
        getOpt: (name) => {
          if (name === "--output") return outputPath;
          return undefined;
        },
        hasFlag: (name) => name === "--json",
        cwd: () => process.cwd(),
        workerOpts: {},
        cacheLocation: undefined,
        progressHandler: undefined,
        graphOptions: undefined,
        languageExtensions,
        gitBase: undefined,
        gitHead: undefined,
        changedSince: undefined,
        writeJSONLine: () => {
          throw new Error("unexpected json stdout");
        },
        writeStdoutLine: () => {
          throw new Error("unexpected stdout");
        },
      });

      const report = readJsonRecord(JSON.parse(await fsp.readFile(outputPath, "utf8")));
      expect(report.changedFiles).toEqual(["helper.ts", "main.tpl"]);
      expect(report.added).toEqual([expectedEdge]);
      expect(report.removed).toEqual([]);
    } finally {
      await fsp.rm(tempDir, { recursive: true, force: true });
    }
  });

  test("inspect leaves the worker decision to the build rather than forcing it", async () => {
    const emptyIndex: ProjectIndex = {
      graph: { nodes: new Set<string>(), edges: [] },
      modules: new Map(),
      byFile: new Map(),
      exportCache: new Map(),
      scopeCache: new Map(),
    };
    const buildSpy = vi.spyOn(indexerBuild, "buildProjectIndexIncremental").mockResolvedValue(emptyIndex);
    // Well above and well below the pool's auto threshold. Neither should decide anything here:
    // a session sees the project's total file count, while the pool is worth creating or not
    // based on how many files a given build will parse, which only the build knows.
    const largeFiles = Array.from({ length: NATIVE_WORKER_AUTO_FILE_THRESHOLD * 8 }, (_, i) => `file-${i}.ts`);
    const smallFiles = largeFiles.slice(0, 2);

    try {
      await handleInspectCommand(createInspectContext({ resolveFilesFromRoots: async () => smallFiles }));
      await handleInspectCommand(createInspectContext({ resolveFilesFromRoots: async () => largeFiles }));

      expect(buildSpy.mock.calls[0]?.[1]?.useNativeWorkers).toBeUndefined();
      expect(buildSpy.mock.calls[1]?.[1]?.useNativeWorkers).toBeUndefined();
    } finally {
      buildSpy.mockRestore();
    }
  });
  test("inspect pretty output renders sectioned summaries", async () => {
    const root = await mkTmpDir("codegraph-inspect-pretty-");
    const filePath = path.join(root, "main.ts");
    await fsp.writeFile(filePath, "export const value = 1;\n", "utf8");
    const stdout: string[] = [];

    try {
      await handleInspectCommand(
        createInspectContext({
          projectRootFs: root,
          includeRootsAbs: [root],
          resolveFilesFromRoots: async () => [filePath],
          hasFlag: () => false,
          writeStdoutLine: (message) => stdout.push(message),
        }),
      );

      expect(stdout).toHaveLength(1);
      expect(stdout[0]).toContain("Files: 1 total");
      expect(stdout[0]).toContain("Hotspots:");
      expect(stdout[0]).toContain("Recommended commands:");
      expect(stdout[0]).toContain("Duplicates: disabled");
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  test("passes resolved hotspot files as the current project scope", async () => {
    const root = await mkTmpDir("codegraph-hotspots-scope-options-");
    const cacheDir = path.join(root, ".codegraph", "cache", "index-v1");
    const files = [path.join(root, "src", "main.ts")];
    const emptyIndex: ProjectIndex = {
      graph: { nodes: new Set<string>(), edges: [] },
      modules: new Map(),
      byFile: new Map(),
      exportCache: new Map(),
      scopeCache: new Map(),
    };
    const buildSpy = vi.spyOn(indexerBuild, "buildProjectIndexIncremental").mockResolvedValue(emptyIndex);

    try {
      await fsp.mkdir(cacheDir, { recursive: true });
      await fsp.writeFile(
        path.join(cacheDir, "manifest.json"),
        JSON.stringify({ updatedAt: Date.now(), lastCommit: "test-commit" }),
        "utf8",
      );
      await handleHotspotsCommand(
        createInspectContext({
          projectRootFs: root,
          includeRootsAbs: [path.join(root, "src")],
          resolveFilesFromRoots: async () => files,
          getOpt: () => undefined,
          hasFlag: (name) => name === "--json",
        }),
      );

      expect(buildSpy).toHaveBeenCalledWith(
        root,
        expect.objectContaining({
          files,
          filesAreProjectScope: true,
          cache: "disk",
        }),
      );
    } finally {
      buildSpy.mockRestore();
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  test("invalidates persisted build options when the native runtime fingerprint changes", () => {
    const current = summarizeBuildOptions();
    expect(current.nativeRuntimeFingerprint).toBe(getNativeRuntimeFingerprint());
    expect(diffBuildOptions({ ...current, nativeRuntimeFingerprint: "stale-native-fingerprint" }, {})).toContain(
      "native",
    );

    const legacy = { ...current };
    delete legacy.nativeRuntimeFingerprint;
    expect(diffBuildOptions(legacy, {})).toContain("native");
  });
  test("ignores the removed preset field when comparing persisted build options", () => {
    const current = summarizeBuildOptions({ cache: "disk", cacheStrict: true });
    expect(current).not.toHaveProperty("preset");

    const legacyManifest = { ...current, preset: "code-review" };
    expect(diffBuildOptions(legacyManifest, { cache: "disk", cacheStrict: true })).not.toContain("preset");
  });

  test("uses shared cache-mode validation in the extracted graph-delta command handler", async () => {
    await expect(
      handleGraphDeltaCommand({
        projectRootFs: process.cwd(),
        files: [],
        getOpt: (name) => (name === "--cache" ? "banana" : undefined),
        hasFlag: () => false,
        cwd: () => process.cwd(),
        workerOpts: {},
        cacheLocation: undefined,
        progressHandler: undefined,
        graphOptions: undefined,
        languageExtensions: undefined,
        gitBase: undefined,
        gitHead: undefined,
        changedSince: undefined,
        writeStdoutLine: () => {
          throw new Error("unexpected stdout");
        },
        writeJSONLine: () => {
          throw new Error("unexpected json stdout");
        },
      }),
    ).rejects.toThrow('Invalid --cache value "banana". Expected one of: off, memory, disk.');
  });

  test("graph-delta --json parses and emits JSON while unsupported flags still error", async () => {
    const root = await createTwoCommitCycleProject("codegraph-graph-delta-json-", runCliModuleGit);
    try {
      const json = await captureCli([
        "graph-delta",
        "--root",
        root,
        "--git-base",
        "HEAD~1",
        "--git-head",
        "HEAD",
        "--json",
      ]);
      expect(json.exitCode).toBeUndefined();
      const payload = readJsonRecord(JSON.parse(json.stdout));
      expect(Array.isArray(payload.changedFiles)).toBe(true);
      expect(Array.isArray(payload.added)).toBe(true);
      expect(Array.isArray(payload.removed)).toBe(true);

      const bad = await captureCli(["graph-delta", "--root", root, "--not-a-real-flag"]);
      expect(bad.exitCode).toBe(2);
      expect(bad.stderr).toContain("Unknown option for graph-delta: --not-a-real-flag");
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  test("impact command retains parsed cache only when reference context is requested", async () => {
    const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), "codegraph-impact-module-"));
    const sourcePath = path.join(tempDir, "feature.ts");
    const diffText = [
      "diff --git a/feature.ts b/feature.ts",
      "index 1111111..2222222 100644",
      "--- a/feature.ts",
      "+++ b/feature.ts",
      "@@ -1,3 +1,3 @@",
      " export function feature() {",
      "-  return 1;",
      "+  return 2;",
      " }",
      "",
    ].join("\n");
    const capturedIndexOptions: BuildOptions[] = [];
    const originalBuildProjectIndexIncremental = indexerBuild.buildProjectIndexIncremental;
    const buildSpy = vi
      .spyOn(indexerBuild, "buildProjectIndexIncremental")
      .mockImplementation(async (projectRoot, opts) => {
        if (opts) capturedIndexOptions.push(opts);
        return await originalBuildProjectIndexIncremental(projectRoot, opts);
      });

    try {
      await fsp.writeFile(sourcePath, "export function feature() {\n  return 2;\n}\n", "utf8");
      const baseContext = {
        projectRootFs: tempDir,
        readStdin: async () => diffText,
        writeJSONLine: () => undefined,
      } satisfies Partial<ImpactCommandContext>;

      await handleImpactCommand(createImpactContext(baseContext));
      await handleImpactCommand(
        createImpactContext({
          ...baseContext,
          getOpt: (name) => {
            if (name === "--provider") return "raw";
            if (name === "--ref-context") return "line";
            return undefined;
          },
        }),
      );
      await handleImpactCommand(
        createImpactContext({
          ...baseContext,
          hasFlag: (name) => name === "--json" || name === "--cache-verify",
        }),
      );

      expect(capturedIndexOptions[0]?.keepParsed).toBeUndefined();
      expect(capturedIndexOptions[1]?.keepParsed).toBe(true);
      expect(capturedIndexOptions[2]?.cacheVerify).toBe(true);
    } finally {
      buildSpy.mockRestore();
      await fsp.rm(tempDir, { recursive: true, force: true });
    }
  });

  test("chunks files through the extracted chunk command handler", async () => {
    const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), "codegraph-chunk-module-"));
    const filePath = path.join(tempDir, "sample.ts");
    await fsp.writeFile(filePath, "export function alpha() {\n  return 1;\n}\n", "utf8");
    const jsonLines: unknown[] = [];
    const stderrLines: string[] = [];

    try {
      await handleChunkCommand({
        positionals: [filePath],
        getOpt: () => undefined,
        hasFlag: (name) => name === "--json",
        root: tempDir,
        writeJSONLine: (value) => jsonLines.push(value),
        writeStdoutLine: () => {
          throw new Error("unexpected stdout");
        },
        writeStderrLine: (message) => stderrLines.push(message),
        exit: (code) => {
          throw new Error(`unexpected exit ${code}`);
        },
      });

      expect(stderrLines).toEqual([]);
      expect(Array.isArray(jsonLines[0])).toBeTruthy();
      const chunks = jsonLines[0] as Array<Record<string, unknown>>;
      expect(chunks.length).toBeGreaterThan(0);
      expect(chunks[0]?.filePath).toBe("sample.ts");
    } finally {
      await fsp.rm(tempDir, { recursive: true, force: true });
    }
  });

  test("runs chunk relative paths against the injected runtime cwd", async () => {
    const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), "codegraph-chunk-cwd-"));
    const filePath = path.join(tempDir, "sample.ts");
    await fsp.writeFile(filePath, "export function beta() {\n  return 2;\n}\n", "utf8");

    try {
      const pretty = await captureCli(["chunk", "sample.ts", "--min-tokens", "1", "--max-tokens", "50"], {
        cwd: tempDir,
      });
      const result = await captureCli(["chunk", "--json", "sample.ts", "--min-tokens", "1", "--max-tokens", "50"], {
        cwd: tempDir,
      });

      expect(pretty).toMatchObject({ stderr: "", exitCode: undefined });
      expect(pretty.stdout).toContain("chunk(s).");
      expect(pretty.stdout).toContain("- sample.ts:1");
      expect(pretty.stdout).toContain("function beta");
      expect(result.stderr).toBe("");
      const chunks = JSON.parse(result.stdout) as Array<Record<string, unknown>>;
      expect(chunks.length).toBeGreaterThan(0);
      expect(chunks[0]?.filePath).toBe("sample.ts");
    } finally {
      await fsp.rm(tempDir, { recursive: true, force: true });
    }
  });

  test("prints chunk usage and exits when no input file is provided", async () => {
    const stderrLines: string[] = [];

    await expect(
      handleChunkCommand(
        createChunkContext({
          writeStderrLine: (message) => stderrLines.push(message),
        }),
      ),
    ).rejects.toThrow("chunk exit 2");

    expect(stderrLines).toContain(
      "Usage: codegraph chunk <file-path> [--root <path>] [--layout partition|nested] [--language <language>] [--min-tokens <n>] [--max-tokens <n>] [--max-chars <n>] [--text] [--json | --pretty]",
    );
    expect(stderrLines).toContain(
      "  --root PATH       Project root; paths and chunk IDs are relative to it (default: current directory)",
    );
    expect(stderrLines).toContain(
      "  --layout LAYOUT   partition (default) or nested, which also returns declarations inside chunks",
    );
    expect(stderrLines).toContain("  --max-chars N     Maximum characters per chunk (default: 16 times --max-tokens)");
    expect(stderrLines).toContain("  --text            Force text chunking mode");
  });

  test("accepts every chunk language advertised in its usage output", async () => {
    const stderrLines: string[] = [];
    await expect(
      handleChunkCommand(
        createChunkContext({
          writeStderrLine: (message) => stderrLines.push(message),
        }),
      ),
    ).rejects.toThrow("chunk exit 2");

    const languageHelp = stderrLines.find((line) => line.startsWith("  --language LANG"));
    const languages = languageHelp?.match(/\((.+)\)$/)?.[1].split(", ") ?? [];
    expect(languages.length).toBeGreaterThan(0);

    const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), "codegraph-chunk-languages-"));
    const filePath = path.join(tempDir, "sample.txt");
    await fsp.writeFile(filePath, "export const value = 1;\n", "utf8");

    try {
      for (const language of languages) {
        await expect(
          handleChunkCommand(
            createChunkContext({
              positionals: [filePath],
              root: tempDir,
              getOpt: (name) => {
                if (name === "--language") return language;
                if (name === "--min-tokens") return "1";
                if (name === "--max-tokens") return "50";
                return undefined;
              },
              writeJSONLine: () => {},
            }),
          ),
        ).resolves.toBeUndefined();
      }
    } finally {
      await fsp.rm(tempDir, { recursive: true, force: true });
    }
  });

  test("rejects invalid chunk token and character bounds as usage errors", async () => {
    const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), "codegraph-chunk-invalid-bounds-"));
    const filePath = path.join(tempDir, "sample.ts");
    await fsp.writeFile(filePath, "export const value = 1;\n", "utf8");
    const invalidBounds: Array<{ options: Record<string, string>; message: string }> = [
      {
        options: { "--min-tokens": "100", "--max-tokens": "50" },
        message: 'Invalid --max-tokens value "50". Expected a value greater than or equal to --min-tokens.',
      },
      {
        options: { "--min-tokens": "many" },
        message: 'Invalid --min-tokens value "many". Expected a positive integer.',
      },
      { options: { "--max-tokens": "0" }, message: 'Invalid --max-tokens value "0". Expected a positive integer.' },
      { options: { "--max-chars": "0" }, message: 'Invalid --max-chars value "0". Expected a positive integer.' },
    ];

    try {
      for (const { options, message } of invalidBounds) {
        const stderrLines: string[] = [];
        await expect(
          handleChunkCommand(
            createChunkContext({
              positionals: ["sample.ts"],
              root: tempDir,
              getOpt: (name) => options[name],
              writeStderrLine: (line) => stderrLines.push(line),
            }),
          ),
        ).rejects.toThrow("chunk exit 2");
        expect(stderrLines).toEqual([message]);
      }
    } finally {
      await fsp.rm(tempDir, { recursive: true, force: true });
    }
  });

  test("caps chunks at --max-chars, even a line without whitespace", async () => {
    const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), "codegraph-chunk-max-chars-"));
    const entries = Array.from({ length: 40 }, (_, index) => `"key${index}":${index}`);
    const source = `{${entries.join(",")}}\n`;
    await fsp.writeFile(path.join(tempDir, "data.json"), source, "utf8");
    const jsonLines: unknown[] = [];

    try {
      await handleChunkCommand(
        createChunkContext({
          positionals: ["data.json"],
          root: tempDir,
          getOpt: (name) => (name === "--max-chars" ? "120" : undefined),
          hasFlag: (name) => name === "--json",
          writeJSONLine: (value) => jsonLines.push(value),
        }),
      );

      const texts = readJsonArray(jsonLines[0]).map((chunk) => readJsonRecord(chunk).text);
      const expected: string[] = [];
      for (let start = 0; start < source.length; start += 120) expected.push(source.slice(start, start + 120));
      expect(texts).toEqual(expected);
    } finally {
      await fsp.rm(tempDir, { recursive: true, force: true });
    }
  });

  test("prints no whitespace-only text chunk for blank lines next to an oversized line", async () => {
    const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), "codegraph-chunk-blank-lines-"));
    const array = `[${Array.from({ length: 250 }, (_, index) => index % 10).join(",")}]\n`;
    await fsp.writeFile(path.join(tempDir, "array.json"), `\n${array}`, "utf8");
    await fsp.writeFile(path.join(tempDir, "tail.txt"), `${"0,1,2,3,4,5,6,7,8,9,".repeat(3)}\n\n`, "utf8");
    // The blank line fits the next line, not the last piece of the oversized line before it.
    await fsp.writeFile(path.join(tempDir, "end.txt"), `${"!".repeat(401)}\n${" ".repeat(6398)}\nx`, "utf8");

    try {
      const chunksOf = async (file: string, options: Record<string, string>) => {
        const jsonLines: unknown[] = [];
        await handleChunkCommand(
          createChunkContext({
            positionals: [file],
            root: tempDir,
            getOpt: (name) => options[name],
            hasFlag: (name) => name === "--json" || name === "--text",
            writeJSONLine: (value) => jsonLines.push(value),
          }),
        );
        return readJsonArray(jsonLines[0]).map(readJsonRecord);
      };

      const arrayChunks = await chunksOf("array.json", {});
      expect(arrayChunks.map((chunk) => [chunk.startLine, chunk.endLine, chunk.tokenCount])).toEqual([
        [1, 2, 400],
        [2, 2, 101],
      ]);
      const tailChunks = await chunksOf("tail.txt", { "--min-tokens": "1", "--max-tokens": "20" });
      expect(tailChunks.map((chunk) => [chunk.startLine, chunk.endLine, chunk.tokenCount])).toEqual([
        [1, 1, 20],
        [1, 1, 20],
        [1, 2, 20],
      ]);
      const endChunks = await chunksOf("end.txt", {});
      expect(endChunks.map((chunk) => [chunk.startLine, chunk.endLine, chunk.tokenCount])).toEqual([
        [1, 1, 400],
        [1, 1, 1],
        [2, 3, 1],
      ]);
    } finally {
      await fsp.rm(tempDir, { recursive: true, force: true });
    }
  });

  test("forces text chunking with inferred data-file language ids", async () => {
    const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), "codegraph-chunk-text-"));
    const filePath = path.join(tempDir, "sample.json");
    await fsp.writeFile(filePath, '{"name":"codegraph","enabled":true}\n', "utf8");
    const jsonLines: unknown[] = [];

    try {
      await handleChunkCommand(
        createChunkContext({
          positionals: ["sample.json"],
          root: tempDir,
          hasFlag: (name) => name === "--json" || name === "--text",
          writeJSONLine: (value) => jsonLines.push(value),
        }),
      );

      const chunks = readJsonArray(jsonLines[0]).map(readJsonRecord);
      expect(chunks.length).toBeGreaterThan(0);
      expect(chunks[0]?.languageId).toBe("json");
      expect(chunks[0]?.filePath).toBe("sample.json");
      expect(chunks[0]?.mode).toBe("text");
      // Text chunking was asked for, so it is not a fallback.
      expect(chunks[0]?.fallback).toBeUndefined();
    } finally {
      await fsp.rm(tempDir, { recursive: true, force: true });
    }
  });

  test("chunks Markdown as text, accepts --language markdown and reports the fallback", async () => {
    const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), "codegraph-chunk-markdown-"));
    const source = "# Guide\n\nInstall the package.\n";
    await fsp.writeFile(path.join(tempDir, "guide.md"), source, "utf8");
    await fsp.writeFile(path.join(tempDir, "notes.txt"), source, "utf8");
    const fallback = { kind: "no-grammar", reason: "markdown has no chunking grammar; chunked as text" };

    try {
      for (const [file, language] of [
        ["guide.md", undefined],
        ["notes.txt", "markdown"],
      ] as const) {
        const jsonLines: unknown[] = [];
        await handleChunkCommand(
          createChunkContext({
            positionals: [file],
            root: tempDir,
            getOpt: (name) => (name === "--language" ? language : undefined),
            hasFlag: (name) => name === "--json",
            writeJSONLine: (value) => jsonLines.push(value),
          }),
        );
        const chunks = readJsonArray(jsonLines[0]).map(readJsonRecord);
        expect(
          chunks.map((chunk) => [chunk.type, chunk.languageId, chunk.text, chunk.mode, chunk.fallback]),
          file,
        ).toEqual([["text", "markdown", source, "text", fallback]]);
      }

      const pretty = await captureCli(["chunk", "guide.md"], { cwd: tempDir });
      expect(pretty.stdout.split("\n").slice(0, 2)).toEqual([
        "1 chunk(s).",
        "Fallback (no-grammar): markdown has no chunking grammar; chunked as text.",
      ]);
    } finally {
      await fsp.rm(tempDir, { recursive: true, force: true });
    }
  });

  test("reports chunk read failures through the command handler", async () => {
    const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), "codegraph-missing-chunk-root-"));
    const stderrLines: string[] = [];

    try {
      await expect(
        handleChunkCommand(
          createChunkContext({
            positionals: ["missing.ts"],
            root: tempDir,
            writeStderrLine: (message) => stderrLines.push(message),
          }),
        ),
      ).rejects.toThrow("chunk exit 1");

      expect(stderrLines[0]).toContain("Chunking failed:");
      expect(stderrLines[0]).toContain("missing.ts");
    } finally {
      await fsp.rm(tempDir, { recursive: true, force: true });
    }
  });

  test("runs bounded JSON and pretty file views through the main CLI dispatcher", async () => {
    const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), "codegraph-cli-file-view-"));
    await fsp.writeFile(path.join(tempDir, "util.ts"), "export const first = 1;\nexport const second = 2;\n", "utf8");
    await fsp.writeFile(
      path.join(tempDir, "main.ts"),
      "import { second } from './util';\nexport const result = second;\n",
      "utf8",
    );

    try {
      const jsonResult = await captureCli([
        "file",
        "--json",
        "util.ts",
        "--root",
        tempDir,
        "--offset",
        "2",
        "--limit",
        "1",
        "--max-bytes",
        "8",
      ]);
      const jsonView = readJsonRecord(JSON.parse(jsonResult.stdout));

      expect(jsonResult).toMatchObject({ stderr: "", exitCode: undefined });
      expect(jsonView).toMatchObject({
        file: "util.ts",
        offset: 2,
        limit: 1,
        totalLines: 3,
        content: "2\texport c",
        text: "export c",
        truncated: true,
        page: { nextOffset: 3 },
      });
      expect(jsonView.graphContext).toBeUndefined();

      const prettyResult = await captureCli([
        "file",
        "util.ts",
        "--root",
        tempDir,
        "--offset",
        "2",
        "--limit",
        "1",
        "--max-bytes",
        "100",
      ]);
      expect(prettyResult).toEqual({
        stdout: [
          "File: util.ts",
          "Lines 2-2 of 3",
          "2\texport const second = 2;",
          "Next page: codegraph file util.ts --offset 3 --limit 1",
          "",
        ].join("\n"),
        stderr: "",
        exitCode: undefined,
      });

      const contextualResult = await captureCli([
        "file",
        "util.ts",
        "--root",
        tempDir,
        "--limit",
        "1",
        "--max-bytes",
        "100",
        "--include-graph-context",
        "--json",
      ]);
      const contextualView = readJsonRecord(JSON.parse(contextualResult.stdout));
      const graphContext = readJsonRecord(contextualView.graphContext);
      expect(graphContext.usedBy).toEqual(["main.ts"]);
    } finally {
      await fsp.rm(tempDir, { recursive: true, force: true });
    }
  });

  test.each([
    { option: "--limit", maximum: MAX_FILE_VIEW_LINES },
    { option: "--max-bytes", maximum: MAX_FILE_VIEW_BYTES },
  ])("rejects $option values above the file view bound", async ({ option, maximum }) => {
    const excessiveValue = maximum + 1;
    const result = await captureCli(["file", "--json", "util.ts", option, String(excessiveValue)]);

    expect(result).toEqual({
      stdout: "",
      stderr: `Invalid ${option} value "${excessiveValue}". Expected an integer from 1 to ${maximum}.\n`,
      exitCode: 1,
    });
  });

  test("redacts environment files through the CLI dispatcher unless sensitive access is explicit", async () => {
    const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), "codegraph-cli-sensitive-file-view-"));
    const sensitiveText = "API_TOKEN=dispatcher-secret\nUSER=alice\n";
    await fsp.writeFile(path.join(tempDir, ".env.local"), sensitiveText, "utf8");

    try {
      const redactedResult = await captureCli(["file", ".env.local", "--root", tempDir, "--json"]);
      const redactedView = readJsonRecord(JSON.parse(redactedResult.stdout));

      expect(redactedResult).toMatchObject({ stderr: "", exitCode: undefined });
      expect(redactedResult.stdout).not.toContain("dispatcher-secret");
      expect(redactedView).toMatchObject({
        file: ".env.local",
        text: "Sensitive environment values omitted.\nKeys: API_TOKEN, USER",
        content: "1\tSensitive environment values omitted.\n2\tKeys: API_TOKEN, USER",
        sensitive: { kind: "environment", redacted: true, allowSensitiveRequired: true },
      });

      const allowedResult = await captureCli(["file", ".env.local", "--root", tempDir, "--allow-sensitive", "--json"]);
      const allowedView = readJsonRecord(JSON.parse(allowedResult.stdout));

      expect(allowedResult).toMatchObject({ stderr: "", exitCode: undefined });
      expect(allowedView).toMatchObject({
        text: sensitiveText,
        content: "1\tAPI_TOKEN=dispatcher-secret\n2\tUSER=alice\n3\t",
        sensitive: { kind: "environment", redacted: false, allowSensitiveRequired: true },
      });
    } finally {
      await fsp.rm(tempDir, { recursive: true, force: true });
    }
  });

  test("writes search timing and index reports without changing command output", async () => {
    const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), "codegraph-cli-search-report-"));
    const reportPath = path.join(tempDir, "search-report.json");
    await fsp.writeFile(path.join(tempDir, "entry.ts"), "export const searchableValue = 1;\n", "utf8");

    try {
      const result = await captureCli([
        "search",
        "searchableValue",
        "--root",
        tempDir,
        "--mode",
        "text",
        "--json",
        "--report-file",
        reportPath,
      ]);
      const response = readJsonRecord(JSON.parse(result.stdout));
      const report = readJsonRecord(JSON.parse(await fsp.readFile(reportPath, "utf8")));
      const timings = readJsonRecord(report.timings);

      expect(result.exitCode).toBeUndefined();
      expect(stripCliProgressLines(result.stderr)).toBe("");
      expect(response.results).toBeTypeOf("object");
      expect(report.command).toBe("search");
      expect(timings.commandMs).toBeTypeOf("number");
      expect(timings.totalMs).toBeTypeOf("number");
      expect(readJsonRecord(readJsonRecord(report.index).files).total).toBe(1);
    } finally {
      await fsp.rm(tempDir, { recursive: true, force: true });
    }
  });

  test("writes inspect timing and index reports without changing command output", async () => {
    const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), "codegraph-cli-inspect-report-"));
    const reportPath = path.join(tempDir, "inspect-report.json");
    await fsp.writeFile(path.join(tempDir, "entry.ts"), "export const inspectedValue = 1;\n", "utf8");

    try {
      const result = await captureCli(["inspect", "--root", tempDir, "--json", "--report-file", reportPath]);
      const response = readJsonRecord(JSON.parse(result.stdout));
      const report = readJsonRecord(JSON.parse(await fsp.readFile(reportPath, "utf8")));
      const timings = readJsonRecord(report.timings);

      expect(result.exitCode).toBeUndefined();
      expect(response.files).toBeTypeOf("object");
      expect(report.command).toBe("inspect");
      expect(timings.commandMs).toBeTypeOf("number");
      expect(timings.totalMs).toBeTypeOf("number");
      expect(readJsonRecord(readJsonRecord(report.index).files).total).toBe(1);
    } finally {
      await fsp.rm(tempDir, { recursive: true, force: true });
    }
  });

  test("keeps inspect duplicate analysis opt-in and emits bounded summaries", async () => {
    const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), "codegraph-cli-inspect-duplicates-"));
    const clone = [
      "export function calculate(values: number[]): number {",
      "  const positive = values.filter((value) => value > 0);",
      "  const doubled = positive.map((value) => value * 2);",
      "  const bounded = doubled.filter((value) => value < 1000);",
      "  const total = bounded.reduce((sum, value) => sum + value, 0);",
      "  const average = bounded.length ? total / bounded.length : 0;",
      "  const rounded = Math.round(average * 100) / 100;",
      "  return Number.isFinite(rounded) ? rounded : 0;",
      "}",
      "",
    ].join("\n");
    await Promise.all([
      fsp.writeFile(path.join(tempDir, "first.ts"), clone, "utf8"),
      fsp.writeFile(path.join(tempDir, "second.ts"), clone, "utf8"),
    ]);

    try {
      const defaultResult = await captureCli(["inspect", "--root", tempDir, "--cache", "off", "--json"]);
      const enabledResult = await captureCli([
        "inspect",
        "--root",
        tempDir,
        "--cache",
        "off",
        "--duplicates",
        "--limit",
        "1",
        "--json",
      ]);
      const defaultReport = readJsonRecord(JSON.parse(defaultResult.stdout));
      const defaultDuplicates = readJsonRecord(defaultReport.duplicates);
      const enabledReport = readJsonRecord(JSON.parse(enabledResult.stdout));
      const enabledDuplicates = readJsonRecord(enabledReport.duplicates);

      expect(defaultResult.exitCode).toBeUndefined();
      expect(defaultDuplicates).toEqual({ enabled: false });
      expect(enabledResult.exitCode).toBeUndefined();
      expect(enabledDuplicates.enabled).toBe(true);
      expect(enabledDuplicates.minConfidence).toBe("high");
      expect(readJsonArray(enabledDuplicates.top)).toHaveLength(1);

      await captureCli(["index", "--root", tempDir, "--json"]);
      const warmResult = await captureCli(["inspect", "--root", tempDir, "--duplicates", "--limit", "1", "--json"]);
      const warmReport = readJsonRecord(JSON.parse(warmResult.stdout));
      expect(warmReport.files).toEqual({ total: 2, byLanguage: { ts: 2 } });
      expect(warmReport.duplicates).toEqual(enabledDuplicates);
    } finally {
      await fsp.rm(tempDir, { recursive: true, force: true });
    }
  });

  test("runs graph exploration commands through the main CLI dispatcher", async () => {
    const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), "codegraph-cli-explore-"));
    await fsp.writeFile(path.join(tempDir, "util.ts"), "export function helper() { return 1; }\n", "utf8");
    await fsp.writeFile(
      path.join(tempDir, "main.ts"),
      "import { helper } from './util';\nimport missing from 'missing-pkg';\nexport function run() { return helper() + missing; }\n",
      "utf8",
    );

    try {
      const deps = await captureCli(["deps", "main.ts", "--root", tempDir, "--json"]);
      const warmDeps = await captureCli(["deps", "main.ts", "--root", tempDir, "--json", "--progress"]);
      const rdeps = await captureCli(["rdeps", "util.ts", "--root", tempDir]);
      const graphPath = await captureCli(["path", "main.ts", "util.ts", "--root", tempDir]);
      const cycles = await captureCli(["cycles", "--root", tempDir, "--progress"]);
      const unresolved = await captureCli(["unresolved", "--root", tempDir, "--verbose"]);
      const apiSurface = await captureCli(["apisurface", "--root", tempDir, "--progress"]);

      expect(JSON.stringify(JSON.parse(deps.stdout))).toContain("util.ts");
      expect(warmDeps.stderr).toContain("Checking project index");
      expect(warmDeps.stderr).toContain("Checked project index");
      expect(warmDeps.stderr).not.toContain("Building project index");
      expect(warmDeps.stderr).not.toContain("files processed");
      expect(rdeps.stdout).toContain("Reverse dependencies for util.ts (depth 1; 0 omitted):");
      expect(graphPath.stdout).toContain("main.ts");
      expect(graphPath.stdout).toContain("util.ts");
      expect(cycles.stdout).toContain("No dependency cycles found.");
      expect(cycles.stderr).toContain("Checked project index");
      expect(cycles.stderr).not.toContain("Building project index");
      expect(unresolved.stdout).toContain("missing-pkg");
      expect(unresolved.stdout).toContain('as "missing-pkg"');
      expect(apiSurface.stdout).toContain("API Surface");
      expect(apiSurface.stdout).toContain("run");
      expect(apiSurface.stderr).toContain("Checked project index");
      expect(apiSurface.stderr).not.toContain("Building project index");
    } finally {
      await fsp.rm(tempDir, { recursive: true, force: true });
    }
  });

  test("cycles pretty output counts cycles in the singular and prints project-relative hint paths", async () => {
    const tempDir = await mkTmpDir("codegraph-cli-cycles-pretty-");
    await fsp.writeFile(path.join(tempDir, "a.ts"), 'import { b } from "./b";\nexport const a = () => b;\n', "utf8");
    await fsp.writeFile(path.join(tempDir, "b.ts"), 'import { a } from "./a";\nexport const b = () => a;\n', "utf8");
    try {
      const one = await captureCli(["cycles", "--root", tempDir, "--cache", "off"]);
      expect(one.stdout).toContain("Found 1 dependency cycle (sorted by priority):");
      expect(one.stdout).not.toContain("1 dependency cycles");
      const hint = one.stdout.split("\n").find((line) => line.startsWith("  Hint: "));
      expect(hint).toMatch(/^ {2}Hint: Break [ab]\.ts -> [ab]\.ts \(import \.\/[ab]\) to reduce SCC coupling/);
      expect(one.stdout).not.toContain(tempDir.replace(/\\/g, "/"));
      expect(one.stdout).not.toContain(tempDir);

      await fsp.writeFile(path.join(tempDir, "c.ts"), 'import { d } from "./d";\nexport const c = () => d;\n', "utf8");
      await fsp.writeFile(path.join(tempDir, "d.ts"), 'import { c } from "./c";\nexport const d = () => c;\n', "utf8");
      const two = await captureCli(["cycles", "--root", tempDir, "--cache", "off"]);
      expect(two.stdout).toContain("Found 2 dependency cycles (sorted by priority):");
    } finally {
      await fsp.rm(tempDir, { recursive: true, force: true });
    }
  });

  test("runs drift through the main CLI dispatcher with policy exits", async () => {
    const tempDir = await createTwoCommitCycleProject("codegraph-cli-drift-", runCliModuleGit);
    try {
      const json = await captureCli([
        "drift",
        "src",
        "--root",
        tempDir,
        "--base",
        "HEAD~1",
        "--head",
        "HEAD",
        "--json",
      ]);
      const noFail = await captureCli([
        "drift",
        "--json",
        "src",
        "--root",
        tempDir,
        "--base",
        "HEAD~1",
        "--head",
        "HEAD",
        "--fail-on",
        "public-api-removal",
      ]);
      const fail = await captureCli([
        "drift",
        "--json",
        "src",
        "--root",
        tempDir,
        "--base",
        "HEAD~1",
        "--head",
        "HEAD",
        "--fail-on",
        "new-cycle",
      ]);

      expect(JSON.parse(json.stdout)).toMatchObject({ schemaVersion: 1 });
      expect(noFail.exitCode).toBeUndefined();
      expect(fail.exitCode).toBe(1);
      expect(fail.stdout).toContain("new-cycle");
    } finally {
      await fsp.rm(tempDir, { recursive: true, force: true });
    }
  });

  test("parses space-separated cycle sort values through the main CLI dispatcher", async () => {
    const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), "codegraph-cli-cycle-sort-"));
    await fsp.writeFile(path.join(tempDir, "main.ts"), "export const value = 1;\n", "utf8");

    try {
      const result = await captureCli(["cycles", "--root", tempDir, "--sort", "recent", "--json"]);

      expect(result.exitCode).toBe(2);
      expect(result.stderr).toContain("Invalid --sort value");
    } finally {
      await fsp.rm(tempDir, { recursive: true, force: true });
    }
  });

  test("runs extracted graph query command handlers with injected graph dependencies", async () => {
    const projectRoot = path.join(os.tmpdir(), "codegraph-graph-query-handler").replace(/\\/g, "/");
    const mainPath = `${projectRoot}/main.ts`;
    const utilPath = `${projectRoot}/util.ts`;
    const stdoutLines: string[] = [];
    const jsonLines: unknown[] = [];
    const stderrLines: string[] = [];

    await handleGraphQueryCommand({
      command: "deps",
      positionals: ["main.ts"],
      projectRootFs: projectRoot,
      projectRootAbs: projectRoot,
      getOpt: () => undefined,
      hasFlag: (name) => name === "--json",
      writeJSONLine: (value) => jsonLines.push(value),
      writeStdoutLine: (message) => stdoutLines.push(message),
      writeStderrLine: (message) => stderrLines.push(message),
      exit: (code) => {
        throw new Error(`unexpected exit ${code}`);
      },
      listProjectFilesForScan: async () => [mainPath, utilPath],
      collectGraph: async () => ({
        nodes: new Set([mainPath, utilPath]),
        edges: [
          {
            from: mainPath,
            to: { type: "file", path: utilPath },
            raw: "./util",
          },
        ],
      }),
      loadCurrentIndex: async () => {
        throw new Error("unexpected index build");
      },
    });

    expect(jsonLines).toEqual([{ items: [{ file: utilPath, depth: 1 }], truncated: false }]);
    expect(stdoutLines).toEqual([]);
    expect(stderrLines).toEqual([]);
  });

  test("bounds JSON dependency output and signals deeper entries", async () => {
    const projectRoot = path.join(os.tmpdir(), "codegraph-graph-query-json-depth").replace(/\\/g, "/");
    const mainPath = `${projectRoot}/main.ts`;
    const utilPath = `${projectRoot}/util.ts`;
    const leafPath = `${projectRoot}/leaf.ts`;
    const jsonLines: unknown[] = [];

    await handleGraphQueryCommand({
      command: "deps",
      positionals: ["main.ts"],
      projectRootFs: projectRoot,
      projectRootAbs: projectRoot,
      getOpt: () => undefined,
      hasFlag: (name) => name === "--json",
      writeJSONLine: (value) => jsonLines.push(value),
      writeStdoutLine: () => {
        throw new Error("unexpected text output");
      },
      writeStderrLine: (message) => {
        throw new Error(`unexpected stderr: ${message}`);
      },
      exit: (code) => {
        throw new Error(`unexpected exit ${code}`);
      },
      listProjectFilesForScan: async () => [mainPath, utilPath, leafPath],
      collectGraph: async () => ({
        nodes: new Set([mainPath, utilPath, leafPath]),
        edges: [
          { from: mainPath, to: { type: "file", path: utilPath }, raw: "./util" },
          { from: utilPath, to: { type: "file", path: leafPath }, raw: "./leaf" },
        ],
      }),
      loadCurrentIndex: async () => {
        throw new Error("unexpected index build");
      },
    });

    expect(jsonLines).toEqual([{ items: [{ file: utilPath, depth: 1 }], truncated: true }]);
  });

  test("emits complete JSON dependency envelopes for explicit depth, all depths, and empty results", async () => {
    const projectRoot = path.join(os.tmpdir(), "codegraph-graph-query-json-envelope").replace(/\\/g, "/");
    const mainPath = `${projectRoot}/main.ts`;
    const utilPath = `${projectRoot}/util.ts`;
    const leafPath = `${projectRoot}/leaf.ts`;
    const graph = {
      nodes: new Set([mainPath, utilPath, leafPath]),
      edges: [
        { from: mainPath, to: { type: "file" as const, path: utilPath }, raw: "./util" },
        { from: utilPath, to: { type: "file" as const, path: leafPath }, raw: "./leaf" },
      ],
    };

    const run = async (
      command: "deps" | "rdeps",
      target: string,
      options: { all?: boolean; depth?: string } = {},
    ): Promise<unknown> => {
      const jsonLines: unknown[] = [];
      await handleGraphQueryCommand({
        command,
        positionals: [target],
        projectRootFs: projectRoot,
        projectRootAbs: projectRoot,
        getOpt: (name) => (name === "--depth" ? options.depth : undefined),
        hasFlag: (name) => name === "--json" || (name === "--all" && Boolean(options.all)),
        writeJSONLine: (value) => jsonLines.push(value),
        writeStdoutLine: () => {
          throw new Error("unexpected text output");
        },
        writeStderrLine: (message) => {
          throw new Error(`unexpected stderr: ${message}`);
        },
        exit: (code) => {
          throw new Error(`unexpected exit ${code}`);
        },
        listProjectFilesForScan: async () => [mainPath, utilPath, leafPath],
        collectGraph: async () => graph,
        loadCurrentIndex: async () => {
          throw new Error("unexpected index build");
        },
      });
      expect(jsonLines).toHaveLength(1);
      return jsonLines[0];
    };

    const completeItems = [
      { file: utilPath, depth: 1 },
      { file: leafPath, depth: 2 },
    ];
    const completeReverseItems = [
      { file: utilPath, depth: 1 },
      { file: mainPath, depth: 2 },
    ];
    await expect(run("deps", "main.ts")).resolves.toEqual({
      items: [{ file: utilPath, depth: 1 }],
      truncated: true,
    });
    await expect(run("rdeps", "leaf.ts")).resolves.toEqual({
      items: [{ file: utilPath, depth: 1 }],
      truncated: true,
    });

    await expect(run("deps", "main.ts", { depth: "2" })).resolves.toEqual({
      items: completeItems,
      truncated: false,
    });
    await expect(run("deps", "main.ts", { all: true })).resolves.toEqual({
      items: completeItems,
      truncated: false,
    });
    await expect(run("rdeps", "leaf.ts", { depth: "2" })).resolves.toEqual({
      items: completeReverseItems,
      truncated: false,
    });
    await expect(run("rdeps", "leaf.ts", { all: true })).resolves.toEqual({
      items: completeReverseItems,
      truncated: false,
    });
    await expect(run("deps", "leaf.ts")).resolves.toEqual({ items: [], truncated: false });
    await expect(run("rdeps", "main.ts")).resolves.toEqual({ items: [], truncated: false });
  });

  test("bounds text dependency output at depth 1 and reports omitted entries", async () => {
    const projectRoot = path.join(os.tmpdir(), "codegraph-graph-query-depth-default").replace(/\\/g, "/");
    const mainPath = `${projectRoot}/main.ts`;
    const utilPath = `${projectRoot}/util.ts`;
    const leafPath = `${projectRoot}/leaf.ts`;
    const stdoutLines: string[] = [];

    await handleGraphQueryCommand({
      command: "deps",
      positionals: ["main.ts"],
      projectRootFs: projectRoot,
      projectRootAbs: projectRoot,
      getOpt: () => undefined,
      hasFlag: () => false,
      writeJSONLine: () => {
        throw new Error("unexpected JSON output");
      },
      writeStdoutLine: (message) => stdoutLines.push(message),
      writeStderrLine: (message) => {
        throw new Error(`unexpected stderr: ${message}`);
      },
      exit: (code) => {
        throw new Error(`unexpected exit ${code}`);
      },
      listProjectFilesForScan: async () => [mainPath, utilPath, leafPath],
      collectGraph: async () => ({
        nodes: new Set([mainPath, utilPath, leafPath]),
        edges: [
          { from: mainPath, to: { type: "file", path: utilPath }, raw: "./util" },
          { from: utilPath, to: { type: "file", path: leafPath }, raw: "./leaf" },
        ],
      }),
      loadCurrentIndex: async () => {
        throw new Error("unexpected index build");
      },
    });

    expect(stdoutLines).toEqual(["Dependencies for main.ts (depth 1; 1 omitted):", "   util.ts (depth 1)"]);
  });

  test("loads graph query commands through the project index when no graph collector is injected", async () => {
    const projectRoot = path.join(os.tmpdir(), "codegraph-query-index").replace(/\\/g, "/");
    const mainPath = `${projectRoot}/main.ts`;
    const utilPath = `${projectRoot}/util.ts`;
    let listedFiles = false;
    let buildCount = 0;
    const graph: Graph = {
      nodes: new Set([mainPath, utilPath]),
      edges: [
        {
          from: mainPath,
          to: { type: "file", path: utilPath },
          raw: "./util",
        },
      ],
    };
    let edgeIterations = 0;
    const originalIterator = graph.edges[Symbol.iterator].bind(graph.edges);
    graph.edges[Symbol.iterator] = function (): ArrayIterator<Graph["edges"][number]> {
      edgeIterations += 1;
      return originalIterator();
    };
    const projectIndex: ProjectIndex = {
      graph,
      graphAdjacency: {
        forward: new Map([[fileIdentityKey(mainPath), [utilPath]]]),
        reverse: new Map([[fileIdentityKey(utilPath), [mainPath]]]),
      },
      modules: new Map(),
      byFile: new Map(),
      projectRoot,
      exportCache: new Map(),
      scopeCache: new Map(),
    };
    const cases: Array<{
      command: "deps" | "rdeps" | "path";
      positionals: string[];
      expected: unknown;
    }> = [
      {
        command: "deps",
        positionals: ["main.ts"],
        expected: [{ file: utilPath, depth: 1 }],
      },
      {
        command: "rdeps",
        positionals: ["util.ts"],
        expected: [{ file: mainPath, depth: 1 }],
      },
      {
        command: "path",
        positionals: ["main.ts", "util.ts"],
        expected: [mainPath, utilPath],
      },
    ];

    for (const entry of cases) {
      const jsonLines: unknown[] = [];
      await handleGraphQueryCommand({
        command: entry.command,
        positionals: entry.positionals,
        projectRootFs: projectRoot,
        projectRootAbs: projectRoot,
        getOpt: () => undefined,
        hasFlag: (name) => name === "--json",
        writeJSONLine: (value) => jsonLines.push(value),
        writeStdoutLine: () => {
          throw new Error("unexpected stdout");
        },
        writeStderrLine: () => {
          throw new Error("unexpected stderr");
        },
        exit: (code) => {
          throw new Error(`unexpected exit ${code}`);
        },
        listProjectFilesForScan: async () => {
          listedFiles = true;
          return [mainPath, utilPath];
        },
        loadCurrentIndex: async () => {
          buildCount += 1;
          return projectIndex;
        },
      });

      const expected = entry.command === "path" ? entry.expected : { items: entry.expected, truncated: false };
      expect(jsonLines).toEqual([expected]);
    }

    expect(buildCount).toBe(cases.length);
    expect(listedFiles).toBe(false);
    expect(edgeIterations).toBe(0);
  });

  test.each([
    [
      "deps",
      "Usage: codegraph deps <file|file::symbol|symbol:...> [--root <path>] [--depth <n> | --all] [--json | --pretty]",
    ],
    [
      "rdeps",
      "Usage: codegraph rdeps <file|file::symbol|symbol:...> [--root <path>] [--depth <n> | --all] [--json | --pretty]",
    ],
  ])("prints graph query usage for missing %s file arguments", async (command, usage) => {
    const stderrLines: string[] = [];

    await expect(
      handleGraphQueryCommand(
        createGraphQueryContext({
          command: command as "deps" | "rdeps",
          writeStderrLine: (message) => stderrLines.push(message),
        }),
      ),
    ).rejects.toThrow("graph query exit 2");

    expect(stderrLines).toEqual([usage]);
  });

  test("rejects invalid graph query depth values before scanning the graph", async () => {
    const projectRoot = path.join(os.tmpdir(), "codegraph-query-depth").replace(/\\/g, "/");
    const invalidDepths = ["foo", "-1", "1.5"];

    for (const invalidDepth of invalidDepths) {
      const stderrLines: string[] = [];
      let scanned = false;

      await expect(
        handleGraphQueryCommand(
          createGraphQueryContext({
            command: "deps",
            positionals: ["main.ts"],
            projectRootFs: projectRoot,
            projectRootAbs: projectRoot,
            getOpt: (name) => (name === "--depth" ? invalidDepth : undefined),
            writeStderrLine: (message) => stderrLines.push(message),
            collectGraph: async () => {
              scanned = true;
              return { nodes: new Set(), edges: [] };
            },
          }),
        ),
      ).rejects.toThrow("graph query exit 2");

      expect(stderrLines).toEqual([`Invalid --depth value "${invalidDepth}". Expected a non-negative integer.`]);
      expect(scanned).toBe(false);
    }
  });

  test("writes text errors for graph query files outside the project root", async () => {
    const projectRoot = path.join(os.tmpdir(), "codegraph-query-root").replace(/\\/g, "/");
    const stdoutLines: string[] = [];

    await expect(
      handleGraphQueryCommand(
        createGraphQueryContext({
          command: "rdeps",
          positionals: ["../outside.ts"],
          projectRootFs: projectRoot,
          projectRootAbs: projectRoot,
          writeStdoutLine: (message) => stdoutLines.push(message),
        }),
      ),
    ).rejects.toThrow("graph query exit 1");

    expect(stdoutLines).toHaveLength(1);
    expect(stdoutLines[0]).toContain("error: outside_project_root:");
    expect(stdoutLines[0]).toContain("outside.ts");
  });

  test("writes null JSON when no graph path exists", async () => {
    const projectRoot = path.join(os.tmpdir(), "codegraph-query-path").replace(/\\/g, "/");
    const fromPath = `${projectRoot}/from.ts`;
    const toPath = `${projectRoot}/to.ts`;
    const jsonLines: unknown[] = [];

    await handleGraphQueryCommand(
      createGraphQueryContext({
        command: "path",
        positionals: ["from.ts", "to.ts"],
        projectRootFs: projectRoot,
        projectRootAbs: projectRoot,
        hasFlag: (name) => name === "--json",
        writeJSONLine: (value) => jsonLines.push(value),
        collectGraph: async (): Promise<Graph> => ({
          nodes: new Set([fromPath, toPath]),
          edges: [],
        }),
      }),
    );

    expect(jsonLines).toEqual([null]);
  });

  test("rejects invalid cycle sort modes before scanning the graph", async () => {
    const stderrLines: string[] = [];

    await expect(
      handleGraphQueryCommand(
        createGraphQueryContext({
          command: "cycles",
          getOpt: (name) => (name === "--sort" ? "recent" : undefined),
          writeStderrLine: (message) => stderrLines.push(message),
        }),
      ),
    ).rejects.toThrow("graph query exit 2");

    expect(stderrLines).toEqual(["Invalid --sort value. Use one of: priority, size, fanin."]);
  });

  test("writes unresolved imports as JSON through the graph query handler", async () => {
    const projectRoot = path.join(os.tmpdir(), "codegraph-query-unresolved").replace(/\\/g, "/");
    const mainPath = `${projectRoot}/main.ts`;
    const jsonLines: unknown[] = [];

    await handleGraphQueryCommand(
      createGraphQueryContext({
        command: "unresolved",
        projectRootFs: projectRoot,
        projectRootAbs: projectRoot,
        hasFlag: (name) => name === "--json",
        writeJSONLine: (value) => jsonLines.push(value),
        collectGraph: async (): Promise<Graph> => ({
          nodes: new Set([mainPath]),
          edges: [
            {
              from: mainPath,
              to: { type: "external", name: "missing-pkg" },
              raw: "missing-pkg",
            },
          ],
        }),
      }),
    );

    const unresolved = readJsonArray(jsonLines[0]).map(readJsonRecord);
    expect(unresolved).toHaveLength(1);
    expect(unresolved[0]?.name).toBe("missing-pkg");
    expect(JSON.stringify(unresolved[0]?.importers)).toContain("main.ts");
  });

  test("defaults the extracted skill command to doctor output", async () => {
    const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), "codegraph-skill-module-"));
    const targetDir = path.join(tempDir, "skills", "codegraph");
    await fsp.mkdir(path.dirname(targetDir), { recursive: true });
    const jsonLines: unknown[] = [];

    try {
      await handleSkillCommand({
        positionals: [],
        getOpt: (name) => (name === "--target" ? targetDir : undefined),
        hasFlag: (name) => name === "--json",
        writeJSONLine: (value) => jsonLines.push(value),
        writeStdoutLine: () => {
          throw new Error("unexpected stdout");
        },
        writeStderrLine: () => {
          throw new Error("unexpected stderr");
        },
        exit: (code) => {
          throw new Error(`unexpected exit ${code}`);
        },
      });

      const report = readJsonRecord(jsonLines[0]);
      expect(report.installTargetDir).toBe(targetDir.replace(/\\/g, "/"));
      expect(report.installedSkill).toMatchObject({
        targetDirExists: false,
        skillFilePresent: false,
      });
    } finally {
      await fsp.rm(tempDir, { recursive: true, force: true });
    }
  });
  test("skill doctor pretty output renders an installation summary", async () => {
    const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), "codegraph-skill-pretty-"));
    const targetDir = path.join(tempDir, "skills", "codegraph");
    const stdout: string[] = [];

    try {
      await handleSkillCommand(
        createSkillContext({
          positionals: ["doctor"],
          getOpt: (name) => (name === "--target" ? targetDir : undefined),
          writeStdoutLine: (message) => stdout.push(message),
        }),
      );

      expect(stdout).toHaveLength(1);
      expect(stdout[0]).toContain(`Install target: ${targetDir.replace(/\\/g, "/")}`);
      expect(stdout[0]).toContain("Installed SKILL.md:");
      expect(stdout[0]).toContain("CLI on PATH:");
    } finally {
      await fsp.rm(tempDir, { recursive: true, force: true });
    }
  });

  test("prints the bundled skill path through the extracted skill command", async () => {
    const stdoutLines: string[] = [];

    await handleSkillCommand(
      createSkillContext({
        positionals: ["print-path"],
        writeStdoutLine: (message) => stdoutLines.push(message),
      }),
    );

    expect(stdoutLines).toHaveLength(1);
    expect(stdoutLines[0]).toContain("codegraph-skill/codegraph");
  });

  test("prints skill usage for unknown subcommands", async () => {
    const stderrLines: string[] = [];

    await expect(
      handleSkillCommand(
        createSkillContext({
          positionals: ["remove"],
          writeStderrLine: (message) => stderrLines.push(message),
        }),
      ),
    ).rejects.toThrow("skill exit 2");

    expect(stderrLines).toEqual([
      "Usage: codegraph skill <install|print-path|doctor> [--agent <name> | --target <dir>] [--force] [--json | --pretty]",
    ]);
  });

  test("rejects invalid skill agents and conflicting install targets", async () => {
    const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), "codegraph-skill-invalid-"));
    const targetDir = path.join(tempDir, "skills", "codegraph");

    try {
      await expect(
        handleSkillCommand(
          createSkillContext({
            positionals: ["doctor"],
            getOpt: (name) => (name === "--agent" ? "unknown-agent" : undefined),
          }),
        ),
      ).rejects.toThrow('Invalid --agent value "unknown-agent"');

      await expect(
        handleSkillCommand(
          createSkillContext({
            positionals: ["install"],
            getOpt: (name) => {
              if (name === "--agent") return "codex";
              if (name === "--target") return targetDir;
              return undefined;
            },
          }),
        ),
      ).rejects.toThrow("Use either --target or --agent for skill install, not both.");
    } finally {
      await fsp.rm(tempDir, { recursive: true, force: true });
    }
  });

  test.each([
    ["--idle-timeout-ms", "not-a-number"],
    ["--index-wait-ms", "soon"],
  ])("rejects a non-numeric MCP %s value", async (option, value) => {
    const invalid = await captureCli(["mcp", "--stdio", option, value]);
    expect(invalid.exitCode).toBe(2);
    expect(invalid.stderr).toContain(`Invalid ${option} value`);
  });
});
