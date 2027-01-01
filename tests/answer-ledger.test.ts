import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { classifyAnswerPair, collectOracleEvidence } from "../scripts/answer-ledger-classify.mjs";
import {
  answerCacheKey,
  diffSnapshotTargets,
  distIdentity,
  ledgerInputs,
  targetCache,
} from "../scripts/answer-ledger-lib.mjs";
import { boundLedgerRow, REPORT_LIST_LIMIT } from "../scripts/answer-ledger-report.mjs";
import { inspectLock } from "../scripts/maintainer/merge-pr-runtime.mjs";
import { createTempRootRegistry } from "./helpers/filesystem.js";

const roots = createTempRootRegistry();
afterEach(() => roots.cleanup());
const dist = path.resolve("dist");

function runLedger(out: string, args: string[], script = "scripts/answer-ledger.mjs", env: NodeJS.ProcessEnv = {}) {
  execFileSync(process.execPath, [script, "--base-dist", dist, "--head-dist", dist, "--out", out, ...args], {
    encoding: "utf8",
    env: { ...process.env, ...env },
    windowsHide: true,
  });
  return JSON.parse(fs.readFileSync(path.join(out, "ledger.json"), "utf8"));
}

function sorted(...records: string[]) {
  return records.sort().join("\n") + "\n";
}

/**
 * Runs the ledger with this checkout's build as a standalone build. The ledger does not cache answers of a Git checkout
 * with uncommitted changes, and the release job edits the package versions before it runs this suite.
 */
function runStandaloneLedger(out: string, args: string[]) {
  return runLedger(out, args, undefined, { GIT_DIR: path.join(out, "no-git-directory") });
}

type Site = {
  file: string;
  range: { start: { line: number; column: number }; end: { line: number; column: number } };
};

function site(line: number, column = 1): Site {
  return { file: "main.py", range: { start: { line, column }, end: { line, column: column + 1 } } };
}

function answer({
  lines = [1, 2],
  edits = lines,
  state = "complete",
  safe = true,
}: { lines?: number[]; edits?: number[]; state?: string; safe?: boolean } = {}) {
  return {
    goto: { status: "ok", language: "python", definition: site(1) },
    refs: { status: "ok", coverage: { state }, sites: lines.map((line) => site(line)) },
    rename: { status: "ok", safe, edits: edits.map((line) => ({ ...site(line), oldText: "x", newText: "next" })) },
  };
}

describe("answer ledger inputs", () => {
  it("selects changed goto and ref targets, including range, Unicode name and site-only changes", () => {
    const identity = 'sample -> data/main.py:2:3-2:5 variable "caf\\u{e9}"';
    const ref = `refs ${identity} -> ok count=1`;
    const originalSite = `ref ${identity} -> sample -> data/use.py:3:1-3:3 order=0`;
    const newSite = `ref ${identity} -> sample -> data/use.py:4:5-4:7 order=0`;
    const unchanged = 'refs same.py:2:1-2:2 variable "x" -> ok count=0';
    const goto = 'goto folder/a\\u{e9}.py:1:2 "x" ->';
    const removed = 'refs former.py:8:1-8:2 variable "f" -> not_found';
    const added = 'refs added.py:3:1-3:2 variable "g" -> ok count=0';
    const before = sorted(ref, originalSite, originalSite, unchanged, `${goto} ok`, removed);
    const after = sorted(ref, originalSite, newSite, unchanged, `${goto} not_found`, added).replaceAll("\n", "\r\n");
    const diff = diffSnapshotTargets(before, after, true);
    expect(diff.changed).toEqual(
      expect.arrayContaining([
        { file: "folder/a\u00e9.py", line: 1, column: 2 },
        {
          file: "sample -> data/main.py",
          line: 2,
          column: 3,
          declaration: { name: "caf\u00e9", kind: "variable", endLine: 2, endColumn: 5 },
        },
        {
          file: "added.py",
          line: 3,
          column: 1,
          declaration: { name: "g", kind: "variable", endLine: 3, endColumn: 2 },
        },
        {
          file: "former.py",
          line: 8,
          column: 1,
          declaration: { name: "f", kind: "variable", endLine: 8, endColumn: 2 },
        },
      ]),
    );
    expect(diff.changed).toHaveLength(4);
    expect(diff.unchanged.map((target) => target.file)).toEqual(["same.py"]);
    expect(diffSnapshotTargets(before, before)).toEqual({ changed: [], unchanged: [] });
  });

  it("samples only unchanged declarations and selects reproducibly", async () => {
    const baseAnswers = await roots.create("cg-ledger-base-");
    const headAnswers = await roots.create("cg-ledger-head-");
    const out = await roots.create("cg-ledger-output-");
    const refs = [1, 2, 3].map((line) => `refs main.py:${line}:1-${line}:2 variable "x" -> ok count=0`);
    const goto = 'goto main.py:1:1 "x" ->';
    fs.writeFileSync(path.join(baseAnswers, "python.txt"), sorted(...refs, `${goto} ok`));
    fs.writeFileSync(path.join(headAnswers, "python.txt"), sorted(...refs, `${goto} not_found`));
    const options = {
      baseAnswers,
      headAnswers,
      out,
      cacheDir: path.join(out, "cache"),
      baseDist: dist,
      headDist: dist,
      sample: 0,
    };
    expect(ledgerInputs(options).entries.map(({ target }) => target.line)).toEqual([1]);
    const { entries: sample } = ledgerInputs({ ...options, sample: 1 });
    expect(sample.map(({ selection }) => selection)).toEqual(["changed", "sample"]);
    expect([2, 3]).toContain(sample[1].target.line);
    expect(ledgerInputs({ ...options, sample: 1 }).entries).toEqual(sample);
  });

  it("gives each project a replay budget without taking it from a small neighbor", async () => {
    const baseAnswers = await roots.create("cg-ledger-cap-base-");
    const headAnswers = await roots.create("cg-ledger-cap-head-");
    const out = await roots.create("cg-ledger-cap-out-");
    for (const [project, ext, count] of [
      ["go", "go", 2],
      ["python", "py", 3],
    ] as const) {
      const records = (status: string) =>
        sorted(...Array.from({ length: count }, (_, i) => `goto main.${ext}:${i + 1}:1 "x" -> ${status}`));
      fs.writeFileSync(path.join(baseAnswers, `${project}.txt`), records("ok"));
      fs.writeFileSync(path.join(headAnswers, `${project}.txt`), records("not_found"));
    }
    const { entries, coverage } = ledgerInputs({
      baseAnswers,
      headAnswers,
      out,
      cacheDir: path.join(out, "cache"),
      baseDist: dist,
      headDist: dist,
      sample: 0,
      maxTargets: 2,
    });
    expect(entries.map(({ project }) => project.label)).toEqual([
      "tests/samples/go",
      "tests/samples/go",
      "tests/samples/python",
      "tests/samples/python",
    ]);
    expect(coverage).toEqual([
      { project: "tests/samples/python", asked: 2, changed: 3, omittedByKind: { "goto-lost": 1 } },
    ]);
  });

  it("reuses answers but invalidates them on dist bytes, corpus content, or timeout changes", async () => {
    const root = await roots.create("cg-ledger-project-");
    const out = await roots.create("cg-ledger-cache-");
    const targets = path.join(out, "positions.json");
    const report = path.join(out, "report");
    // Scratch paths must be outside both the dist's checkout and the source project.
    const buildRoot = await roots.create("cg-ledger-build-");
    const buildDist = path.join(buildRoot, "dist");
    fs.mkdirSync(buildDist);
    const program = path.join(buildDist, "index.js");
    const source = path.join(root, "main.py");
    fs.writeFileSync(program, "export const version = 1;\n");
    fs.writeFileSync(source, "x = 1\n");
    fs.writeFileSync(targets, JSON.stringify([{ file: "main.py", line: 1, column: 1 }]));
    const options = {
      root,
      targets,
      out: report,
      cacheDir: path.join(report, "cache"),
      baseDist: buildDist,
      headDist: buildDist,
    };
    const [{ revision, target }] = ledgerInputs(options).entries;
    const build = await distIdentity(buildDist);
    const cache = targetCache(options.cacheDir);
    const key = answerCacheKey(build, revision, target, 30_000, "solo", undefined);
    const value = { batch: answer() };
    cache.write(key, value);
    expect(cache.read(key)).toEqual(value);
    expect(cache.read(answerCacheKey(build, revision, target, 10_000, "solo", undefined))).toBeUndefined();
    const batch = answerCacheKey(build, revision, target, 30_000, "batch", "ordered-companions");
    cache.write(batch, { batch: answer({ lines: [3] }) });
    expect(cache.read(key)).toEqual(value);
    expect(
      cache.read(answerCacheKey(build, revision, target, 30_000, "secondBatch", "ordered-companions")),
    ).toBeUndefined();
    expect(
      cache.read(answerCacheKey(build, revision, target, 30_000, "batch", "different-companions")),
    ).toBeUndefined();
    fs.writeFileSync(program, "export const version = 2;\n");
    const newBuild = await distIdentity(buildDist);
    expect(cache.read(answerCacheKey(newBuild, revision, target, 30_000, "solo", undefined))).toBeUndefined();
    fs.writeFileSync(source, "x = 2\n");
    const [edited] = ledgerInputs(options).entries;
    expect(cache.read(answerCacheKey(build, edited.revision, target, 30_000, "solo", undefined))).toBeUndefined();
  });
});

