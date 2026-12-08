import { watch as fsWatch } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { createInterface } from "node:readline";
import { PassThrough } from "node:stream";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as queryIndexStore from "../src/agent/query-index/session-store.js";
import {
  AGENT_FRESHNESS_CHECK_INTERVAL_MS,
  checkSessionFreshness,
  createAgentSession,
  type AgentFreshnessResult,
} from "../src/agent/session.js";
import {
  attachSessionChangeWatch,
  runWithWatchedFreshness,
  WATCHED_FRESHNESS_MAX_AGE_MS,
  type AgentChangeWatch,
} from "../src/agent/watched-freshness.js";
import { workspaceSymbolsWithSession } from "../src/agent/workspace-symbols.js";
import * as incrementalPlan from "../src/indexer/incremental-plan.js";
import * as indexerWorkspaceSymbols from "../src/indexer/workspace-symbols.js";
import * as handlersModule from "../src/mcp/handlers.js";
import { McpIndexBuildingError } from "../src/mcp/index-readiness.js";
import * as projectWatcher from "../src/mcp/project-watcher.js";
import type { ProjectWatchFactory } from "../src/mcp/project-watcher.js";
import { serveCodegraphMcp, startCodegraphMcpHttpServer } from "../src/mcp/server.js";
import { isPlainRecord } from "../src/util/guards.js";
import { ALIAS_CLIENT, ALIAS_SOURCES, aliasConfig, expectAliasAnswers, json } from "./helpers/config-consumers.js";
import { createTempRootRegistry, tryCreateDirectorySymlink } from "./helpers/filesystem.js";
import { runGit } from "./helpers/git.js";

// A watcher that sees every change under the root lets the session skip its freshness scan while nothing was reported.
// These tests hold the scan-free answer to one rule: it is never staler than the scan it replaced. Each case runs at the
// session (createAgentSession with the watch controller), over HTTP, and over stdio. The servers' watch is a stand-in
// that reports what Windows reports for each change, so the cases run alike on every system.

const tempRoots = createTempRootRegistry();

afterEach(async () => {
  vi.restoreAllMocks();
  await tempRoots.cleanup();
});

function errnoError(code: string): Error {
  return Object.assign(new Error(`${code}: simulated watch failure`), { code });
}

type FakeHandle = {
  directory: string;
  open: boolean;
  emit(filename: string | null, eventType?: string): void;
  fail(error: Error): void;
};

type WindowsEvent = readonly [eventType: "change" | "rename", relativePath: string];

type FakeWatch = {
  watch: ProjectWatchFactory;
  handles: FakeHandle[];
  /** The open handle on the root. */
  root(): FakeHandle;
  /** Delivers events through the open root handle, naming paths as Windows does. Does nothing without an open handle. */
  report(events: readonly WindowsEvent[]): void;
  /** Makes every later attempt to watch `directory` throw. */
  failOpens(directory: string): void;
};

/** Stands in for `fs.watch`: a closed handle reports nothing, as a real one does. */
function createFakeWatch(): FakeWatch {
  const handles: FakeHandle[] = [];
  let failing: string | undefined;
  const watch: ProjectWatchFactory = (directory, _options, listener) => {
    if (failing !== undefined && path.resolve(directory) === failing) throw errnoError("EPERM");
    const errorListeners: Array<(error: Error) => void> = [];
    const handle: FakeHandle = {
      directory,
      open: true,
      emit: (filename, eventType = "change") => {
        if (handle.open) listener(eventType, filename);
      },
      fail: (error) => {
        for (const errorListener of errorListeners) errorListener(error);
      },
    };
    handles.push(handle);
    return {
      close: () => {
        handle.open = false;
      },
      unref: () => undefined,
      on: (_event, errorListener) => {
        errorListeners.push(errorListener);
      },
    };
  };
  const openRoot = (): FakeHandle | undefined => handles.findLast((handle) => handle.open);
  return {
    watch,
    handles,
    root: () => {
      const handle = openRoot();
      if (!handle) throw new Error("No watch is open.");
      return handle;
    },
    report: (events) => {
      const handle = openRoot();
      for (const [eventType, relativePath] of events) handle?.emit(relativePath.replaceAll("/", "\\"), eventType);
    },
    failOpens: (directory) => {
      failing = path.resolve(directory);
    },
  };
}

/** One write to an existing file, as Windows reports it. */
const EDIT = (file: string): WindowsEvent[] => [["change", file]];

/** `Date.now` and `performance.now` that run with the real clocks plus whatever `advance` added. */
function adjustableClock(): { advance: (ms: number) => void } {
  const realNow = Date.now.bind(Date);
  const realPerformanceNow = performance.now.bind(performance);
  let offset = 0;
  vi.spyOn(Date, "now").mockImplementation(() => realNow() + offset);
  vi.spyOn(performance, "now").mockImplementation(() => realPerformanceNow() + offset);
  return {
    advance: (ms) => {
      offset += ms;
    },
  };
}

/**
 * Counts the freshness scans and index builds from now on: both plan the project's files first. A second spy on the
 * same function is the first one, with the earlier calls, so the count starts from the calls made so far.
 */
function countFilePlans(): () => number {
  const spy = vi.spyOn(incrementalPlan, "resolveIncrementalFilePlan");
  const before = spy.mock.calls.length;
  return () => spy.mock.calls.length - before;
}

/** Holds the next `workspace_symbols` query after it read the session's snapshot, until `release`. */
function holdNextSymbolQuery(): { entered: Promise<void>; release: () => void } {
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const query = indexerWorkspaceSymbols.workspaceSymbols;
  let held = false;
  vi.spyOn(indexerWorkspaceSymbols, "workspaceSymbols").mockImplementation(async (...args) => {
    if (!held) {
      held = true;
      entered.resolve();
      await release.promise;
    }
    return await query(...args);
  });
  return { entered: entered.promise, release: release.resolve };
}

/** Holds the next `fs.stat` of `file` until `release`. */
function holdNextStat(file: string): { entered: Promise<void>; release: () => void } {
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const target = path.resolve(file);
  const stat = fs.stat.bind(fs);
  let held = false;
  vi.spyOn(fs, "stat").mockImplementation(async (...args: Parameters<typeof fs.stat>) => {
    if (!held && path.resolve(String(args[0])) === target) {
      held = true;
      entered.resolve();
      await release.promise;
    }
    return await stat(...args);
  });
  return { entered: entered.promise, release: release.resolve };
}

/**
 * Lets `count` turns of the event loop pass. A check or call that does not wait for a held stat answers within a few
 * turns and does no I/O of its own on the way, so the turns stand for "would have answered by now" without a clock.
 */
async function eventLoopTurns(count: number): Promise<void> {
  for (let turn = 0; turn < count; turn += 1) {
    const { promise, resolve } = Promise.withResolvers<void>();
    setImmediate(resolve);
    await promise;
  }
}

/** A whole second, so that setting it as a file's mtime and reading it back compare equal. */
const FIXED_TIME = new Date("2026-01-01T00:00:00.000Z");

const libSource = (name: string): string => `export function ${name}(): number {\n  return 1;\n}\n`;

async function writeSource(root: string, relativePath: string, text: string): Promise<void> {
  const file = path.join(root, relativePath);
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, text, "utf8");
}

async function createProject(prefix: string): Promise<string> {
  const root = await tempRoots.create(prefix);
  await writeSource(root, "src/lib.ts", libSource("helper"));
  await writeSource(root, "src/main.ts", 'import { helper } from "./lib";\nexport const value = helper();\n');
  await writeSource(root, "src/feature/feature.ts", "export function featureFn(): number {\n  return 2;\n}\n");
  runGit(root, ["init", "-q"]);
  runGit(root, ["add", "-A"]);
  runGit(root, ["commit", "-q", "-m", "base"]);
  return root;
}

