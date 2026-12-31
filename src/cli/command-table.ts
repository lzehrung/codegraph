import { performance } from "node:perf_hooks";
import type { BuildReport } from "../indexer/types.js";
import {
  exitCli,
  getCwd,
  isCliInteractiveTerminal,
  maybeWriteNativeBackendStatus,
  promptCliLine,
  readCliStdin,
  runWithCliContext,
  setCliStderrFilePath,
  writeCommandReport,
  writeJSONLine,
  writeStderrLine,
  writeStdoutLine,
  writeStdoutLineAndWait,
  type CliContext,
  type CommandReport,
} from "./context.js";
import {
  createCliBaseContext,
  createCliOptionAccessors,
  loadCliProjectContext,
  type CliBaseContext,
  type CliProjectContext,
} from "./invocation-context.js";
import { getCodegraphPackageIdentity, getCodegraphVersion } from "../util/package-info.js";
import { getExplicitCacheOption, type ParsedCliArgs } from "./options.js";
import { writeCliOutput } from "./pretty.js";
import { moveSyntaxTreesOutOfTheAddon } from "../native/tree-shape.js";

/** Private IPC entry used by the bootstrap, without parsing arguments or opening another client. */
export async function startSharedOwner(): Promise<void> {
  // Other CLI commands must not evaluate the owner and its server dependencies.
  const { runSharedOwnerProcess } = await import("../mcp/shared-owner.js");
  runSharedOwnerProcess();
}

/**
 * Command dispatch table. Each entry owns its lazy `import()` thunk so MCP and
 * library startup stay off the CLI dependency graph. `base` entries run before
 * the project config/discovery plan loads; `project` entries receive the full
 * invocation context.
 */
export type CliCommandEntry =
  | { stage: "base"; run: (ctx: CliBaseContext) => Promise<void> | void }
  | { stage: "project"; run: (ctx: CliProjectContext) => Promise<void> };

function agentIo(ctx: CliProjectContext) {
  return {
    positionals: ctx.parsed.positionals,
    root: ctx.projectRootFs,
    buildOptions: ctx.buildAgentOptions(),
    getOpt: ctx.getOpt,
    hasFlag: ctx.hasFlag,
  };
}

const agentIoWriters = {
  writeJSONLine,
  writeStdoutLine,
  writeStderrLine,
  exit: exitCli,
} as const;

function graphQueryArgs(ctx: CliProjectContext) {
  const graphOptions = ctx.hasGraphOverrides ? ctx.buildGraphOptions() : undefined;
  return { ctx, graphOptions };
}

type LifecycleCommand = "init" | "status" | "sync" | "uninit";

async function runLifecycleCommand(ctx: CliProjectContext, command: LifecycleCommand): Promise<void> {
  try {
    const { handleLifecycleCommand } = await import("./lifecycle.js");
    await handleLifecycleCommand({
      command,
      root: ctx.projectRootFs,
      cwd: getCwd(),
      buildOptions: ctx.buildAgentOptions(),
      hasFlag: ctx.hasFlag,
      writeJSONLine,
      writeStdoutLine,
    });
  } catch (error) {
    const { CodegraphLifecycleUserError } = await import("../lifecycle/manifest.js");
    if (error instanceof CodegraphLifecycleUserError) {
      writeStderrLine(error.message);
      exitCli(1);
    }
    throw error;
  }
}

function lifecycleEntry(command: LifecycleCommand): CliCommandEntry {
  return { stage: "project", run: (ctx) => runLifecycleCommand(ctx, command) };
}

function installerEntry(command: "install" | "uninstall"): CliCommandEntry {
  return {
    stage: "base",
    run: async (ctx) => {
      const { handleInstallerCommand } = await import("./install.js");
      await handleInstallerCommand({
        command,
        positionals: ctx.parsed.positionals,
        getOpt: ctx.getOpt,
        hasFlag: ctx.hasFlag,
        writeJSONLine,
        writeStdoutLine,
        writeStderrLine,
        interactive: isCliInteractiveTerminal,
        promptLine: promptCliLine,
        exit: exitCli,
      });
    },
  };
}