describe("answer ledger classification", () => {
  it("separates conservative losses, candidate regressions, and failed queries", () => {
    const complete = answer();
    expect(classifyAnswerPair(complete, answer({ state: "partial" }))).toEqual({
      class: "conservative-loss",
      rule: "coverage-downgrade-sites-kept",
    });
    expect(classifyAnswerPair(complete, answer({ safe: false }))).toEqual({
      class: "conservative-loss",
      rule: "rename-now-unsafe-edits-kept",
    });
    expect(classifyAnswerPair(complete, answer({ lines: [1] }))).toEqual({
      class: "unclear",
      rule: "candidate-regression-complete-references-drop-site",
    });
    expect(classifyAnswerPair(complete, answer({ edits: [1] }))).toEqual({
      class: "unclear",
      rule: "candidate-regression-safe-rename-drops-edit",
    });
    expect(
      classifyAnswerPair(complete, { ...complete, goto: { ...complete.goto, provenance: { confidence: "low" } } }),
    ).toEqual({
      equivalence: "metadata-only",
    });
    expect(classifyAnswerPair(complete, { ...complete, rename: { ...complete.rename, status: "timeout" } })).toEqual({
      class: "unclear",
      rule: "rename-query-failed",
    });
  });

  it("treats a proven reanchor as equivalent only when reference and edit sites stay the same", () => {
    const before = answer();
    const after = { ...before, goto: { ...before.goto, definition: site(2) } };
    const sites = { correct: ["main.py:1:1", "main.py:2:1"], wrong: [], missing: [] };
    const evidence = { goto: "right", refs: sites, rename: sites };
    expect(classifyAnswerPair(before, after, { status: "ok", base: evidence, head: evidence })).toEqual({
      equivalence: "python-lexical-reanchor-sites-kept",
    });
    expect(
      classifyAnswerPair(before, after, { status: "ok", base: evidence, head: { ...evidence, goto: "wrong" } }),
    ).toEqual({
      class: "regression",
      rule: "python-loses-correct-goto",
    });
  });

  it("uses proof of an added or removed wrong site rather than counting missing sites alone", () => {
    const good = answer({ state: "partial", safe: false });
    const bad = answer({ lines: [1, 2, 3], state: "partial", safe: false });
    const correct = { correct: ["main.py:1:1", "main.py:2:1"], wrong: [], missing: [] };
    const wrong = { ...correct, wrong: ["main.py:3:1"] };
    const proven = { goto: "right", refs: correct, rename: correct };
    const defect = { ...proven, refs: wrong };
    expect(classifyAnswerPair(good, bad, { status: "ok", base: proven, head: defect })).toEqual({
      class: "regression",
      rule: "python-refs-adds-wrong-site",
    });
    expect(classifyAnswerPair(bad, good, { status: "ok", base: defect, head: proven })).toEqual({
      class: "fix",
      rule: "python-refs-removes-wrong-site",
    });
    expect(classifyAnswerPair(good, bad, { status: "unavailable" })).toEqual({
      class: "unclear",
      rule: "python-oracle-unavailable",
    });
    const renameRejected = { ...bad, rename: { ...bad.rename, status: "error" } };
    const unavailableRename = { ...defect, rename: null };
    expect(classifyAnswerPair(good, renameRejected, { status: "ok", base: proven, head: unavailableRename })).toEqual({
      class: "regression",
      rule: "python-refs-adds-wrong-site",
    });
    expect(classifyAnswerPair(renameRejected, good, { status: "ok", base: unavailableRename, head: proven })).toEqual({
      class: "fix",
      rule: "python-refs-removes-wrong-site",
    });
  });
});

const python = spawnSync("python3", ["--version"], { encoding: "utf8", windowsHide: true });

const noPython = python.error && "code" in python.error && python.error.code === "ENOENT";

type Anchor = [line: number, column: number];
type FakeDefinition = Site & { localName: string; kind: string };
type FakeBuild = { dist: string; answers: string };

function fakeDefinition(anchor: Anchor, name: string, kind: string): FakeDefinition {
  const { file, range } = site(...anchor);
  range.end.column = range.start.column + name.length;
  return { file, range, localName: name, kind };
}

