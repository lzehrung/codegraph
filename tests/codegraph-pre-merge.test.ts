import { execFileSync } from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import path from "node:path";
import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";
import { compileFunction } from "node:vm";
import { afterEach, expect, it } from "vitest";
import { createTempRootRegistry } from "./helpers/filesystem.js";

const roots = createTempRootRegistry();
afterEach(() => roots.cleanup());
const workflowDirectory =
  process.env.CODEGRAPH_TEST_WORKFLOW_DIR ?? fileURLToPath(new URL("../.odw/workflows/", import.meta.url));
const baseCommit = "b".repeat(40);
const headCommit = "a".repeat(40);
const operations = ["cold-build", "no-change-update", "one-file-update", "graph-build"];

type Agent = (prompt: string, options: { label: string }) => unknown;
type Task = () => Promise<unknown>;
type NestedWorkflow = (ref: { scriptPath: string }, args: Record<string, unknown>) => Promise<unknown>;
type Workflow = (
  agent: Agent,
  parallel: (tasks: Task[]) => Promise<unknown[]>,
  pipeline: undefined,
  phase: () => void,
  log: () => void,
  args: object,
  budget: undefined,
  workflow: NestedWorkflow | undefined,
) => Promise<unknown>;

type WorkflowClock = { new (milliseconds: number): Date; now(): number };

function loadWorkflow(name: string, localProcess: object, clock: WorkflowClock = Date) {
  const filename = path.join(workflowDirectory, `${name}.js`);
  const text = fs.readFileSync(filename, "utf8");
  // ODW strips the meta export and wraps the whole body with its injected primitives. Only the OS boundaries
  // and clock are replaced here; the workflow's scheduler, cache, diffs, prompts, and report all execute.
  const factory = compileFunction(
    `return async function (agent, parallel, pipeline, phase, log, args, budget, workflow) {
${text.replace(/^export (?=const meta)/, "")}
};`,
    ["process", "Date"],
    { filename },
  ) as (runtime: object, clock: WorkflowClock) => Workflow;
  return factory(localProcess, clock);
}

function write(file: string, text: string) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}

function json<T>(text: string): T {
  return JSON.parse(text) as T;
}

function promptValue<T>(prompt: string, pattern: RegExp): T {
  const captured = pattern.exec(prompt)?.[1];
  if (!captured) throw new Error(`Prompt is missing ${pattern.source}`);
  return json<T>(captured);
}

type Changes = { added: number; removed: number };
type Comparison = Changes & { kind: string; records: string; diff: string };
type Goal = { id: string; probed: boolean; owner: string; evidence: string; artifacts: string[] };
type Finding = {
  lane: string;
  severity: string;
  title: string;
  location: string;
  evidence: string;
  suggestedFix: string;
};
type Review = {
  clean: boolean;
  report: string;
  answerChanges: Changes;
  timings: { operation: string }[];
  skippedLanes: { lane: string; reason: string }[];
  incompleteLanes: { lane: string; progress: { covered: string[]; skipped: string[] }; artifacts: string[] }[];
  blockers: Finding[];
  snapshots: { comparisons: Comparison[]; ledgers: { kind: string; ledger: string; status: string }[] };
};
type FakeChildResult = { stdout?: string; code?: number };
type ReviewOptions = {
  files?: string[];
  changedAnswers?: boolean;
  ledgerFailure?: "exit" | "missing-output";
  missingTool?: "ledger-command" | "ledger-script" | "graph-dist";
  snapshotFailure?: "exit" | "missing-files" | "empty-file";
  timeout?: "adapter" | "deadline" | "cooperative";
  checkpointSeverity?: "P1" | "P2";
  incomplete?: boolean;
};

