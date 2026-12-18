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
import { createTempRootRegistry } from "./helpers/filesystem.js";

const roots = createTempRootRegistry();
afterEach(() => roots.cleanup());
const dist = path.resolve("dist");

function runLedger(out: string, args: string[]) {
  execFileSync(
    process.execPath,
    ["scripts/answer-ledger.mjs", "--base-dist", dist, "--head-dist", dist, "--out", out, ...args],
    { encoding: "utf8", windowsHide: true },
  );
  return JSON.parse(fs.readFileSync(path.join(out, "ledger.json"), "utf8"));
}

function sorted(...records: string[]) {
  return records.sort().join("\n") + "\n";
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
    expect(ledgerInputs(options).map(({ target }) => target.line)).toEqual([1]);
    const sample = ledgerInputs({ ...options, sample: 1 });
    expect(sample.map(({ selection }) => selection)).toEqual(["changed", "sample"]);
    expect([2, 3]).toContain(sample[1].target.line);
    expect(ledgerInputs({ ...options, sample: 1 })).toEqual(sample);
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
    const [{ revision, target }] = ledgerInputs(options);
    const build = distIdentity(buildDist);
    const cache = targetCache(options.cacheDir);
    const key = answerCacheKey(build, revision, target, 30_000);
    const value = { batch: answer() };
    cache.write(key, value);
    expect(cache.read(key)).toEqual(value);
    expect(cache.read(answerCacheKey(build, revision, target, 10_000))).toBeUndefined();
    fs.writeFileSync(program, "export const version = 2;\n");
    expect(cache.read(answerCacheKey(distIdentity(buildDist), revision, target, 30_000))).toBeUndefined();
    fs.writeFileSync(source, "x = 2\n");
    const [edited] = ledgerInputs(options);
    expect(cache.read(answerCacheKey(build, edited.revision, target, 30_000))).toBeUndefined();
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
  const first = runLedger(out, args);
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
  const second = runLedger(out, args);
  expect(second.summary.cache.base.batch).toEqual({ hits: 1, queried: 0 });
  expect(second.targets).toEqual(first.targets);
  expect(fs.readFileSync(path.join(out, "summary.md"), "utf8")).toContain("## Regressions\n\nNone.");
}, 30_000);

it("rechecks a changed snapshot target alone and reports a difference it cannot reproduce", async () => {
  const out = await roots.create("cg-ledger-solo-output-");
  const base = await roots.create("cg-ledger-solo-base-");
  const head = await roots.create("cg-ledger-solo-head-");
  const target = 'goto utils.py:8:9 "__init__" ->';
  fs.writeFileSync(path.join(base, "python.txt"), sorted(`${target} ok utils.py:8:9-8:17 function "__init__"`));
  fs.writeFileSync(path.join(head, "python.txt"), sorted(`${target} not_found "fake snapshot difference"`));
  const args = ["--base-answers", base, "--head-answers", head];
  const first = runLedger(out, args);
  expect(first.summary.counts).toMatchObject({ differing: 0, equal: 0, unverified: 1, unclear: 1 });
  expect(first.summary.cache.base.solo).toEqual({ hits: 0, queried: 1 });
  expect(first.targets).toMatchObject([
    {
      batch: { base: { goto: { status: "ok" } } },
      solo: true,
      base: { goto: { status: "ok" } },
      classification: { class: "unclear", rule: "snapshot-change-not-reproduced" },
    },
  ]);
  const second = runLedger(out, args);
  expect(second.summary.cache.base.solo).toEqual({ hits: 1, queried: 0 });
  expect(second.targets).toEqual(first.targets);
}, 30_000);