/**
 * Adds a branch `other` that renames `helper` to `helperB`, adds `src/extra.ts`, and deletes `src/feature`, and leaves
 * the original branch checked out. Returns the paths that `git checkout other` changes.
 */
async function addOtherBranch(root: string): Promise<string[]> {
  const original = runGit(root, ["rev-parse", "--abbrev-ref", "HEAD"]).trim();
  runGit(root, ["checkout", "-q", "-b", "other"]);
  await writeSource(root, "src/lib.ts", libSource("helperB"));
  await writeSource(root, "src/main.ts", 'import { helperB } from "./lib";\nexport const value = helperB();\n');
  await writeSource(root, "src/extra.ts", "export function extraFn(): number {\n  return 3;\n}\n");
  await fs.rm(path.join(root, "src", "feature"), { recursive: true });
  runGit(root, ["add", "-A"]);
  runGit(root, ["commit", "-q", "-m", "other"]);
  runGit(root, ["checkout", "-q", original]);
  return ["src/extra.ts", "src/feature/feature.ts", "src/lib.ts", "src/main.ts"];
}

/** What Windows reports for `git checkout` of a branch that changes `changed`: each file, its directory, and `.git`. */
function checkoutEvents(changed: readonly string[]): WindowsEvent[] {
  const events: WindowsEvent[] = [["rename", ".git/index.lock"]];
  for (const file of changed) {
    events.push(["rename", file], ["change", path.posix.dirname(file)], ["change", file]);
  }
  events.push(["rename", "src/feature"], ["rename", ".git/index"], ["rename", ".git/HEAD"], ["change", ".git"]);
  return events;
}

type SeamOptions = { debounceMs: number; idleMs?: number };

type SeamSession = {
  fake: FakeWatch;
  /** The names that a `workspace_symbols` call for `query` returns. */
  symbolNames(query: string): Promise<string[]>;
  close(): Promise<void>;
};

type Seam = { name: string; open(root: string, options: SeamOptions): Promise<SeamSession> };

/** One turn at a time, in the order asked: the lock that the MCP handlers pass as `runExclusive`. */
function createExclusiveRunner(): (operation: () => Promise<void>) => Promise<void> {
  let tail: Promise<void> = Promise.resolve();
  return (operation) => {
    const turn = tail.then(operation);
    tail = turn.catch(() => undefined);
    return turn;
  };
}

function namesFromToolText(text: string): string[] {
  const body: unknown = JSON.parse(text);
  if (!isPlainRecord(body) || !Array.isArray(body.symbols))
    throw new Error(`Unexpected workspace_symbols reply: ${text}`);
  return body.symbols.map((symbol: unknown) => (isPlainRecord(symbol) ? String(symbol.name) : ""));
}

/** Makes the server's watch controller watch the root as Windows does, through `fake`. */
function serveWithFakeWatch(fake: FakeWatch): void {
  const create = projectWatcher.createWatchController;
  vi.spyOn(projectWatcher, "createWatchController").mockImplementation((session, options) =>
    create(session, { ...options, platform: "win32", watch: fake.watch, log: () => undefined }),
  );
}

/** Settles once the startup warmup of every server created since the call has ended. */
function captureServerBuilds(): () => Promise<void> {
  const created: handlersModule.CodegraphMcpResources[] = [];
  const create = handlersModule.createCodegraphMcpResources;
  vi.spyOn(handlersModule, "createCodegraphMcpResources").mockImplementation((options) => {
    const resources = create(options);
    created.push(resources);
    return resources;
  });
  return async () => {
    await Promise.all(created.map(async (resources) => await resources.buildsSettled()));
  };
}

const sessionSeam: Seam = {
  name: "the session",
  async open(root, options) {
    const fake = createFakeWatch();
    const session = createAgentSession({ root, freshness: { policy: "auto" } });
    const controller = projectWatcher.createWatchController(session, {
      root,
      platform: "win32",
      watch: fake.watch,
      log: () => undefined,
      runExclusive: createExclusiveRunner(),
      debounceMs: options.debounceMs,
      minRefreshIntervalMs: 0,
      ...(options.idleMs !== undefined ? { idleMs: options.idleMs } : {}),
    });
    // As the server's warmup does: a load is no idle time.
    await controller.deferIdleUntil(session.loadProject({ symbolGraph: "skip" }).then(() => undefined));
    return {
      fake,
      symbolNames: async (query) => {
        // What the MCP handlers do around every tool call.
        controller.noteActivity();
        const response = await runWithWatchedFreshness(
          session,
          async () => await workspaceSymbolsWithSession(session, { root, query }),
        );
        return response.symbols.map((symbol) => symbol.name);
      },
      close: async () => {
        await controller.close();
        session.invalidate();
      },
    };
  },
};

const httpSeam: Seam = {
  name: "HTTP",
  async open(root, options) {
    const fake = createFakeWatch();
    serveWithFakeWatch(fake);
    const buildsSettled = captureServerBuilds();
    const server = await startCodegraphMcpHttpServer({
      root,
      port: 0,
      watchDebounceMs: options.debounceMs,
      watchMinRefreshIntervalMs: 0,
      ...(options.idleMs !== undefined ? { watchIdleMs: options.idleMs } : {}),
    });
    await buildsSettled();
    const client = new Client({ name: "watched-freshness-http", version: "1.0.0" });
    await client.connect(new StreamableHTTPClientTransport(new URL(server.url)));
    return {
      fake,
      symbolNames: async (query) => {
        const result = await client.callTool({ name: "workspace_symbols", arguments: { query } });
        const [first] = result.content;
        if (first?.type !== "text") throw new Error("workspace_symbols returned no text.");
        return namesFromToolText(first.text);
      },
      close: async () => {
        await client.close();
        await server.close();
      },
    };
  },
};

const stdioSeam: Seam = {
  name: "stdio",
  async open(root, options) {
    const fake = createFakeWatch();
    serveWithFakeWatch(fake);
    const buildsSettled = captureServerBuilds();
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const originalStdin = Object.getOwnPropertyDescriptor(process, "stdin");
    const originalStdout = Object.getOwnPropertyDescriptor(process, "stdout");
    Object.defineProperty(process, "stdin", { value: stdin, configurable: true });
    Object.defineProperty(process, "stdout", { value: stdout, configurable: true });
    const replies = new Map<number, (message: Record<string, unknown>) => void>();
    const lines = createInterface({ input: stdout });
    lines.on("line", (line) => {
      if (!line.startsWith("{")) return;
      const message: unknown = JSON.parse(line);
      if (!isPlainRecord(message) || typeof message.id !== "number") return;
      replies.get(message.id)?.(message);
    });
    const serving = serveCodegraphMcp({
      root,
      watchDebounceMs: options.debounceMs,
      watchMinRefreshIntervalMs: 0,
      ...(options.idleMs !== undefined ? { watchIdleMs: options.idleMs } : {}),
    });
    let nextId = 1;
    const request = async (method: string, params: Record<string, unknown>): Promise<Record<string, unknown>> => {
      const id = nextId;
      nextId += 1;
      const reply = Promise.withResolvers<Record<string, unknown>>();
      replies.set(id, reply.resolve);
      stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
      return await reply.promise;
    };
    await request("initialize", {
      protocolVersion: "2025-11-25",
      capabilities: {},
      clientInfo: { name: "watched-freshness-stdio", version: "1.0.0" },
    });
    stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);
    await buildsSettled();
    return {
      fake,
      symbolNames: async (query) => {
        const message = await request("tools/call", { name: "workspace_symbols", arguments: { query } });
        const result = message.result;
        if (!isPlainRecord(result) || !Array.isArray(result.content)) throw new Error(JSON.stringify(message));
        const [first]: unknown[] = result.content;
        if (!isPlainRecord(first) || typeof first.text !== "string") throw new Error(JSON.stringify(message));
        return namesFromToolText(first.text);
      },
      close: async () => {
        stdin.end();
        await serving;
        lines.close();
        if (originalStdin) Object.defineProperty(process, "stdin", originalStdin);
        if (originalStdout) Object.defineProperty(process, "stdout", originalStdout);
      },
    };
  },
};

