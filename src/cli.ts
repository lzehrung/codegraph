#!/usr/bin/env node
import path from "node:path";
import fs from "node:fs";
import { fileURLToPath } from "node:url";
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
  // Keep the failure path inside the ALS CLI context so --stderr-file (and other
  // context-local state) remains visible to writeError/writeStderrLine.
  await runWithCliRuntime({}, async () => {
    try {
      await runCliWithActiveRuntime(rawArgs, true);
    } catch (error) {
      writeError(error);
      exitCli(1);
    }
  });
}

if (!isCliBootstrapActive() && isDirectCliExecution(import.meta.url)) {
  void main();
}
