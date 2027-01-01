import { execFileSync, spawn as spawnNative, type SpawnOptions } from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";
import { compileFunction } from "node:vm";
import { afterEach, expect, it } from "vitest";
import { inspectLock } from "../scripts/maintainer/merge-pr-runtime.mjs";
import { evidenceCache } from "../scripts/review-evidence-cache.mjs";
import { createTempRootRegistry } from "./helpers/filesystem.js";
import { runGit } from "./helpers/git.js";

const roots = createTempRootRegistry();
afterEach(() => roots.cleanup());
const workflowDirectory =
  process.env.CODEGRAPH_TEST_WORKFLOW_DIR ?? fileURLToPath(new URL("../.odw/workflows/", import.meta.url));
const baseCommit = "b".repeat(40);
const headCommit = "a".repeat(40);
const operations = ["cold-build", "no-change-update", "one-file-update", "graph-build", "find-references"];
const productionLock = fileURLToPath(new URL("../scripts/maintainer/heavy-lock.mjs", import.meta.url));
const windowsExitAssertion = String.raw`Assertion failed: !(handle->flags & UV_HANDLE_CLOSING), file src\win\async.c, line 94`;

type Agent = (prompt: string, options: { label: string }) => unknown;
type Task = () => Promise<unknown>;
type NestedWorkflow = (ref: { scriptPath: string }, args: Record<string, unknown>) => Promise<unknown>;
type Workflow = (
  agent: Agent,
  parallel: (tasks: Task[]) => Promise<unknown[]>,
  pipeline: undefined,
  phase: () => void,
  log: (message: string) => void,
  args: object,
  budget: undefined,
  workflow: NestedWorkflow | undefined,
) => Promise<unknown>;

type WorkflowClock = { new (milliseconds: number): Date; now(): number };

