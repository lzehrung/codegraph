import { execFile, spawn } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { createInterface } from "node:readline";
import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { expect, vi } from "vitest";
import { engineMode as mode, requireEngineReport, verifyCheckout } from "../../scripts/conform/engine-evidence.mjs";
import { denyRead } from "../../scripts/conform/journey-io.mjs";
import { findCallersWithSession, findCalleesWithSession } from "../../src/agent/call-hierarchy.js";
import { previewRenameWithSession } from "../../src/agent/rename-preview.js";
import { searchCodegraphWithSession } from "../../src/agent/search.js";
import { checkSessionFreshness, createAgentSession, type AgentSession } from "../../src/agent/session.js";
import { runWithWatchedFreshness } from "../../src/agent/watched-freshness.js";
import { analyzeImpactFromDiff } from "../../src/impact/index.js";
import * as indexing from "../../src/indexer/build-index.js";
import { findReferences, goToDefinition } from "../../src/indexer/navigation.js";
import type { BuildOptions } from "../../src/indexer/types.js";
import * as mcp from "../../src/mcp/handlers.js";
import * as watcher from "../../src/mcp/project-watcher.js";
import { serveCodegraphMcp } from "../../src/mcp/server.js";
import { isPlainRecord } from "../../src/util/guards.js";
import { normalizePath, toProjectDisplayPath } from "../../src/util/paths.js";
import { mapLimit } from "../../src/util/concurrency.js";
import { mkTmpDir } from "./filesystem.js";
import { runGit } from "./git.js";

const DIST = fileURLToPath(new URL("../../dist", import.meta.url));
const IO = new URL("../../scripts/conform/journey-io.mjs", import.meta.url).href;
const exec = promisify(execFile);
const BUILD = { threads: 1, useNativeWorkers: false, logLevel: "silent" } satisfies BuildOptions;
const DEBOUNCE = 120_000; // Keep the burst open: each client checks freshness itself, never after a sleep.

export type Question = {
  kind: "goto" | "refs" | "rename" | "callers" | "search" | "impact" | "graph";
  /** Position for goto/refs, file::symbol for rename/callers/graph, query for search, Git head for impact. */
  at: string;
  newName?: string;
  want: readonly string[];
};

export function ask(kind: Question["kind"], at: string, ...want: string[]): Question {
  return { kind, at, want };
}

export function rename(at: string, newName: string, ...want: string[]): Question {
  return { kind: "rename", at, newName, want };
}

type ClientName = "library" | "stdio" | "cli";
type Reply = { facts: string[]; freshness: string; families?: unknown };
type Event = ["change" | "rename", string];
type Hold = { file: string; reached(): void; resume: Promise<void> };

type Client = {
  ask(question: Question, unreadable?: string, hold?: Hold): Promise<Reply>;
  report?(events: readonly Event[]): void;
  close?(): Promise<void>;
};

type LiveClient = Client & {
  session: AgentSession;
  report(events: readonly Event[]): void;
  close(): Promise<void>;
};

export type Step = {
  name: string;
  write?: Record<string, string | null>;
  rename?: [from: string, to: string];
  stage?: string | string[];
  /** Timestamp in seconds, applied to every file written in this step. */
  mtime?: number;
  /** Inject only a filesystem EACCES, not an index or query response. */
  unreadable?: string;
  /** Deliver a delayed watch event without changing the bytes again. */
  notify?: string[];
  /** Reopen only the long-lived clients; the next CLI process already reopens the same cache. */
  reopen?: boolean;
  families?: Journey["families"];
  ask: Question[];
};

type Finding = {
  step: string;
  query: string;
  client: ClientName | "cold";
  kind: "meaning" | "update" | "false-fresh";
  freshness: string;
  want: readonly string[];
  got: readonly string[];
};

export type KnownFinding = Pick<Finding, "step" | "query" | "got"> &
  Partial<Pick<Finding, "client" | "kind" | "freshness" | "want">> & { because: string };

type Journey = {
  files: Record<string, string>;
  steps: Step[];
  /** Expected owner and exact initial membership, including deliberate all-family fallback. */
  families: Record<string, { files: number; fallback?: string }>;
  findings?: readonly KnownFinding[];
};