const CLI_COMMAND_TABLE: Readonly<Record<string, CliCommandEntry>> = {
  version: {
    stage: "base",
    run: (ctx) => {
      if (ctx.hasFlag("--json")) {
        writeJSONLine(getCodegraphPackageIdentity());
      } else {
        writeStdoutLine(getCodegraphVersion());
      }
    },
  },
  doctor: {
    stage: "base",
    run: async (ctx) => {
      const { buildDoctorCommandReport, formatDoctorSummary } = await import("./doctor.js");
      const report = await buildDoctorCommandReport(ctx.projectRootFs, ctx.parsed.positionals.at(-1));
      writeCliOutput({ hasFlag: ctx.hasFlag, writeJSONLine, writeStdoutLine }, report, formatDoctorSummary);
      if (!report.native.available) exitCli(1);
    },
  },
  skill: {
    stage: "base",
    run: async (ctx) => {
      const { handleSkillCommand } = await import("./skill.js");
      await handleSkillCommand({
        positionals: ctx.parsed.positionals,
        getOpt: ctx.getOpt,
        hasFlag: ctx.hasFlag,
        writeJSONLine,
        writeStdoutLine,
        writeStderrLine,
        exit: exitCli,
      });
    },
  },
  install: installerEntry("install"),
  uninstall: installerEntry("uninstall"),
  sql: {
    stage: "base",
    run: async (ctx) => {
      const { handleSqlCommand } = await import("./sql.js");
      await handleSqlCommand({
        positionals: ctx.parsed.positionals,
        getOpt: ctx.getOpt,
        hasFlag: ctx.hasFlag,
        cwd: getCwd,
        writeJSONLine,
        writeStdoutLine,
        writeStderrLine,
        exit: exitCli,
      });
    },
  },
  chunk: {
    stage: "base",
    run: async (ctx) => {
      const { handleChunkCommand } = await import("./chunk.js");
      await handleChunkCommand({
        positionals: ctx.parsed.positionals,
        getOpt: ctx.getOpt,
        hasFlag: ctx.hasFlag,
        root: ctx.projectRootFs,
        writeJSONLine,
        writeStdoutLine,
        writeStderrLine,
        exit: exitCli,
      });
    },
  },
  init: lifecycleEntry("init"),
  status: lifecycleEntry("status"),
  sync: lifecycleEntry("sync"),
  uninit: lifecycleEntry("uninit"),
  explore: {
    stage: "project",
    run: async (ctx) => {
      const { handleExploreCommand } = await import("./explore.js");
      await handleExploreCommand({ ...agentIo(ctx), ...agentIoWriters });
    },
  },
  file: {
    stage: "project",
    run: async (ctx) => {
      const { handleFileCommand } = await import("./file.js");
      await handleFileCommand({ ...agentIo(ctx), ...agentIoWriters });
    },
  },
  search: {
    stage: "project",
    run: async (ctx) => {
      const commandReport: CommandReport | undefined = ctx.reportEnabled
        ? { command: "search", timings: {} }
        : undefined;
      const indexReport: BuildReport | undefined = ctx.reportEnabled ? { timings: {} } : undefined;
      if (commandReport && indexReport) commandReport.index = indexReport;
      const buildOptions = ctx.buildAgentOptions();
      if (indexReport) buildOptions.report = indexReport;
      const { handleSearchCommand } = await import("./search.js");
      await handleSearchCommand({
        positionals: ctx.parsed.positionals,
        root: ctx.projectRootFs,
        buildOptions,
        reportFile: ctx.reportFile,
        commandReport,
        getOpt: ctx.getOpt,
        hasFlag: ctx.hasFlag,
        writeJSONLine,
        writeStdoutLine,
        writeStderrLine,
        writeCommandReport,
        exit: exitCli,
      });
    },
  },
  symbols: {
    stage: "project",
    run: async (ctx) => {
      const { handleSymbolsCommand } = await import("./symbols.js");
      await handleSymbolsCommand({ ...agentIo(ctx), ...agentIoWriters });
    },
  },
  "refactor-plan": {
    stage: "project",
    run: async (ctx) => {
      const { handleRefactorPlanCommand } = await import("./refactor-plan.js");
      await handleRefactorPlanCommand({ ...agentIo(ctx), ...agentIoWriters });
    },
  },
  "rename-preview": {
    stage: "project",
    run: async (ctx) => {
      const { handleRenamePreviewCommand } = await import("./rename-preview.js");
      await handleRenamePreviewCommand({ ...agentIo(ctx), ...agentIoWriters });
    },
  },
  callers: {
    stage: "project",
    run: async (ctx) => {
      const { handleCallHierarchyCommand } = await import("./call-hierarchy.js");
      await handleCallHierarchyCommand("callers", { ...agentIo(ctx), ...agentIoWriters });
    },
  },
  callees: {
    stage: "project",
    run: async (ctx) => {
      const { handleCallHierarchyCommand } = await import("./call-hierarchy.js");
      await handleCallHierarchyCommand("callees", { ...agentIo(ctx), ...agentIoWriters });
    },
  },
  supertypes: {
    stage: "project",
    run: async (ctx) => {
      const { handleTypeHierarchyCommand } = await import("./type-hierarchy.js");
      await handleTypeHierarchyCommand("supertypes", { ...agentIo(ctx), ...agentIoWriters });
    },
  },
  subtypes: {
    stage: "project",
    run: async (ctx) => {
      const { handleTypeHierarchyCommand } = await import("./type-hierarchy.js");
      await handleTypeHierarchyCommand("subtypes", { ...agentIo(ctx), ...agentIoWriters });
    },
  },
  implementations: {
    stage: "project",
    run: async (ctx) => {
      const { handleTypeHierarchyCommand } = await import("./type-hierarchy.js");
      await handleTypeHierarchyCommand("implementations", { ...agentIo(ctx), ...agentIoWriters });
    },
  },
  explain: {
    stage: "project",
    run: async (ctx) => {
      const { handleExplainCommand } = await import("./explain.js");
      await handleExplainCommand({ ...agentIo(ctx), ...agentIoWriters });
    },
  },
  orient: {
    stage: "project",
    run: async (ctx) => {
      const commandReport: CommandReport | undefined = ctx.reportEnabled
        ? { command: "orient", timings: {} }
        : undefined;
      const indexReport: BuildReport | undefined = ctx.reportEnabled ? { timings: {} } : undefined;
      if (commandReport && indexReport) commandReport.index = indexReport;
      const { handleOrientCommand } = await import("./orient.js");
      await handleOrientCommand({
        ...agentIo(ctx),
        positionals: ctx.includeRoots,
        reportFile: ctx.reportFile,
        commandReport,
        writeCommandReport,
        ...agentIoWriters,
      });
    },
  },
  packet: {
    stage: "project",
    run: async (ctx) => {
      const { handlePacketCommand } = await import("./packet.js");
      await handlePacketCommand({ ...agentIo(ctx), ...agentIoWriters });
    },
  },
  artifact: {
    stage: "project",
    run: async (ctx) => {
      const { handleArtifactCommand } = await import("./artifact.js");
      await handleArtifactCommand({ ...agentIo(ctx), ...agentIoWriters });
    },
  },
  mcp: {
    stage: "base",
    run: async (ctx) => {
      const { handleMcpServeCommand } = await import("./mcp.js");
      await handleMcpServeCommand({
        positionals: ctx.parsed.positionals,
        root: ctx.projectRootAbs,
        projectBuildOptions: async (root) => {
          const options = new Map(ctx.parsed.options);
          options.set("--root", [root]);
          const selected = await loadCliProjectContext(createCliBaseContext("mcp", { ...ctx.parsed, options }));
          return selected.buildAgentOptions();
        },
        getOpt: ctx.getOpt,
        hasFlag: ctx.hasFlag,
        writeStderrLine,
        exit: exitCli,
      });
    },
  },
  server: {
    stage: "base",
    run: async (ctx) => {
      const { handleServerCommand } = await import("./server.js");
      await handleServerCommand({
        positionals: ctx.parsed.positionals,
        root: ctx.projectRootAbs,
        parsedOptions: ctx.parsed.options,
        getOpt: ctx.getOpt,
        hasFlag: ctx.hasFlag,
        writeJSONLine,
        writeStdoutLine,
        writeStderrLine,
        exit: exitCli,
      });
    },
  },
  "graph-delta": {
    stage: "project",
    run: async (ctx) => {
      if (ctx.hasCliDiscoveryGlobs && (ctx.gitBase || ctx.gitHead || ctx.changedSince)) {
        throw new Error(
          "graph-delta does not support CLI discovery globs together with --git-base/--git-head or --changed-since.",
        );
      }
      // The indexer owns range selection; keep the CLI's diagnostics without passing extra change inputs.
      if (ctx.gitBase || ctx.changedSince) await ctx.resolveFiles();
      const files = ctx.hasCliDiscoveryGlobs || ctx.includeRoots.length ? await ctx.resolveFilesFromRoots() : undefined;
      const { handleGraphDeltaCommand } = await import("./graph-delta.js");
      await handleGraphDeltaCommand({
        projectRootFs: ctx.projectRootFs,
        files,
        discovery: ctx.diagnosticDiscoveryOptions,
        languageExtensions: ctx.config.languages?.extensions,
        cacheLocation: ctx.config.cache?.location,
        getOpt: ctx.getOpt,
        hasFlag: ctx.hasFlag,
        cwd: getCwd,
        workerOpts: ctx.workerOpts,
        graphOptions: ctx.hasGraphOverrides ? ctx.buildGraphOptions() : undefined,
        gitBase: ctx.gitBase,
        gitHead: ctx.gitHead,
        changedSince: ctx.changedSince,
        progressHandler: ctx.progressHandler,
        writeJSONLine,
        writeStdoutLine,
      });
    },
  },
  graph: {
    stage: "project",
    run: async (ctx) => {
      if (
        ctx.hasCliDiscoveryGlobs &&
        (ctx.gitBase || ctx.gitHead || ctx.changedSince) &&
        (ctx.getOpt("--sqlite") || ctx.getOpt("--db"))
      ) {
        throw new Error(
          "graph does not support CLI discovery globs together with --git-base/--git-head or --changed-since when --sqlite/--db is used.",
        );
      }
      const { handleGraphCommand } = await import("./graph.js");
      await handleGraphCommand({
        projectRootFs: ctx.projectRootFs,
        isPart: ctx.isPart,
        discoveryOptions: ctx.discoveryOptions,
        projectDiscoveryOptions: ctx.diagnosticDiscoveryOptions,
        languageExtensions: ctx.config.languages?.extensions,
        cacheLocation: ctx.config.cache?.location,
        workerOpts: ctx.workerOpts,
        progressHandler: ctx.progressHandler,
        graphFlags: ctx.graphFlags,
        gitBase: ctx.gitBase,
        gitHead: ctx.gitHead,
        changedSince: ctx.changedSince,
        reportEnabled: ctx.reportEnabled,
        reportFile: ctx.reportFile,
        showProgress: ctx.showBuildDiagnostics,
        getOpt: ctx.getOpt,
        hasFlag: ctx.hasFlag,
        cwd: getCwd,
        resolveFiles: ctx.resolveFiles,
        resolveChangedFilesWithDeletes: ctx.resolveChangedFilesWithDeletes,
        writeStdoutLine,
        writeStdoutLineAndWait,
        setStderrFilePath: setCliStderrFilePath,
        writeCommandReport,
        maybeWriteNativeBackendStatus,
      });
    },
  },
  index: {
    stage: "project",
    run: async (ctx) => {
      const { handleIndexCommand } = await import("./index.js");
      await handleIndexCommand({
        projectRootFs: ctx.projectRootFs,
        includeRootsAbs: ctx.includeRootsAbs,
        gitBase: ctx.gitBase,
        changedSince: ctx.changedSince,
        discoveryOptions: ctx.discoveryOptions,
        workerOpts: ctx.workerOpts,
        languageExtensions: ctx.config.languages?.extensions,
        cacheLocation: ctx.config.cache?.location,
        progressHandler: ctx.progressHandler,
        graphOptions: ctx.hasGraphOverrides ? ctx.buildGraphOptions() : undefined,
        reportEnabled: ctx.reportEnabled,
        reportFile: ctx.reportFile,
        getOpt: ctx.getOpt,
        hasFlag: ctx.hasFlag,
        resolveFiles: ctx.resolveFiles,
        writeJSONLine,
        writeStdoutLine,
        writeStderrLine,
        writeCommandReport,
        maybeWriteNativeBackendStatus,
        showProgress: ctx.showBuildDiagnostics,
      });
    },
  },
  drift: {
    stage: "project",
    run: async (ctx) => {
      const driftGraphOptions = ctx.hasGraphOverrides ? ctx.buildGraphOptions() : undefined;
      const { handleDriftCommand } = await import("./drift.js");
      await handleDriftCommand({
        projectRootFs: ctx.projectRootFs,
        positionals: ctx.includeRoots,
        getOpt: ctx.getOpt,
        hasFlag: ctx.hasFlag,
        ...(driftGraphOptions ? { graphOptions: driftGraphOptions } : {}),
        indexOptions: {
          onProgress: ctx.progressHandler,
          discovery: ctx.discoveryOptions,
          ...(ctx.config.languages?.extensions ? { languageExtensions: ctx.config.languages.extensions } : {}),
          ...ctx.workerOpts,
        },
        writeJSONLine,
        writeStdoutLine,
        writeStderrLine,
        exit: exitCli,
      });
    },
  },
  duplicates: {
    stage: "project",
    run: async (ctx) => {
      const startedAt = performance.now();
      const files = await ctx.resolveFiles();
      const { handleDuplicatesCommand } = await import("./duplicates.js");
      await handleDuplicatesCommand({
        projectRootFs: ctx.projectRootFs,
        files,
        getOpt: ctx.getOpt,
        hasFlag: ctx.hasFlag,
        loadCurrentIndex: ctx.createDuplicateIndexLoader(),
        progressHandler: ctx.progressHandler,
        progressStartedAt: startedAt,
        writeJSONLine,
        writeStdoutLine,
        writeStderrLine,
        exit: exitCli,
      });
    },
  },
  dumpmod: {
    stage: "project",
    run: async (ctx) => {
      const { handleDumpmodCommand } = await import("./navigation.js");
      await handleDumpmodCommand(navigationArgs(ctx));
    },
  },
  goto: {
    stage: "project",
    run: async (ctx) => {
      const { handleGotoCommand } = await import("./navigation.js");
      await handleGotoCommand(navigationArgs(ctx));
    },
  },
  refs: {
    stage: "project",
    run: async (ctx) => {
      const { handleRefsCommand } = await import("./navigation.js");
      await handleRefsCommand(navigationArgs(ctx));
    },
  },
  grep: {
    stage: "project",
    run: async (ctx) => {
      const { handleGrepCommand } = await import("./grep.js");
      await handleGrepCommand({
        positionals: ctx.parsed.positionals,
        projectRootFs: ctx.projectRootFs,
        discoveryOptions: ctx.discoveryOptions,
        parsedOptions: ctx.parsed.options,
        getOpt: ctx.getOpt,
        hasFlag: ctx.hasFlag,
        writeJSONLine,
        writeStdoutLine,
        writeStderrLine,
        exit: exitCli,
      });
    },
  },
  impact: {
    stage: "project",
    run: async (ctx) => {
      const { handleImpactCommand } = await import("./impact.js");
      await handleImpactCommand({
        projectRootFs: ctx.projectRootFs,
        discoveryOptions: ctx.discoveryOptions,
        cacheLocation: ctx.config.cache?.location,
        getOpt: ctx.getOpt,
        hasFlag: ctx.hasFlag,
        parsedOptions: ctx.parsed.options,
        workerOpts: ctx.workerOpts,
        graphOptions: ctx.hasGraphOverrides
          ? {
              resolveNodeModules: ctx.graphFlags.resolveNodeModules,
              dynamicImportHeuristics: ctx.graphFlags.dynamicImportHeuristics,
              ...(ctx.graphFlags.resolutionHints.length ? { resolutionHints: ctx.graphFlags.resolutionHints } : {}),
            }
          : undefined,
        progressHandler: ctx.progressHandler,
        readStdin: readCliStdin,
        writeJSONLine,
        writeStdoutLine,
        writeStderrLine,
        exit: exitCli,
      });
    },
  },
  affected: {
    stage: "project",
    run: async (ctx) => {
      const { handleAffectedCommand } = await import("./affected.js");
      await handleAffectedCommand({
        projectRootFs: ctx.projectRootFs,
        buildOptions: ctx.buildAgentOptions(),
        positionals: ctx.parsed.positionals,
        getOpt: ctx.getOpt,
        hasFlag: ctx.hasFlag,
        parsedOptions: ctx.parsed.options,
        readStdin: readCliStdin,
        writeJSONLine,
        writeStdoutLine,
        writeStderrLine,
        exit: exitCli,
      });
    },
  },
  review: {
    stage: "project",
    run: async (ctx) => {
      // Review entry point: CLI workflow for review reports.
      const commandReport: CommandReport | undefined = ctx.reportEnabled
        ? { command: "review", timings: {} }
        : undefined;
      const { handleReviewCommand } = await import("./review.js");
      await handleReviewCommand({
        projectRootFs: ctx.projectRootFs,
        discoveryOptions: ctx.discoveryOptions,
        languageExtensions: ctx.config.languages?.extensions,
        cacheLocation: ctx.config.cache?.location,
        reportFile: ctx.reportFile,
        commandReport,
        getOpt: ctx.getOpt,
        hasFlag: ctx.hasFlag,
        useNativeWorkers: ctx.useNativeWorkers,
        graphOptions: ctx.hasGraphOverrides ? ctx.buildGraphOptions() : undefined,
        progressHandler: ctx.progressHandler,
        writeJSONLine,
        writeStdoutLine,
        writeStderrLine,
        writeCommandReport,
        exit: exitCli,
      });
    },
  },
  deps: {
    stage: "project",
    run: async (ctx) => {
      const { graphOptions } = graphQueryArgs(ctx);
      const { handleGraphQueryCommand } = await import("./graph-queries.js");
      await handleGraphQueryCommand({
        command: "deps",
        positionals: ctx.parsed.positionals,
        projectRootFs: ctx.projectRootFs,
        projectRootAbs: ctx.projectRootAbs,
        getOpt: ctx.getOpt,
        hasFlag: ctx.hasFlag,
        writeJSONLine,
        writeStdoutLine,
        writeStderrLine,
        exit: exitCli,
        listProjectFilesForScan: async () => await ctx.listProjectFilesForScan(ctx.projectRootFs),
        ...(graphOptions ? { graphOptions } : {}),
        loadCurrentIndex: ctx.createGraphQueryIndexLoader(graphOptions),
      });
    },
  },
  rdeps: {
    stage: "project",
    run: async (ctx) => {
      const { graphOptions } = graphQueryArgs(ctx);
      const { handleGraphQueryCommand } = await import("./graph-queries.js");
      await handleGraphQueryCommand({
        command: "rdeps",
        positionals: ctx.parsed.positionals,
        projectRootFs: ctx.projectRootFs,
        projectRootAbs: ctx.projectRootAbs,
        getOpt: ctx.getOpt,
        hasFlag: ctx.hasFlag,
        writeJSONLine,
        writeStdoutLine,
        writeStderrLine,
        exit: exitCli,
        listProjectFilesForScan: async () => await ctx.listProjectFilesForScan(ctx.projectRootFs),
        ...(graphOptions ? { graphOptions } : {}),
        loadCurrentIndex: ctx.createGraphQueryIndexLoader(graphOptions),
      });
    },
  },
  links: {
    stage: "project",
    run: async (ctx) => {
      const { handleLinksCommand } = await import("./links.js");
      await handleLinksCommand({
        projectRootFs: ctx.projectRootFs,
        discoveryOptions: ctx.discoveryOptions,
        hasFlag: ctx.hasFlag,
        writeJSONLine,
        writeStdoutLine,
        exit: exitCli,
      });
    },
  },
  path: {
    stage: "project",
    run: (ctx) => runPathFamilyCommand(ctx, "path"),
  },
  cycles: {
    stage: "project",
    run: (ctx) => runPathFamilyCommand(ctx, "cycles"),
  },
  unresolved: {
    stage: "project",
    run: (ctx) => runPathFamilyCommand(ctx, "unresolved"),
  },
  inspect: {
    stage: "project",
    run: async (ctx) => {
      const commandReport: CommandReport | undefined = ctx.reportEnabled
        ? { command: "inspect", timings: {} }
        : undefined;
      if (commandReport) commandReport.index = { timings: {} };
      const { handleInspectCommand } = await import("./inspect.js");
      await handleInspectCommand({
        projectRootFs: ctx.projectRootFs,
        includeRootsAbs: ctx.includeRootsAbs,
        discoveryOptions: ctx.discoveryOptions,
        languageExtensions: ctx.config.languages?.extensions,
        cacheLocation: ctx.config.cache?.location,
        graphOptions: ctx.hasGraphOverrides ? ctx.buildGraphOptions() : undefined,
        workerOpts: ctx.workerOpts,
        progressHandler: ctx.progressHandler,
        reportFile: ctx.reportFile,
        commandReport,
        getOpt: ctx.getOpt,
        hasFlag: ctx.hasFlag,
        resolveFilesFromRoots: ctx.resolveFilesFromRoots,
        writeJSONLine,
        writeStdoutLine,
        writeStderrLine,
        writeCommandReport,
      });
    },
  },
  hotspots: {
    stage: "project",
    run: async (ctx) => {
      const { handleHotspotsCommand } = await import("./inspect.js");
      await handleHotspotsCommand({
        projectRootFs: ctx.projectRootFs,
        includeRootsAbs: ctx.includeRootsAbs,
        discoveryOptions: ctx.discoveryOptions,
        languageExtensions: ctx.config.languages?.extensions,
        cacheLocation: ctx.config.cache?.location,
        graphOptions: ctx.hasGraphOverrides ? ctx.buildGraphOptions() : undefined,
        workerOpts: ctx.workerOpts,
        progressHandler: ctx.progressHandler,
        getOpt: ctx.getOpt,
        hasFlag: ctx.hasFlag,
        resolveFilesFromRoots: ctx.resolveFilesFromRoots,
        writeJSONLine,
        writeStdoutLine,
        writeStderrLine,
      });
    },
  },
  apisurface: {
    stage: "project",
    run: async (ctx) => {
      const { handleGraphQueryCommand } = await import("./graph-queries.js");
      await handleGraphQueryCommand({
        command: "apisurface",
        positionals: ctx.parsed.positionals,
        projectRootFs: ctx.projectRootFs,
        projectRootAbs: ctx.projectRootAbs,
        getOpt: ctx.getOpt,
        hasFlag: ctx.hasFlag,
        writeJSONLine,
        writeStdoutLine,
        writeStderrLine,
        exit: exitCli,
        listProjectFilesForScan: async () => await ctx.listProjectFilesForScan(ctx.projectRootFs),
        loadCurrentIndex: ctx.createGraphQueryIndexLoader(undefined),
      });
    },
  },
};