async function reviewHarness(options: ReviewOptions = {}) {
  const root = await roots.create("codegraph-workflow-");
  const source = path.join(root, "head");
  const baseline = path.join(root, "base");
  const scratch = path.join(root, "scratch");
  const runDir = path.join(scratch, "run");
  const pinnedCorpusDir = path.join(root, "corpora");
  const extra = path.join(root, "extra");
  const cpython = path.join(pinnedCorpusDir, "cpython");
  const files = options.files ?? ["docs/guide.md"];
  const commands: { name: string; args: string[] }[] = [];
  const prompts = new Map<string, string>();
  let now = Date.parse("2026-01-01T12:00:00Z");
  class Clock extends Date {
    static override now() {
      return now;
    }
  }

  write(path.join(source, "dist", "index.js"), "// head\n");
  write(path.join(baseline, "dist", "index.js"), "// base\n");
  const scripts =
    options.missingTool === "ledger-command" ? {} : { "answers:ledger": "node ./scripts/answer-ledger.mjs" };
  write(path.join(source, "package.json"), JSON.stringify({ scripts }));
  if (options.missingTool !== "ledger-script")
    write(path.join(source, "scripts", "answer-ledger.mjs"), "// fake ledger\n");
  fs.mkdirSync(extra);
  const pinned = ["hono", "humanizer", "cpython"].map((name) => {
    const directory = path.join(pinnedCorpusDir, name);
    fs.mkdirSync(directory, { recursive: true });
    return { name, projects: [{ label: name, directory }] };
  });
  const fixture = path.join(source, "tests", "samples", "python");
  write(path.join(fixture, "main.py"), "x = 1\n");

  function commandResult(command: string, argv: string[]): FakeChildResult {
    if (command === "git") {
      const [, directory, verb, option, ref] = argv;
      if (verb === "--version") return { stdout: "git version 2.47.0" };
      if (verb === "config") return { code: 1 };
      if (verb === "status") return {};
      if (verb === "diff") return { stdout: `${files.join("\0")}\0` };
      if (option === "--path-format=absolute") return { stdout: path.join(directory, ".git") };
      if (verb === "rev-parse")
        return { stdout: directory === baseline || ref === "base^{commit}" ? baseCommit : headCommit };
    }
    if (argv[0] === "-p") return { stdout: JSON.stringify({ platform: process.platform, arch: process.arch }) };
    const name = path.basename(argv[0]);
    const value = (flag: string) => argv[argv.indexOf(flag) + 1];
    if (argv.includes("--help")) {
      if (name === "graph-edge-snapshot.mjs")
        return { stdout: options.missingTool === "graph-dist" ? "  --dir PATH" : "  --dir PATH\n  --dist PATH" };
      return { stdout: "--jobs N" };
    }
    if (name === "work-runner.mjs") {
      const { mode, out, corpus, scenarios } = json<{
        mode: string;
        out: string;
        corpus: { id: string };
        scenarios: { id: string }[];
      }>(argv[1]);
      commands.push({ name: mode, args: argv });
      if (mode === "persisted") write(path.join(out, "persisted.json"), '{"cases":[]}');
      else {
        const steps = scenarios.map(({ id }) => ({ id, runs: [{ totals: {}, build: {} }] }));
        write(path.join(out, `${corpus.id}.json`), JSON.stringify({ steps }));
      }
      return {};
    }
    if (name === "answer-ledger.mjs") {
      commands.push({ name, args: argv });
      if (options.ledgerFailure === "exit") return { code: 1, stdout: "ledger failed before replay" };
      if (options.ledgerFailure === "missing-output") return {};
      const filename = argv.includes("--corpus-dir") ? "cpython.txt" : "python.txt";
      const base = fs.readFileSync(path.join(value("--base-answers"), filename), "utf8");
      const head = fs.readFileSync(path.join(value("--head-answers"), filename), "utf8");
      if (base === head) throw new Error("A replay was started without changed records");
      const out = value("--out");
      write(
        path.join(out, "ledger.json"),
        '{"targets":[{"classification":{"class":"regression"},"oracle":{"status":"mapped"}}]}',
      );
      write(path.join(out, "summary.md"), "# Answer ledger\n1 regression\n");
      return {};
    }
    if (["answer-snapshot.mjs", "answer-snapshot-corpora.mjs", "graph-edge-snapshot.mjs"].includes(name)) {
      commands.push({ name, args: argv });
      const isHead = value("--dist") === path.join(source, "dist");
      if (options.snapshotFailure === "exit" && isHead && name === "answer-snapshot.mjs")
        return { code: 1, stdout: "fixture snapshot failed on head" };
      if (options.snapshotFailure === "missing-files" && name === "graph-edge-snapshot.mjs") {
        fs.mkdirSync(value("--dir"), { recursive: true });
        return {};
      }
      const state = isHead && options.changedAnswers ? "not_found" : "ok";
      const filename = name === "answer-snapshot-corpora.mjs" ? "cpython.txt" : "python.txt";
      const record =
        name === "graph-edge-snapshot.mjs" ? "# Graph snapshot with no edges" : `goto main.py:1:1 "x" -> ${state}`;
      const emptyFile = options.snapshotFailure === "empty-file" && name === "graph-edge-snapshot.mjs";
      write(path.join(value("--dir"), filename), emptyFile ? "" : `${record}\n`);
      return {};
    }
    throw new Error(`Unexpected child: ${command} ${argv.join(" ")}`);
  }

  function spawn(command: string, argv: string[], options: { stdio: (string | number)[] }) {
    const child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough() });
    queueMicrotask(() => {
      try {
        const { stdout = "", code = 0 } = commandResult(command, argv);
        const output = options.stdio[1];
        if (typeof output === "number") fs.writeSync(output, stdout);
        else child.stdout.end(stdout);
        child.stderr.end();
        child.emit("close", code, null);
      } catch (error) {
        child.emit("error", error);
      }
    });
    return child;
  }

  const localProcess = {
    ...process,
    cwd: () => source,
    argv: ["node"],
    env: { ...process.env, XDG_CONFIG_HOME: root },
    getBuiltinModule(name: string) {
      if (name === "node:child_process") return { spawn };
      if (name === "node:module") {
        return {
          createRequire: () =>
            Object.assign(() => ({ discoverPinnedAnswerRoots: () => pinned }), {
              resolve() {
                throw new Error("Fake builds have no installed native package");
              },
            }),
        };
      }
      return process.getBuiltinModule(name);
    },
  };

  function counts(records: string) {
    const manifest = fs.readFileSync(path.join(runDir, "deterministic", "summary.json"), "utf8");
    const { comparisons } = json<{ comparisons: Comparison[] }>(manifest);
    let added = 0;
    let removed = 0;
    for (const comparison of comparisons) {
      if (comparison.records !== records) continue;
      added += comparison.added;
      removed += comparison.removed;
    }
    return { added, removed, byClass: { fix: 0, regression: added + removed, "conservative-loss": 0, unclear: 0 } };
  }

  const agent: Agent = (prompt, { label }) => {
    prompts.set(label, prompt);
    if (label === "Prepare") {
      const timing = !prompt.includes("do not inventory projects for timing");
      return {
        source,
        baseline,
        scratch: runDir,
        corpora: [],
        baseCommit,
        headCommit,
        changedFiles: files,
        performanceCorpus: timing ? fixture : "",
        performanceCorpusFiles: timing ? 1 : 0,
        evidence: "prepared fake checkouts",
        blocker: "",
      };
    }
    if (label === "Verify") {
      const candidates = promptValue<{ id: string }[]>(prompt, /Candidates: (\[.*\])$/s);
      return {
        verdicts: candidates.map(({ id }) => ({ id, confirmed: true, preexisting: false, evidence: "Verified" })),
      };
    }
    const lane = label.replace(/ correction$/, "");
    const goals = promptValue<{ id: string }[]>(prompt, /Goal items: (\[.*?\])\. Report every item/).map(
      ({ id }): Goal => ({
        id,
        probed: lane === "regression",
        owner: "regression",
        evidence: lane === "regression" ? "Compared the fixture answer" : "",
        artifacts: lane === "regression" ? ["fixture.diff"] : [],
      }),
    );
    const result = { lane, status: "complete", reason: "", findings: [], evidence: "Checked", artifacts: [], goals };
    if (lane === "regression") {
      const changes = { edgeChanges: counts("edges"), answerChanges: counts("answers") };
      if (options.incomplete) return { ...result, ...changes, status: "incomplete", reason: "Required probe failed" };
      if (!options.timeout) return { ...result, ...changes };
      const checkpoint = promptValue<string>(prompt, /atomically replace ("[^\n]+?") \(write a temp file/);
      const finding = {
        lane,
        severity: options.checkpointSeverity ?? "P1",
        title: "Completed checkpoint finding",
        location: "src/probe.ts:3",
        evidence: "Observed wrong reference site",
        suggestedFix: "Keep the correct site",
      };
      const progress = { covered: ["fixture target main.py:1:1"], skipped: ["remaining pinned targets"] };
      const partial = {
        ...result,
        ...changes,
        status: "incomplete",
        budgetExhausted: true,
        progress,
        findings: [finding],
      };
      write(checkpoint, JSON.stringify({ ...partial, findings: [] }));
      write(`${checkpoint}.next`, JSON.stringify(partial));
      fs.renameSync(`${checkpoint}.next`, checkpoint);
      write(`${checkpoint}.next`, '{"unfinished":');
      if (options.timeout === "adapter") {
        const error = new Error("adapter 'fake' timed out");
        error.name = "AdapterExecutionError";
        throw error;
      }
      if (options.timeout === "cooperative") return partial;
      now += 8_000;
      return { ...result, ...changes };
    }
    if (lane === "performance") {
      const timings = operations.map((operation) => ({
        operation,
        corpus: fixture,
        corpusFiles: 1,
        baseMs: 1,
        headMs: 1,
        slowerPercent: 0,
        baseRoundsMs: [1, 1, 1, 1, 1],
        headRoundsMs: [1, 1, 1, 1, 1],
        evidence: "paired rounds",
      }));
      return { ...result, timings };
    }
    return result;
  };

  const body = loadWorkflow("codegraph-pre-merge", localProcess, Clock);
  function run(args: object = {}) {
    return body(
      agent,
      (tasks) => Promise.all(tasks.map((task) => task())),
      undefined,
      () => {},
      () => {},
      {
        base: "base",
        baseline,
        scratch,
        pinnedCorpusDir,
        cacheDir: path.join(root, "cache"),
        goals: "Check that the fixture answer stays correct.",
        ...args,
      },
      undefined,
      undefined,
    ) as Promise<Review>;
  }
  return { commands, prompts, run, root, extra, cpython, pinnedCorpusDir, source, baseline };
}