const row = (value: unknown): Record<string, unknown> => {
  if (!isPlainRecord(value)) throw new Error(`Expected an object: ${JSON.stringify(value)}`);
  return value;
};
const list = (value: unknown): unknown[] => {
  if (!Array.isArray(value)) throw new Error(`Expected a list: ${JSON.stringify(value)}`);
  return value;
};
const string = (value: unknown): string => {
  if (typeof value !== "string") throw new Error(`Expected text: ${JSON.stringify(value)}`);
  return value;
};
function position(at: string) {
  const match = /^(.+):(\d+):(\d+)$/.exec(at);
  if (!match) throw new Error(`Expected file:line:column: ${at}`);
  return { file: match[1], line: Number(match[2]), column: Number(match[3]) };
}

function projectReply(root: string, question: Question, value: unknown, client: ClientName): Reply {
  const reply = row(value);
  const relative = (file: unknown) => toProjectDisplayPath(root, string(file));
  const site = (input: unknown): string => {
    const { file, range } = row(input);
    const { line, column } = row(row(range).start);
    return `${relative(file)}:${String(line)}:${String(column)}`;
  };
  let facts: string[];
  switch (question.kind) {
    case "goto": {
      if (reply.status !== "ok") facts = [string(reply.status)];
      else {
        const def = row(reply.definition);
        facts = [`${string(def.kind)} ${string(def.localName)} @ ${site(def)}`];
      }
      break;
    }
    case "refs": {
      if (reply.status === "not_found") facts = ["not_found"];
      else {
        const coverage = reply.referenceCoverage === undefined ? {} : row(reply.referenceCoverage);
        facts = [
          `coverage:${String(coverage.state)}`,
          ...list(reply.references).map(site),
          ...list(coverage.reasons ?? []).map((reason) => `reason:${string(reason)}`),
          ...list(coverage.affectedFiles ?? coverage.uncheckedFiles ?? []).map((file) => `unchecked:${relative(file)}`),
          ...(coverage.unaccountedOccurrence ? [`unaccounted:${site(coverage.unaccountedOccurrence)}`] : []),
          ...(reply.truncated ? ["truncated"] : []),
        ];
      }
      break;
    }
    case "rename": {
      if (typeof reply.safe !== "boolean") throw new Error("Rename preview omitted its safety verdict");
      facts = [reply.safe ? "safe" : "unsafe"];
      facts.push(...list(reply.conflicts).map((conflict) => `conflict:${string(row(conflict).reason)}`));
      if (reply.safe) facts.push(...list(reply.edits).map((edit) => `${site(edit)} -> ${string(row(edit).newText)}`));
      break;
    }
    case "callers":
    case "graph": {
      if (question.kind === "graph" && client === "cli") {
        const [file, name] = question.at.split("::");
        const files = list(reply.files);
        const nodes = list(reply.symbols).map(row);
        facts = list(reply.symbolEdges)
          .map(row)
          .flatMap((edge) => {
            const source = nodes[Number(edge.from)];
            const target = nodes[Number(edge.to)];
            if (edge.label !== "calls" || source.name !== name || relative(files[Number(source.file)]) !== file)
              return [];
            return [`${relative(files[Number(target.file)])}::${string(target.name)} @ ${site(edge.site)}`];
          });
      } else {
        facts = list(reply.entries)
          .map(row)
          .flatMap((entry) => {
            const symbol = row(entry.symbol);
            const file = relative(row(symbol.location).file);
            return list(entry.callsites).map((call) => `${file}::${string(symbol.localName)} @ ${site(call)}`);
          });
      }
      break;
    }
    case "search":
      facts = list(reply.results)
        .map(row)
        .filter((result) => result.kind === "symbol" && result.label === question.at)
        .map(site);
      break;
    case "impact": {
      const files = list(reply.files);
      facts = [
        ...list(reply.changedFiles).map((change) => `changed:${relative(files[Number(row(change).file)])}`),
        ...list(reply.impacted)
          .map(row)
          .map((impact) => `impact:${relative(files[Number(impact.file)])}`),
      ];
      break;
    }
  }
  return { facts: facts.sort(), freshness: reply.freshness ? string(row(reply.freshness).state) : "not-reported" };
}