/**
 * Runs a validated command. The published CLI bundles this module and everything below it apart from the startup code,
 * so the caller passes its invocation context: the two copies of `context.ts` then read and write one object.
 * `ownsProcess` says that the process runs only this command.
 */
export async function runCliCommand(
  command: string,
  parsed: ParsedCliArgs,
  context: CliContext,
  ownsProcess: boolean,
): Promise<void> {
  // The MCP server and the viewer run until someone stops them; every other command exits when its work is done.
  if (ownsProcess && command !== "mcp" && command !== "viewer") moveSyntaxTreesOutOfTheAddon();
  await runWithCliContext(context, async () => {
    if (command === "viewer") {
      // Keep the human-only browser server out of normal agent command startup.
      const { handleViewerCommand } = await import("./viewer.js");
      await handleViewerCommand({
        ...createCliOptionAccessors(parsed),
        cwd: getCwd,
        writeStderrLine,
        writeStdoutLine,
        exit: exitCli,
      });
      return;
    }

    const entry = CLI_COMMAND_TABLE[command];
    if (!entry) {
      writeStderrLine(`Unknown command: ${command}`);
      exitCli(1);
    }
    const base = createCliBaseContext(command, parsed);
    if (entry.stage === "base") {
      await entry.run(base);
      return;
    }
    await entry.run(await loadCliProjectContext(base));
  });
}