async function fakeSnapshotReplay(source: string) {
  const checkout = await roots.create("cg-ledger-fixture-");
  const scratch = await roots.create("cg-ledger-replay-");
  const project = path.join(checkout, "tests", "samples", "python");
  fs.mkdirSync(project, { recursive: true });
  fs.mkdirSync(path.join(checkout, "tests", "edge-corpus"));
  fs.writeFileSync(path.join(project, "main.py"), source);
  for (const file of [
    "answer-ledger.mjs",
    "answer-ledger-classify.mjs",
    "answer-ledger-report.mjs",
    "answer-ledger-lib.mjs",
    "answer-ledger-python.py",
    "answer-ledger-worker.mjs",
    "answer-snapshot-lib.mjs",
    "benchmarks/paired-benchmark-lib.mjs",
    "maintainer/heavy-lock.mjs",
    "maintainer/merge-pr-lib.mjs",
    "maintainer/merge-pr-runtime.mjs",
    "review-evidence-cache.mjs",
    "snapshot-paths-lib.mjs",
  ]) {
    const target = path.join(checkout, "scripts", file);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.copyFileSync(path.resolve("scripts", file), target);
  }
  const script = path.join(checkout, "scripts", "answer-ledger.mjs");
  const cache = path.join(scratch, "cache");

  function build(
    label: string,
    definitions: FakeDefinition[],
    bindings: Record<string, string>,
    references: Record<string, Anchor[]>,
    snapshot: string,
    language = "python",
    beforeGoto = "",
    beforeRefs = "",
  ): FakeBuild {
    const answers = path.join(scratch, label, "answers");
    const dist = path.join(scratch, label, "dist");
    fs.mkdirSync(answers, { recursive: true });
    fs.mkdirSync(dist, { recursive: true });
    fs.writeFileSync(path.join(answers, "python.txt"), snapshot);
    fs.writeFileSync(path.join(dist, "package.json"), '{"type":"module"}');
    fs.writeFileSync(
      path.join(dist, "index.js"),
      `
import { appendFileSync } from "node:fs";
import { inspectLock } from ${JSON.stringify(new URL("../scripts/maintainer/merge-pr-runtime.mjs", import.meta.url).href)};
const position = ({ line, column }) => line + ":" + column;
const definitions = ${JSON.stringify(definitions)};
const byPosition = new Map(definitions.map((def) => [position(def.range.start), def]));
const bindings = ${JSON.stringify(bindings)};
const references = ${JSON.stringify(references)};
const seen = new Set();
const identity = (file) => file;
export const isNativeTreeSitterAvailable = () => true;
export const isUnsupportedParserInputError = () => false;
export const isSyntaxProjectionLimitError = () => false;
export const supportForFile = () => ({ id: ${JSON.stringify(language)} });
export const fileIdentityKey = identity;
export const resolveFilePathFromRoot = (_root, file) => file;
export const resolveAgentSnapshotFile = (_snapshot, file) => file;
export const toProjectRelativePath = (_root, file) => file;
export const symbolId = (def) => position(def.range.start);
export const createAgentSession = () => ({
  loadProject: async () => ({
    index: { byFile: new Map([["main.py", { locals: definitions }]]) },
  }),
});
export function goToDefinition(_index, request) {
  const key = position(request);
  seen.add(key);
  ${beforeGoto}
  const definition = byPosition.get(bindings[key] ?? key);
  return definition ? { status: "ok", definition } : { status: "not_found" };
}
function sites(def) {
  return references[symbolId(def)].map(([line, column]) => ({
    file: def.file,
    range: { start: { line, column }, end: { line, column: column + def.localName.length } },
  }));
}
export function findReferences(index, request) {
  let definition = request.def ?? goToDefinition(index, request).definition;
  ${beforeRefs}
  if (!definition) return { status: "not_found" };
  return { status: "ok", definition, referenceCoverage: { state: "complete" }, references: sites(definition) };
}
export function previewRenameInSnapshot(_snapshot, { handle, newName }) {
  const def = byPosition.get(handle);
  return {
    target: { ...def, location: def },
    safe: true,
    edits: sites(def).map((site) => ({ ...site, oldText: def.localName, newText: newName })),
  };
}
`,
    );
    for (const file of [
      "agent.js",
      "agent/normalize.js",
      "indexer/parsed-cache.js",
      "indexer/parse-context.js",
      "languages/file-prep.js",
      "util/paths.js",
    ]) {
      const target = path.join(dist, file);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, `export * from "${file.includes("/") ? ".." : "."}/index.js";\n`);
    }
    return { dist, answers };
  }

  function replay(label: string, before: FakeBuild, after: FakeBuild, ...args: string[]) {
    return runLedger(
      path.join(scratch, label),
      [
        "--base-dist",
        before.dist,
        "--head-dist",
        after.dist,
        "--base-answers",
        before.answers,
        "--head-answers",
        after.answers,
        "--cache-dir",
        cache,
        ...args,
      ],
      script,
    );
  }

  function summary(label: string) {
    return fs.readFileSync(path.join(scratch, label, "summary.md"), "utf8");
  }

  return { build, replay, summary };
}

async function confirmationFixture(count: number, beforeGoto: string) {
  const { build, replay, summary } = await fakeSnapshotReplay("x = 1\ny = 2\n");
  const definitions = [fakeDefinition([1, 1], "x", "variable"), fakeDefinition([2, 1], "y", "variable")];
  const references: Record<string, Anchor[]> = { "1:1": [[1, 1]], "2:1": [[2, 1]] };
  const columns = Array.from({ length: count }, (_, i) => i + 10);
  const bindings = Object.fromEntries(columns.map((column) => [`1:${column}`, "1:1"]));
  const snapshot = (result: string) => sorted(...columns.map((column) => `goto main.py:1:${column} "x" -> ${result}`));
  const base = build("base", definitions, bindings, references, snapshot("ok"), "fixture");
  const head = build("head", definitions, bindings, references, snapshot("not_found"), "fixture", beforeGoto);
  return { replay: (label: string, ...args: string[]) => replay(label, base, head, "--jobs", "4", ...args), summary };
}

it("replays rare stored changes, counts the omitted targets, and releases the lock between phases", async () => {
  const fake = await fakeSnapshotReplay("x = 1\ny = 2\n");
  const scratch = await roots.create("cg-ledger-turn-proof-");
  const lock = path.join(scratch, "heavy.lock");
  const tickets = path.join(scratch, "tickets.txt");
  const first = 'main.py:1:1-1:2 variable "x"';
  const second = 'main.py:2:1-2:2 variable "y"';
  const most = Array.from({ length: 8 }, (_, i) => `goto main.py:1:${i + 11} "x" -> `);
  const gained = 'goto main.py:1:21 "x" -> ';
  const moved = 'goto main.py:1:22 "x" -> ';
  const coverage = (state: string) =>
    `refs ${first} -> ok ${first} coverage=${state} scope=indexed_candidates reasons=[] affected=[] count=1`;
  const reference = (column: number) => `ref ${second} -> main.py:2:${column}-2:${column + 1} order=0`;
  const definitions = [fakeDefinition([1, 1], "x", "variable"), fakeDefinition([2, 1], "y", "variable")];
  const references: Record<string, Anchor[]> = { "1:1": [[1, 1]], "2:1": [[2, 1]] };
  const base = fake.build(
    "base",
    definitions,
    {},
    references,
    sorted(
      ...most.map((prefix) => `${prefix}ok ${first}`),
      `${gained}not_found`,
      `${moved}ok ${first}`,
      coverage("complete"),
      reference(2),
    ),
    "fixture",
  );
  const head = fake.build(
    "head",
    definitions,
    {},
    references,
    sorted(
      ...most.map((prefix) => `${prefix}not_found`),
      `${gained}ok ${first}`,
      `${moved}ok ${second}`,
      coverage("partial"),
      reference(3),
    ),
    "fixture",
    `const [holder] = inspectLock(${JSON.stringify(lock)}).holders;
    if (holder?.mode === "shared") appendFileSync(${JSON.stringify(tickets)}, holder.id + "\\n");`,
  );
  const locked = fake.replay("locked", base, head, "--max-targets", "5", "--heavy-lock", lock);
  const coverageResult = {
    project: "tests/samples/python",
    asked: 5,
    changed: 12,
    message: "asked 5 of 12 changed answers in tests/samples/python",
    omittedByKind: { "goto-lost": 7 },
  };
  expect(locked.summary.replayCoverage).toEqual([coverageResult]);
  expect(fake.summary("locked")).toContain(coverageResult.message);
  expect(fake.summary("locked")).toContain("| goto-lost | 7 |");
  expect(locked.targets.map(({ target }: { target: { column: number } }) => target.column)).toEqual([
    expect.any(Number),
    21,
    22,
    1,
    1,
  ]);
  expect(locked.targets[0].target.column).toBeGreaterThanOrEqual(11);
  expect(locked.targets[0].target.column).toBeLessThanOrEqual(18);
  expect(new Set(fs.readFileSync(tickets, "utf8").trim().split("\n")).size).toBe(3);
  expect(inspectLock(lock).state).toBe("free");
  const repeat = fake.replay("repeat", base, head, "--max-targets", "5");
  expect(repeat.targets).toEqual(locked.targets);
  const all = fake.replay("all", base, head, "--max-targets", "0");
  expect(all.targets).toHaveLength(12);
  expect(all.summary.replayCoverage).toBeUndefined();
}, 20_000);