/**
 * Before each case: the project is indexed, the watch is quiet, and a call answers without a scan. A version that never
 * skips the scan would pass the cases below without testing anything.
 */
async function expectAnsweredWithoutScan(seam: SeamSession, name: string): Promise<void> {
  const plans = countFilePlans();
  expect(await seam.symbolNames(name)).toContain(name);
  expect(plans()).toBe(0);
}

type CaseContext = { seam: SeamSession; root: string; clock: { advance: (ms: number) => void } };

type FreshnessCase = {
  name: string;
  options: SeamOptions;
  setup?: (root: string) => Promise<string[]>;
  run: (context: CaseContext, setupResult: string[]) => Promise<void>;
};

// A debounce that outlasts each case keeps its burst open, so that the calls run their own checks and no background
// refresh answers for them.
const OPEN_BURST = { debounceMs: 60_000 };

const FRESHNESS_CASES: FreshnessCase[] = [
  {
    name: "an event that arrives while a tool call that skipped the scan is running",
    options: OPEN_BURST,
    run: async ({ seam, root }) => {
      await expectAnsweredWithoutScan(seam, "helper");
      // The edit lands before the call, but its event only after the call read the snapshot.
      await writeSource(root, "src/lib.ts", libSource("helperLate"));
      const held = holdNextSymbolQuery();
      const answer = seam.symbolNames("helperLate");
      await held.entered;
      seam.fake.report(EDIT("src/lib.ts"));
      held.release();
      expect(await answer).toContain("helperLate");
      expect(await seam.symbolNames("helper")).not.toContain("helper");
    },
  },
  {
    name: "an edit made while the debounce of an earlier edit is still open",
    options: OPEN_BURST,
    run: async ({ seam, root }) => {
      await expectAnsweredWithoutScan(seam, "helper");
      await writeSource(root, "src/lib.ts", libSource("helperFirst"));
      seam.fake.report(EDIT("src/lib.ts"));
      expect(await seam.symbolNames("helperFirst")).toContain("helperFirst");
      await writeSource(root, "src/lib.ts", libSource("helperSecondEdit"));
      seam.fake.report(EDIT("src/lib.ts"));
      expect(await seam.symbolNames("helperSecondEdit")).toContain("helperSecondEdit");
      expect(await seam.symbolNames("helperFirst")).not.toContain("helperFirst");
    },
  },
  {
    name: "an edit made while the watcher was paused for idleness",
    options: { ...OPEN_BURST, idleMs: 300 },
    run: async ({ seam, root }) => {
      await expectAnsweredWithoutScan(seam, "helper");
      await vi.waitFor(() => expect(seam.fake.handles.every((handle) => !handle.open)).toBe(true), {
        timeout: 10_000,
        interval: 25,
      });
      // No watch is open, so nothing reports this edit.
      await writeSource(root, "src/lib.ts", libSource("helperWhilePaused"));
      expect(await seam.symbolNames("helperWhilePaused")).toContain("helperWhilePaused");
      expect(await seam.symbolNames("helper")).not.toContain("helper");
    },
  },
  {
    name: "edits after the watch failed and could not open again",
    options: OPEN_BURST,
    run: async ({ seam, root, clock }) => {
      await expectAnsweredWithoutScan(seam, "helper");
      seam.fake.failOpens(root);
      seam.fake.root().fail(errnoError("EPERM"));
      // The lost handle reports neither edit.
      await writeSource(root, "src/lib.ts", libSource("helperAfterFailure"));
      expect(await seam.symbolNames("helperAfterFailure")).toContain("helperAfterFailure");
      await writeSource(root, "src/lib.ts", libSource("helperLaterStill"));
      clock.advance(AGENT_FRESHNESS_CHECK_INTERVAL_MS + 1);
      expect(await seam.symbolNames("helperLaterStill")).toContain("helperLaterStill");
    },
  },
  {
    name: "a branch switch",
    options: OPEN_BURST,
    setup: addOtherBranch,
    run: async ({ seam, root }, changed) => {
      await expectAnsweredWithoutScan(seam, "featureFn");
      runGit(root, ["checkout", "-q", "other"]);
      seam.fake.report(checkoutEvents(changed));
      expect(await seam.symbolNames("helperB")).toContain("helperB");
      expect(await seam.symbolNames("extraFn")).toContain("extraFn");
      expect(await seam.symbolNames("featureFn")).not.toContain("featureFn");
      expect(await seam.symbolNames("helper")).not.toContain("helper");
    },
  },
  {
    name: "an atomic save that writes a temporary file and renames it over the source",
    options: OPEN_BURST,
    run: async ({ seam, root }) => {
      await expectAnsweredWithoutScan(seam, "helper");
      await writeSource(root, "src/lib.ts.tmp", libSource("helperSaved"));
      await fs.rename(path.join(root, "src", "lib.ts.tmp"), path.join(root, "src", "lib.ts"));
      // What Windows reports for the save, observed on a real recursive watch.
      seam.fake.report([
        ["change", "src"],
        ["rename", "src/lib.ts.tmp"],
        ["change", "src/lib.ts.tmp"],
        ["rename", "src/lib.ts"],
        ["rename", "src/lib.ts.tmp"],
        ["rename", "src/lib.ts"],
        ["change", "src/lib.ts"],
      ]);
      expect(await seam.symbolNames("helperSaved")).toContain("helperSaved");
      expect(await seam.symbolNames("helper")).not.toContain("helper");
    },
  },
  {
    name: "the delete of a whole directory, reported as one event for the directory",
    options: OPEN_BURST,
    run: async ({ seam, root }) => {
      await expectAnsweredWithoutScan(seam, "featureFn");
      await fs.rm(path.join(root, "src", "feature"), { recursive: true });
      // A directory moved to the recycle bin is reported by its own name alone.
      seam.fake.report([["rename", "src/feature"]]);
      expect(await seam.symbolNames("featureFn")).not.toContain("featureFn");
      expect(await seam.symbolNames("helper")).toContain("helper");
    },
  },
];