function navigationArgs(ctx: CliProjectContext) {
  return {
    projectRootFs: ctx.projectRootFs,
    discoveryOptions: ctx.discoveryOptions,
    languageExtensions: ctx.config.languages?.extensions,
    positionals: ctx.parsed.positionals,
    getOpt: ctx.getOpt,
    hasFlag: ctx.hasFlag,
    workerOpts: ctx.workerOpts,
    progressHandler: ctx.progressHandler,
    cacheLocation: ctx.config.cache?.location,
    writeJSONLine,
    writeStdoutLine,
    writeStderrLine,
    exit: exitCli,
  };
}

async function runPathFamilyCommand(ctx: CliProjectContext, command: "path" | "cycles" | "unresolved"): Promise<void> {
  const { graphOptions } = graphQueryArgs(ctx);
  const scansRoots = command === "cycles" && ctx.includeRootsAbs.length;
  if (scansRoots) {
    const cacheOption = getExplicitCacheOption(ctx.parsed);
    if (cacheOption) {
      writeStderrLine(`${cacheOption} for cycles is not supported with positional scan roots.`);
      exitCli(2);
    }
  }
  const { handleGraphQueryCommand } = await import("./graph-queries.js");
  // Keep the graph-only parser out of the indexed query path.
  const collectGraph = scansRoots ? (await import("../graph-builder.js")).collectGraph : undefined;
  await handleGraphQueryCommand({
    command,
    positionals: ctx.parsed.positionals,
    projectRootFs: ctx.projectRootFs,
    projectRootAbs: ctx.projectRootAbs,
    getOpt: ctx.getOpt,
    hasFlag: ctx.hasFlag,
    writeJSONLine,
    writeStdoutLine,
    writeStderrLine,
    exit: exitCli,
    listProjectFilesForScan: async () => {
      if (command === "cycles") return await ctx.resolveFilesFromRoots();
      return await ctx.listProjectFilesForScan(ctx.projectRootFs);
    },
    ...(collectGraph ? { collectGraph } : {}),
    ...(graphOptions ? { graphOptions } : {}),
    loadCurrentIndex: ctx.createGraphQueryIndexLoader(graphOptions),
  });
}