it("resolves a companion-dependent answer with solo replay and keeps other confirmations batched", async () => {
  const fake = await confirmationFixture(
    42,
    'if (request.column === 51 && seen.size > 21) return { status: "ok", definition: definitions[1] };',
  );
  const measured = fake.replay("batch-confirmation");
  expect(measured.summary.confirmation).toEqual({
    base: { secondBatch: 2, solo: 0, sample: 40 },
    head: { secondBatch: 1, solo: 1, sample: 40 },
  });
  expect(measured.summary.fallback).toBe(false);
  expect(measured.targets[41]).toMatchObject({
    target: { column: 51 },
    confirmation: { head: "solo" },
    batch: { head: { goto: { definition: { name: "y" } } } },
    secondBatch: { head: { goto: { definition: { name: "x" } } } },
    head: { goto: { definition: { name: "x" } } },
  });
  const warm = fake.replay("warm");
  expect(warm.summary.cache.head.secondBatch).toEqual({ hits: 42, queried: 0 });
  expect(warm.targets).toEqual(measured.targets);

  const legacy = fake.replay("solo-all", "--solo-all");
  expect(legacy.summary.cache.base).toEqual({
    batch: { hits: 42, queried: 0 },
    secondBatch: { hits: 0, queried: 0 },
    solo: { hits: 40, queried: 2 },
  });
  expect(legacy.summary.confirmation.head).toEqual({ secondBatch: 0, solo: 42, sample: 0 });
  type AnswerRow = { base: object; head: object; classification: object };
  const outcomes = ({ targets }: { targets: AnswerRow[] }) =>
    targets.map(({ base, head, classification }) => ({ base, head, classification }));
  expect(outcomes(legacy)).toEqual(outcomes(measured));
}, 30_000);

it("falls back on both builds when a sampled solo answer disagrees with two agreeing batches", async () => {
  const fake = await confirmationFixture(45, 'if (seen.size > 1) return { status: "ok", definition: definitions[1] };');
  const measured = fake.replay("sample-mismatch");
  expect(measured.summary.confirmation).toEqual({
    base: { secondBatch: 0, solo: 5, sample: 40 },
    head: { secondBatch: 0, solo: 5, sample: 40 },
  });
  expect(measured.summary.fallback).toBe(true);
  expect(measured.summary.counts).toMatchObject({ differing: 0, unverified: 45 });
  expect(fake.summary("sample-mismatch")).toContain("Solo fallback: ran after a sample mismatch.");
  expect(
    measured.targets.filter((row: { confirmation: { head: string } }) => row.confirmation.head === "sample"),
  ).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        batch: expect.objectContaining({
          head: expect.objectContaining({
            goto: expect.objectContaining({ definition: expect.objectContaining({ name: "y" }) }),
          }),
        }),
        head: expect.objectContaining({
          goto: expect.objectContaining({ definition: expect.objectContaining({ name: "x" }) }),
        }),
      }),
    ]),
  );
}, 30_000);

it.each([
  ["timeout", "Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5000);"],
  ["error", "process.exit(7);"],
])("replays a batch %s solo without treating the failure as sample evidence", async (status, operation) => {
  const fake = await confirmationFixture(4, `if (request.column === 13 && seen.size === 4) ${operation}`);
  const measured = fake.replay(status, "--timeout", "1");
  expect(measured.summary.confirmation.head).toEqual({ secondBatch: 0, solo: 1, sample: 3 });
  expect(measured.summary.fallback).toBe(false);
  expect(measured.targets[3]).toMatchObject({
    confirmation: { head: "solo" },
    batch: { head: { goto: { status } } },
    secondBatch: { head: { goto: { status: "ok" } } },
    head: { goto: { status: "ok" } },
  });
});

it("confirms a repeatable query error in batches and reuses it", async () => {
  const fake = await confirmationFixture(45, 'throw new Error("Symbol handle is stale or missing.");');
  const measured = fake.replay("repeatable-error");
  expect(measured.summary.confirmation.head).toEqual({ secondBatch: 5, solo: 0, sample: 40 });
  expect(measured.summary.fallback).toBe(false);
  expect(measured.targets[0].head.goto).toMatchObject({
    status: "error",
    reason: "Symbol handle is stale or missing.",
  });
  const warm = fake.replay("repeatable-error-warm");
  expect(warm.summary.cache.head).toMatchObject({
    batch: { hits: 45, queried: 0 },
    secondBatch: { hits: 45, queried: 0 },
    solo: { hits: 40, queried: 0 },
  });
  expect(warm.targets).toEqual(measured.targets);
}, 30_000);

async function positionalFixture(count: number, beforeRefs: string) {
  const { build, replay } = await fakeSnapshotReplay("x = 1\ny = 2\n");
  const columns = Array.from({ length: count }, (_, i) => i + 10);
  const declarations = columns.map((column) => fakeDefinition([1, column], "x", "variable"));
  const baseRefs: Record<string, Anchor[]> = Object.fromEntries(
    columns.map((column) => [`1:${column}`, [[1, column]]]),
  );
  const base = build(
    "base",
    declarations,
    {},
    baseRefs,
    sorted(...columns.map((column) => `refs main.py:1:${column}-1:${column + 1} variable "x" -> ok count=1`)),
    "fixture",
  );
  const head = build(
    "head",
    [fakeDefinition([1, 1], "x", "variable"), fakeDefinition([2, 1], "y", "variable")],
    Object.fromEntries(columns.map((column) => [`1:${column}`, "1:1"])),
    { "1:1": [[1, 1]], "2:1": [[2, 1]] },
    sorted(),
    "fixture",
    "",
    beforeRefs,
  );
  return (label: string, ...args: string[]) => replay(label, base, head, "--jobs", "4", ...args);
}

it("uses a fresh process when declaration-position batches disagree", async () => {
  const replay = await positionalFixture(4, "if (request.column === 13 && seen.size > 2) definition = definitions[1];");
  const measured = replay("positional-disagreement");
  expect(measured.summary.fallback).toBe(false);
  expect(measured.summary.positional).toMatchObject({
    targets: 4,
    confirmation: { head: { secondBatch: 0, solo: 1, sample: 3 } },
  });
  expect(measured.targets[3]).toMatchObject({
    exactDeclaration: { head: { refs: { status: "not_found", reason: "Snapshot declaration is absent." } } },
    positional: {
      confirmation: { head: "solo" },
      batch: { head: { refs: { definition: { name: "y" } } } },
      secondBatch: { head: { refs: { definition: { name: "x" } } } },
    },
    head: { refs: { definition: { name: "x" } } },
  });
  const legacy = replay("positional-all-solo", "--solo-all");
  expect(legacy.summary.positional.confirmation.head).toEqual({ secondBatch: 0, solo: 4, sample: 0 });
  expect(legacy.summary.positional.cache.head.secondBatch).toEqual({ hits: 0, queried: 0 });
  expect(legacy.targets[3].head).toEqual(measured.targets[3].head);
}, 30_000);

