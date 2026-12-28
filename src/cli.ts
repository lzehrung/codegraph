#!/usr/bin/env node
import path from "node:path";
import fs from "node:fs";
import { once } from "node:events";
import { fileURLToPath, pathToFileURL } from "node:url";
import { isCliBootstrapActive } from "./cli/bootstrap.js";
import {
  exitCli,
  getCliContext,
  parseCliArgs,
  runWithCliRuntime,
  writeError,
  writeJSONLine,
  writeStderrLine,
  writeStdoutLine,
  type CliRuntime,
} from "./cli/context.js";
import {
  ADVANCED_HELP_TEXT,
  CLI_HELP_TEXT,
  CLI_TASK_HELP_TEXT,
  helpTextForCommand,
  isKnownCliCommand,
} from "./cli/help.js";
import { routeForCliIntent, suggestCliCommands } from "./cli/command-catalog.js";
import { validateCliArgs, type ParsedCliArgs } from "./cli/options.js";
import { getCodegraphPackageIdentity, getCodegraphVersion } from "./util/package-info.js";
import { errorMessage } from "./util/errors.js";

export { isRelativePathInside as isCliDiscoveryRelativePathInside } from "./util/discovery-path.js";
export const CLI_DISPATCHABLE_COMMANDS = [
  "apisurface",
  "affected",
  "artifact",
  "callees",
  "callers",
  "chunk",
  "cycles",
  "deps",
  "doctor",
  "drift",
  "dumpmod",
  "duplicates",
  "explain",
  "explore",
  "file",
  "goto",
  "graph",
  "graph-delta",
  "grep",
  "hotspots",
  "impact",
  "implementations",
  "index",
  "init",
  "inspect",
  "install",
  "links",
  "mcp",
  "orient",
  "packet",
  "path",
  "rdeps",
  "refactor-plan",
  "refs",
  "rename-preview",
  "review",
  "search",
  "server",
  "skill",
  "sql",
  "status",
  "subtypes",
  "supertypes",
  "symbols",
  "sync",
  "uninit",
  "uninstall",
  "unresolved",
  "viewer",
  "version",
] as const;

function normalizeEntrypointPath(filePath: string): string {
  const resolvedPath = path.resolve(filePath);
  try {
    return fs.realpathSync.native(resolvedPath);
  } catch {
    return resolvedPath;
  }
}

function isDirectCliExecution(importMetaUrl: string, argv: string[] = process.argv): boolean {
  const argv1 = argv[1];
  if (!argv1) return false;

  const modulePath = normalizeEntrypointPath(fileURLToPath(importMetaUrl));
  const invokedPath = normalizeEntrypointPath(argv1);

  if (process.platform === "win32") {
    return modulePath.toLowerCase() === invokedPath.toLowerCase();
  }
  return modulePath === invokedPath;
}

async function launchConnector(parsed: ParsedCliArgs, rawArgs: string[]): Promise<boolean> {
  if (process.env.CODEGRAPH_DISABLE_CONNECTOR === "1") return false;
  if (process.execArgv.length) return false; // Preserve explicit Node preloads and runtime flags.
  if (parsed.positionals[0] && parsed.positionals[0] !== "serve") return false;
  const { packageRoot, version } = getCodegraphPackageIdentity();
  // Older HTTP servers cannot accept a private upgrade without also claiming h2c.
  if (!("shouldUpgradeCallback" in (await import("node:http")).createServer())) return false;
  const data = path.join(packageRoot, "dist", "mcp", "stdio-startup.json");
  let binary: string | undefined;
  let root: string;
  try {
    const url = pathToFileURL(path.join(packageRoot, "dist", "native", "connector.js"));
    const { resolveConnector }: typeof import("./native/connector.js") = await import(url.href);
    binary = resolveConnector(packageRoot, data);
    if (!binary) return false;
    // path-identity: physical -- Pin the alias before answering without starting a thread pool in the launcher.
    root = fs.realpathSync.native(parsed.options.get("--root")?.at(-1) ?? ".");
  } catch {
    return false;
  }
  const idle = parsed.options.get("--idle-timeout-ms")?.at(-1) ?? "1800000";
  if (!Number.isSafeInteger(Number(idle)) || Number(idle) < 0 || Number(idle) > 86400000) return false;
  // Keep the update cache's crypto dependency out of help and version startup.
  const metadata = pathToFileURL(path.join(packageRoot, "dist", "mcp", "server-info.js"));
  const { readMcpServerInfo }: typeof import("./mcp/server-info.js") = await import(metadata.href);
  const info = JSON.stringify(readMcpServerInfo("codegraph", version, packageRoot));
  const args = [
    process.execPath,
    process.argv[1]!,
    data,
    root,
    String(Number(idle)),
    String(process.pid),
    info,
    ...rawArgs,
  ];
  const { spawn } = await import("node:child_process");
  if (process.platform !== "win32" && process.execve && !process.connected) {
    process.execve(binary, [binary, ...args], process.env);
  }
  let child;
  try {
    child = spawn(binary, args, { stdio: "inherit", windowsHide: true });
    await once(child, "spawn");
  } catch {
    return false;
  }
  const stop = () => child.kill();
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  process.once("disconnect", stop);
  const [code] = await once(child, "exit");
  process.exitCode = code ?? 1;
  if (process.connected) process.disconnect();
  return true;
}