it("reads changed fixture and CPython ledgers and snapshot diffs without a replacement sweep", async () => {
  const harness = await reviewHarness({ changedAnswers: true });
  const result = await harness.run();
  const replays = harness.commands.filter(({ name }) => name === "answer-ledger.mjs");
  expect(replays.map(({ args }) => args.includes("--corpus-dir"))).toEqual([false, true]);
  for (const { args } of replays) {
    expect(args).toEqual(
      expect.arrayContaining([
        "--base-dist",
        path.join(harness.baseline, "dist"),
        "--head-dist",
        path.join(harness.source, "dist"),
      ]),
    );
    expect(args).not.toContain("--sample");
  }
  expect(replays[1].args).toContain(harness.pinnedCorpusDir);
  const prompt = harness.prompts.get("regression");
  for (const { diff } of result.snapshots.comparisons) expect(prompt).toContain(JSON.stringify(diff));
  for (const { ledger } of result.snapshots.ledgers) expect(prompt).toContain(JSON.stringify(ledger));
  expect(prompt).toContain("Python AST oracle");
  expect(prompt).toContain("Investigate and classify every ledger row marked regression or unclear");
  expect(prompt).not.toMatch(/do not sample or cap|cover every project|complete that comparison yourself/i);
  expect(result.answerChanges).toMatchObject({ added: 2, removed: 2 });
});