it("rechecks both positions and original targets when the positional sample disagrees", async () => {
  const replay = await positionalFixture(45, "if (seen.size > 1) definition = definitions[1];");
  const measured = replay("positional-fallback");
  expect(measured.summary.fallback).toBe(true);
  expect(measured.summary.positional).toMatchObject({ targets: 45, fallback: true });
  const counts = { secondBatch: 0, solo: 5, sample: 40 };
  expect(measured.summary.confirmation).toEqual({ base: counts, head: counts });
  expect(measured.summary.positional.confirmation).toEqual({ base: counts, head: counts });
  const headDefinitions = measured.targets.map(
    ({ head }: { head: { refs: { definition: { name: string } } } }) => head.refs.definition.name,
  );
  expect(headDefinitions).toEqual(Array.from({ length: 45 }, () => "x"));
}, 30_000);

it.skipIf(noPython)(
  "replays a removed declaration at its position on both builds",
  async () => {
    const { build, replay } = await fakeSnapshotReplay(
      "x = 0\n\ndef f():\n    global x; x = 1\n    return x\n\ndef g():\n    x = 2\n",
    );
    const global = fakeDefinition([1, 1], "x", "variable");
    const removed = fakeDefinition([4, 15], "x", "variable");
    const decoy = fakeDefinition([8, 5], "x", "variable");
    const atOldWrite: Anchor[] = [
      [4, 15],
      [5, 12],
    ];
    const decoySites: Anchor[] = [[8, 5]];
    const removedRecord = 'refs main.py:4:15-4:16 variable "x" -> ok count=2';
    const base = build(
      "base",
      [global, removed, decoy],
      {},
      { "1:1": [[1, 1]], "4:15": atOldWrite, "8:5": decoySites },
      sorted(removedRecord),
    );
    const head = build(
      "head",
      [global, decoy],
      { "4:15": "1:1" },
      { "1:1": [[1, 1], ...atOldWrite], "8:5": decoySites },
      sorted(),
    );
    const fix = replay("fix", base, head);
    const oldSites = atOldWrite.map((anchor) => site(...anchor));
    const newSites = [site(1), ...oldSites];
    const oldTarget = { range: removed.range };
    const newTarget = { range: global.range };
    expect(fix.targets).toMatchObject([
      {
        target: { line: 4, column: 15, declaration: { name: "x" } },
        classification: { class: "fix", rule: "python-positional-declaration-resolves-binding" },
        base: {
          refs: { definition: oldTarget, sites: oldSites },
          rename: { definition: oldTarget, edits: oldSites },
        },
        head: {
          refs: { definition: newTarget, sites: newSites },
          rename: { definition: newTarget, edits: newSites },
        },
        exactDeclaration: {
          base: { refs: { definition: oldTarget }, rename: { definition: oldTarget } },
          head: { refs: { status: "not_found" }, rename: { status: "not_found" } },
        },
      },
    ]);

    const wrong = build("wrong", [global, decoy], { "4:15": "8:5" }, { "1:1": [[1, 1]], "8:5": decoySites }, sorted());
    expect(replay("regression", base, wrong).targets).toMatchObject([
      {
        classification: { class: "regression" },
        head: { refs: { status: "ok", sites: [site(8, 5)] }, rename: { status: "ok" } },
      },
    ]);

    const unknown = build(
      "unknown",
      [global, decoy],
      { "4:15": "1:1" },
      { "1:1": [[1, 1], ...atOldWrite], "8:5": decoySites },
      sorted(),
      "typescript",
    );
    expect(replay("unclear", base, unknown).targets).toMatchObject([
      {
        classification: { class: "unclear" },
        head: { refs: { status: "ok" }, rename: { status: "ok" } },
      },
    ]);
  },
  30_000,
);

it.skipIf(noPython)(
  "classifies a closure retarget separately from either definition's reference changes",
  async () => {
    const { build, replay } = await fakeSnapshotReplay(
      "def helper():\n    return 0\n\ndef outer():\n    class C:\n        value = helper()\n        def m(self):\n            return helper()\n    def helper():\n        return 1\n    return C\n",
    );
    const decoy = fakeDefinition([1, 5], "helper", "function");
    const closure = fakeDefinition([9, 9], "helper", "function");
    const eager: Anchor = [6, 17];
    const deferred: Anchor = [8, 20];
    const decoySites: Anchor[] = [[1, 5], eager];
    const closureSites: Anchor[] = [deferred, [9, 9]];
    const go = 'goto main.py:8:20 "helper" -> ok';
    const decoyRefs = 'refs main.py:1:5-1:11 function "helper" -> ok count=';
    const closureRefs = 'refs main.py:9:9-9:15 function "helper" -> ok count=';
    const base = build(
      "base",
      [decoy, closure],
      { "6:17": "1:5", "8:20": "1:5" },
      { "1:5": [...decoySites, deferred], "9:9": [[9, 9]] },
      sorted(`${go} main.py:1:5-1:11 function "helper"`, `${decoyRefs}3`, `${closureRefs}1`),
    );
    const head = build(
      "head",
      [decoy, closure],
      { "6:17": "1:5", "8:20": "9:9" },
      { "1:5": decoySites, "9:9": closureSites },
      sorted(`${go} main.py:9:9-9:15 function "helper"`, `${decoyRefs}2`, `${closureRefs}2`),
    );
    function referenceSites(anchors: Anchor[]) {
      return anchors.map(([line, column]) => ({
        file: "main.py",
        range: { start: { line, column }, end: { line, column: column + "helper".length } },
      }));
    }
    const result = replay("fix", base, head);
    expect(result.targets).toMatchObject([
      {
        target: { file: "main.py", line: 8, column: 20 },
        classification: { class: "fix", rule: "python-use-retargets-to-correct-binding" },
        base: { refs: { sites: referenceSites([...decoySites, deferred]) } },
        head: { refs: { sites: referenceSites(closureSites) } },
      },
      {
        target: { line: 1, declaration: { name: "helper" } },
        classification: { class: "fix", rule: "python-refs-removes-wrong-site" },
        head: { refs: { sites: referenceSites(decoySites) } },
      },
      {
        target: { line: 9, declaration: { name: "helper" } },
        classification: { class: "fix", rule: "python-refs-adds-correct-site" },
        head: { refs: { sites: referenceSites(closureSites) } },
      },
    ]);
    const regression = replay("regression", head, base);
    expect(regression.targets[0]).toMatchObject({
      target: { file: "main.py", line: 8, column: 20 },
      classification: { class: "regression", rule: "python-use-retargets-to-wrong-binding" },
      oracle: { base: { goto: "right" }, head: { goto: "wrong" } },
    });
  },
  30_000,
);