// Change events for an indexed file that the freshness scan compares by size and mtime: the watched session stats the
// file and decides as the scan would.
const SIGNATURE_CASES: FreshnessCase[] = [
  {
    name: "a read that only updated a file's last-access time",
    options: OPEN_BURST,
    run: async ({ seam, clock }) => {
      await expectAnsweredWithoutScan(seam, "helper");
      // Windows reports such a read as a change of the file, which keeps its size and mtime.
      seam.fake.report(EDIT("src/lib.ts"));
      clock.advance(AGENT_FRESHNESS_CHECK_INTERVAL_MS + 1);
      await expectAnsweredWithoutScan(seam, "helper");
    },
  },
  {
    name: "an edit that keeps the file's size",
    options: OPEN_BURST,
    run: async ({ seam, root }) => {
      await expectAnsweredWithoutScan(seam, "helper");
      const file = path.join(root, "src", "lib.ts");
      const before = await fs.stat(file);
      await writeSource(root, "src/lib.ts", libSource("helpex"));
      // A write within the clock's resolution could keep the mtime as well; move it on as a later write would.
      await fs.utimes(file, before.atime, new Date(before.mtimeMs + 2_000));
      seam.fake.report(EDIT("src/lib.ts"));
      expect(await seam.symbolNames("helpex")).toContain("helpex");
    },
  },
  {
    name: "an edit that keeps the file's size and mtime, which the scan cannot tell from no edit",
    options: OPEN_BURST,
    setup: async (root) => {
      await fs.utimes(path.join(root, "src", "lib.ts"), FIXED_TIME, FIXED_TIME);
      return [];
    },
    run: async ({ seam, root, clock }) => {
      await expectAnsweredWithoutScan(seam, "helper");
      const file = path.join(root, "src", "lib.ts");
      await writeSource(root, "src/lib.ts", libSource("helpex"));
      await fs.utimes(file, FIXED_TIME, FIXED_TIME);
      seam.fake.report(EDIT("src/lib.ts"));
      // The stat finds the signature that the snapshot recorded, so the old answer stands, without a scan.
      await expectAnsweredWithoutScan(seam, "helper");
      // The scan that the minute brings finds the same signature and keeps the same answer.
      clock.advance(WATCHED_FRESHNESS_MAX_AGE_MS);
      const plans = countFilePlans();
      expect(await seam.symbolNames("helpex")).not.toContain("helpex");
      expect(plans()).toBeGreaterThan(0);
    },
  },
];

async function runFreshnessCase(seam: Seam, freshnessCase: FreshnessCase): Promise<void> {
  const root = await createProject("cg-watched-freshness-");
  const setupResult = (await freshnessCase.setup?.(root)) ?? [];
  const clock = adjustableClock();
  const opened = await seam.open(root, freshnessCase.options);
  try {
    await freshnessCase.run({ seam: opened, root, clock }, setupResult);
  } finally {
    await opened.close();
  }
}

describe.each([sessionSeam, httpSeam, stdioSeam])("watched freshness through $name", (seam) => {
  it.each(FRESHNESS_CASES)("answers from the disk after $name", async (freshnessCase) => {
    await runFreshnessCase(seam, freshnessCase);
  });

  it.each(SIGNATURE_CASES)("decides as the scan does after $name", async (freshnessCase) => {
    await runFreshnessCase(seam, freshnessCase);
  });
});