it.each([
  ["ledger-command", "answer ledger comparison not executed: the source checkout needs npm run answers:ledger"],
  ["ledger-script", "answer ledger comparison not executed: the source checkout needs npm run answers:ledger"],
  ["graph-dist", "graph-edges comparison not executed: the source checkout needs graph-edge-snapshot.mjs --dist"],
] as const)("fails on a missing %s tool even when the answers would agree", async (missingTool, message) => {
  const harness = await reviewHarness({ missingTool });
  await expect(harness.run()).rejects.toThrow(message);
  expect(harness.prompts.has("regression")).toBe(false);
});

it.each([
  ["exit", "fixture-answers (head) comparison not executed: exit 1: fixture snapshot failed on head"],
  ["missing-files", "graph-edges comparison not executed: Base and head did not produce the same nonempty set"],
  ["empty-file", "graph-edges comparison not executed: python.txt: the base snapshot file is empty"],
] as const)("fails on a snapshot with %s and reports the comparison not executed", async (snapshotFailure, message) => {
  const harness = await reviewHarness({ snapshotFailure });
  await expect(harness.run()).rejects.toThrow(message);
  expect(harness.prompts.has("regression")).toBe(false);
});

it.each([
  ["exit", "exit 1: ledger failed before replay"],
  ["missing-output", "The answer ledger did not write both reports."],
] as const)("fails on a ledger with %s and reports the comparison not executed", async (ledgerFailure, reason) => {
  const harness = await reviewHarness({ changedAnswers: true, ledgerFailure });
  await expect(harness.run()).rejects.toThrow(`fixture-answers ledger comparison not executed: ${reason}`);
  expect(harness.prompts.has("regression")).toBe(false);
  const ranPinnedLedger = harness.commands.some(
    ({ name, args }) => name === "answer-ledger.mjs" && args.includes("--corpus-dir"),
  );
  expect(ranPinnedLedger).toBe(false);
});