it.skipIf(noPython)(
  "classifies eager, conditional, and deferred Python stores in snapshot replays",
  async () => {
    const { build, replay } = await fakeSnapshotReplay(
      [
        "def outer(flag):",
        "    def helper():",
        "        return 0",
        "    helper = wrap(helper)",
        "    helper()",
        "    if flag:",
        "        helper = replace(helper)",
        "    helper()",
        "    def inner():",
        "        return helper()",
        "    return inner",
        "",
      ].join("\n"),
    );
    const declaration = fakeDefinition([2, 9], "helper", "function");
    const assignment = fakeDefinition([4, 5], "helper", "variable");
    const conditional = fakeDefinition([7, 9], "helper", "variable");
    const definitions = [declaration, assignment, conditional];
    const origins: Anchor[] = [
      [4, 19],
      [5, 5],
      [8, 5],
      [10, 16],
    ];
    const sites: Anchor[] = [...origins, [2, 9], [4, 5], [7, 9], [7, 26]];
    function snapshot(label: string, answers: (FakeDefinition | null)[]) {
      const bindings: Record<string, string> = {};
      const lines = origins.map((origin, index) => {
        const use = origin.join(":");
        const answer = answers[index];
        if (!answer) return `goto main.py:${use} "helper" -> not_found "unproven store"`;
        const { start, end } = answer.range;
        bindings[use] = `${start.line}:${start.column}`;
        return `goto main.py:${use} "helper" -> ok main.py:${bindings[use]}-${end.line}:${end.column} ${answer.kind} "helper"`;
      });
      return build(label, definitions, bindings, { "2:9": sites, "4:5": sites, "7:9": sites }, sorted(...lines));
    }
    function targets(label: string, before: FakeBuild, after: FakeBuild) {
      const result: { targets: { target: { line: number } }[] } = replay(label, before, after);
      return result.targets.sort((a, b) => a.target.line - b.target.line);
    }
    const base = snapshot("latest", [declaration, assignment, assignment, assignment]);
    const head = snapshot("retargeted", [assignment, declaration, conditional, declaration]);
    const withheld = snapshot("withheld", [declaration, null, null, null]);
    expect(targets("retarget", base, head)).toMatchObject([
      {
        target: { line: 4, column: 19 },
        oracle: { base: { goto: "right" }, head: { goto: "wrong" } },
        classification: { class: "regression", rule: "python-use-retargets-to-wrong-binding" },
      },
      {
        target: { line: 5, column: 5 },
        oracle: { base: { goto: "right" }, head: { goto: "wrong", refsTarget: "right" } },
        classification: { class: "regression", rule: "python-use-retargets-to-wrong-binding" },
      },
      {
        target: { line: 8, column: 5 },
        oracle: { base: { goto: "ambiguous" }, head: { goto: "ambiguous" } },
        classification: { class: "unclear", rule: "python-unproven-use-retarget" },
      },
      {
        target: { line: 10, column: 16 },
        oracle: { base: { goto: "ambiguous" }, head: { goto: "ambiguous" } },
        classification: { class: "unclear", rule: "python-unproven-use-retarget" },
      },
    ]);
    expect(targets("fix", head, base)[1]).toMatchObject({
      target: { line: 5, column: 5 },
      oracle: { base: { goto: "wrong" }, head: { goto: "right" } },
      classification: { class: "fix", rule: "python-use-retargets-to-correct-binding" },
    });
    expect(targets("withhold", base, withheld)).toMatchObject(
      [5, 8, 10].map((line) => ({
        target: { line },
        head: { goto: { status: "not_found" } },
        classification: { class: "conservative-loss", rule: "python-withholds-multi-store-goto" },
      })),
    );
    expect(targets("guess", withheld, base)).toMatchObject([
      { target: { line: 5 }, classification: { class: "fix", rule: "python-resolves-correct-goto" } },
      { target: { line: 8 }, classification: { class: "unclear", rule: "python-unproven-reaching-store" } },
      { target: { line: 10 }, classification: { class: "unclear", rule: "python-unproven-reaching-store" } },
    ]);
  },
  30_000,
);

function pythonGotoRow(directory: string, [line, column]: Anchor, prior: Anchor, next: Anchor | null) {
  const rest = answer({ lines: [], state: "partial", safe: false });
  return {
    project: { directory },
    target: { file: "main.py", line, column },
    base: { ...rest, goto: { ...rest.goto, definition: site(...prior) } },
    head: {
      ...rest,
      goto: next ? { ...rest.goto, definition: site(...next) } : { status: "not_found", language: "python" },
    },
    different: true,
    oracle: undefined,
  };
}

it.skipIf(noPython)("limits Python store order to reaching suites", async () => {
  const directory = await roots.create("cg-ledger-oracle-flow-");
  const source = [
    "def f(flag, value):",
    "    value = 1",
    "    if flag:",
    "        value = 2",
    "        use(value)",
    "    else:",
    "        use(value)",
    "    value = 3",
    "    use(value)",
    "    while flag:",
    "        use(value)",
    "        value = 4",
    "    try:",
    "        value = 5",
    "    finally:",
    "        use(value)",
    "    with flag:",
    "        value = 6",
    "    use(value)",
    "    reader = lambda: value",
    "    readers = [value for _ in flag]",
    "    value = 7",
    "    readers = [element for element in source(value)]",
    "def g(value):",
    "    use(value)",
    "    value, items[value] = 8, 9",
    "    use(value)",
    "",
  ];
  fs.writeFileSync(path.join(directory, "main.py"), source.join("\n"));
  const cases = [
    { line: 5, prior: [2, 5], next: [4, 9], verdicts: ["wrong", "right"] },
    { line: 7, prior: [4, 9], next: [2, 5], verdicts: ["wrong", "right"] },
    { line: 9, prior: [4, 9], next: [8, 5], verdicts: ["wrong", "right"] },
    { line: 11, prior: [8, 5], next: [12, 9], verdicts: ["ambiguous", "ambiguous"] },
    { line: 16, prior: [8, 5], next: [14, 9], verdicts: ["ambiguous", "ambiguous"] },
    { line: 19, prior: [14, 9], next: [18, 9], verdicts: ["ambiguous", "ambiguous"] },
    { line: 20, prior: [8, 5], next: [22, 5], verdicts: ["ambiguous", "ambiguous"] },
    { line: 21, prior: [8, 5], next: [22, 5], verdicts: ["ambiguous", "ambiguous"] },
    { line: 23, prior: [18, 9], next: [22, 5], verdicts: ["wrong", "right"] },
    { line: 25, prior: [24, 7], next: [26, 5], verdicts: ["right", "wrong"] },
    { line: 26, prior: [24, 7], next: [26, 5], verdicts: ["ambiguous", "ambiguous"] },
    { line: 27, prior: [24, 7], next: [26, 5], verdicts: ["wrong", "right"] },
  ] satisfies { line: number; prior: Anchor; next: Anchor; verdicts: [string, string] }[];
  const rows = cases.map(({ line, prior, next }) =>
    pythonGotoRow(directory, [line, source[line - 1].lastIndexOf("value") + 1], prior, next),
  );
  collectOracleEvidence(rows);
  for (const [index, { line, verdicts }] of cases.entries()) {
    const [base, head] = verdicts;
    expect(rows[index].oracle, `line ${line}`).toMatchObject({
      status: "ok",
      base: { goto: base },
      head: { goto: head },
    });
  }
});