function sessionAt(root: string, cache: "off" | "memory", onProgress?: BuildOptions["onProgress"]): AgentSession {
  return createAgentSession({
    root,
    freshness: { policy: "auto" },
    buildOptions: { ...BUILD, cache, onProgress },
  });
}

async function libraryQuery(root: string, session: AgentSession, question: Question): Promise<unknown> {
  const { kind, at } = question;
  switch (kind) {
    case "search":
      return await searchCodegraphWithSession(session, { root, query: at, mode: "symbol", includeSnippets: false });
    case "rename":
      return await previewRenameWithSession(session, { root, handle: at, newName: string(question.newName) });
    case "callers":
      return await findCallersWithSession(session, { root, handle: at, includeCallerContexts: false });
    case "graph":
      return await findCalleesWithSession(session, { root, handle: at });
    default: {
      const freshness = await checkSessionFreshness(session);
      const { index } = await session.loadProject({ symbolGraph: "skip" });
      if (kind === "impact") {
        return {
          ...(await analyzeImpactFromDiff(root, index, {
            provider: "git",
            base: "HEAD",
            head: at,
            cwd: root,
            compact: true,
            depth: 2,
            maxRefs: 200,
          })),
          freshness,
        };
      }
      const place = position(at);
      place.file = normalizePath(path.join(root, place.file));
      const result = await (kind === "goto" ? goToDefinition(index, place) : findReferences(index, place));
      return { ...result, freshness };
    }
  }
}

function fakeWatch() {
  let onEvent: Parameters<watcher.ProjectWatchFactory>[2] | undefined;
  const watch: watcher.ProjectWatchFactory = (_directory, _options, listener) => {
    onEvent = listener;
    return {
      close: () => {
        onEvent = undefined;
      },
      unref: () => undefined,
      on: () => undefined,
    };
  };
  return {
    watch,
    report: (events: readonly Event[]) => {
      if (!onEvent) throw new Error("Expected an open root watch");
      for (const [kind, name] of events) onEvent(kind, name.replaceAll("/", "\\"));
    },
  };
}

async function library(root: string, onProgress?: BuildOptions["onProgress"]): Promise<LiveClient> {
  const { watch, report } = fakeWatch();
  const session = sessionAt(root, "memory", onProgress);
  const controller = watcher.createWatchController(session, {
    root,
    watch,
    platform: "win32",
    debounceMs: DEBOUNCE,
    idleMs: 0,
    runExclusive: async (run) => await run(),
    log: () => undefined,
  });
  await controller.deferIdleUntil(session.loadProject({ symbolGraph: "skip" }).then(() => undefined));
  return {
    session,
    report,
    ask: async (question) =>
      projectReply(
        root,
        question,
        await runWithWatchedFreshness(session, async () => await libraryQuery(root, session, question)),
        "library",
      ),
    close: async () => {
      await controller.close();
      session.invalidate();
    },
  };
}