describe("watched freshness at the session", () => {
  async function openSession(root: string, options: SeamOptions = OPEN_BURST) {
    const opened = await sessionSeam.open(root, options);
    return opened;
  }

  it("skips the scan while the watch is quiet, and scans again once it reports a change", async () => {
    const root = await createProject("cg-watched-freshness-quiet-");
    const clock = adjustableClock();
    const seam = await openSession(root);
    try {
      const plans = countFilePlans();
      for (let call = 0; call < 3; call += 1) {
        clock.advance(AGENT_FRESHNESS_CHECK_INTERVAL_MS + 1);
        expect(await seam.symbolNames("helper")).toContain("helper");
      }
      expect(plans()).toBe(0);

      await writeSource(root, "src/lib.ts", libSource("helperChanged"));
      seam.fake.report(EDIT("src/lib.ts"));
      expect(await seam.symbolNames("helperChanged")).toContain("helperChanged");
      expect(plans()).toBeGreaterThan(0);
    } finally {
      await seam.close();
    }
  });

  it("scans once a minute while quiet, for a change that the watcher cannot see", async () => {
    const root = await createProject("cg-watched-freshness-periodic-");
    const clock = adjustableClock();
    const seam = await openSession(root);
    try {
      expect(await seam.symbolNames("helper")).toContain("helper");
      // An edit that raises no event, as one through a hard link from outside the project would.
      await writeSource(root, "src/lib.ts", libSource("helperUnreported"));
      clock.advance(AGENT_FRESHNESS_CHECK_INTERVAL_MS + 1);
      // Inside the minute the watcher still answers. This is the bound on what it cannot see.
      expect(await seam.symbolNames("helperUnreported")).not.toContain("helperUnreported");

      clock.advance(WATCHED_FRESHNESS_MAX_AGE_MS);
      expect(await seam.symbolNames("helperUnreported")).toContain("helperUnreported");
    } finally {
      await seam.close();
    }
  });

  it("keeps scanning when include globs can reopen the trees that the watcher ignores", async () => {
    const root = await createProject("cg-watched-freshness-include-");
    const clock = adjustableClock();
    const session = createAgentSession({
      root,
      discovery: { includeGlobs: ["src/**"] },
      freshness: { policy: "auto" },
    });
    const controller = projectWatcher.createWatchController(session, {
      root,
      platform: "win32",
      watch: createFakeWatch().watch,
      log: () => undefined,
      runExclusive: createExclusiveRunner(),
    });
    try {
      await session.loadProject({ symbolGraph: "skip" });
      // `dist` is ignored by default discovery and by the watcher, but this include reopens it.
      await writeSource(root, "src/dist/generated.ts", "export function generatedFn(): number {\n  return 4;\n}\n");
      clock.advance(AGENT_FRESHNESS_CHECK_INTERVAL_MS + 1);
      const response = await workspaceSymbolsWithSession(session, { root, query: "generatedFn" });
      expect(response.symbols.map((symbol) => symbol.name)).toContain("generatedFn");
    } finally {
      await controller.close();
      session.invalidate();
    }
  });

  // `src/linked` becomes a junction to `dist/real`, a directory that discovery and the watcher ignore. False where no
  // link can be made.
  async function linkIgnoredDirectory(root: string): Promise<boolean> {
    await writeSource(root, "dist/real/real.ts", libSource("realFn"));
    return await tryCreateDirectorySymlink(path.join(root, "dist", "real"), path.join(root, "src", "linked"));
  }

  // An edit at the junction's target. Windows reports it there, in `dist`, which the watcher ignores.
  async function editThroughLink(seam: SeamSession, root: string): Promise<void> {
    await writeSource(root, "dist/real/real.ts", libSource("realFnEdited"));
    seam.fake.report(EDIT("dist/real/real.ts"));
  }

  it("keeps scanning when Git lists files below a junction into a directory that the watcher ignores", async () => {
    const root = await createProject("cg-watched-freshness-junction-");
    if (!(await linkIgnoredDirectory(root))) return;
    const clock = adjustableClock();
    const seam = await openSession(root);
    try {
      expect(await seam.symbolNames("realFn")).toContain("realFn");
      await editThroughLink(seam, root);
      clock.advance(AGENT_FRESHNESS_CHECK_INTERVAL_MS + 1);
      expect(await seam.symbolNames("realFnEdited")).toContain("realFnEdited");
    } finally {
      await seam.close();
    }
  });

  it("keeps scanning when a later session plans from the manifest and the junction's files are committed", async () => {
    const root = await createProject("cg-watched-freshness-junction-manifest-");
    if (!(await linkIgnoredDirectory(root))) return;
    runGit(root, ["add", "-A"]);
    runGit(root, ["commit", "-q", "-m", "linked"]);
    // The first session writes the manifest that the second one plans from.
    await (await openSession(root)).close();
    const plans = vi.spyOn(incrementalPlan, "resolveIncrementalFilePlan");
    const clock = adjustableClock();
    const seam = await openSession(root);
    try {
      const planned = await Promise.all(
        plans.mock.results.map(async (result) => (result.type === "return" ? await result.value : null)),
      );
      expect(planned.some((plan) => plan !== null)).toBe(true);
      expect(await seam.symbolNames("realFn")).toContain("realFn");
      await editThroughLink(seam, root);
      clock.advance(AGENT_FRESHNESS_CHECK_INTERVAL_MS + 1);
      expect(await seam.symbolNames("realFnEdited")).toContain("realFnEdited");
    } finally {
      await seam.close();
    }
  });

  it("keeps scanning once a junction into an ignored directory appears while the watch is quiet", async () => {
    const root = await createProject("cg-watched-freshness-junction-later-");
    const clock = adjustableClock();
    const seam = await openSession(root);
    try {
      await expectAnsweredWithoutScan(seam, "helper");
      if (!(await linkIgnoredDirectory(root))) return;
      seam.fake.report([["rename", "src/linked"]]);
      expect(await seam.symbolNames("realFn")).toContain("realFn");
      await editThroughLink(seam, root);
      clock.advance(AGENT_FRESHNESS_CHECK_INTERVAL_MS + 1);
      expect(await seam.symbolNames("realFnEdited")).toContain("realFnEdited");
    } finally {
      await seam.close();
    }
  });

  it("keeps a watch that reopened after an idle pause quiet when an event's stat ended during the pause", async () => {
    const root = await createProject("cg-watched-freshness-stat-after-pause-");
    const clock = adjustableClock();
    // Long enough that the watch pauses only while the test waits for it, not during the calls after it reopens.
    const seam = await openSession(root, { debounceMs: 60_000, idleMs: 2_000 });
    try {
      await expectAnsweredWithoutScan(seam, "helper");
      const held = holdNextStat(path.join(root, "src", "lib.ts"));
      await writeSource(root, "src/lib.ts", libSource("helperChanged"));
      seam.fake.report(EDIT("src/lib.ts"));
      await held.entered;
      // The watch pauses for idleness while the stat runs; the stat finds the edit only after that.
      await vi.waitFor(() => expect(seam.fake.handles.every((handle) => !handle.open)).toBe(true), {
        timeout: 10_000,
        interval: 25,
      });
      held.release();
      expect(await seam.symbolNames("helperChanged")).toContain("helperChanged");
      // Nothing from the closed watch may hold a burst open in the reopened one.
      clock.advance(AGENT_FRESHNESS_CHECK_INTERVAL_MS + 1);
      await expectAnsweredWithoutScan(seam, "helperChanged");
    } finally {
      await seam.close();
    }
  });

  it("ends the watcher's answers at a change event for a configuration file, which the scan reads whole", async () => {
    const root = await createProject("cg-watched-freshness-config-");
    const manifest = path.join(root, "package.json");
    await fs.writeFile(manifest, '{"name":"one"}\n', "utf8");
    await fs.utimes(manifest, FIXED_TIME, FIXED_TIME);
    const seam = await openSession(root);
    try {
      await expectAnsweredWithoutScan(seam, "helper");
      // Same size and mtime: the signature cannot tell, but the configuration hash reads the content.
      await fs.writeFile(manifest, '{"name":"two"}\n', "utf8");
      await fs.utimes(manifest, FIXED_TIME, FIXED_TIME);
      seam.fake.report(EDIT("package.json"));
      const plans = countFilePlans();
      expect(await seam.symbolNames("helper")).toContain("helper");
      expect(plans()).toBeGreaterThan(0);
    } finally {
      await seam.close();
    }
  });

  it.each([
    { when: "before it", eventBeforeCheck: true },
    { when: "while it runs", eventBeforeCheck: false },
  ])(
    "never answers a freshness check without a scan while the stat of an event that came $when is pending",
    async ({ eventBeforeCheck }) => {
      const root = await createProject("cg-watched-freshness-stat-pending-");
      const fake = createFakeWatch();
      const session = createAgentSession({ root, freshness: { policy: "check" } });
      const controller = projectWatcher.createWatchController(session, {
        root,
        platform: "win32",
        watch: fake.watch,
        log: () => undefined,
        runExclusive: createExclusiveRunner(),
        debounceMs: 60_000,
        minRefreshIntervalMs: 0,
      });
      try {
        await session.loadProject({ symbolGraph: "skip" });
        expect(await session.checkFreshness?.()).toEqual({ state: "fresh" });
        const held = holdNextStat(path.join(root, "src", "lib.ts"));
        await writeSource(root, "src/lib.ts", libSource("helperChanged"));
        const report = (): void => fake.report(EDIT("src/lib.ts"));
        if (eventBeforeCheck) report();
        const checking = session.checkFreshness?.();
        // The check is waiting for the snapshot now, before it decides.
        if (!eventBeforeCheck) report();
        await held.entered;
        // A check that did not wait would answer from the quiet watch within these turns, before the stat ends.
        await eventLoopTurns(10);
        held.release();
        expect(await checking).toMatchObject({ state: "stale", changedFiles: ["src/lib.ts"] });
      } finally {
        await controller.close();
        session.invalidate();
      }
    },
  );

  it("runs a call again when the stat of a change event that arrived during it finds an edit", async () => {
    const root = await createProject("cg-watched-freshness-stat-during-call-");
    const seam = await openSession(root);
    try {
      await expectAnsweredWithoutScan(seam, "helper");
      const query = holdNextSymbolQuery();
      const answering = seam.symbolNames("helperChanged");
      await query.entered;
      const held = holdNextStat(path.join(root, "src", "lib.ts"));
      await writeSource(root, "src/lib.ts", libSource("helperChanged"));
      seam.fake.report(EDIT("src/lib.ts"));
      await held.entered;
      query.release();
      let answered = false;
      const noteAnswered = (): void => {
        answered = true;
      };
      answering.then(noteAnswered, noteAnswered);
      // The call has ended, but the stat that tells an edit from a read has not: the answer waits for it.
      await eventLoopTurns(20);
      expect(answered).toBe(false);
      held.release();
      expect(await answering).toContain("helperChanged");
    } finally {
      await seam.close();
    }
  });

  describe("with a stand-in watch", () => {
    // The decision itself, with the watch's two answers under the test's control.
    async function attachedSession(prefix: string, policy: "auto" | "check" = "auto") {
      const root = await createProject(prefix);
      const session = createAgentSession({ root, freshness: { policy } });
      const watch = { coverage: 1 as number | undefined, settled: true };
      const changeWatch: AgentChangeWatch = {
        coverage: () => watch.coverage,
        reportsChangesTo: () => true,
        settled: () => watch.settled,
      };
      attachSessionChangeWatch(session, changeWatch);
      await session.loadProject({ symbolGraph: "skip" });
      const plans = countFilePlans();
      // Each check comes after the interval in which a scanned result is reused.
      const clock = adjustableClock();
      const scansOnCheck = async (): Promise<boolean> => {
        clock.advance(AGENT_FRESHNESS_CHECK_INTERVAL_MS + 1);
        const before = plans();
        await session.checkFreshness?.();
        return plans() > before;
      };
      return { root, session, watch, clock, scansOnCheck };
    }

    it("scans while the watcher still handles what it reported", async () => {
      const { session, watch, scansOnCheck } = await attachedSession("cg-watched-freshness-settled-");
      try {
        expect(await scansOnCheck()).toBe(false);
        watch.settled = false;
        expect(await scansOnCheck()).toBe(true);
        // That scan found nothing and began in the same stretch, so the watcher vouches again once it settles.
        watch.settled = true;
        expect(await scansOnCheck()).toBe(false);
      } finally {
        session.invalidate();
      }
    });

    it("scans after the watch stopped or opened again, and vouches only for a scan that began in the new stretch", async () => {
      const { session, watch, scansOnCheck } = await attachedSession("cg-watched-freshness-stretch-");
      try {
        expect(await scansOnCheck()).toBe(false);
        watch.coverage = undefined;
        expect(await scansOnCheck()).toBe(true);
        // A scan that began while nothing watched vouches for nothing after it.
        watch.coverage = 2;
        expect(await scansOnCheck()).toBe(true);
        expect(await scansOnCheck()).toBe(false);
      } finally {
        session.invalidate();
      }
    });

    it("never vouches for a snapshot that a scan found stale", async () => {
      const { root, session, clock } = await attachedSession("cg-watched-freshness-stale-", "check");
      try {
        await writeSource(root, "src/lib.ts", libSource("helperStale"));
        session.markChanged?.();
        const stale = { state: "stale", changedFiles: ["src/lib.ts"] };
        expect(await session.checkFreshness?.()).toMatchObject(stale);
        // Nothing was reported since that scan began, and the watch is quiet: the snapshot is still stale.
        clock.advance(AGENT_FRESHNESS_CHECK_INTERVAL_MS + 1);
        expect(await session.checkFreshness?.()).toMatchObject(stale);
      } finally {
        session.invalidate();
      }
    });
  });

  describe("runWithWatchedFreshness", () => {
    async function quietSession(prefix: string) {
      const root = await createProject(prefix);
      const session = createAgentSession({ root, freshness: { policy: "auto" } });
      attachSessionChangeWatch(session, { coverage: () => 1, reportsChangesTo: () => true, settled: () => true });
      await session.loadProject({ symbolGraph: "skip" });
      return { root, session };
    }

    it("runs a call once more, with every check scanning, when a change arrives after it skipped the scan", async () => {
      const { root, session } = await quietSession("cg-watched-freshness-lease-");
      const answers: string[] = [];
      try {
        const result = await runWithWatchedFreshness(session, async () => {
          const freshness = await session.checkFreshness?.();
          answers.push(freshness?.state ?? "none");
          if (answers.length === 1) {
            await writeSource(root, "src/lib.ts", libSource("helperDuringCall"));
            session.markChanged?.();
          }
          return answers.length;
        });
        expect(result).toBe(2);
        expect(answers).toEqual(["fresh", "refreshed"]);
      } finally {
        session.invalidate();
      }
    });

    it("runs the call again with every check scanning, even where the watcher could vouch again by then", async () => {
      const { session } = await quietSession("cg-watched-freshness-lease-suspend-");
      const clock = adjustableClock();
      const plans = countFilePlans();
      let calls = 0;
      let rerunScanned = false;
      try {
        await runWithWatchedFreshness(session, async () => {
          calls += 1;
          const before = plans();
          await session.checkFreshness?.();
          if (calls > 1) {
            rerunScanned = plans() > before;
            return;
          }
          session.markChanged?.();
          // This scan finds nothing changed, so the watcher could vouch again once its result is past the reuse interval.
          await session.checkFreshness?.();
          clock.advance(AGENT_FRESHNESS_CHECK_INTERVAL_MS + 1);
        });
        expect(calls).toBe(2);
        expect(rerunScanned).toBe(true);
      } finally {
        session.invalidate();
      }
    });

    it("runs a call that threw once more when a change arrives after it skipped the scan", async () => {
      const { session } = await quietSession("cg-watched-freshness-lease-throw-");
      let calls = 0;
      try {
        const result = await runWithWatchedFreshness(session, async () => {
          calls += 1;
          await session.checkFreshness?.();
          if (calls === 1) {
            session.markChanged?.();
            throw new Error("symbol not found in the old snapshot");
          }
          return "answered";
        });
        expect(result).toBe("answered");
        expect(calls).toBe(2);
      } finally {
        session.invalidate();
      }
    });

    it("keeps the answer of a call that scanned, and of one that was aborted, whatever arrives during it", async () => {
      const { session } = await quietSession("cg-watched-freshness-lease-keep-");
      const clock = adjustableClock();
      try {
        let scanned = 0;
        session.markChanged?.();
        await runWithWatchedFreshness(session, async () => {
          scanned += 1;
          // The change above ends the vouching, so this check scans.
          await session.checkFreshness?.();
          session.markChanged?.();
        });
        expect(scanned).toBe(1);

        // A scan that found nothing lets the watcher vouch again once its result is past the reuse interval.
        expect(await session.checkFreshness?.()).toEqual({ state: "fresh" });
        clock.advance(AGENT_FRESHNESS_CHECK_INTERVAL_MS + 1);
        let aborted = 0;
        const controller = new AbortController();
        await runWithWatchedFreshness(
          session,
          async () => {
            aborted += 1;
            await session.checkFreshness?.();
            controller.abort();
            session.markChanged?.();
          },
          { signal: controller.signal },
        );
        expect(aborted).toBe(1);
      } finally {
        session.invalidate();
      }
    });
  });

  // The real watch of this system, so that what it reports and when it reports it are its own. On Windows the session
  // skips its scans, so the first call after each change must already see it.
  it("answers from the disk at the first call after edits, saves, deletes, and a branch switch reported by the real watch", async () => {
    const root = await createProject("cg-watched-freshness-real-");
    await addOtherBranch(root);
    const clock = adjustableClock();
    const session = createAgentSession({ root, freshness: { policy: "auto" } });
    const controller = projectWatcher.createWatchController(session, {
      root,
      watch: (directory, watchOptions, listener) => fsWatch(directory, watchOptions, listener),
      log: () => undefined,
      runExclusive: createExclusiveRunner(),
      debounceMs: 50,
      minRefreshIntervalMs: 0,
    });
    const plans = countFilePlans();
    const names = async (query: string): Promise<string[]> => {
      controller.noteActivity();
      clock.advance(AGENT_FRESHNESS_CHECK_INTERVAL_MS + 1);
      const response = await runWithWatchedFreshness(
        session,
        async () => await workspaceSymbolsWithSession(session, { root, query }),
      );
      return response.symbols.map((symbol) => symbol.name);
    };
    // Where the watcher can vouch, waits until it does again: the last change was handled and nothing else arrived.
    const untilAnsweredWithoutScan = async (query: string): Promise<void> => {
      if (process.platform !== "win32") return;
      await vi.waitFor(
        async () => {
          const before = plans();
          await names(query);
          expect(plans()).toBe(before);
        },
        { timeout: 20_000, interval: 50 },
      );
    };
    try {
      await controller.deferIdleUntil(session.loadProject({ symbolGraph: "skip" }).then(() => undefined));
      await untilAnsweredWithoutScan("helper");

      await writeSource(root, "src/lib.ts", libSource("helperEdited"));
      expect(await names("helperEdited")).toContain("helperEdited");
      await untilAnsweredWithoutScan("helperEdited");

      await writeSource(root, "src/lib.ts.tmp", libSource("helperSaved"));
      await fs.rename(path.join(root, "src", "lib.ts.tmp"), path.join(root, "src", "lib.ts"));
      expect(await names("helperSaved")).toContain("helperSaved");
      expect(await names("helperEdited")).not.toContain("helperEdited");
      await untilAnsweredWithoutScan("helperSaved");

      await fs.rm(path.join(root, "src", "feature"), { recursive: true });
      expect(await names("featureFn")).not.toContain("featureFn");
      await untilAnsweredWithoutScan("helperSaved");

      runGit(root, ["checkout", "-q", "--", "."]);
      runGit(root, ["checkout", "-q", "other"]);
      expect(await names("extraFn")).toContain("extraFn");
      expect(await names("helperB")).toContain("helperB");
      expect(await names("helperSaved")).not.toContain("helperSaved");
    } finally {
      await controller.close();
      session.invalidate();
    }
  });
});

