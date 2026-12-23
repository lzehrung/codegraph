import { findCallees, findCallers, type CallHierarchyResponse } from "../agent/call-hierarchy.js";
import { formatSemanticSymbol, type SemanticLocation } from "../agent/semantic.js";
import { MAX_CALL_HIERARCHY_DEPTH } from "../indexer/call-hierarchy.js";
import { exitWithError, type CliAgentCommandContext } from "./context.js";
import { CALLEES_HELP_TEXT, CALLERS_HELP_TEXT } from "./help.js";
import { parseBoundedIntegerOption } from "./options.js";

export type CallHierarchyCommandContext = CliAgentCommandContext;

const DEFAULT_CALL_HIERARCHY_DEPTH = 1;
const DEFAULT_CALL_HIERARCHY_LIMIT = 100;
const MAX_CALL_HIERARCHY_LIMIT = 500;

type CallHierarchyCommand = "callers" | "callees";

export async function handleCallHierarchyCommand(
  command: CallHierarchyCommand,
  context: CallHierarchyCommandContext,
): Promise<void> {
  const handle = context.positionals[0]?.trim();
  if (!handle) {
    context.writeStderrLine(helpText(command).trimEnd());
    context.exit(2);
  }

  let depth: number;
  let limit: number;
  try {
    depth = parseBoundedIntegerOption(
      context.getOpt("--depth"),
      "--depth",
      DEFAULT_CALL_HIERARCHY_DEPTH,
      1,
      MAX_CALL_HIERARCHY_DEPTH,
    );
    limit = parseBoundedIntegerOption(
      context.getOpt("--limit"),
      "--limit",
      DEFAULT_CALL_HIERARCHY_LIMIT,
      0,
      MAX_CALL_HIERARCHY_LIMIT,
    );
  } catch (error: unknown) {
    exitWithError(context, error, 2);
  }

  try {
    const request = {
      root: context.root,
      handle,
      ...(context.buildOptions ? { buildOptions: context.buildOptions } : {}),
      depth,
      limit,
      includeHeuristic: context.hasFlag("--include-heuristic"),
      includeCallerContexts: !context.hasFlag("--no-caller-contexts"),
    };
    const response = command === "callers" ? await findCallers(request) : await findCallees(request);
    if (context.hasFlag("--json")) {
      context.writeJSONLine(response);
      return;
    }
    context.writeStdoutLine(formatCallHierarchyResponse(response));
  } catch (error: unknown) {
    exitWithError(context, error, 1);
  }
}

function formatCallHierarchyResponse(response: CallHierarchyResponse): string {
  const label = response.direction === "incoming" ? "Callers" : "Callees";
  const lines = [`Target: ${formatSemanticSymbol(response.target)}`, `${label}: ${response.entries.length}`];
  for (const entry of response.entries) {
    lines.push(`depth ${entry.depth}: ${formatSemanticSymbol(entry.symbol)}`);
    for (const callsite of entry.callsites) lines.push(`   ${formatCallsite(callsite)}`);
  }
  if (response.callerContexts?.length) {
    lines.push(`Caller contexts: ${response.callerContexts.length}`);
    for (const context of response.callerContexts) {
      const { file, range } = context;
      lines.push(
        context.kind === "module"
          ? `${file} [module scope]`
          : `<anonymous> [${context.syntax}] ${file}:${range.start.line}:${range.start.column}`,
      );
      for (const callsite of context.callsites) lines.push(`   ${formatCallsite(callsite)}`);
    }
  }
  appendOmitted(lines, "symbols", response.omittedCounts.symbols);
  appendOmitted(lines, "callsites", response.omittedCounts.callsites);
  appendOmitted(lines, "unresolved sites", response.omittedCounts.unresolvedSites);
  appendOmitted(lines, "caller contexts", response.omittedCounts.callerContexts);
  appendOmitted(lines, "caller context callsites", response.omittedCounts.callerContextCallsites);
  return lines.join("\n");
}

function formatCallsite(callsite: SemanticLocation): string {
  const { file, range } = callsite;
  return `${file}:${range.start.line}:${range.start.column}-${range.end.line}:${range.end.column}`;
}

function appendOmitted(lines: string[], label: string, omitted: number | undefined): void {
  if (omitted) lines.push(`Omitted ${label}: ${omitted}`);
}

function helpText(command: CallHierarchyCommand): string {
  return command === "callers" ? CALLERS_HELP_TEXT : CALLEES_HELP_TEXT;
}