type Position = { file: string; line: number; column: number };

async function sampler(seed?: string, size?: number) {
  const { run, prompts, extra, cpython, root } = await reviewHarness();
  await run({ corpora: [extra, cpython], extraCorpusSeed: seed, extraCorpusSampleSize: size });
  const prompt = prompts.get("regression") ?? "";
  const extraRoots = promptValue<string[]>(prompt, /Extra corpora, excluding pinned checkouts: (\[[^\n]+?\])\./);
  expect(extraRoots).toEqual([extra]);
  const selector = promptValue<string>(prompt, /("(?:[^"\\]|\\.)*select-extra-targets\.cjs") <positions\.json>/);
  const read = (candidates: Position[], changed: Position[]) => {
    const input = path.join(root, "positions.json");
    const output = path.join(root, "targets.json");
    write(input, JSON.stringify({ candidates, changed }));
    execFileSync(process.execPath, [selector, input, output], { windowsHide: true });
    return json<Position[]>(fs.readFileSync(output, "utf8"));
  };
  return read;
}

it("selects changed targets plus a capped, order-independent seeded sample for extra corpora", async () => {
  const candidates = Array.from({ length: 2500 }, (_, line) => ({ file: "a.py", line: line + 1, column: 1 }));
  const affected = { file: "b.py", line: 3, column: 5 };
  const changed = [candidates[0], affected, affected];
  const defaultSampler = await sampler();
  const defaults = defaultSampler(candidates, changed);
  expect(defaults).toHaveLength(2002);
  expect(new Set(defaults.map((target) => JSON.stringify(target))).size).toBe(2002);
  const select = await sampler("fixed", 3);
  const picked = select(candidates, changed);
  expect(picked).toHaveLength(5);
  expect(picked).toEqual(expect.arrayContaining([candidates[0], affected]));
  expect(select(candidates.toReversed(), changed.toReversed())).toEqual(picked);
  const differentSeed = await sampler("another", 3);
  expect(differentSeed(candidates, changed)).not.toEqual(picked);
  const onlyChanged = await sampler("fixed", 0);
  expect(onlyChanged(candidates, changed)).toEqual([candidates[0], affected]);
});

it.each(["adapter", "deadline", "cooperative"] as const)(
  "keeps the last atomic checkpoint after %s budget expiry",
  async (timeout) => {
    const harness = await reviewHarness({ timeout });
    const result = await harness.run({ laneBudgetSeconds: { regression: 7 } });
    expect(harness.prompts.get("regression")).toContain("stop before 2026-01-01T12:00:07.000Z");
    expect(harness.prompts.get("test-gaps")).toContain("Lane budget: 900 seconds");
    expect(result).toMatchObject({
      clean: false,
      incompleteLanes: [
        {
          lane: "regression",
          status: "incomplete",
          progress: {
            covered: ["fixture target main.py:1:1"],
            skipped: ["remaining pinned targets"],
          },
        },
      ],
      blockers: [{ title: "Completed checkpoint finding" }],
    });
    expect(result.report).toContain("Outcome: incomplete");
    expect(result.report).toContain(
      "regression covered: fixture target main.py:1:1; skipped: remaining pinned targets",
    );
    expect(harness.prompts.get("Verify")).toContain("Completed checkpoint finding");
    expect(harness.prompts.has("regression correction")).toBe(false);
  },
);

it("still fails a non-budget incomplete result", async () => {
  const harness = await reviewHarness({ incomplete: true });
  await expect(harness.run()).rejects.toThrow("Review incomplete: regression: Required probe failed");
  expect(harness.prompts.has("regression correction")).toBe(false);
});