describe("watched freshness of the config files that resolution read", () => {
  const PACKAGE_BASE = "node_modules/@cfg/aliases/base.json";
  const LOCAL_BASE = "configs/base.json";

  // `tsconfig.json` extends `request`, whose target is `base`, a file that discovery does not list. With `withBase` false
  // the target is not there yet.
  async function createAliasProject(request: string, base: string, baseUrl: string, withBase = true): Promise<string> {
    const root = await tempRoots.create("cg-watched-config-");
    const files: Record<string, string> = {
      ...ALIAS_SOURCES,
      "src/client.ts": ALIAS_CLIENT,
      "tsconfig.json": json({ extends: request }),
      "node_modules/@cfg/aliases/package.json": json({ name: "@cfg/aliases", version: "1.0.0" }),
    };
    if (withBase) files[base] = aliasConfig(baseUrl, "one");
    for (const [name, text] of Object.entries(files)) await writeSource(root, name, text);
    runGit(root, ["init", "-q"]);
    runGit(root, ["add", "-A"]);
    runGit(root, ["commit", "-q", "-m", "base"]);
    return root;
  }

  async function openWatched(root: string) {
    const fake = createFakeWatch();
    const session = createAgentSession({ root, freshness: { policy: "auto" } });
    const controller = projectWatcher.createWatchController(session, {
      root,
      platform: "win32",
      watch: fake.watch,
      log: () => undefined,
      runExclusive: createExclusiveRunner(),
      debounceMs: OPEN_BURST.debounceMs,
      minRefreshIntervalMs: 0,
    });
    await controller.deferIdleUntil(session.loadProject({ symbolGraph: "skip" }).then(() => undefined));
    return {
      fake,
      session,
      // What a tool call's freshness check answers, from the watcher where it can.
      check: async () => await runWithWatchedFreshness(session, async () => await checkSessionFreshness(session)),
      close: async () => {
        await controller.close();
        session.invalidate();
      },
    };
  }

  /** The last two segments of each file that a refresh names, so that a root spelled another way does not matter. */
  function refreshedNames(result: AgentFreshnessResult): string[] | undefined {
    if (result.state !== "refreshed") return undefined;
    return result.changedFiles.map((file) => file.replaceAll("\\", "/").split("/").slice(-2).join("/"));
  }

  it("scans for an edit to a config in node_modules, which the watch ignores", async () => {
    const root = await createAliasProject("@cfg/aliases/base.json", PACKAGE_BASE, "../../..");
    const clock = adjustableClock();
    const opened = await openWatched(root);
    try {
      await expectAliasAnswers(root, await opened.session.loadProject(), "one");
      const plans = countFilePlans();
      clock.advance(AGENT_FRESHNESS_CHECK_INTERVAL_MS + 1);
      expect(await opened.check()).toEqual({ state: "fresh" });
      expect(plans()).toBe(0);

      await writeSource(root, PACKAGE_BASE, aliasConfig("../../..", "two"));
      // Windows reports the write, and the watcher drops the event, as it does for every file in an ignored directory.
      opened.fake.report(EDIT(PACKAGE_BASE));
      clock.advance(AGENT_FRESHNESS_CHECK_INTERVAL_MS + 1);
      expect(refreshedNames(await opened.check())).toEqual(["aliases/base.json"]);
      expect(plans()).toBeGreaterThan(0);
      await expectAliasAnswers(root, await opened.session.loadProject(), "two");
    } finally {
      await opened.close();
    }
  });

  it("scans for a config in node_modules that appears while the watch is quiet", async () => {
    const root = await createAliasProject("@cfg/aliases/base.json", PACKAGE_BASE, "../../..", false);
    const clock = adjustableClock();
    const opened = await openWatched(root);
    try {
      await expectAliasAnswers(root, await opened.session.loadProject(), "none");
      clock.advance(AGENT_FRESHNESS_CHECK_INTERVAL_MS + 1);
      expect(await opened.check()).toEqual({ state: "fresh" });

      await writeSource(root, PACKAGE_BASE, aliasConfig("../../..", "two"));
      opened.fake.report([["rename", PACKAGE_BASE]]);
      clock.advance(AGENT_FRESHNESS_CHECK_INTERVAL_MS + 1);
      expect(refreshedNames(await opened.check())).toEqual(["aliases/base.json"]);
      await expectAliasAnswers(root, await opened.session.loadProject(), "two");
    } finally {
      await opened.close();
    }
  });

  it("scans for an edit to a config that the watch reports", async () => {
    const root = await createAliasProject("./configs/base.json", LOCAL_BASE, "..");
    const clock = adjustableClock();
    const opened = await openWatched(root);
    try {
      await expectAliasAnswers(root, await opened.session.loadProject(), "one");
      await writeSource(root, LOCAL_BASE, aliasConfig("..", "two"));
      opened.fake.report(EDIT(LOCAL_BASE));
      clock.advance(AGENT_FRESHNESS_CHECK_INTERVAL_MS + 1);
      expect(refreshedNames(await opened.check())).toEqual(["configs/base.json"]);
      await expectAliasAnswers(root, await opened.session.loadProject(), "two");
    } finally {
      await opened.close();
    }
  });

  it("answers a quiet check with no stat when the watch reports every config that resolution read", async () => {
    const root = await createAliasProject("./configs/base.json", LOCAL_BASE, "..");
    const clock = adjustableClock();
    const opened = await openWatched(root);
    try {
      const plans = countFilePlans();
      const stat = vi.spyOn(fs, "stat");
      const before = stat.mock.calls.length;
      for (let call = 0; call < 3; call += 1) {
        clock.advance(AGENT_FRESHNESS_CHECK_INTERVAL_MS + 1);
        expect(await opened.check()).toEqual({ state: "fresh" });
      }
      expect(plans()).toBe(0);
      expect(stat.mock.calls.length - before).toBe(0);
    } finally {
      await opened.close();
    }
  });

  it("stats only the configs that the watch ignores while it is quiet, one stat each per check", async () => {
    const root = await createAliasProject("@cfg/aliases/base.json", PACKAGE_BASE, "../../..");
    const clock = adjustableClock();
    const opened = await openWatched(root);
    try {
      const plans = countFilePlans();
      const stat = vi.spyOn(fs, "stat");
      const before = stat.mock.calls.length;
      for (let call = 0; call < 3; call += 1) {
        clock.advance(AGENT_FRESHNESS_CHECK_INTERVAL_MS + 1);
        expect(await opened.check()).toEqual({ state: "fresh" });
      }
      expect(plans()).toBe(0);
      const statted = stat.mock.calls
        .slice(before)
        .map(([file]) => path.relative(root, String(file)).replaceAll("\\", "/"));
      expect(statted).toEqual([PACKAGE_BASE, PACKAGE_BASE, PACKAGE_BASE]);
    } finally {
      await opened.close();
    }
  });
});