function loadWorkflow(name: string, localProcess: object, clock: WorkflowClock = Date) {
  const filename = path.resolve(workflowDirectory, `${name}.js`);
  const text = fs.readFileSync(filename, "utf8");
  // ODW strips the meta export and wraps the whole body with its injected primitives. Only the OS boundaries
  // and clock are replaced here; the workflow's scheduler, cache, diffs, prompts, and report all execute.
  const factory = compileFunction(
    `return async function (agent, parallel, pipeline, phase, log, args, budget, workflow) {
${text.replace(/^export (?=const meta)/, "")}
//# sourceURL=${filename}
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
  timings: { corpusId: string; operation: string; baseRoundsMs: number[]; headRoundsMs: number[]; evidence: string }[];
  skippedLanes: { lane: string; reason: string }[];
  unprobedGoals: { id: string; owners: string[] }[];
  incompleteLanes: {
    lane: string;
    reason: string;
    findings: Finding[];
    progress?: { covered: string[]; skipped: string[] };
    artifacts: string[];
  }[];
  blockers: Finding[];
  needsAcceptance: { title: string; fingerprint: string }[];
  snapshots: {
    comparisons: (Comparison & { base: string; head: string })[];
    cache: { entries: Record<string, Record<"base" | "head", { status: string; key: string }>> };
    ledgers: { kind: string; ledger: string; status: string; cache?: string; key?: string }[];
  };
};
type FakeChildResult = { stdout?: string; code?: number };
type ReviewOptions = {
  files?: string[];
  fixFiles?: string[];
  patches?: Record<string, string | null>;
  statuses?: Record<string, string>;
  gapKind?: "missing-consumer" | "missing-parity" | "additional-coverage" | "observed-regression";
  misrouteParityGoal?: boolean;
  changedAnswers?: boolean;
  cappedLedger?: boolean;
  fixtureAnswers?: { name: string; base: string; head: string };
  reviewFinding?: Omit<Finding, "lane">;
  extraPythonPin?: boolean;
  noFamilyFlag?: boolean;
  ledgerFailure?: "exit" | "missing-output";
  missingTool?: "ledger-command" | "ledger-script" | "graph-dist";
  snapshotFailure?: "exit" | "missing-files" | "empty-file";
  nativeFailure?: "base" | "head";
  runtimeSourceEdits?: boolean;
  timeout?: "adapter" | "deadline" | "cooperative";
  checkpointSeverity?: "P1" | "P2";
  incomplete?: { lane: string; reason: string; goal: "unprobed" | "unsupported claim" | "omitted" };
  silentLane?: string;
  realQuietCommands?: boolean;
  timingFailure?: "after-result" | "before-result" | "incomplete-result" | "other-error";
  skipApplicableTiming?: boolean;
  workChange?: "parsed" | "read" | "stat" | "sql" | "readdir";
  workScenario?: string;
  ledgerQueryFailure?: "timeout" | "recovered-batch";
  beforeSnapshotLock?: () => void;
};

async function reviewHarness(options: ReviewOptions = {}) {
  const root = await roots.create("codegraph-workflow-");
  const source = path.join(root, "head");
  const baseline = path.join(root, "base");
  const scratch = path.join(root, "scratch");
  const pinnedCorpusDir = path.join(root, "corpora");
  const extra = path.join(root, "extra");
  const cpython = path.join(pinnedCorpusDir, "cpython");
  const files = options.files ?? ["docs/guide.md"];
  const fixtureName = options.fixtureAnswers?.name ?? "python";
  const commands: { name: string; args: string[] }[] = [];
  const prompts = new Map<string, string>();
  const logs: string[] = [];
  const heavyLock = path.join(root, "heavy.lock");
  const lockRuns: string[] = [];
  let now = Date.parse("2026-01-01T12:00:00Z");
  let currentHead = headCommit;
  let currentTree = "1".repeat(40);
  let dirtyHead = false;
  class Clock extends Date {
    static override now() {
      return now;
    }
  }

  for (const [side, checkout] of [
    ["base", baseline],
    ["head", source],
  ]) {
    write(
      path.join(checkout, "dist", "index.js"),
      `export const isNativeTreeSitterAvailable = () => ${options.nativeFailure !== side};\n// ${side}\n`,
    );
  }
  write(path.join(baseline, "dist", "package.json"), '{"type":"module"}\n');
  if (options.workChange === "sql") {
    for (const [checkout, count] of [
      [baseline, 2],
      [source, 1],
    ] as const) {
      write(path.join(checkout, "dist", "package.json"), '{"type":"module"}\n');
      write(
        path.join(checkout, "dist", "index.js"),
        `export const isNativeTreeSitterAvailable = () => true;
export function buildProjectIndexIncremental() {
  const { DatabaseSync } = process.getBuiltinModule("node:sqlite");
  const db = new DatabaseSync(":memory:");
  const statement = db.prepare("SELECT 1");
  for (let i = 0; i < ${count}; i++) statement.get();
  db.close();
}
`,
      );
    }
  }
  write(
    path.join(baseline, "dist", "util", "project-files.js"),
    'export const listProjectFiles = () => ["main.py"];\n',
  );
  const scripts =
    options.missingTool === "ledger-command" ? {} : { "answers:ledger": "node ./scripts/answer-ledger.mjs" };
  write(path.join(source, "package.json"), JSON.stringify({ scripts }));
  if (options.missingTool !== "ledger-script")
    write(path.join(source, "scripts", "answer-ledger.mjs"), "// fake ledger\n");
  fs.mkdirSync(extra);
  const pins = [
    { id: "hono", family: "ecmascript" },
    { id: "humanizer", family: "dotnet" },
    { id: "cpython", family: "python" },
  ];
  if (options.extraPythonPin) pins.push({ id: "flask", family: "python" });
  const selectedPins = (families: string) =>
    pins.filter(({ family }) => !families || families.split(",").includes(family));
  const pinned = pins.map(({ id: name }) => {
    if (name === "hono") write(path.join(pinnedCorpusDir, name, "main.py"), "x = 1\n");
    const directory = path.join(pinnedCorpusDir, name);
    fs.mkdirSync(directory, { recursive: true });
    return { name, projects: [{ label: `${name}@first`, directory }] };
  });
  const fixture = path.join(source, "tests", "samples", "python");
  write(path.join(fixture, "main.py"), "x = 1\n");
  const ledgerContents = JSON.stringify({
    targets: [
      {
        classification: { class: "regression" },
        oracle: { status: "mapped" },
        ...(options.ledgerQueryFailure === "recovered-batch"
          ? { batch: { base: { goto: { status: "error" } }, head: { goto: { status: "ok" } } } }
          : {}),
      },
    ],
    summary: {
      ...(options.cappedLedger
        ? {
            replayCoverage: [
              { message: "asked 3000 of 9000 changed answers in cpython", omittedByKind: { "goto-lost": 6000 } },
            ],
          }
        : {}),
      timeouts: {
        base: { batch: 0, solo: 0 },
        head: { batch: 0, solo: Number(options.ledgerQueryFailure === "timeout") },
      },
      failures: { base: {}, head: {} },
    },
  });
  if (options.realQuietCommands) {
    const prelude = `import fs from "node:fs";
import { inspectLock } from ${JSON.stringify(new URL("../scripts/maintainer/merge-pr-runtime.mjs", import.meta.url).href)};
const [holder] = inspectLock(${JSON.stringify(heavyLock)}).holders;
const argv = process.argv.slice(2);
const value = (flag) => argv[argv.indexOf(flag) + 1];
`;
    for (const name of ["answer-snapshot.mjs", "answer-snapshot-corpora.mjs", "graph-edge-snapshot.mjs"]) {
      write(
        path.join(source, "scripts", name),
        `${prelude}
if (holder?.mode !== "shared") throw new Error("Snapshots require a shared heavy slot");
const head = value("--dist") === ${JSON.stringify(path.join(source, "dist"))};
if (head && ${JSON.stringify(options.snapshotFailure === "exit" && name === "answer-snapshot.mjs")}) {
  console.error("fixture snapshot failed on head");
  process.exit(1);
}
const out = value("--dir");
fs.mkdirSync(out, { recursive: true });
const different = ${JSON.stringify(Boolean(options.changedAnswers) && name !== "graph-edge-snapshot.mjs")};
const families = argv.includes("--families") ? value("--families").split(",") : [];
const pins = ${JSON.stringify(pins)};
const filenames = ${
          name === "answer-snapshot-corpora.mjs"
            ? "pins.filter(({family}) => !families.length || families.includes(family)).map(({id}) => id)"
            : JSON.stringify([fixtureName])
        };
for (const name of filenames) {
  const state = different && head && (name === ${JSON.stringify(fixtureName)} || name === "cpython") ? "not_found" : "ok";
  fs.writeFileSync(out + "/" + name + ".txt", "goto main.py:1:1 x -> " + state + "\\n");
}
console.log("holder", holder.pid);
`,
      );
    }
    write(
      path.join(source, "scripts", "answer-ledger.mjs"),
      `${prelude}
if (holder?.mode !== "shared") throw new Error("Ledgers require a shared heavy slot");
${options.ledgerFailure === "exit" ? 'console.error("ledger failed before replay"); process.exit(1);' : ""}
const out = value("--out");
fs.mkdirSync(out, { recursive: true });
fs.writeFileSync(out + "/ledger.json", ${JSON.stringify(ledgerContents)});
fs.writeFileSync(out + "/summary.md", "# Answer ledger\\n");
console.log("holder", holder.pid);
`,
    );
    write(
      path.join(source, "scripts", "benchmarks", "measure-operation.mjs"),
      `${prelude}
if (holder?.mode !== "exclusive") throw new Error("Timing requires the exclusive heavy lock");
const [checkout, project, operation, , workload] = argv;
const ms = checkout === ${JSON.stringify(baseline)} ? 10 : 12;
const lookupSites = operation === "prepare" ? [checkout] : JSON.parse(fs.readFileSync(workload, "utf8")).sites;
const touch = { file: "main.py", append: "\\ny = 1\\n" };
const result = { op: operation, ms, files: 1, nodes: 1, edges: 0, holder: holder.pid,
  input: fs.readFileSync(project + "/main.py", "utf8"), lookupSites, touch,
  sites: operation === "prepare" ? lookupSites : lookupSites.length, found: 1, references: 1 };
const failure = ${JSON.stringify(options.timingFailure)};
if (failure === "incomplete-result" && operation === "prepare") {
  fs.writeSync(1, JSON.stringify({ op: operation, sites: lookupSites }) + "\\n");
} else if (failure !== "before-result") {
  fs.writeSync(1, JSON.stringify(result) + "\\n");
}
const abort = failure === "after-result" ? operation === "prepare" || operation === "graph" : Boolean(failure);
if (abort) {
  fs.writeSync(2, (failure === "other-error" ? "timing probe failed" : ${JSON.stringify(windowsExitAssertion)}) + "\\r\\n");
  process.exit(3);
}
`,
    );
  }

  function commandResult(command: string, argv: string[]): FakeChildResult {
    if (command === "git") {
      const [, directory, verb, option, ref] = argv;
      if (verb === "--version") return { stdout: "git version 2.47.0" };
      if (verb === "config") return { code: 1 };
      if (verb === "status") {
        const scoped = argv.includes("--");
        const change = scoped && options.runtimeSourceEdits ? " M src/index.ts\n" : "";
        return { stdout: directory === source ? change || (!scoped && dirtyHead ? "?? new.ts\n" : "") : "" };
      }
      if (verb === "diff" && option === "--name-status") {
        const changes = argv.at(-1)?.includes("...") ? files : (options.fixFiles ?? files);
        return { stdout: changes.map((file) => `${options.statuses?.[file] ?? "M"}\0${file}\0`).join("") };
      }
      if (verb === "diff" && option === "--unified=0") {
        const file = argv.at(-1)?.slice(":(literal)".length) ?? "";
        const hunk = options.patches?.[file];
        if (hunk === null) return { code: 1 };
        const change = hunk ?? "@@ -1 +1 @@\n-export const value = 1;\n+export const value = 2;";
        return { stdout: `diff --git a/${file} b/${file}\n--- a/${file}\n+++ b/${file}\n${change}\n` };
      }
      if (verb === "show" && option === `${currentHead}:src/indexer/parsed-cache.ts`) {
        return { stdout: fs.readFileSync(new URL("../src/indexer/parsed-cache.ts", import.meta.url), "utf8") };
      }
      if (option === "--path-format=absolute") return { stdout: path.join(directory, ".git") };
      if (verb === "rev-parse" && option === "--show-prefix")
        return { stdout: `\n${directory === baseline ? "2".repeat(40) : currentTree}\n` };
      if (verb === "rev-parse" && argv.at(-1) === `${headCommit}^{commit}`) return { stdout: headCommit };
      if (verb === "rev-parse")
        return {
          stdout:
            directory === baseline || ref === "base^{commit}" || ref === "origin/main^{commit}"
              ? baseCommit
              : currentHead,
        };
    }
    if (command === "python3") return { stdout: "Python 3.12.0" };
    if (argv[0] === "-p") return { stdout: JSON.stringify({ platform: process.platform, arch: process.arch }) };
    if (argv[0] === "--input-type=module") return {};
    const name = path.basename(argv[0]);
    const value = (flag: string) => argv[argv.indexOf(flag) + 1];
    if (argv.includes("--help")) {
      if (name === "answer-ledger.mjs") return { stdout: options.cappedLedger ? "  --heavy-lock FILE\n" : "" };
      if (name === "graph-edge-snapshot.mjs")
        return { stdout: options.missingTool === "graph-dist" ? "  --dir PATH" : "  --dir PATH\n  --dist PATH" };
      return { stdout: options.noFamilyFlag ? "--jobs N" : "--jobs N\n--families CSV" };
    }
    if (name === "work-runner.mjs") {
      const { mode, out, corpus, scenarios, dist } = json<{
        mode: string;
        out: string;
        corpus: { id: string };
        scenarios: { id: string }[];
        dist: string;
      }>(argv[1]);
      commands.push({ name: mode, args: argv });
      if (mode === "persisted") write(path.join(out, "persisted.json"), '{"cases":[]}');
      else {
        const op = options.workChange;
        const head = dist === path.join(source, "dist");
        const count = head ? 1 : 2;
        const totals: Record<string, Record<string, number>> = {};
        if (op === "read" || op === "stat") totals.source = { [op]: count };
        if (op === "readdir") totals.source = { readdir: head ? 3 : count };
        const build = op === "parsed" ? { parsed: count } : {};
        let counts = { totals, build };
        if (op === "sql") {
          const temporary = path.dirname(out);
          const cacheDir = path.join(temporary, "probe-cache");
          const output = path.join(temporary, "probe.json");
          fs.mkdirSync(cacheDir);
          execFileSync(
            process.execPath,
            [argv[0], JSON.stringify({ mode: "measure", dist, root: fixture, cacheDir, output })],
            { windowsHide: true, env: { ...process.env, NODE_OPTIONS: "", NODE_NO_WARNINGS: "1" } },
          );
          counts = json<typeof counts>(fs.readFileSync(output, "utf8"));
        }
        const steps = scenarios.map(({ id }) => ({
          id,
          runs: [options.workScenario && options.workScenario !== id ? { totals: {}, build: {} } : counts],
        }));
        write(path.join(out, `${corpus.id}.json`), JSON.stringify({ steps }));
      }
      return {};
    }
    if (name === "answer-ledger.mjs") {
      commands.push({ name, args: argv });
      if (options.ledgerFailure === "exit") return { code: 1, stdout: "ledger failed before replay" };
      if (options.ledgerFailure === "missing-output") return {};
      const filename = argv.includes("--corpus-dir") ? "cpython.txt" : `${fixtureName}.txt`;
      const base = fs.readFileSync(path.join(value("--base-answers"), filename), "utf8");
      const head = fs.readFileSync(path.join(value("--head-answers"), filename), "utf8");
      if (base === head) throw new Error("A replay was started without changed records");
      const out = value("--out");
      write(path.join(out, "ledger.json"), ledgerContents);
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
      const pinned = name === "answer-snapshot-corpora.mjs";
      const filenames = pinned
        ? selectedPins(argv.includes("--families") ? value("--families") : "").map(({ id }) => id)
        : [fixtureName];
      const emptyFile = options.snapshotFailure === "empty-file" && name === "graph-edge-snapshot.mjs";
      for (const id of filenames) {
        const filename = path.join(value("--dir"), `${id}.txt`);
        if (name === "answer-snapshot.mjs" && options.fixtureAnswers) {
          fs.mkdirSync(value("--dir"), { recursive: true });
          const source = isHead ? options.fixtureAnswers.head : options.fixtureAnswers.base;
          fs.copyFileSync(source, filename);
          continue;
        }
        let record = "# Unchanged";
        if (name === "graph-edge-snapshot.mjs") record = "# Graph snapshot with no edges";
        else if (id === fixtureName || id === "cpython") record = `goto main.py:1:1 "x" -> ${state}`;
        write(filename, emptyFile ? "" : `${record}\n`);
      }
      return {};
    }
    if (name === "timing-runner.mjs") {
      commands.push({ name, args: argv });
      const plan = json<{
        corpora: { id: string; directory: string }[];
        rounds: number;
        operations: Record<string, string>;
      }>(fs.readFileSync(argv[1], "utf8"));
      const timings = plan.corpora.flatMap(({ id, directory }) =>
        Object.keys(plan.operations).map((operation) => ({
          operation,
          corpus: directory,
          corpusId: id,
          corpusFiles: 1,
          baseMs: 1,
          headMs: 1,
          slowerPercent: 0,
          baseRoundsMs: Array.from({ length: plan.rounds }, () => 1),
          headRoundsMs: Array.from({ length: plan.rounds }, () => 1),
          evidence: argv[2],
        })),
      );
      write(argv[2], JSON.stringify({ timings }));
      return {};
    }
    throw new Error(`Unexpected child: ${command} ${argv.join(" ")}`);
  }

  function spawn(command: string, argv: string[], childOptions: SpawnOptions) {
    if (options.nativeFailure && argv[0] === "--input-type=module")
      return spawnNative(command, argv, { ...childOptions, windowsHide: true });
    if (options.realQuietCommands && path.basename(argv[0]) === "heavy-lock.mjs") {
      expect(argv[0]).toBe(path.join(source, "scripts", "maintainer", "heavy-lock.mjs"));
      expect(argv.slice(1, 3)).toEqual(["--lock", heavyLock]);
      const separator = argv.indexOf("--", 3);
      expect(argv[separator + 1]).toBe("node");
      const runner = path.basename(argv[separator + 2]);
      lockRuns.push(runner);
      if (runner === "snapshot-batch.mjs") options.beforeSnapshotLock?.();
      return spawnNative(command, [productionLock, ...argv.slice(1)], { ...childOptions, windowsHide: true });
    }
    if (options.realQuietCommands && path.basename(argv[0]) === "timing-runner.mjs")
      return spawnNative(command, argv, { ...childOptions, windowsHide: true });
    const child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough() });
    queueMicrotask(() => {
      try {
        const { stdout = "", code = 0 } = commandResult(command, argv);
        const output = Array.isArray(childOptions.stdio) ? childOptions.stdio[1] : undefined;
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
    execPath: process.execPath,
    env: { ...process.env, XDG_CONFIG_HOME: root },
    getBuiltinModule(name: string) {
      if (name === "node:child_process") return { spawn };
      if (name === "node:module") {
        return {
          createRequire(filename: string) {
            if (path.basename(filename) === "review-evidence-cache.mjs") return createRequire(filename);
            return () => ({
              discoverAnswerRoots: () => [{ name: fixtureName }],
              discoverPinnedAnswerRoots: () => pinned,
              pinnedAnswerManifest: () => pins,
            });
          },
        };
      }
      return process.getBuiltinModule(name);
    },
  };

  function counts(records: string, prompt: string) {
    const { scratch: runDir } = promptValue<{ scratch: string }>(prompt, /^Prepared context: ({.*})$/m);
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
    const fixes = prompt.includes("Mode: fixes.");
    prompts.set(label, prompt);
    if (label === "Verify") {
      expect(inspectLock(heavyLock).state).toBe("free");
      const candidates = promptValue<{ id: string }[]>(prompt, /Candidates: (\[.*\])$/s);
      return {
        verdicts: candidates.map(({ id }) => ({
          id,
          confirmed: true,
          preexisting: false,
          evidence: "Verified",
          explanation: "",
          ...(fixes ? { introducedByFix: true } : {}),
        })),
      };
    }
    const lane = label.replace(/ correction$/, "");
    const assigned = promptValue<{ id: string; owner?: string }[]>(prompt, /Goal items: (\[.*?\])\. Report every item/);
    const goals = assigned.map(({ id, owner }): Goal => {
      const reviewer = options.misrouteParityGoal ? "regression" : (owner ?? options.incomplete?.lane ?? "regression");
      const probed = lane === reviewer;
      return {
        id,
        probed,
        owner: reviewer,
        evidence: probed ? "Compared the consumer answers" : "",
        artifacts: probed ? ["fixture.diff"] : [],
      };
    });
    const prior = fixes
      ? promptValue<{ id: string }[]>(prompt, /This lane owns these prior blockers: (\[.*?\])\. Rerun/)
      : [];
    const result = {
      lane,
      status: "complete",
      reason: "",
      findings: [],
      evidence: "Checked",
      artifacts: [],
      goals,
      ...(fixes
        ? { priorBlockers: prior.map(({ id }) => ({ id, fixed: true, evidence: "Rerun no longer reproduced" })) }
        : {}),
    };
    if (lane === options.silentLane) return null;
    if (lane === options.incomplete?.lane) {
      const { reason, goal } = options.incomplete;
      const claimed = {
        unprobed: goals.map((entry) => ({ ...entry, probed: false, evidence: "", artifacts: [] })),
        "unsupported claim": goals.map((entry) => ({ ...entry, artifacts: [] })),
        omitted: [],
      };
      const changes =
        lane === "regression" ? { edgeChanges: counts("edges", prompt), answerChanges: counts("answers", prompt) } : {};
      return { ...result, ...changes, status: "incomplete", reason, goals: claimed[goal] };
    }
    if (lane === "test-gaps" && options.gapKind) {
      return {
        ...result,
        findings: [
          {
            lane,
            gapKind: options.gapKind,
            title: `Coverage report: ${options.gapKind}`,
            location: `${files[0]}:3`,
            evidence: "Checked consumer results and the existing tests",
            suggestedFix: "Pin the behavior",
          },
        ],
      };
    }
    if (lane === "regression") {
      expect(inspectLock(heavyLock).state).toBe("free");
      const changes = { edgeChanges: counts("edges", prompt), answerChanges: counts("answers", prompt) };
      if (!options.timeout) {
        const findings = options.reviewFinding ? [{ lane, ...options.reviewFinding }] : [];
        return { ...result, ...changes, findings };
      }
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
      expect(inspectLock(heavyLock).state).toBe("free");
      if (options.skipApplicableTiming) return { ...result, status: "skipped", reason: "No slowdown expected" };
    }
    return result;
  };

  const body = loadWorkflow("codegraph-pre-merge", localProcess, Clock);
  function run<T = Review>(args: object = {}) {
    return body(
      agent,
      (tasks) => Promise.all(tasks.map((task) => task())),
      undefined,
      () => {},
      (message: string) => logs.push(message),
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
    ) as Promise<T>;
  }
  return {
    commands,
    prompts,
    run,
    root,
    extra,
    cpython,
    pinnedCorpusDir,
    source,
    baseline,
    scratch,
    heavyLock,
    lockRuns,
    logs,
    ledgerContents,
    advanceHead({ sameTree = false } = {}) {
      currentHead = "d".repeat(40);
      if (!sameTree) currentTree = "3".repeat(40);
    },
    setDirty(dirty: boolean) {
      dirtyHead = dirty;
    },
    repinCpython() {
      const project = pinned.find(({ name }) => name === "cpython")?.projects[0];
      if (!project) throw new Error("Missing corpus for this test");
      project.label = "cpython@second";
    },
  };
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

it("passes capped replay evidence to the report and lanes even when the ledger is cached", async () => {
  const harness = await reviewHarness({ changedAnswers: true, cappedLedger: true, realQuietCommands: true });
  const first = await harness.run({ heavyLock: harness.heavyLock });
  const rerun = await harness.run({ heavyLock: harness.heavyLock });
  const message = "asked 3000 of 9000 changed answers in cpython";
  expect(first.report).toContain(message);
  expect(rerun.report).toContain(message);
  expect(rerun.snapshots.ledgers.map(({ cache }) => cache)).toEqual(["hit", "hit"]);
  expect(harness.prompts.get("regression")).toContain(message);
  const replays = harness.commands.filter(({ name }) => name === "answer-ledger.mjs");
  expect(replays).toHaveLength(2);
  for (const { args } of replays) {
    expect(args[0]).toBe(path.join(harness.source, "scripts", "answer-ledger.mjs"));
    expect(args.slice(-2)).toEqual(["--heavy-lock", harness.heavyLock]);
  }
});

it.each([
  { shared: false, noFamilyFlag: false, expected: ["cpython.txt", "flask.txt"] },
  { shared: true, noFamilyFlag: false, expected: ["cpython.txt", "flask.txt", "hono.txt", "humanizer.txt"] },
  { shared: false, noFamilyFlag: true, expected: ["cpython.txt", "flask.txt", "hono.txt", "humanizer.txt"] },
])(
  "pins affected families (shared: $shared, older producer: $noFamilyFlag)",
  async ({ shared, noFamilyFlag, expected }) => {
    const files = ["src/indexer/scope-binding-policies/python-binding.ts", "tests/languages/python.test.ts"];
    if (shared) files.push("src/indexer/navigation.ts");
    const harness = await reviewHarness({ files, changedAnswers: true, extraPythonPin: true, noFamilyFlag });
    const result = await harness.run({ performance: "skip" });
    const pinned = result.snapshots.comparisons.find(({ kind }) => kind === "pinned-answers");
    if (!pinned) throw new Error("Pinned comparison did not run");
    expect(fs.readdirSync(pinned.base).sort()).toEqual(expected);
    expect(fs.readdirSync(pinned.head).sort()).toEqual(expected);
    expect(result.answerChanges).toMatchObject({ added: 2, removed: 2 });
    expect(result.snapshots.comparisons.map(({ kind }) => kind)).toEqual([
      "fixture-answers",
      "pinned-answers",
      "graph-edges",
    ]);
  },
);

it("prepares built checkouts without sending their validation to an agent", async () => {
  const harness = await reviewHarness();
  const result = await harness.run();
  expect(result.clean).toBe(true);
  expect(harness.logs).toContainEqual(expect.stringContaining("both native runtimes, and 3 clean pinned corpora"));
  expect(harness.prompts.has("Prepare")).toBe(false);
});

it.each(["base", "head"] as const)("stops before snapshots when the %s native runtime fails to load", async (side) => {
  const harness = await reviewHarness({ nativeFailure: side });
  await expect(harness.run()).rejects.toThrow(/Review preparation stopped:[\s\S]*Native Tree-sitter is unavailable/);
  expect(harness.commands).toEqual([]);
  expect(harness.prompts.size).toBe(0);
});

it("refuses uncommitted runtime changes and scratch within a pinned corpus before producing evidence", async () => {
  const dirty = await reviewHarness({ runtimeSourceEdits: true });
  await expect(dirty.run()).rejects.toThrow("the head checkout has runtime-source edits");
  expect(dirty.commands).toEqual([]);
  const harness = await reviewHarness();
  const scratch = path.join(harness.cpython, "review");
  await expect(harness.run({ scratch })).rejects.toThrow("must be outside");
  expect(fs.existsSync(scratch)).toBe(false);
  expect(harness.commands).toEqual([]);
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
  ["missing-files", "graph-edges (base) comparison not executed: the output file set does not match"],
  ["empty-file", "graph-edges (base) comparison not executed: python.txt: the snapshot file is empty"],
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

it.each(["unprobed", "unsupported claim", "omitted"] as const)(
  "keeps the other lanes' findings when an incomplete lane leaves a goal %s",
  async (goal) => {
    const reason = "Required probe failed";
    const incomplete = { lane: "regression", reason, goal };
    const harness = await reviewHarness({ gapKind: "missing-consumer", incomplete });
    const result = await harness.run();
    expect(result).toMatchObject({
      clean: false,
      incompleteLanes: [{ lane: "regression", reason }],
      blockers: [{ title: "Coverage report: missing-consumer" }],
      unprobedGoals: [{ id: "goal-1" }],
    });
    expect(result.report).toContain("Outcome: incomplete");
    expect(result.report).toContain(`regression: incomplete. ${reason}`);
    expect(harness.prompts.has("regression correction")).toBe(false);
  },
);

it("keeps a performance lane that could not verify one goal", async () => {
  const reason =
    "Reviewed all four supplied Hono timing comparisons. The timing plan omitted findReferences, so Hono reference latency remains unverified.";
  const incomplete = { lane: "performance", reason, goal: "unprobed" as const };
  const harness = await reviewHarness({ files: ["src/indexer/build-index.ts"], incomplete });
  const result = await harness.run();
  expect(result).toMatchObject({
    clean: false,
    incompleteLanes: [{ lane: "performance", reason, findings: [] }],
    unprobedGoals: [{ id: "goal-1", owners: ["performance"] }],
  });
  expect(result.report).toContain("Outcome: incomplete");
  expect(result.report).toContain(`performance: incomplete. ${reason}`);
});

it("still fails a lane that returned nothing", async () => {
  const harness = await reviewHarness({ silentLane: "test-gaps" });
  await expect(harness.run()).rejects.toThrow("Review incomplete: test-gaps: agent failed");
  expect(harness.prompts.has("test-gaps correction")).toBe(false);
});

it.each([
  "src/indexer/build-cache/options.ts",
  "src/indexer/build-index.ts",
  "src/indexer/incremental-plan.ts",
  "src/indexer/parsed-cache.ts",
  "src/session.ts",
  "src/agent/session.ts",
  "src/mcp/new-handler.ts",
  "src/agent/branch-watcher.ts",
  "src/util/project-files/parsers.ts",
  "src/util/paths.ts",
  "src/util/resolution/tsconfig.ts",
])("sends %s to cache review even without a cache goal", async (file) => {
  const harness = await reviewHarness({ files: [file] });
  const result = await harness.run({ performance: "skip" });
  expect(harness.prompts.has("cache")).toBe(true);
  expect(result.report).toContain(`Cache gate: cache/discovery path ${file}.`);
});

const cacheSignalFile = "src/indexer/member-lookup-policies/go-owner.ts";
it.each([
  ["persisted field", "src/indexer/types.ts", "@@ -4,0 +5 @@\n+  extra?: number;"],
  ["module Map", cacheSignalFile, "@@ -1,0 +2 @@\n+const owners = new Map<object, string>();"],
  ["module WeakMap", cacheSignalFile, "@@ -1,0 +2,2 @@\n+const owners = new\n+  WeakMap<object, string>();"],
  ["per-index memo", cacheSignalFile, "@@ -1,0 +2 @@\n+  index.ownerMemo ??= new Map();"],
  ["removed cache usage", cacheSignalFile, "@@ -5 +5 @@\n-  return SYNTAX_CACHE.get(file);\n+  return undefined;"],
  [
    "changed parsed-cache API",
    cacheSignalFile,
    "@@ -5 +5 @@\n-  return ensureParsedContextForIndex(index, file);\n+  return tryEnsureParsedContextForIndex(index, file);",
  ],
])("runs cache review for a %s change", async (_name, file, patch) => {
  const harness = await reviewHarness({ files: [file], patches: { [file]: patch } });
  await harness.run({ performance: "skip" });
  expect(harness.prompts.has("cache")).toBe(true);
});

it.each([null, "Binary files a/go-owner.ts and b/go-owner.ts differ"])(
  "keeps cache and matrix checks when there is no readable text diff (%s)",
  async (patch) => {
    const harness = await reviewHarness({ files: [cacheSignalFile], patches: { [cacheSignalFile]: patch } });
    await harness.run({ performance: "skip" });
    expect(harness.prompts.has("cache")).toBe(true);
    expect(harness.commands.some(({ name }) => name === "unit")).toBe(true);
    expect(harness.commands.some(({ name }) => name === "persisted")).toBe(true);
  },
);

it("routes warm/cold goals to test-gaps for a stateless edit with an append-only epoch", async () => {
  const patch =
    "@@ -2 +2 @@ const existing = new WeakMap<object, string>();\n-export const value = 1;\n+export const value = 2;";
  const epoch = "src/indexer/build-cache/epochs/core/example.txt";
  const harness = await reviewHarness({
    files: [cacheSignalFile, epoch],
    statuses: { [epoch]: "A" },
    patches: { [cacheSignalFile]: patch },
  });
  const goals = "Compare warm equals cold after an edit.";
  const result = await harness.run({ performance: "skip", goals });
  expect(harness.prompts.has("cache")).toBe(false);
  expect(result.report).toContain("cache: skipped. No cache/discovery edit");
  expect(result.report).toContain("goal-1 by test-gaps");
  expect(result.unprobedGoals).toEqual([]);
  const forced = await harness.run({ performance: "skip", goals, cache: "force" });
  expect(harness.prompts.has("cache")).toBe(true);
  expect(forced.report).toContain('Cache gate: Enabled by cache: "force".');
});

it("does not credit a regression report for a parity test assigned to test-gaps", async () => {
  const harness = await reviewHarness({ misrouteParityGoal: true });
  const result = await harness.run({ performance: "skip", goals: "Compare warm disk and reopened disk with cold." });
  expect(result.clean).toBe(false);
  expect(result.unprobedGoals).toMatchObject([{ id: "goal-1", owners: ["test-gaps"] }]);
});

it("skips performance and all of its goal claims for a docs, tests, and workflow diff with goals", async () => {
  const harness = await reviewHarness({
    files: ["docs/guide.md", "tests/codegraph-pre-merge.test.ts", ".odw/workflows/codegraph-pre-merge.js"],
  });
  const result = await harness.run();
  expect(result.clean).toBe(true);
  expect(result.skippedLanes).toEqual([
    { lane: "cache", reason: "No cache/discovery edit, persisted type file edit, or cache-related diff line applies." },
    {
      lane: "performance",
      reason: "The base-to-head diff changes nothing under src/, packages/, or scripts/benchmarks/.",
    },
  ]);
  expect(result.timings).toEqual([]);
  expect(harness.prompts.has("performance")).toBe(false);
  expect(harness.commands.map(({ name }) => name)).not.toContain("unit");
  expect(harness.commands.map(({ name }) => name)).not.toContain("persisted");
  expect(harness.commands.map(({ name }) => name)).not.toContain("answer-ledger.mjs");
});

it.each([
  { file: "src/indexer/navigation.ts", matrix: false },
  { file: "src/graphs/symbol-graph.ts", matrix: false },
  { file: "src/util/project-files.ts" },
  { file: "src/util/paths.ts" },
  { file: "src/util/resolution/specifier-targets.ts" },
  { file: "src/native/index.ts" },
  { file: "docs/guide.md", performance: "force" },
])("times $file ($performance) independently of matrix applicability", async ({ file, performance, matrix = true }) => {
  const harness = await reviewHarness({ files: [file] });
  const result = await harness.run({ performance });
  expect(result.skippedLanes.some(({ lane }) => lane === "performance")).toBe(false);
  expect(result.timings.map(({ operation }) => operation)).toEqual(operations);
  expect(harness.commands.some(({ name }) => name === "unit")).toBe(matrix);
  expect(harness.commands.some(({ name }) => name === "persisted")).toBe(matrix);
  if (!matrix) {
    expect(result.report).toContain("Work matrix skipped:");
    expect(result.report).toContain("Persisted-data matrix skipped:");
  }
});

it.each([false, true])("times the affected family (shared input: %s)", async (shared) => {
  const changed = "src/indexer/member-lookup-policies/csharp-owner.ts";
  const files = [changed, "docs/guide.md", "src/indexer/build-cache/epochs/core/csharp-probe.txt"];
  if (shared) files.push("src/indexer/navigation.ts");
  const harness = await reviewHarness({ files });
  const result = await harness.run();
  expect(result.timings.map(({ corpusId, operation }) => `${corpusId}/${operation}`)).toEqual([
    ...operations.map((operation) => `humanizer/${operation}`),
    ...(shared ? operations.map((operation) => `hono/${operation}`) : []),
  ]);
  expect(result.report).toContain(`Timing corpus humanizer: dotnet: ${changed}`);
  if (shared) expect(result.report).toContain("Timing corpus hono: ecmascript: shared input src/indexer/navigation.ts");
});

it.each(["src/languages/typescript/definitions.scm", "packages/codegraph-native/Cargo.toml"])(
  "does not time %s when the deterministic work counts match",
  async (file) => {
    const harness = await reviewHarness({ files: [file] });
    const result = await harness.run();
    expect(result.skippedLanes.filter(({ lane }) => lane === "performance")).toEqual([
      {
        lane: "performance",
        reason: "No core hot path changed, and deterministic parsed, read, stat, and SQL counts did not differ.",
      },
    ]);
    expect(result.timings).toEqual([]);
    expect(harness.prompts.has("performance")).toBe(false);
    expect(harness.commands.some(({ name }) => name === "unit")).toBe(true);
    expect(harness.commands.some(({ name }) => name === "timing-runner.mjs")).toBe(false);
  },
);

it.each(["src/util/paths.test.ts", "scripts/benchmarks/measure-operation.mjs"])(
  "times %s when work counts were not collected and cannot dismiss timing",
  async (file) => {
    const harness = await reviewHarness({ files: [file] });
    const result = await harness.run();
    expect(result.timings.map(({ operation }) => operation)).toEqual(operations);
    expect(harness.commands.some(({ name }) => name === "unit" || name === "persisted")).toBe(false);
  },
);

it.each([
  { goals: "Review the work-count matrix.", names: ["unit"], lane: "performance" },
  { goals: "Review the persisted-data matrix.", names: ["persisted"], lane: "cache" },
])("runs only the explicitly requested matrix: $goals", async ({ goals, names, lane }) => {
  const harness = await reviewHarness({ files: ["src/indexer/navigation.ts"] });
  const result = await harness.run({ performance: "skip", goals });
  expect(result.timings).toEqual([]);
  expect([
    ...new Set(harness.commands.map(({ name }) => name).filter((name) => name === "unit" || name === "persisted")),
  ]).toEqual(names);
  expect(harness.prompts.has(lane)).toBe(true);
});

it.each(["parsed", "read", "stat", "sql"] as const)("times an input change when %s work falls", async (workChange) => {
  const harness = await reviewHarness({ files: ["src/agent/session-lifecycle.ts"], workChange });
  const result = await harness.run();
  expect(result.timings.map(({ operation }) => operation)).toEqual(operations);
  expect(result.skippedLanes).toEqual([]);
});

it("still verifies added work outside the timing gate", async () => {
  const harness = await reviewHarness({ files: ["src/agent/session-lifecycle.ts"], workChange: "readdir" });
  const result = await harness.run();
  expect(result.timings).toEqual([]);
  expect(harness.prompts.has("performance")).toBe(false);
  expect(result.needsAcceptance).toEqual([expect.objectContaining({ title: expect.stringContaining("adds readdir") })]);
  expect(result.clean).toBe(false);
});

it("reports blockers and work that needs acceptance separately", async () => {
  const plan = process.env.CODEGRAPH_REVIEW_EXAMPLE_PLAN;
  const example = plan
    ? json<{ fixtureAnswers: NonNullable<ReviewOptions["fixtureAnswers"]>; finding: Omit<Finding, "lane"> }>(
        fs.readFileSync(plan, "utf8"),
      )
    : undefined;
  const reviewFinding = example?.finding ?? {
    severity: "P1",
    title: "A use no longer resolves",
    location: "main.py:1:1",
    evidence: "The base resolves the name; the head does not.",
    suggestedFix: "Keep the correct declaration.",
  };
  const harness = await reviewHarness({
    changedAnswers: !example,
    files: ["src/agent/session-lifecycle.ts"],
    workChange: "readdir",
    workScenario: "no-change",
    reviewFinding,
    ...(example ? { fixtureAnswers: example.fixtureAnswers } : {}),
  });
  const args = {
    base: "origin/main",
    head: "HEAD",
    baseline: harness.baseline,
    goals:
      "1. Resolve the call inside invoke to its run parameter, not the module function.\n2. Include the call in references to the parameter, not the module function.\n3. Check reference coverage for both definitions.",
    mode: "change",
    corpora: [harness.extra],
    pinnedCorpusDir: harness.pinnedCorpusDir,
    scratch: harness.scratch,
  };
  const result = await harness.run(args);
  expect(result).toMatchObject({
    clean: false,
    blockers: [{ title: reviewFinding.title, confirmed: true }],
    needsAcceptance: [{ title: expect.stringContaining("adds readdir") }],
  });
  expect(result.report).toContain(`- NEEDS ACCEPTANCE ${result.needsAcceptance[0].fingerprint} P0`);
  if (plan) {
    const diff = result.snapshots.comparisons.find(({ kind }) => kind === "fixture-answers")?.diff;
    const prompt = harness.prompts.get("regression");
    if (!diff || !prompt) throw new Error("Missing the fixture diff or regression prompt");
    write(
      `${plan}.out.json`,
      JSON.stringify({
        root: harness.root,
        args,
        goals: promptValue(prompt, /Goal items: (\[.*?\])\. Report every item/),
        snapshotDiff: fs.readFileSync(diff, "utf8"),
        result: {
          clean: result.clean,
          blockers: result.blockers.map(({ severity, title, location }) => ({ severity, title, location })),
          answerChanges: result.answerChanges,
          needsAcceptance: result.needsAcceptance.map(({ fingerprint }) => ({ fingerprint })),
        },
        report: result.report,
      }),
    );
  }
});

it("rejects a reviewer trying to skip applicable performance", async () => {
  const harness = await reviewHarness({ files: ["src/indexer/index.ts"], skipApplicableTiming: true });
  await expect(harness.run()).rejects.toThrow("Applicable performance comparisons cannot be skipped");
  expect(harness.prompts.has("performance correction")).toBe(true);
});

it("honors a performance skip override for hot-path inputs", async () => {
  const harness = await reviewHarness({ files: ["src/indexer/index.ts"] });
  const result = await harness.run({ performance: "skip" });
  expect(result.skippedLanes.filter(({ lane }) => lane === "performance")).toEqual([
    { lane: "performance", reason: 'Disabled by performance: "skip".' },
  ]);
  expect(harness.prompts.has("performance")).toBe(false);
  expect(harness.commands.map(({ name }) => name)).not.toContain("unit");
});

it("keeps interleaved timing evidence after a Windows exit assertion", async () => {
  const harness = await reviewHarness({
    files: ["src/indexer/build-index.ts"],
    changedAnswers: true,
    realQuietCommands: true,
    timingFailure: "after-result",
  });
  const result = await harness.run({ heavyLock: harness.heavyLock });
  expect(harness.lockRuns).toEqual([
    "snapshot-batch.mjs",
    "answer-ledger.mjs",
    "answer-ledger.mjs",
    "timing-runner.mjs",
  ]);
  expect(harness.prompts.has("test-gaps")).toBe(true);
  expect(harness.prompts.has("cache")).toBe(true);
  expect(harness.commands.some(({ name }) => name === "unit")).toBe(true);
  expect(result.timings.map(({ operation }) => operation)).toEqual(operations);
  const { commands } = json<{
    commands: {
      operation: string;
      side: string;
      warmup: boolean;
      result: { holder: number; input: string; lookupSites: string[]; ms: number; nodes: number; edges: number };
    }[];
  }>(fs.readFileSync(result.timings[0].evidence, "utf8"));
  expect(new Set(commands.map(({ result }) => result.holder)).size).toBe(1);
  // Both builds look up references at the positions that the base build sampled.
  const lookups = commands.filter((command) => command.operation === "find-references");
  expect(lookups.map(({ result }) => result.lookupSites)).toEqual(Array.from({ length: 10 }, () => [harness.baseline]));
  expect(commands.find(({ operation }) => operation === "graph-build")?.result).toMatchObject({
    ms: 10,
    nodes: 1,
    edges: 0,
  });
  for (const operation of operations) {
    const measured = commands.filter((command) => command.operation === operation && !command.warmup);
    expect(measured.map(({ side }) => side)).toEqual([
      "base",
      "head",
      "head",
      "base",
      "base",
      "head",
      "head",
      "base",
      "base",
      "head",
    ]);
    const expectedInput =
      operation === "one-file-update"
        ? [
            "x = 1\n\ny = 1\n",
            "x = 1\n\ny = 1\n",
            "x = 1\n",
            "x = 1\n",
            "x = 1\n\ny = 1\n",
            "x = 1\n\ny = 1\n",
            "x = 1\n",
            "x = 1\n",
            "x = 1\n\ny = 1\n",
            "x = 1\n\ny = 1\n",
          ]
        : Array.from({ length: 10 }, () => "x = 1\n");
    expect(measured.map(({ result }) => result.input)).toEqual(expectedInput);
  }
  expect(result.timings[0].baseRoundsMs).toEqual([10, 10, 10, 10, 10]);
  expect(result.timings[0].headRoundsMs).toEqual([12, 12, 12, 12, 12]);
  expect(inspectLock(harness.heavyLock).state).toBe("free");

  const resumed = await harness.run({ heavyLock: harness.heavyLock });
  expect(resumed.timings).toEqual(result.timings);
  expect(resumed.snapshots.ledgers.map(({ cache }) => cache)).toEqual(["hit", "hit"]);
  expect(harness.lockRuns).toHaveLength(4);
}, 15_000);

it.each([
  [{ snapshotFailure: "exit" }, "fixture snapshot failed on head", "snapshot-batch.mjs"],
  [{ ledgerFailure: "exit" }, "ledger failed before replay", "answer-ledger.mjs"],
  [{ timingFailure: "other-error" }, "timing probe failed", "timing-runner.mjs"],
  [{ timingFailure: "before-result" }, "Assertion failed: !(handle->flags & UV_HANDLE_CLOSING)", "timing-runner.mjs"],
  [
    { timingFailure: "incomplete-result" },
    "Assertion failed: !(handle->flags & UV_HANDLE_CLOSING)",
    "timing-runner.mjs",
  ],
] as const)("releases the actual heavy lock after %j", async (failure, message, runner) => {
  const harness = await reviewHarness({
    files: ["src/indexer/index.ts"],
    changedAnswers: true,
    realQuietCommands: true,
    ...failure,
  });
  await expect(harness.run({ heavyLock: harness.heavyLock })).rejects.toThrow(message);
  expect(harness.lockRuns.at(-1)).toBe(runner);
  expect(inspectLock(harness.heavyLock).state).toBe("free");
});

it.each<{ gapKind: NonNullable<ReviewOptions["gapKind"]>; severity: string; file: string; goals?: string }>([
  { gapKind: "missing-consumer", severity: "P1", file: "src/indexer/navigation.ts" },
  { gapKind: "missing-parity", severity: "P1", file: "src/indexer/parsed-cache.ts" },
  { gapKind: "missing-parity", severity: "P2", file: "src/indexer/navigation.ts" },
  {
    gapKind: "missing-parity",
    severity: "P1",
    file: "src/indexer/navigation.ts",
    goals: "Compare warm results with cold.",
  },
  { gapKind: "additional-coverage", severity: "P2", file: "src/indexer/parsed-cache.ts" },
  { gapKind: "observed-regression", severity: "P0", file: "src/indexer/navigation.ts" },
])("classifies $gapKind on $file as $severity before verification", async ({ gapKind, severity, file, goals }) => {
  const harness = await reviewHarness({ files: [file], gapKind });
  const result = await harness.run({ performance: "skip", goals: goals ?? "Check the consumer behavior." });
  if (severity === "P2") {
    expect(result.clean).toBe(true);
    expect(harness.prompts.has("Verify")).toBe(false);
    expect(result.report).toContain(`MINOR ${file}:3 (test-gaps): Coverage report: ${gapKind}`);
  } else {
    expect(result.clean).toBe(false);
    expect(harness.prompts.has("Verify")).toBe(true);
    expect(result.blockers).toMatchObject([{ severity, title: `Coverage report: ${gapKind}` }]);
  }
});

it("retains a working set above 5 GiB by default and still evicts above 15 GiB", async () => {
  const harness = await reviewHarness();
  const cacheDir = path.join(harness.root, "cache");
  const cache = evidenceCache(cacheDir);
  function oldEntry(name: string, gibibytes: number, year: number) {
    const record = path.join(cache.root, "entries", name, "entry.json");
    write(record, JSON.stringify({ bytes: gibibytes * 1024 ** 3 }));
    const time = new Date(Date.UTC(year, 0, 1));
    fs.utimesSync(record, time, time);
    return record;
  }
  const oldest = oldEntry("old-snapshot", 10, 2000);
  const activeSet = oldEntry("retained-snapshot", 6, 2001);
  await harness.run();
  expect(fs.existsSync(oldest)).toBe(false);
  expect(fs.existsSync(activeSet)).toBe(true);
  await harness.run({ cacheMaxBytes: 5 * 1024 ** 3 });
  expect(fs.existsSync(activeSet)).toBe(false);
});

it("reuses snapshots and changed-answer reports with different scratch and job counts", async () => {
  const harness = await reviewHarness({ changedAnswers: true });
  const first = await harness.run();
  harness.commands.length = 0;
  const second = await harness.run({ scratch: path.join(harness.root, "second"), snapshotJobs: 4 });
  expect(second.answerChanges).toEqual(first.answerChanges);
  expect(second.snapshots.ledgers.map(({ cache }) => cache)).toEqual(["hit", "hit"]);
  expect(harness.commands).toEqual([]);
  expect(harness.logs).toContainEqual(expect.stringContaining("pinned-answers base hit, head hit"));
});

it("reuses head evidence after the commit changes without changing its tree or build", async () => {
  const harness = await reviewHarness({ changedAnswers: true });
  const first = await harness.run();
  harness.advanceHead({ sameTree: true });
  harness.commands.length = 0;
  const result = await harness.run({ scratch: path.join(harness.root, "rebased") });
  expect(result.snapshots.cache.entries["pinned-answers"].head).toMatchObject({
    key: first.snapshots.cache.entries["pinned-answers"].head.key,
    status: "hit",
  });
  expect(result.snapshots.ledgers.map(({ cache }) => cache)).toEqual(["hit", "hit"]);
  expect(harness.commands).toEqual([]);
});

function snapshotBuilds(commands: { name: string; args: string[] }[]) {
  return commands.flatMap(({ name, args }) => {
    const flag = args.indexOf("--dist");
    return flag < 0 ? [] : [[name, args[flag + 1]]];
  });
}

it("builds only head when a different head changes an unrelated script", async () => {
  const harness = await reviewHarness({ changedAnswers: true });
  const pinnedJobCounts = () =>
    harness.commands
      .filter(({ name }) => name === "answer-snapshot-corpora.mjs")
      .map(({ args }) => args[args.indexOf("--jobs") + 1]);
  const ledgerCommands = () => harness.commands.filter(({ name }) => name === "answer-ledger.mjs");
  const ledgerJobs = () => ledgerCommands().map(({ args }) => args[args.indexOf("--jobs") + 1]);
  const first = await harness.run();
  expect(pinnedJobCounts()).toEqual(["2", "2"]);
  expect(ledgerJobs()).toEqual(["6", "6"]);
  harness.advanceHead();
  write(path.join(harness.source, "scripts", "path-identity-baseline.json"), '{"different":true}\n');
  harness.commands.length = 0;
  const worker = await harness.run<{ cached: { snapshots: Record<string, { base: string; head: null }> } }>({
    snapshotKeysOnly: true,
  });
  for (const { kind, base } of first.snapshots.comparisons)
    expect(worker.cached.snapshots[kind]).toEqual({ base, head: null });
  expect(harness.commands).toEqual([]);
  const second = await harness.run({ scratch: path.join(harness.root, "next-review") });
  for (const [kind, sides] of Object.entries(first.snapshots.cache.entries)) {
    const current = second.snapshots.cache.entries[kind];
    expect(current.base).toMatchObject({ status: "hit", key: sides.base.key });
    expect(current.head).toMatchObject({ status: "stored" });
    expect(current.head.key).not.toBe(sides.head.key);
  }
  const headDist = path.join(harness.source, "dist");
  expect(snapshotBuilds(harness.commands).sort()).toEqual([
    ["answer-snapshot-corpora.mjs", headDist],
    ["answer-snapshot.mjs", headDist],
    ["graph-edge-snapshot.mjs", headDist],
  ]);
  expect(pinnedJobCounts()).toEqual(["4"]);
  expect(ledgerJobs()).toEqual(["6", "6"]);
  for (const { args } of ledgerCommands()) {
    expect(args).toEqual(expect.arrayContaining(["--cache-dir", path.join(harness.root, "cache", "answer-ledger")]));
  }
  expect(second.answerChanges).toEqual(first.answerChanges);
  expect(second.snapshots.ledgers.map(({ cache }) => cache)).toEqual(["stored", "stored"]);
});

it.each(["base", "head"] as const)("recomputes just the %s snapshots when its dist bytes change", async (side) => {
  const harness = await reviewHarness();
  const first = await harness.run();
  const dist = path.join(side === "base" ? harness.baseline : harness.source, "dist");
  write(path.join(dist, "index.js"), "// rebuilt dist\n");
  harness.commands.length = 0;
  const second = await harness.run();
  for (const [kind, sides] of Object.entries(first.snapshots.cache.entries)) {
    const current = second.snapshots.cache.entries[kind];
    const other = side === "base" ? "head" : "base";
    expect(current[side].status).toBe("stored");
    expect(current[side].key).not.toBe(sides[side].key);
    expect(current[other]).toMatchObject({ status: "hit", key: sides[other].key });
  }
  expect(snapshotBuilds(harness.commands).sort()).toEqual([
    ["answer-snapshot-corpora.mjs", dist],
    ["answer-snapshot.mjs", dist],
    ["graph-edge-snapshot.mjs", dist],
  ]);
});

it("recomputes instead of storing snapshots and reports when head is dirty", async () => {
  const harness = await reviewHarness({ changedAnswers: true });
  const clean = await harness.run();
  harness.setDirty(true);
  harness.commands.length = 0;
  const dirty = await harness.run();
  expect(dirty.snapshots.cache.entries["pinned-answers"].head).toMatchObject({ status: "uncached", key: null });
  expect(dirty.snapshots.ledgers.map(({ cache }) => cache)).toEqual(["uncached", "uncached"]);
  const headDist = path.join(harness.source, "dist");
  expect(snapshotBuilds(harness.commands)).toContainEqual(["answer-snapshot-corpora.mjs", headDist]);
  harness.commands.length = 0;
  await harness.run();
  expect(snapshotBuilds(harness.commands)).toContainEqual(["answer-snapshot-corpora.mjs", headDist]);
  harness.setDirty(false);
  const restored = await harness.run();
  expect(restored.snapshots.cache.entries["pinned-answers"].head).toMatchObject({
    status: "hit",
    key: clean.snapshots.cache.entries["pinned-answers"].head.key,
  });
});

it("does not reuse head evidence without a known build fingerprint", async () => {
  const harness = await reviewHarness();
  const first = await harness.run();
  const dist = path.join(harness.source, "dist");
  fs.symlinkSync(harness.extra, path.join(dist, "external"), process.platform === "win32" ? "junction" : "dir");
  harness.commands.length = 0;
  const result = await harness.run();
  expect(result.snapshots.cache.entries["pinned-answers"]).toMatchObject({
    base: { status: "hit", key: first.snapshots.cache.entries["pinned-answers"].base.key },
    head: { status: "uncached", key: null },
  });
  expect(snapshotBuilds(harness.commands)).toContainEqual(["answer-snapshot-corpora.mjs", dist]);
});

it("recomputes pinned answers for a new corpus revision with unchanged files", async () => {
  const harness = await reviewHarness();
  const first = await harness.run();
  harness.repinCpython();
  harness.commands.length = 0;
  const second = await harness.run();
  expect(second.snapshots.cache.entries["pinned-answers"].base.key).not.toBe(
    first.snapshots.cache.entries["pinned-answers"].base.key,
  );
  expect(snapshotBuilds(harness.commands).sort()).toEqual([
    ["answer-snapshot-corpora.mjs", path.join(harness.baseline, "dist")],
    ["answer-snapshot-corpora.mjs", path.join(harness.source, "dist")],
  ]);
});

it("invalidates only the affected snapshots when a producer input changes with the same build and tree", async () => {
  const harness = await reviewHarness();
  const first = await harness.run();
  write(path.join(harness.source, "scripts", "graph-edge-snapshot.mjs"), "// Graph record generator revision two\n");
  harness.commands.length = 0;
  const second = await harness.run();
  expect(snapshotBuilds(harness.commands).sort()).toEqual([
    ["graph-edge-snapshot.mjs", path.join(harness.baseline, "dist")],
    ["graph-edge-snapshot.mjs", path.join(harness.source, "dist")],
  ]);
  expect(second.snapshots.cache.entries["graph-edges"].base.key).not.toBe(
    first.snapshots.cache.entries["graph-edges"].base.key,
  );
});

it.each([
  { side: "base", damage: "partial-manifest" },
  { side: "base", damage: "valid-but-incomplete-file-set" },
  { side: "base", damage: "modified-record" },
  { side: "head", damage: "modified-record" },
] as const)("ignores the $damage $side snapshot and rebuilds only that side", async ({ side, damage }) => {
  const harness = await reviewHarness({ changedAnswers: true });
  const first = await harness.run();
  const pinned = first.snapshots.comparisons.find(({ kind }) => kind === "pinned-answers");
  if (!pinned) throw new Error("The first run did not produce pinned evidence");
  const manifest = path.join(path.dirname(pinned[side]), "entry.json");
  const corpus = path.join(pinned[side], "cpython.txt");
  if (damage === "partial-manifest") write(manifest, '{"format":');
  else if (damage === "valid-but-incomplete-file-set") {
    fs.rmSync(corpus);
    const record = json<{ files: { name: string; bytes: number }[]; bytes: number }>(fs.readFileSync(manifest, "utf8"));
    record.files = record.files.filter(({ name }) => name !== "cpython.txt");
    record.bytes = record.files.reduce((bytes, file) => bytes + file.bytes, 0);
    write(manifest, JSON.stringify(record));
  } else {
    write(corpus, fs.readFileSync(corpus, "utf8").replace("main.py", "modx.py"));
  }
  harness.commands.length = 0;
  const second = await harness.run();
  expect(snapshotBuilds(harness.commands)).toEqual([
    ["answer-snapshot-corpora.mjs", path.join(side === "base" ? harness.baseline : harness.source, "dist")],
  ]);
  expect(second.answerChanges).toEqual(first.answerChanges);
});

it("does not rebuild a baseline snapshot published while the next review waits for the lock", async () => {
  let publish = () => {};
  const harness = await reviewHarness({ realQuietCommands: true, beforeSnapshotLock: () => publish() });
  const args = { heavyLock: harness.heavyLock };
  const first = await harness.run(args);
  const pinned = first.snapshots.comparisons.find(({ kind }) => kind === "pinned-answers");
  if (!pinned) throw new Error("The first run did not produce pinned evidence");
  const entry = path.dirname(pinned.base);
  const pending = path.join(harness.root, "another-review");
  fs.renameSync(entry, pending);
  publish = () => fs.renameSync(pending, entry);
  harness.advanceHead();
  const second = await harness.run(args);
  expect(second.snapshots.cache.entries["pinned-answers"]).toMatchObject({
    base: { status: "hit", key: first.snapshots.cache.entries["pinned-answers"].base.key },
    head: { status: "stored" },
  });
}, 15_000);

it("reclassifies changed answers after a ledger script edit without recomputing snapshots", async () => {
  const harness = await reviewHarness({ changedAnswers: true });
  const first = await harness.run();
  write(path.join(harness.source, "scripts", "answer-ledger-classify.mjs"), "// new classification rules\n");
  harness.commands.length = 0;
  const second = await harness.run();
  expect(harness.commands.map(({ name }) => name)).toEqual(["answer-ledger.mjs", "answer-ledger.mjs"]);
  expect(second.snapshots.ledgers.map(({ key }) => key)).not.toEqual(first.snapshots.ledgers.map(({ key }) => key));
});

it("reuses ledger observations across worktrees and processes and repairs a partial cache record", async () => {
  const root = await roots.create("codegraph-replay-cache-");
  const scriptDir = fileURLToPath(new URL("../scripts/", import.meta.url));
  const checkout = path.join(root, "runner");
  for (const relative of [
    "answer-ledger.mjs",
    "answer-ledger-lib.mjs",
    "answer-ledger-classify.mjs",
    "answer-ledger-report.mjs",
    "answer-snapshot-lib.mjs",
    "benchmarks/paired-benchmark-lib.mjs",
    "snapshot-paths-lib.mjs",
    "review-evidence-cache.mjs",
  ]) {
    write(path.join(checkout, "scripts", relative), fs.readFileSync(path.join(scriptDir, relative), "utf8"));
  }
  write(
    path.join(checkout, "scripts", "answer-ledger-worker.mjs"),
    `import fs from "node:fs";
import path from "node:path";
export const TARGETS_PER_BATCH = 2;
export const SNAPSHOT_DECLARATION_ABSENT = "absent";
export async function probeBatch({ dist }, targets, _timeout, onAnswer) {
  const reason = fs.readFileSync(path.join(dist, "index.js"), "utf8");
  const unavailable = { status: "not_found", reason };
  for (const target of targets) onAnswer(target, { goto: unavailable, refs: unavailable, rename: unavailable });
}
`,
  );
  const project = path.join(root, "project");
  const targets = path.join(root, "targets.json");
  const cacheDir = path.join(root, "cache");
  write(path.join(project, "main.ts"), "export const x = 1;\n");
  write(targets, JSON.stringify([{ file: "main.ts", line: 1, column: 14 }]));
  const baseCheckout = path.join(root, "base");
  const otherBaseCheckout = path.join(root, "other-base");
  write(path.join(baseCheckout, ".gitignore"), "/dist/\n");
  runGit(baseCheckout, ["init"]);
  runGit(baseCheckout, ["add", ".gitignore"]);
  runGit(baseCheckout, ["commit", "-m", "base inputs"]);
  runGit(baseCheckout, ["worktree", "add", "--detach", otherBaseCheckout]);
  const baseDist = path.join(baseCheckout, "dist");
  const otherBaseDist = path.join(otherBaseCheckout, "dist");
  for (const dist of [baseDist, otherBaseDist]) write(path.join(dist, "index.js"), "base answer");

  function replay(head: string, baseline = baseDist) {
    const headDist = path.join(root, head, "dist");
    const out = path.join(root, "out");
    write(path.join(headDist, "index.js"), head);
    execFileSync(
      process.execPath,
      [
        path.join(checkout, "scripts", "answer-ledger.mjs"),
        "--base-dist",
        baseline,
        "--head-dist",
        headDist,
        "--root",
        project,
        "--targets",
        targets,
        "--out",
        out,
        "--cache-dir",
        cacheDir,
      ],
      { windowsHide: true },
    );
    return json<{
      summary: {
        cache: Record<"base" | "head", Record<"batch" | "secondBatch" | "solo", { hits: number; queried: number }>>;
      };
      targets: { base: object; head: object }[];
    }>(fs.readFileSync(path.join(out, "ledger.json"), "utf8"));
  }

  const first = replay("first head");
  const second = replay("second head", otherBaseDist);
  const hit = { hits: 1, queried: 0 };
  const queried = { hits: 0, queried: 1 };
  const cold = { batch: queried, secondBatch: queried, solo: queried };
  const warm = { batch: hit, secondBatch: hit, solo: hit };
  expect(first.summary.cache.base).toEqual(cold);
  expect(second.summary.cache).toEqual({ base: warm, head: cold });
  expect(second.targets[0].base).toEqual(first.targets[0].base);
  expect(second.targets[0].head).not.toEqual(first.targets[0].head);

  const batch = path.join(cacheDir, "targets", "batch");
  const file = fs
    .readdirSync(batch)
    .find((name) => fs.readFileSync(path.join(batch, name), "utf8").includes("base answer"));
  if (!file) throw new Error("Missing baseline query cache entry");
  write(path.join(batch, file), JSON.stringify({ key: path.basename(file, ".json") }));
  const repaired = replay("second head");
  expect(repaired.summary.cache).toEqual({ base: { ...warm, batch: queried }, head: warm });
  expect(repaired.targets).toEqual(second.targets);
  write(path.join(otherBaseCheckout, "dirty.ts"), "let dirty = 1;\n");
  const dirty = replay("second head", otherBaseDist);
  expect(dirty.summary.cache.base).toEqual(cold);
  expect(dirty.targets).toEqual(second.targets);
});

it("imports standalone worker reports using keys obtained without running a review or building snapshots", async () => {
  const harness = await reviewHarness({ changedAnswers: true });
  const keys = await harness.run<{
    snapshots: Record<string, { head: string }>;
    ledgers: Record<string, string>;
  }>({ snapshotKeysOnly: true });
  expect(harness.commands).toEqual([]);
  expect(harness.prompts.size).toBe(0);
  const pinned = path.join(harness.root, "worker-pinned");
  write(path.join(pinned, "cpython.txt"), 'goto main.py:1:1 "x" -> not_found\n');
  for (const other of ["hono", "humanizer"]) write(path.join(pinned, `${other}.txt`), "# Unchanged\n");
  const ledger = path.join(harness.root, "worker-ledger");
  write(path.join(ledger, "ledger.json"), harness.ledgerContents);
  write(path.join(ledger, "summary.md"), "# Worker ledger\n");
  write(path.join(ledger, "cache", "query.json"), "Standalone query cache is not an output");
  const imported = await harness.run({
    priorSnapshots: [
      { dir: pinned, key: keys.snapshots["pinned-answers"].head },
      { dir: ledger, key: keys.ledgers["pinned-answers"] },
    ],
  });
  expect(imported.snapshots.cache.entries["pinned-answers"].head.status).toBe("prior");
  expect(imported.snapshots.ledgers.map(({ cache }) => cache)).toEqual(["stored", "prior"]);
  expect(imported.answerChanges).toMatchObject({ added: 2, removed: 2 });
  expect(fs.readdirSync(path.dirname(imported.snapshots.ledgers[1].ledger)).sort()).toEqual([
    "ledger.json",
    "summary.md",
  ]);
  expect(harness.commands.filter(({ name }) => name === "answer-snapshot-corpora.mjs")).toEqual([
    expect.objectContaining({ args: expect.arrayContaining(["--dist", path.join(harness.baseline, "dist")]) }),
  ]);
  expect(harness.commands.filter(({ name }) => name === "answer-ledger.mjs")).toEqual([
    expect.objectContaining({ args: expect.not.arrayContaining(["--corpus-dir"]) }),
  ]);
});

it("keeps answer evidence but does not repeat completed cache and timing work for a test-only fix", async () => {
  const harness = await reviewHarness({ files: ["src/indexer/build-index.ts"], fixFiles: ["tests/goto.test.ts"] });
  const priorResult = path.join(harness.root, "earlier.json");
  write(priorResult, JSON.stringify(await harness.run()));
  harness.advanceHead({ sameTree: true });
  harness.commands.length = 0;
  harness.prompts.clear();
  const result = await harness.run({ mode: "fixes", priorHead: headCommit, priorResult });
  expect(result.clean).toBe(true);
  expect(result.timings).toEqual([]);
  expect(result.snapshots.comparisons.map(({ kind }) => kind)).toEqual([
    "fixture-answers",
    "pinned-answers",
    "graph-edges",
  ]);
  expect(harness.prompts.has("cache")).toBe(false);
  expect(harness.commands).toEqual([]);
  expect(result.report).toContain("the fix changes no timing input");
  expect(result.report).toContain("Persisted-data matrix skipped:");
});

it("rechecks the unfinished cache lane and unprobed goals from an incomplete first review", async () => {
  const harness = await reviewHarness({ files: ["src/indexer/navigation.ts"], fixFiles: ["tests/goto.test.ts"] });
  const priorResult = path.join(harness.root, "incomplete.json");
  write(
    priorResult,
    JSON.stringify({
      snapshots: { commits: { base: baseCommit, head: headCommit } },
      blockers: [],
      incompleteLanes: [{ lane: "cache" }],
      unprobedGoals: [{ id: "goal-2", text: "Compare the changed reference site.", owners: ["regression"] }],
    }),
  );
  harness.advanceHead();
  const result = await harness.run({ mode: "fixes", priorHead: headCommit, priorResult, performance: "skip" });
  expect(result.clean).toBe(true);
  expect(harness.prompts.has("cache")).toBe(true);
  expect(result.report).toContain("Full scope required for prior incomplete lanes: cache, regression");
  expect(result.report).toContain("goal-2 by regression");
});

it("does not bypass a prior unaccepted matrix result during a test-only fix", async () => {
  const harness = await reviewHarness({
    files: ["src/indexer/navigation.ts"],
    fixFiles: ["tests/goto.test.ts"],
    workChange: "readdir",
  });
  const priorResult = path.join(harness.root, "waiting-for-acceptance.json");
  write(
    priorResult,
    JSON.stringify({
      snapshots: { commits: { base: baseCommit, head: headCommit } },
      blockers: [],
      incompleteLanes: [],
      needsAcceptance: [{ lane: "performance" }],
    }),
  );
  harness.advanceHead();
  const result = await harness.run({ mode: "fixes", priorHead: headCommit, priorResult, performance: "skip" });
  expect(result.clean).toBe(false);
  expect(result.needsAcceptance).toMatchObject([{ title: expect.stringContaining("adds readdir") }]);
});

it("reruns earlier blockers on the new base after a semantic conflict fix", async () => {
  const file = "src/indexer/build-index.ts";
  const harness = await reviewHarness({ files: [file], fixFiles: [file, "src/cli/help.ts"] });
  const priorResult = path.join(harness.root, "before-merge.json");
  write(
    priorResult,
    JSON.stringify({
      snapshots: { commits: { base: "e".repeat(40), head: headCommit } },
      blockers: [
        {
          lane: "cache",
          severity: "P0",
          title: "Stale answers after an edit",
          location: `${file}:1`,
          evidence: "Warm produced the old location",
          suggestedFix: "Invalidate the changed input",
        },
      ],
      incompleteLanes: [],
    }),
  );
  harness.advanceHead();
  const result = await harness.run({ mode: "fixes", priorHead: headCommit, priorResult, performance: "skip" });
  expect(result.clean).toBe(true);
  expect(result.report).toContain("1 files changed since; prior blockers fixed 1/1");
  expect(result.report).toContain("because the prior base is different or unknown");
  expect(harness.commands.some(({ name }) => name === "persisted")).toBe(true);
});

it("does not assume prior coverage when the first review produced no result", async () => {
  const harness = await reviewHarness();
  harness.advanceHead();
  const result = await harness.run({ mode: "fixes", priorHead: headCommit });
  expect(harness.prompts.has("regression")).toBe(true);
  expect(harness.prompts.has("cache")).toBe(true);
  expect(result.report).toContain(
    "Full scope required for prior incomplete lanes: regression, test-gaps, cache, performance",
  );
});

it("tells every lane and the verifier to compile third-party code only in the sandbox", async () => {
  const harness = await reviewHarness({
    files: ["src/indexer/index.ts"],
    reviewFinding: {
      severity: "P1",
      title: "A use no longer resolves",
      location: "main.py:1:1",
      evidence: "The base resolves the name; the head does not.",
      suggestedFix: "Keep the correct declaration.",
    },
  });
  harness.advanceHead();
  await harness.run({ mode: "fixes", priorHead: headCommit });
  const labels = ["regression", "test-gaps", "cache", "performance", "Verify"];
  expect([...harness.prompts.keys()]).toEqual(expect.arrayContaining(labels));
  for (const label of labels) {
    const prompt = harness.prompts.get(label) ?? "";
    expect(prompt, label).toContain("never built, checked, tested or run on the host or in WSL");
    expect(prompt, label).toContain("npm run corpus:compile -- <go|rust> <tree>");
  }
});

it("rejects a prior key after the corpus file set changes and rebuilds both pinned outputs", async () => {
  const harness = await reviewHarness({ changedAnswers: true });
  const { snapshots } = await harness.run();
  const pinned = snapshots.comparisons.find(({ kind }) => kind === "pinned-answers");
  if (!pinned) throw new Error("The first run did not produce pinned evidence");
  const key = snapshots.cache.entries["pinned-answers"].head.key;
  write(path.join(harness.cpython, "new.py"), "x = 2\n");
  harness.commands.length = 0;
  const result = await harness.run({ priorSnapshots: [{ dir: pinned.head, key }] });
  expect(result.snapshots.cache.entries["pinned-answers"]).toMatchObject({
    base: { status: "stored" },
    head: { status: "stored" },
  });
  expect(result.snapshots.cache.entries["pinned-answers"].head.key).not.toBe(key);
  expect(result.snapshots.cache.entries["fixture-answers"].head.status).toBe("hit");
  expect(harness.commands.filter(({ name }) => name === "answer-snapshot-corpora.mjs")).toHaveLength(2);
  expect(harness.logs).toContainEqual(expect.stringContaining(`key mismatch for ${pinned.head}: ${key}`));
});

it("recomputes a matching prior snapshot whose output files are missing", async () => {
  const harness = await reviewHarness();
  const { snapshots } = await harness.run();
  const key = snapshots.cache.entries["pinned-answers"].head.key;
  const incomplete = path.join(harness.root, "prebuilt");
  write(path.join(incomplete, "cpython.txt"), "# Missing Hono and Humanizer\n");
  const result = await harness.run({
    cacheDir: path.join(harness.root, "separate-cache"),
    priorSnapshots: [{ dir: incomplete, key }],
  });
  expect(result.snapshots.cache.entries["pinned-answers"].head.status).toBe("stored");
  expect(harness.logs).toContainEqual(expect.stringContaining("the output file set does not match; recomputing."));
});

it.each(["timeout", "recovered-batch"] as const)(
  "does not reuse a ledger report with a %s failure",
  async (failure) => {
    const harness = await reviewHarness({ changedAnswers: true, ledgerQueryFailure: failure });
    const first = await harness.run();
    expect(first.snapshots.ledgers.map(({ cache }) => cache)).toEqual(["uncached", "uncached"]);
    harness.commands.length = 0;
    const second = await harness.run();
    expect(second.snapshots.ledgers.map(({ cache }) => cache)).toEqual(["uncached", "uncached"]);
    expect(harness.commands.map(({ name }) => name)).toEqual(["answer-ledger.mjs", "answer-ledger.mjs"]);
  },
);

it("passes review settings through codegraph-fix and never reports a budget-limited review ready", async () => {
  const harness = await reviewHarness({
    files: ["src/indexer/cache.ts"],
    timeout: "adapter",
    checkpointSeverity: "P2",
    realQuietCommands: true,
  });
  const { root, baseline, source, extra, pinnedCorpusDir, heavyLock } = harness;
  const reviewSettings = {
    laneBudgetSeconds: { regression: 7 },
    extraCorpusSampleSize: 17,
    extraCorpusSeed: "fixed",
    performance: "skip",
    cache: "force",
    heavyLock,
    priorSnapshots: [{ dir: path.join(root, "prebuilt"), key: "stale" }],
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
    expect(args.cache).toBe("force");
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
  expect(harness.lockRuns).toEqual(["snapshot-batch.mjs"]);
  expect(harness.logs).toContainEqual(expect.stringContaining("Prior snapshot key mismatch"));
});