it("skips performance and all of its goal claims for a docs, tests, and workflow diff with goals", async () => {
  const harness = await reviewHarness({
    files: ["docs/guide.md", "tests/codegraph-pre-merge.test.ts", ".odw/workflows/codegraph-pre-merge.js"],
  });
  const result = await harness.run();
  expect(result.clean).toBe(true);
  expect(result.skippedLanes).toEqual([
    {
      lane: "performance",
      reason: "The base-to-head diff changes nothing under src/, packages/, or scripts/benchmarks/.",
    },
  ]);
  expect(result.timings).toEqual([]);
  expect(harness.prompts.has("performance")).toBe(false);
  expect(harness.commands.map(({ name }) => name)).not.toContain("unit");
  expect(harness.commands.map(({ name }) => name)).not.toContain("answer-ledger.mjs");
});

it.each([
  { file: "src/indexer/cache.ts" },
  { file: "src/graphs/symbol-graph.ts" },
  { file: "src/util/project-files.ts" },
  { file: "src/languages/typescript/definitions.scm" },
  { file: "src/native/index.ts" },
  { file: "src/agent/session-lifecycle.ts" },
  { file: "packages/codegraph-native/Cargo.toml" },
  { file: "scripts/benchmarks/measure-operation.mjs" },
  { file: "docs/guide.md", performance: "force" },
])("runs the work matrix and performance lane for $file ($performance)", async ({ file, performance }) => {
  const harness = await reviewHarness({ files: [file] });
  const result = await harness.run({ performance });
  expect(result.skippedLanes).toEqual([]);
  expect(result.timings.map(({ operation }) => operation)).toEqual(operations);
  expect(harness.commands.map(({ name }) => name)).toContain("unit");
});

it("honors a performance skip override for hot-path inputs", async () => {
  const harness = await reviewHarness({ files: ["src/indexer/index.ts"] });
  const result = await harness.run({ performance: "skip" });
  expect(result.skippedLanes).toEqual([{ lane: "performance", reason: 'Disabled by performance: "skip".' }]);
  expect(harness.prompts.has("performance")).toBe(false);
  expect(harness.commands.map(({ name }) => name)).not.toContain("unit");
});

it("passes review settings through codegraph-fix and never reports a budget-limited review ready", async () => {
  const harness = await reviewHarness({
    files: ["src/indexer/cache.ts"],
    timeout: "adapter",
    checkpointSeverity: "P2",
  });
  const { root, baseline, source, extra, pinnedCorpusDir } = harness;
  const reviewSettings = {
    laneBudgetSeconds: { regression: 7 },
    extraCorpusSampleSize: 17,
    extraCorpusSeed: "fixed",
    performance: "skip",
  };
  const body = loadWorkflow("codegraph-fix", process);
  const agent: Agent = (_, { label }) => {
    if (label === "Reproduce")
      return {
        source,
        baseline,
        scratch: path.join(root, "scratch"),
        corpora: [extra],
        initialHead: baseCommit,
        blocker: "",
        items: [{ id: "original", reproduced: true, triage: "fix", task: "Fix answer" }],
      };
    if (label === "Implement")
      return {
        commit: headCommit,
        changedFiles: [{ file: "src/probe.ts", why: "Fix answer" }],
        snapshotDiff: [],
        notFixed: [],
        residual: [],
        commands: [],
      };
    throw new Error(`Unexpected fix phase: ${label}`);
  };
  function workflow(ref: { scriptPath: string }, args: Record<string, unknown>) {
    expect(ref.scriptPath).toBe(".odw/workflows/codegraph-pre-merge.js");
    return harness.run(args);
  }
  const result = await body(
    agent,
    (tasks) => Promise.all(tasks.map((task) => task())),
    undefined,
    () => {},
    () => {},
    { base: "base", baseline, pinnedCorpusDir, task: "Fix answer", ...reviewSettings },
    undefined,
    workflow,
  );
  expect(result).toMatchObject({
    status: "incomplete",
    residual: expect.arrayContaining([expect.stringContaining("Adapter timed out (lane budget 7 seconds)")]),
  });
  expect(harness.prompts.has("performance")).toBe(false);
  expect(harness.prompts.get("regression")).toContain('sample of up to 17 other declaration positions (seed "fixed")');
});