describe("watched freshness in the MCP handlers", () => {
  async function openResources(prefix: string, options: Partial<handlersModule.CodegraphMcpServerOptions> = {}) {
    const root = await createProject(prefix);
    const fake = createFakeWatch();
    serveWithFakeWatch(fake);
    const resources = handlersModule.createCodegraphMcpResources({
      root,
      warmup: "off",
      watchDebounceMs: 60_000,
      ...options,
    });
    const close = async (): Promise<void> => {
      await resources.closeWatcher();
      await resources.buildsSettled();
      resources.session.invalidate();
    };
    return { root, fake, resources, close };
  }

  // The budget of the call that waits for the held build. A call's budget is a timer, which the case below fakes so that
  // only the test ends it: on a slow machine a real one also ran out during the cold build of the first call.
  const INDEX_WAIT_MS = 300;

  it("answers index_building once, without running the call again, when a change arrives while it waits for a build", async () => {
    const entered = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();
    const ensure = queryIndexStore.ensureSessionQueryIndex;
    vi.spyOn(queryIndexStore, "ensureSessionQueryIndex").mockImplementation(async (...args) => {
      entered.resolve();
      await gate.promise;
      return await ensure(...args);
    });
    const { root, fake, resources, close } = await openResources("cg-watched-freshness-building-", {
      mcpIndexWaitMs: INDEX_WAIT_MS,
    });
    try {
      // No budget runs out by itself now: the first call builds the index for as long as the machine takes, and the
      // second call keeps waiting for the held build until the test ends its budget, after the change reached the session.
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const indexed = await resources.handlers.workspace_symbols({ query: "helper" });
      expect(indexed.symbols.map((symbol) => symbol.name)).toContain("helper");
      const checks = vi.spyOn(resources.session, "checkFreshness");
      // The text search waits for the search index, which is held, after a check that the quiet watch answers. Its answer
      // is taken when it comes, so that a rejection is never left unhandled while the test waits for something else.
      let answered = false;
      const answer = resources.handlers.search({ query: "helper", mode: "text" }).then(
        (result: unknown) => {
          answered = true;
          return result;
        },
        (error: unknown) => {
          answered = true;
          return error;
        },
      );
      await entered.promise;
      await writeSource(root, "src/lib.ts", libSource("helperEditedWithAnotherSize"));
      fake.report(EDIT("src/lib.ts"));
      // End the budget of the wait. A call that ran again would wait on a second budget that nothing else ends, so end
      // each in turn until the call answers: the count below then fails the test, not the clock.
      await vi.waitFor(
        async () => {
          await vi.advanceTimersByTimeAsync(INDEX_WAIT_MS);
          expect(answered).toBe(true);
        },
        { timeout: 10_000 },
      );
      expect(await answer).toBeInstanceOf(McpIndexBuildingError);
      // A second run would wait the whole budget again, and check again first.
      expect(checks).toHaveBeenCalledTimes(1);
    } finally {
      // First, so that a failing cleanup cannot leave the fake timers in place for the next case.
      vi.useRealTimers();
      gate.resolve();
      await close();
    }
  });

  it("scans for artifact_build, which writes once and never runs again, even while the watch is quiet", async () => {
    const { root, resources, close } = await openResources("cg-watched-freshness-artifact-", { readOnly: false });
    try {
      const indexed = await resources.handlers.workspace_symbols({ query: "helper" });
      expect(indexed.freshness.state).toBe("fresh");
      // An edit that raises no event, as one through a hard link from outside the project would.
      await writeSource(root, "src/lib.ts", libSource("helperUnreported"));
      const built = await resources.handlers.artifact_build({ outDir: path.join(root, "out"), graphJson: true });
      expect(built.freshness.state).toBe("refreshed");
    } finally {
      await close();
    }
  });
});