/** `ownsProcess` says that the process runs only this command, as the CLI entry does. */
async function runCliWithActiveRuntime(rawArgs: string[], ownsProcess = false) {
  if (!rawArgs.length) {
    writeStdoutLine(CLI_TASK_HELP_TEXT);
    return;
  }

  if (rawArgs[0] === "help") {
    const command = rawArgs[1];
    if (!command) {
      writeStdoutLine(CLI_HELP_TEXT.trimEnd());
      return;
    }
    if (command === "advanced") {
      writeStdoutLine(ADVANCED_HELP_TEXT.trimEnd());
      return;
    }
    if (!isKnownCliCommand(command)) {
      writeStderrLine(`Unknown command "${command}".`);
      const suggestions = suggestCliCommands(command);
      if (suggestions.length) writeStderrLine(`Did you mean: ${suggestions.join(", ")}?`);
      exitCli(2);
    }
    let helpParsed: ParsedCliArgs;
    try {
      helpParsed = parseCliArgs(command, rawArgs.slice(2));
      validateCliArgs(command, helpParsed);
    } catch (error) {
      writeStderrLine(errorMessage(error));
      exitCli(2);
    }
    writeStdoutLine((helpTextForCommand(command, helpParsed.positionals) ?? CLI_HELP_TEXT).trimEnd());
    return;
  }

  const commandWasExplicit = Boolean(rawArgs[0] && !rawArgs[0].startsWith("-"));
  const cmd = commandWasExplicit ? rawArgs[0]! : "graph";
  const argTokens = commandWasExplicit ? rawArgs.slice(1) : rawArgs;

  let parsed: ParsedCliArgs;
  try {
    parsed = parseCliArgs(cmd, argTokens);
  } catch (error) {
    writeStderrLine(errorMessage(error));
    exitCli(2);
  }
  const hasFlag = (name: string) => parsed.flags.has(name);

  if (!isKnownCliCommand(cmd)) {
    writeStderrLine(`Unknown command "${cmd}".`);
    const suggestions = suggestCliCommands(cmd);
    if (suggestions.length) writeStderrLine(`Did you mean: ${suggestions.join(", ")}?`);
    const route = routeForCliIntent(cmd);
    if (route) writeStderrLine(`Try: ${route}`);
    exitCli(2);
    return;
  }
  try {
    validateCliArgs(cmd, parsed);
  } catch (error) {
    writeStderrLine(errorMessage(error));
    exitCli(2);
  }

  if (hasFlag("--help") || hasFlag("-h")) {
    const commandHelp = commandWasExplicit ? helpTextForCommand(cmd, parsed.positionals) : undefined;
    writeStdoutLine((commandHelp ?? CLI_HELP_TEXT).trimEnd());
    return;
  }

  if (hasFlag("--version") || hasFlag("-v")) {
    if (hasFlag("--json")) {
      writeJSONLine(getCodegraphPackageIdentity());
    } else {
      writeStdoutLine(getCodegraphVersion());
    }
    return;
  }

  if (ownsProcess && cmd === "mcp" && process.argv[2] !== "--codegraph-stdio-helper") {
    const stdio = !["--workspace", "--port", "--host"].some((key) => parsed.options.has(key));
    if (stdio && !["--warmup", "--warmup-symbols", "--no-warmup"].some(hasFlag)) {
      const url = pathToFileURL(path.join(getCodegraphPackageIdentity().packageRoot, "dist/mcp/stdio-warmup.js"));
      const { needsStdioWarmup }: typeof import("./mcp/stdio-warmup.js") = await import(url.href);
      if (await needsStdioWarmup(parsed.options)) {
        parsed.flags.add("--warmup");
        rawArgs = [...rawArgs, "--warmup"];
      }
    }
    if (stdio && (await launchConnector(parsed, rawArgs))) return;
    if (process.env.CODEGRAPH_REQUIRE_CONNECTOR === "1")
      throw new Error("The required stdio connector is unavailable.");
  }
  // A static import would load every command's code for version, help and usage errors: the published CLI bundles it
  // in a file of its own.
  const { runCliCommand } = await import("./cli/command-table.js");
  await runCliCommand(cmd, parsed, getCliContext(), ownsProcess);
}

export async function runCli(
  rawArgs: string[] = process.argv.slice(2),
  runtime: Partial<CliRuntime> = {},
): Promise<void> {
  await runWithCliRuntime(runtime, async () => await runCliWithActiveRuntime(rawArgs));
}

export async function main(rawArgs: string[] = process.argv.slice(2)): Promise<void> {
  const helper = rawArgs[0] === "--codegraph-stdio-helper";
  if (helper) rawArgs = rawArgs.slice(2);
  // Keep the failure path inside the ALS CLI context so --stderr-file (and other
  // context-local state) remains visible to writeError/writeStderrLine.
  await runWithCliRuntime({}, async () => {
    try {
      await runCliWithActiveRuntime(rawArgs, true);
    } catch (error) {
      if (helper) {
        console.log(JSON.stringify({ error: errorMessage(error) }));
        process.exitCode = 1;
        return;
      }
      writeError(error);
      exitCli(1);
    }
  });
}

if (!isCliBootstrapActive() && isDirectCliExecution(import.meta.url)) {
  void main();
}