it.skipIf(noPython)("keeps single-store, class-body, and module lookup in the Python oracle", async () => {
  const directory = await roots.create("cg-ledger-oracle-flow-scope-");
  fs.writeFileSync(
    path.join(directory, "main.py"),
    "item = 1\nitem = 2\nuse(item)\nclass C:\n    item = 3\n    item = 4\n    use(item)\ndef f(single):\n    use(single)\n",
  );
  const module = pythonGotoRow(directory, [3, 5], [1, 1], [2, 1]);
  const classBody = pythonGotoRow(directory, [7, 9], [5, 5], [6, 5]);
  const single = pythonGotoRow(directory, [9, 9], [8, 7], null);
  collectOracleEvidence([module, classBody, single]);
  expect(module.oracle).toMatchObject({ base: { goto: "right" }, head: { goto: "right" } });
  expect(classBody.oracle).toMatchObject({ status: "unmapped" });
  expect(single.oracle).toMatchObject({ base: { goto: "right" }, head: { goto: "missing" } });
  expect(classifyAnswerPair(single.base, single.head, single.oracle)).toEqual({
    class: "regression",
    rule: "python-loses-correct-goto",
  });
});

it.skipIf(noPython)("checks Python loop, comprehension, global, nonlocal, and keyword scopes", async () => {
  const directory = await roots.create("cg-ledger-oracle-");
  const source = [
    "total = 0",
    "def outer():",
    "    subtotal = 0",
    "    for item in range(2):",
    "        subtotal += item",
    "    xs = [item for item in range(item)]",
    "    def inner():",
    "        global total",
    "        nonlocal subtotal",
    "        total += subtotal",
    "        subtotal += 1",
    "        callback(item=subtotal, subtotal=total)",
    "def unrelated(total):",
    "    return total",
  ];
  fs.writeFileSync(path.join(directory, "main.py"), `${source.join("\n")}\n`);
  function column(line: number, token: string, last = false) {
    return (last ? source[line - 1].lastIndexOf(token) : source[line - 1].indexOf(token)) + 1;
  }
  function at(line: number, token: string, last = false) {
    return site(line, column(line, token, last));
  }
  function row(line: number, token: string, sites: Site[]) {
    const origin = at(line, token);
    const before = answer();
    const after = { ...before, goto: { ...before.goto, definition: origin }, refs: { ...before.refs, sites } };
    return {
      project: { directory },
      target: { file: origin.file, ...origin.range.start },
      base: before,
      head: after,
      different: true,
      oracle: undefined,
    };
  }
  const loop = row(4, "item", [at(4, "item"), at(5, "item"), at(6, "item"), at(6, "item", true), at(12, "item=")]);
  const global = row(1, "total", [
    at(1, "total"),
    at(8, "total"),
    at(10, "total"),
    at(12, "total", true),
    at(14, "total"),
  ]);
  const nonlocal = row(3, "subtotal", [
    at(3, "subtotal"),
    at(5, "subtotal"),
    at(9, "subtotal"),
    at(10, "subtotal"),
    at(11, "subtotal"),
    at(12, "subtotal"),
    at(12, "subtotal", true),
  ]);
  collectOracleEvidence([loop, global, nonlocal]);
  const location = ({ file, range }: Site) => `${file}:${range.start.line}:${range.start.column}`;
  expect(loop.oracle).toMatchObject({
    status: "ok",
    head: {
      goto: "right",
      refs: {
        correct: [at(4, "item"), at(5, "item"), at(6, "item", true)].map(location).sort(),
        wrong: [at(6, "item"), at(12, "item=")].map(location).sort(),
        missing: [],
      },
    },
  });
  expect(global.oracle).toMatchObject({
    head: {
      refs: {
        correct: [at(1, "total"), at(10, "total"), at(12, "total", true)].map(location).sort(),
        wrong: [at(14, "total")].map(location),
        missing: [],
      },
    },
  });
  expect(nonlocal.oracle).toMatchObject({
    head: {
      refs: {
        correct: [at(3, "subtotal"), at(5, "subtotal"), at(10, "subtotal"), at(11, "subtotal"), at(12, "subtotal")]
          .map(location)
          .sort(),
        wrong: [at(12, "subtotal", true)].map(location),
        missing: [],
      },
    },
  });
});

it.skipIf(noPython)("rejects non-module definitions on proven import paths but not dynamic receivers", async () => {
  const directory = await roots.create("cg-ledger-oracle-imports-");
  fs.writeFileSync(path.join(directory, "exported.py"), "import os as item\nclass Decoy:\n    item = None\n");
  fs.writeFileSync(
    path.join(directory, "main.py"),
    [
      "import exported as e",
      "from pkg.parts import name",
      "seen = e.item",
      "def dynamic(e):",
      "    return e.item",
      "",
    ].join("\n"),
  );
  const file = "exported.py";
  const decoy = { ...site(3, 5), file, kind: "variable" };
  const moduleImport = { ...site(1, 14), file, kind: "variable" };
  const ordinary = answer();
  function row(line: number, column: number, definition = decoy) {
    return {
      project: { directory },
      target: { file: "main.py", line, column },
      base: { ...ordinary, goto: { ...ordinary.goto, definition } },
      head: { ...ordinary, goto: { status: "not_found", language: "python" } },
      different: true,
      oracle: undefined,
    };
  }
  const modulePath = row(2, 10);
  const moduleMember = row(3, 10);
  const actualAlias = row(3, 10, moduleImport);
  const parameter = row(5, 14);
  const memberUse = site(3, 10);
  function declaration(definition: typeof decoy) {
    return {
      project: { directory },
      target: { file: definition.file, ...definition.range.start },
      base: { ...ordinary, refs: { ...ordinary.refs, sites: [memberUse, definition] } },
      head: { ...ordinary, refs: { ...ordinary.refs, sites: [definition] } },
      different: true,
      oracle: undefined,
    };
  }
  const memberRefs = declaration(decoy);
  const aliasRefs = declaration(moduleImport);
  collectOracleEvidence([modulePath, moduleMember, actualAlias, parameter, memberRefs, aliasRefs]);
  for (const target of [modulePath, moduleMember]) {
    expect(target.oracle).toMatchObject({ base: { goto: "wrong" }, head: { goto: "missing" } });
    expect(classifyAnswerPair(target.base, target.head, target.oracle)).toEqual({
      class: "fix",
      rule: "python-removes-wrong-goto",
    });
  }
  expect(actualAlias.oracle).toMatchObject({ base: { goto: "right" } });
  expect(parameter.oracle).toMatchObject({ base: { goto: "unknown" } });
  expect(memberRefs.oracle).toMatchObject({ base: { refs: { wrong: ["main.py:3:10"] } } });
  expect(aliasRefs.oracle).toMatchObject({ base: { refs: { correct: ["exported.py:1:14", "main.py:3:10"] } } });
});

const pythonMinor = Number(/^Python 3\.(\d+)/u.exec(python.stdout ?? "")?.[1]);

it.skipIf(noPython || !(pythonMinor >= 12))(
  "distinguishes a generic parameter declaration from its annotation use",
  async () => {
    const directory = await roots.create("cg-ledger-oracle-type-params-");
    fs.writeFileSync(path.join(directory, "main.py"), "T = 1\ndef f[T](arg: T) -> T:\n    return arg\n");
    const ordinary = answer();
    const definition = { ...site(2, 15), kind: "variable" };
    const row = {
      project: { directory },
      target: { file: "main.py", line: 2, column: 15 },
      base: { ...ordinary, goto: { ...ordinary.goto, definition } },
      head: { ...ordinary, goto: { ...ordinary.goto, definition: { ...site(2, 7), kind: "variable" } } },
      different: true,
      oracle: undefined,
    };
    collectOracleEvidence([row]);
    expect(row.oracle).toMatchObject({ base: { goto: "wrong" }, head: { goto: "right" } });
  },
);