describe("startProjectWatcher coverage", () => {
  function start(root: string, platform: NodeJS.Platform, cacheDirectory?: string) {
    const fake = createFakeWatch();
    const watcher = projectWatcher.startProjectWatcher({
      root,
      onChange: () => undefined,
      onSettled: () => undefined,
      listFiles: async () => [],
      platform,
      watch: fake.watch,
      log: () => undefined,
      ...(cacheDirectory !== undefined ? { cacheDirectory } : {}),
    });
    return { fake, watcher };
  }

  it("reports one stretch while the Windows root handle stays open, and a new one once it opens again", async () => {
    const root = await tempRoots.create("cg-watched-coverage-");
    const { fake, watcher } = start(root, "win32");
    try {
      const first = watcher.coverage();
      expect(first).toEqual(expect.any(Number));
      fake.report(EDIT("src/a.ts"));
      expect(watcher.coverage()).toBe(first);

      fake.root().fail(errnoError("EPERM"));
      expect(watcher.coverage()).toBeUndefined();
      await watcher.refreshDirectories();
      const second = watcher.coverage();
      expect(second).toEqual(expect.any(Number));
      expect(second).not.toBe(first);

      // A `rename` that names the root itself means the directory went away.
      fake.root().emit(`\\\\?\\${root}`, "rename");
      expect(watcher.coverage()).toBeUndefined();
    } finally {
      watcher.close();
    }
    expect(watcher.coverage()).toBeUndefined();
  });

  it("reports no stretch when watching runs out of handles", async () => {
    const root = await tempRoots.create("cg-watched-coverage-disabled-");
    const { fake, watcher } = start(root, "win32");
    try {
      fake.root().fail(errnoError("ENOSPC"));
      expect(watcher.coverage()).toBeUndefined();
    } finally {
      watcher.close();
    }
  });

  it.each(["linux", "darwin", "freebsd"] as const)("reports no stretch on %s", async (platform) => {
    const root = await tempRoots.create("cg-watched-coverage-platform-");
    const { watcher } = start(root, platform);
    try {
      await watcher.refreshDirectories();
      expect(watcher.coverage()).toBeUndefined();
    } finally {
      watcher.close();
    }
  });

  it("reports no stretch when a cache directory inside the project is ignored, and one when it lies outside", async () => {
    const root = await tempRoots.create("cg-watched-coverage-cache-");
    const outside = await tempRoots.create("cg-watched-coverage-cache-outside-");
    const inside = start(root, "win32", path.join(root, ".moved-cache"));
    const elsewhere = start(root, "win32", outside);
    try {
      expect(inside.watcher.coverage()).toBeUndefined();
      expect(elsewhere.watcher.coverage()).toEqual(expect.any(Number));
    } finally {
      inside.watcher.close();
      elsewhere.watcher.close();
    }
  });

  it("reports a change to a file in the project unless an ignore rule hides it", async () => {
    const root = await tempRoots.create("cg-watched-reports-");
    const { watcher } = start(root, "win32", path.join(root, ".moved-cache"));
    try {
      expect(watcher.reportsChangesTo(path.join(root, "src", "a.ts"))).toBe(true);
      expect(watcher.reportsChangesTo(path.join(root, "configs", "base.json"))).toBe(true);
      expect(watcher.reportsChangesTo(path.join(root, "node_modules", "@cfg", "aliases", "base.json"))).toBe(false);
      expect(watcher.reportsChangesTo(path.join(root, "packages", "app", "dist", "out.json"))).toBe(false);
      expect(watcher.reportsChangesTo(path.join(root, ".moved-cache", "manifest.json"))).toBe(false);
      expect(watcher.reportsChangesTo(path.join(path.dirname(root), "elsewhere", "a.ts"))).toBe(false);
    } finally {
      watcher.close();
    }
  });

  it.runIf(process.platform === "win32")("reports no stretch for a root on a network share", () => {
    const { watcher } = start("\\\\localhost\\cg-no-such-share\\project", "win32");
    try {
      expect(watcher.coverage()).toBeUndefined();
    } finally {
      watcher.close();
    }
  });
});