async function stdio(root: string, onProgress?: BuildOptions["onProgress"]): Promise<LiveClient> {
  const { watch, report } = fakeWatch();
  const createWatch = watcher.createWatchController;
  const wrapWatch = vi
    .spyOn(watcher, "createWatchController")
    .mockImplementation((session, options) =>
      createWatch(session, { ...options, watch, platform: "win32", log: () => undefined }),
    );
  const create = mcp.createCodegraphMcpResources;
  let resources: mcp.CodegraphMcpResources | undefined;
  const wrapResources = vi
    .spyOn(mcp, "createCodegraphMcpResources")
    .mockImplementation((options) => (resources = create(options)));
  const [stdin, stdout] = [new PassThrough(), new PassThrough()];
  const descriptors = ["stdin", "stdout"].map((key) => [key, Object.getOwnPropertyDescriptor(process, key)!] as const);
  Object.defineProperties(process, {
    stdin: { value: stdin, configurable: true },
    stdout: { value: stdout, configurable: true },
  });
  const lines = createInterface({ input: stdout });
  const pending = new Map<number, (message: unknown) => void>();
  lines.on("line", (line) => {
    const message = row(JSON.parse(line));
    if (typeof message.id !== "number") return;
    pending.get(message.id)?.(message);
    pending.delete(message.id);
  });
  let id = 0;
  const send = (method: string, params?: object, requestId?: number) =>
    stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method, params, id: requestId })}\n`);
  const request = async (method: string, params: object) => {
    const reply = Promise.withResolvers<unknown>();
    pending.set(++id, reply.resolve);
    send(method, params, id);
    return row(await reply.promise);
  };
  const serving = serveCodegraphMcp({
    root,
    watchDebounceMs: DEBOUNCE,
    watchIdleMs: 0,
    idleTimeoutMs: 0,
    mcpIndexWaitMs: 10_000,
    buildOptions: { ...BUILD, cache: "memory", onProgress },
  });
  const close = async () => {
    stdin.end();
    try {
      await serving;
    } finally {
      lines.close();
      for (const [name, descriptor] of descriptors) Object.defineProperty(process, name, descriptor);
      wrapResources.mockRestore();
      wrapWatch.mockRestore();
    }
  };
  try {
    await request("initialize", {
      protocolVersion: "2025-11-25",
      capabilities: {},
      clientInfo: { name: "session-journey", version: "1.0.0" },
    });
    send("notifications/initialized");
    if (!resources) throw new Error("MCP server created no resources");
    await resources.buildsSettled();
    return {
      session: resources.session,
      report,
      ask: async (question) => {
        const { kind, at } = question;
        let name: string = kind;
        let args: object;
        switch (kind) {
          case "goto":
          case "refs":
            args = position(at);
            break;
          case "rename":
            name = "rename_preview";
            args = { handle: at, newName: question.newName };
            break;
          case "callers":
            name = "calls";
            args = { handle: at, direction: "callers", includeCallerContexts: false };
            break;
          case "graph":
            name = "calls";
            args = { handle: at, direction: "callees" };
            break;
          case "search":
            args = { query: at, mode: "symbol" };
            break;
          case "impact":
            args = { base: "HEAD", head: at };
            break;
        }
        const message = await request("tools/call", { name, arguments: args });
        const result = row(message.result ?? message.error);
        const text = string(row(list(result.content)[0]).text);
        if (result.isError) throw new Error(text);
        return projectReply(root, question, JSON.parse(text), "stdio");
      },
      close,
    };
  } catch (error) {
    await close();
    throw error;
  }
}

async function execHeld(command: string[], env: NodeJS.ProcessEnv, hold: Hold): Promise<{ stdout: string }> {
  const child = spawn(process.execPath, command, {
    env,
    stdio: ["ignore", "pipe", "pipe", "ipc"],
    windowsHide: true,
    signal: AbortSignal.timeout(15_000),
  });
  let stdout = "";
  let stderr = "";
  child.stdout!.setEncoding("utf8").on("data", (text: string) => {
    stdout += text;
  });
  child.stderr!.setEncoding("utf8").on("data", (text: string) => {
    stderr += text;
  });
  child.once("message", (event) => {
    if (event !== "read") return;
    hold.reached();
    void hold.resume.then(() => {
      if (child.connected) child.send("resume");
    });
  });
  const { promise, resolve, reject } = Promise.withResolvers<{ stdout: string }>();
  child.once("error", reject);
  child.once("close", (code) =>
    code === 0 ? resolve({ stdout }) : reject(new Error(`overlapping CLI: ${code}: ${stderr}`)),
  );
  return await promise;
}

function cli(root: string, cacheDir: string): Client {
  // Questions run side by side, so each needs a report of its own.
  let reports = 0;
  return {
    async ask(question, unreadable, hold) {
      const { kind, at } = question;
      const reportFile = path.join(cacheDir, `${kind}-report-${reports++}.json`);
      let args: string[];
      switch (kind) {
        case "goto":
        case "refs":
        case "callers":
          args = [kind, at];
          break;
        case "rename":
          args = ["rename-preview", at, string(question.newName)];
          break;
        case "search":
          args = ["search", at, "--mode", "symbol", "--no-snippets", "--report-file", reportFile];
          break;
        case "impact":
          args = ["impact", "--base", "HEAD", "--head", at, "--compact"];
          break;
        case "graph":
          args = ["graph", "--symbols-detailed", "--report-file", reportFile];
          break;
      }
      const env = { ...process.env };
      delete env.NODE_OPTIONS;
      delete env.CODEGRAPH_CACHE_DIR;
      const preload = unreadable || hold ? ["--import", IO] : [];
      if (unreadable) env.CODEGRAPH_JOURNEY_UNREADABLE = path.join(root, unreadable);
      if (hold) env.CODEGRAPH_JOURNEY_GATE = path.join(root, hold.file);
      const command = [
        ...preload,
        path.join(DIST, "cli.js"),
        ...args,
        "--root",
        root,
        "--cache",
        "disk",
        "--cache-dir",
        cacheDir,
        "--threads",
        "1",
        "--json",
      ];
      const reportsEngine = kind === "graph" || kind === "search";
      const result = hold
        ? await execHeld(command, env, hold)
        : await exec(process.execPath, command, { env, windowsHide: true, timeout: 15_000 }).catch((error: unknown) => {
            if (error instanceof Error && "code" in error && error.code === 1 && "stdout" in error && error.stdout)
              return { stdout: string(error.stdout) };
            if (error instanceof Error && error.message.includes("Query source changed or disappeared"))
              return undefined;
            throw error;
          });
      if (!result) return { facts: ["refused"], freshness: "not-reported" };
      const reply = projectReply(root, question, JSON.parse(result.stdout), "cli");
      if (reportsEngine) {
        const { index } = row(JSON.parse(await fs.readFile(reportFile, "utf8")));
        requireEngineReport(index, await checkout(), mode(), `CLI ${kind} ${at}`);
        reply.families = row(row(index).engine).families;
      }
      return reply;
    },
  };
}

let proof: Promise<{ layout: number; digest: string }> | undefined;
const checkout = () => (proof ??= verifyCheckout(DIST));

async function change(root: string, step: Step): Promise<Event[]> {
  const events: Event[] = [];
  for (const [name, contents] of Object.entries(step.write ?? {})) {
    const file = path.join(root, name);
    if (contents === null) await fs.unlink(file);
    else {
      await fs.mkdir(path.dirname(file), { recursive: true });
      await fs.writeFile(file, contents);
      if (step.mtime !== undefined) await fs.utimes(file, step.mtime, step.mtime);
    }
    events.push([contents === null ? "rename" : "change", name]);
  }
  if (step.rename) {
    const [from, to] = step.rename;
    const temporary = path.join(root, ".renaming-tmp");
    await fs.rename(path.join(root, from), temporary);
    await fs.rename(temporary, path.join(root, to));
    events.push(["rename", from], ["rename", to]);
  }
  if (step.stage) {
    if (Array.isArray(step.stage)) runGit(root, ["-c", "core.ignorecase=false", "add", "-A", "--", ...step.stage]);
    else runGit(root, ["add", "--", step.stage]);
    events.push(["change", ".git/index"]);
  }
  if (step.unreadable) events.push(["change", step.unreadable]);
  return events;
}

/** One disk state, three client lifetimes, and a separate cache-off session for the semantic control. */
export async function runJourney(journey: Journey): Promise<void> {
  const addon = await checkout();
  const root = await mkTmpDir("cg-journey-");
  const cache = await mkTmpDir("cg-journey-cli-");
  await change(root, { name: "initial files", write: journey.files, ask: [] });
  runGit(root, ["init", "-q"]);
  runGit(root, ["config", "core.autocrlf", "false"]);
  runGit(root, ["add", "."]);
  runGit(root, ["commit", "-qm", "initial"]);
  const commandLine = cli(root, cache);
  let live = await library(root);
  let tools: LiveClient | undefined;
  try {
    tools = await stdio(root);
    const known = (journey.findings ?? []).map((finding): Finding => {
      const { step, query, got, client = "cold", kind = "meaning", want, because } = finding;
      const question = journey.steps
        .find(({ name }) => name === step)
        ?.ask.find(({ kind, at }) => `${kind} ${at}` === query);
      if (!question || !because)
        throw new Error(`Expected failure is not tied to a question and reason: ${step}/${query}`);
      const freshness = finding.freshness ?? (client === "cold" ? "cold" : "fresh");
      return { step, query, client, kind, freshness, got: [...got].sort(), want: [...(want ?? question.want)].sort() };
    });
    const ordered = (items: Finding[]) => items.sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
    for (const [at, step] of journey.steps.entries()) {
      const findings: Finding[] = [];
      const events = await change(root, step);
      for (const file of step.notify ?? []) events.push(["change", file]);
      if (step.reopen) {
        await live.close();
        await tools.close();
        live = await library(root);
        tools = await stdio(root);
      } else {
        live.report(events);
        tools.report(events);
      }
      const cold = sessionAt(root, "off");
      const answerOf = async (client: ClientName, api: Client, question: Question) =>
        await api.ask(question, step.unreadable).catch((error: unknown) => {
          throw new Error(`${step.name}/${client}/${question.kind} ${question.at}: ${String(error)}`, { cause: error });
        });
      const difference = (
        question: Question,
        client: Finding["client"],
        reply: Reply,
        want: readonly string[],
        parity: boolean,
      ) => {
        if (JSON.stringify(reply.facts) === JSON.stringify(want)) return;
        let kind: Finding["kind"] = "meaning";
        if (parity) kind = reply.freshness === "fresh" ? "false-fresh" : "update";
        findings.push({
          step: step.name,
          query: `${question.kind} ${question.at}`,
          client,
          kind,
          freshness: reply.freshness,
          want,
          got: reply.facts,
        });
      };
      // A fault affects both cold and warm readers, including the independent CLI process. Always restore it.
      const restore = step.unreadable ? denyRead(path.join(root, step.unreadable)) : undefined;
      try {
        const familySpec = at ? step.families : journey.families;
        const wantedFamilies =
          familySpec &&
          Object.fromEntries(
            Object.entries(familySpec).map(([name, family]) => {
              const fallback = mode() === "rust" && family.fallback;
              const isRust = addon.onlyInRust.includes(name) || (mode() === "rust" && !fallback);
              return [
                name,
                {
                  engine: isRust ? "rust" : "typescript",
                  files: family.files,
                  ...(fallback ? { fallback: { files: family.files, reason: fallback } } : {}),
                },
              ];
            }),
          );
        // The first command updates the index on disk. The others only read it, each in a process of its own.
        let commands: Promise<Reply[]> | undefined;
        for (const [asked, question] of step.ask.entries()) {
          const expected = [...question.want].sort();
          const control = projectReply(root, question, await libraryQuery(root, cold, question), "library");
          difference(question, "cold", { ...control, freshness: "cold" }, expected, false);
          for (const [client, api] of [
            ["library", live],
            ["stdio", tools],
            ["cli", commandLine],
          ] as const) {
            const answer =
              (client === "cli" && (await commands)?.[asked - 1]) || (await answerOf(client, api, question));
            if (wantedFamilies && answer.families) {
              expect(answer.families, `ENGINE_ROUTE ${step.name}/${client}/${question.kind}`).toEqual(wantedFamilies);
            }
            difference(question, client, answer, control.facts, true);
            if (
              JSON.stringify(control.facts) !== JSON.stringify(expected) &&
              JSON.stringify(answer.facts) !== JSON.stringify(control.facts)
            ) {
              difference(question, client, answer, expected, false);
            }
          }
          commands ??= mapLimit(step.ask.slice(1), 3, async (later) => await answerOf("cli", commandLine, later));
          commands.catch(() => undefined);
        }
        for (const [client, agent] of [
          ["cold", cold],
          ["library", live.session],
          ["stdio", tools.session],
        ] as const) {
          const { buildReport } = await agent.loadProject({ symbolGraph: "skip" });
          requireEngineReport(buildReport, addon, mode(), `${step.name}/${client}`);
          if (wantedFamilies) {
            expect(buildReport?.engine?.families, `ENGINE_ROUTE ${step.name}/${client}`).toEqual(wantedFamilies);
          }
        }
      } finally {
        restore?.();
        cold.invalidate();
      }
      expect(ordered(findings), `${step.name}: journey mismatches (false-fresh is a separate class)`).toEqual(
        ordered(known.filter((finding) => finding.step === step.name)),
      );
    }
  } finally {
    await tools?.close();
    await live.close();
  }
}

/** Hold an update at the CLI read boundary or before its completed build reaches the session. */
export async function runOverlapJourney(): Promise<void> {
  const addon = await checkout();
  const failure = "journey refused completed update";
  let fail = false;
  const onProgress: BuildOptions["onProgress"] = ({ phase }) => {
    if (!fail || phase !== "complete") return;
    fail = false;
    throw new Error(failure);
  };
  const source = "export function owned() { return 1; }\n";
  const question = (line: number) => ask("goto", "caller.ts:2:1", `function owned @ provider.ts:${line}:17`);
  for (const client of ["library", "stdio", "cli"] as const) {
    const root = await mkTmpDir("cg-journey-overlap-");
    const target = path.join(root, "provider.ts");
    await fs.writeFile(path.join(root, "caller.ts"), 'import { owned } from "./provider";\nowned();\n');
    await fs.writeFile(target, source);
    let api: Client;
    let live: LiveClient | undefined;
    if (client === "cli") api = cli(root, await mkTmpDir("cg-journey-overlap-cache-"));
    else api = live = await (client === "stdio" ? stdio(root, onProgress) : library(root, onProgress));
    const cold = async (line: number) => {
      const session = sessionAt(root, "off");
      try {
        const query = question(line);
        const control = projectReply(root, query, await libraryQuery(root, session, query), "library");
        const { buildReport } = await session.loadProject({ symbolGraph: "skip" });
        requireEngineReport(buildReport, addon, mode(), `${client} overlap control`, ["js"]);
        expect(control.facts, `${client} cold state ${line}`).toEqual(query.want);
        return control.facts;
      } finally {
        session.invalidate();
      }
    };
    const reached = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const gate = { file: "provider.ts", reached: reached.resolve, resume: release.promise };
    let older: Promise<Reply> | undefined;
    try {
      expect((await api.ask(question(1))).facts).toEqual(await cold(1));
      await fs.writeFile(target, `\n${source}`);
      const prior = await cold(2);
      const build = indexing.buildDiscoveredProjectIndex;
      let held = false;
      const hook =
        live &&
        vi.spyOn(indexing, "buildDiscoveredProjectIndex").mockImplementation(async (...args) => {
          const index = await build(...args);
          if (!held) {
            held = true;
            gate.reached();
            await gate.resume;
          }
          return index;
        });
      try {
        live?.session.invalidate();
        older = api.ask(question(2), undefined, live ? undefined : gate);
        await Promise.race([
          reached.promise,
          older.then(() => {
            throw new Error(`${client} answered before the overlap barrier`);
          }),
        ]);
        await fs.writeFile(target, `\n\n${source}`);
        live?.session.invalidate();
        const latest = await cold(3);
        expect((await api.ask(question(3))).facts, `${client} newer build while earlier build is held`).toEqual(latest);
        release.resolve();
        const oldAnswer = await older;
        // A CLI read paused before publication may re-read the source. A session read holds its completed index.
        if (live) expect(oldAnswer.facts, `${client} prior reader`).toEqual(prior);
        else expect([prior, latest], `${client} prior reader`).toContainEqual(oldAnswer.facts);
        const after = await api.ask(question(3));
        if (live) {
          const { buildReport } = await live.session.loadProject({ symbolGraph: "skip" });
          requireEngineReport(buildReport, addon, mode(), `${client} after overlap`, ["js"]);
        }
        expect(after.facts, `${client} after overlap (${after.freshness})`).toEqual(latest);
      } finally {
        release.resolve();
        await older?.catch(() => undefined);
        hook?.mockRestore();
      }
      if (live) {
        await fs.writeFile(target, `\n\n\n${source}`);
        live.session.invalidate();
        fail = true;
        const outcome = await api.ask(question(4)).catch((error: unknown) => String(error));
        expect(outcome, `${client} failed update must not be published`).toEqual(expect.stringContaining(failure));
        expect((await api.ask(question(4))).facts, `${client} retry after failed update`).toEqual(await cold(4));
      }
    } finally {
      await api.close?.();
    }
  }
}