it.skipIf(noPython)("resolves a direct call's keyword label to the formal, not a reassignment", async () => {
  const directory = await roots.create("cg-ledger-oracle-keywords-");
  fs.writeFileSync(
    path.join(directory, "main.py"),
    "def recur(*, flag):\n    flag = object()\n    return recur(flag=flag)\n",
  );
  const ordinary = answer();
  const row = {
    project: { directory },
    target: { file: "main.py", line: 3, column: 18 },
    base: { ...ordinary, goto: { ...ordinary.goto, definition: { ...site(2, 5), kind: "variable" } } },
    head: { ...ordinary, goto: { ...ordinary.goto, definition: { ...site(1, 14), kind: "variable" } } },
    different: true,
    oracle: undefined,
  };
  collectOracleEvidence([row]);
  expect(row.oracle).toMatchObject({ base: { goto: "wrong" }, head: { goto: "right" } });
});

it("queries a real Python project with identical dists, then reuses its result", async () => {
  const root = await roots.create("cg-ledger-e2e-project-");
  const out = await roots.create("cg-ledger-e2e-output-");
  const targets = path.join(out, "targets.json");
  fs.writeFileSync(path.join(root, "main.py"), "def f():\n    x = 1\n    return x\n\nother = 2\n");
  fs.writeFileSync(targets, JSON.stringify([{ file: "main.py", line: 3, column: 12 }]));
  const args = ["--root", root, "--targets", targets];
  const first = runStandaloneLedger(out, args);
  expect(first.summary.counts).toMatchObject({ differing: 0, equal: 1 });
  expect(first.summary.cache.base.batch).toEqual({ hits: 0, queried: 1 });
  expect(first.targets[0]).toMatchObject({
    base: {
      goto: { status: "ok", definition: { file: "main.py", name: "x", range: { start: { line: 2, column: 5 } } } },
      refs: {
        status: "ok",
        coverage: { state: "complete" },
        sites: [
          { file: "main.py", range: { start: { line: 2, column: 5 } } },
          { file: "main.py", range: { start: { line: 3, column: 12 } } },
        ],
      },
      rename: {
        status: "ok",
        safe: true,
        edits: [
          { file: "main.py", range: { start: { line: 2, column: 5 } }, oldText: "x" },
          { file: "main.py", range: { start: { line: 3, column: 12 } }, oldText: "x" },
        ],
      },
    },
    different: false,
  });
  const second = runStandaloneLedger(out, args);
  expect(second.summary.cache.base.batch).toEqual({ hits: 1, queried: 0 });
  expect(second.targets).toEqual(first.targets);
  expect(fs.readFileSync(path.join(out, "summary.md"), "utf8")).toContain("## Regressions\n\nNone.");
}, 30_000);

it("shortens the long lists of a real answer", async () => {
  const root = await roots.create("cg-ledger-long-project-");
  const out = await roots.create("cg-ledger-long-output-");
  const targets = path.join(out, "targets.json");
  const uses = REPORT_LIST_LIMIT + 10;
  fs.writeFileSync(path.join(root, "main.py"), "value = 1\n" + "print(value)\n".repeat(uses));
  fs.writeFileSync(targets, JSON.stringify([{ file: "main.py", line: 2, column: 7 }]));
  const [row] = runStandaloneLedger(out, ["--root", root, "--targets", targets]).targets;
  expect(row.base.refs).toMatchObject({ status: "ok", sitesOmitted: uses + 1 - REPORT_LIST_LIMIT });
  expect(row.base.refs.sites).toHaveLength(REPORT_LIST_LIMIT);
  expect(row.base.rename).toMatchObject({ status: "ok", editsOmitted: uses + 1 - REPORT_LIST_LIMIT });
  expect(row.base.rename.edits).toHaveLength(REPORT_LIST_LIMIT);
}, 30_000);

it("samples a changed snapshot target solo and reports a difference it cannot reproduce", async () => {
  const out = await roots.create("cg-ledger-solo-output-");
  const base = await roots.create("cg-ledger-solo-base-");
  const head = await roots.create("cg-ledger-solo-head-");
  const target = 'goto utils.py:8:9 "__init__" ->';
  fs.writeFileSync(path.join(base, "python.txt"), sorted(`${target} ok utils.py:8:9-8:17 function "__init__"`));
  fs.writeFileSync(path.join(head, "python.txt"), sorted(`${target} not_found "fake snapshot difference"`));
  const args = ["--base-answers", base, "--head-answers", head];
  const first = runStandaloneLedger(out, args);
  expect(first.summary.counts).toMatchObject({ differing: 0, equal: 0, unverified: 1, unclear: 1 });
  expect(first.summary.confirmation.base).toEqual({ secondBatch: 0, solo: 0, sample: 1 });
  expect(first.summary.cache.base.solo).toEqual({ hits: 0, queried: 1 });
  expect(first.targets).toMatchObject([
    {
      batch: { base: { goto: { status: "ok" } } },
      solo: true,
      base: { goto: { status: "ok" } },
      classification: { class: "unclear", rule: "snapshot-change-not-reproduced" },
    },
  ]);
  const second = runStandaloneLedger(out, args);
  expect(second.summary.cache.base.solo).toEqual({ hits: 1, queried: 0 });
  expect(second.targets).toEqual(first.targets);
}, 30_000);

describe("ledger report size", () => {
  const site = (line: number) => ({ file: "a.rb", range: { start: { line, column: 1 }, end: { line, column: 4 } } });
  const answer = (lines: number[]) => ({
    goto: { status: "ok" },
    refs: { status: "ok", sites: lines.map(site) },
    rename: { status: "ok", edits: lines.map(site), unsafeSites: [] },
  });
  const lines = (from: number, count: number) => Array.from({ length: count }, (_, index) => from + index);

  it("keeps the sites that differ first and counts the omitted ones", () => {
    const base = answer(lines(1, 300));
    const head = answer([...lines(1, 300), 900, 901]);
    const row = boundLedgerRow({ base, head, secondBatch: { base, head }, classification: { class: "fix" } });

    expect(row.head.refs.sites).toHaveLength(REPORT_LIST_LIMIT);
    expect(row.head.refs.sites.slice(0, 2)).toEqual([site(900), site(901)]);
    expect(row.head.refs.sitesOmitted).toBe(302 - REPORT_LIST_LIMIT);
    expect(row.base.rename.edits).toEqual(lines(1, REPORT_LIST_LIMIT).map(site));
    expect(row.base.rename.editsOmitted).toBe(300 - REPORT_LIST_LIMIT);
    expect(row.secondBatch.head).toEqual({
      goto: { status: "ok", sameAsFinal: true },
      refs: { status: "ok", sameAsFinal: true },
      rename: { status: "ok", sameAsFinal: true },
    });
    expect(row.classification).toEqual({ class: "fix" });
    expect(head.refs.sites).toHaveLength(302);
  });

  it("shortens a batch that disagrees with the final answer instead of hiding it", () => {
    const final = answer(lines(1, 300));
    const row = boundLedgerRow({ base: final, head: final, batch: { base: final, head: answer(lines(1, 299)) } });

    expect(row.batch.head.refs).not.toHaveProperty("sameAsFinal");
    expect(row.batch.head.refs.sitesOmitted).toBe(299 - REPORT_LIST_LIMIT);
  });

  it("leaves an ordinary row unchanged", () => {
    const base = answer([1, 2]);
    const row = { base, head: answer([1]), batch: { base, head: base }, target: { file: "a.rb" } };
    expect(boundLedgerRow(row)).toEqual(row);
  });
});
