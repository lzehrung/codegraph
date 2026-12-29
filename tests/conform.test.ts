import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { buildProjectIndexFromFiles, getUnresolvedImports, goToDefinition } from "../src/index.js";
import {
  buildDiscoveredProjectIndex,
  buildProjectIndex,
  buildProjectIndexIncremental,
  discoverIndexSources,
} from "../src/indexer/build-index.js";
import { closeDiskCacheDatabase, loadManifest, tryLoadProjectIndexSnapshot } from "../src/indexer/build-cache.js";
import { createProjectDiscoveryContext } from "../src/util/project-files.js";
import { resolveIncrementalFilePlan } from "../src/indexer/incremental-plan.js";
import { isFileIdentityCaseInsensitive, resetFileIdentityCaseSensitivityForTests } from "../src/util/paths.js";
import { parseNavigationContext } from "../src/indexer/parse-context.js";
import { mkTmpDir } from "./helpers/filesystem.js";
import { useTypeScriptEngine } from "./helpers/engine.js";
import { runGit } from "./helpers/git.js";
import { apply, journal, putBlob } from "../scripts/conform/fixture.mjs";
import { createCapture } from "../scripts/conform/capture.mjs";
import { compareQuestion, labelKnownGaps } from "../scripts/conform/gaps.mjs";
import { decode, encode, compare, digest, Ineligible } from "../scripts/conform/format.mjs";
import { judged } from "../scripts/conform/contract.mjs";
import { replayCase } from "../scripts/conform/replay.mjs";

async function recording() {
  const root = await mkTmpDir("cg-record-");
  const other = await mkTmpDir("cg-other-");
  const file = path.join(root, "source.ts");
  const trace = createCapture([root]);
  trace.begin("test", "two generations");
  const build = () => {
    const options = { keepParsed: true, threads: 1 };
    return trace.invoke("buildProjectIndexFromFiles", [root, [file], options], () =>
      buildProjectIndexFromFiles(root, [file], options),
    );
  };
  const text = 'const x = "\\\\";\r\nconst value = x;\r\n';
  fs.writeFileSync(file, text);
  const first = await build();
  fs.writeFileSync(file, text.replaceAll("x", "y"));
  const second = await build();
  fs.writeFileSync(file, text);
  const request = { file, line: 2, column: 15 };
  for (const index of [first, second]) {
    await trace.invoke("goToDefinition", [index, request], () => goToDefinition(index, request));
  }
  const { cases, blobs, excluded } = trace.finish();
  expect(excluded).toEqual([]);
  const entry = cases[0];
  const questions = entry.steps.filter((step: { kind?: string }) => step.kind === "goToDefinition");
  expect(
    questions.map(
      (q: { observed: { value: { definition: { localName: string } } } }) => q.observed.value.definition.localName,
    ),
  ).toEqual(["x", "y"]);
  expect(JSON.stringify(entry)).not.toContain(root.replaceAll("\\", "/"));
  expect(entry.steps).toContainEqual(expect.objectContaining({ op: "restore", path: "source.ts" }));
  return { entry, blobs, questions, other, text };
}

describe("engine conformance", () => {
  it("replays the consumed bytes and the old reader after a restore, outside the recording root", async () => {
    const { entry, blobs, other, text } = await recording();
    expect(Buffer.from(blobs[digest(text)], "base64").toString()).toBe(text);
    expect((await replayCase(entry, blobs, other)).questions).toBe(6);
  });

  it("rejects a changed target, a dropped question, a wrong generation and a missing source", async () => {
    const { entry, blobs, questions, other, text } = await recording();
    const question = questions[0];
    question.observed.value.definition.localName = "decoy";
    await expect(replayCase(entry, blobs, other)).rejects.toThrow(/goToDefinition.*localName/);
    question.observed.value.definition.localName = "x";
    const last = entry.steps.pop();
    await expect(replayCase(entry, blobs, other)).rejects.toThrow(/missing question/);
    entry.steps.push(last);
    question.generation = questions[1].generation;
    await expect(replayCase(entry, blobs, other)).rejects.toThrow(/generation/);
    question.generation = "g1";
    delete blobs[digest(text)];
    await expect(replayCase(entry, blobs, other)).rejects.toThrow(/missing.*source.ts/);
  });

  it("replaces a wrong observation with one reviewed judgment, never either answer", async () => {
    const { entry, blobs, questions, other } = await recording();
    const q = questions[0];
    q.judged = { reason: "A shadowing declaration wins", answer: { type: "return", value: { status: "not_found" } } };
    await expect(replayCase(entry, blobs, other)).rejects.toThrow(/goToDefinition.*status/);
    q.judged.reason = "";
    await expect(replayCase(entry, blobs, other)).rejects.toThrow(/judgment.*reason/);
  });

  it("by the contract, keeps what must be equal and lists each other difference under a key of its own", async () => {
    const { entry, questions } = await recording();
    const [question] = questions;
    const actual = structuredClone(question.observed);
    actual.value.definition.lineSpan = 1;
    actual.value.definition.file.separator = "\\";
    delete actual.value.via;
    expect(() => compareQuestion(question, actual, entry.steps)).toThrow(/goToDefinition|answer\.value/);
    expect(compareQuestion(question, actual, entry.steps, "c1")).toEqual([]);

    actual.value.definition.range.start.column += 1;
    const [moved] = compareQuestion(question, actual, entry.steps, "c1");
    expect(moved).toMatchObject({ differs: expect.stringContaining("range.start.column") });
    const list = path.join(await mkTmpDir("cg-judged-"), "judged.json");
    const causes = { moved: { reason: "a test", cases: { "suite.test.ts": [moved.key] } } };
    fs.writeFileSync(list, JSON.stringify({ causes }));
    expect(judged(list).has(`suite.test.ts ${moved.key}`)).toBe(true);
    actual.value.definition.range.start.column += 1;
    const [again] = compareQuestion(question, actual, entry.steps, "c1");
    expect(judged(list).has(`suite.test.ts ${again.key}`)).toBe(false);
  });

  it("flags only the documented cold answer for judgment without accepting unrelated changes", async () => {
    useTypeScriptEngine("a Python module that Git ignores");
    const root = await mkTmpDir("cg-record-gap-");
    fs.mkdirSync(path.join(root, "pkg"));
    fs.writeFileSync(path.join(root, ".gitignore"), "pkg/hidden.py\n");
    fs.writeFileSync(path.join(root, "pkg/__init__.py"), "");
    fs.writeFileSync(path.join(root, "user.py"), "from pkg import hidden\n");
    const trace = createCapture([root]);
    trace.begin("test", "keeps its bindings when an ignored submodule appears or goes: a documented limit");
    const options = { cache: "disk", threads: 1 } as const;
    const update = () =>
      trace.invoke("buildProjectIndexIncremental", [root, options], () => buildProjectIndexIncremental(root, options));
    await update();
    fs.writeFileSync(path.join(root, "pkg/hidden.py"), "def run(): pass\n");
    await update();
    await trace.invoke("buildProjectIndex", [root], () => buildProjectIndex(root));
    const suite = { file: "tests/warm-cache-python-packages.test.ts", ...trace.finish() };
    labelKnownGaps(suite);
    const [entry] = suite.cases;
    const [seed, warm, cold] = entry.steps.filter((step: { kind?: string }) => step.kind === "modules");
    expect(seed.gaps).toBeUndefined();
    expect(cold.gaps).toBeUndefined();
    expect(warm.gaps).toEqual({ "user.py:1": "python_ignored_submodule" });
    expect(warm.correct.question).toBe(cold.id);
    expect(await replayCase(entry, suite.blobs, await mkTmpDir("cg-other-"))).toEqual({ questions: 6, reports: [] });
    expect(compareQuestion(warm, cold.observed, entry.steps)).toMatchObject([
      { gap: "python_ignored_submodule", action: "judge", correctQuestion: cold.id },
    ]);
    const improved = structuredClone(warm.observed);
    improved.value.modules = structuredClone(cold.observed.value.modules);
    expect(compareQuestion(warm, improved, entry.steps)).toMatchObject([{ action: "judge" }]);
    improved.value.modules[0].file.$path = "decoy.py";
    expect(() => compareQuestion(warm, improved, entry.steps)).toThrow(/modules.*file/);
    warm.judged = { answer: cold.observed, reason: "Reviewed against the cold build" };
    expect(() => compareQuestion(warm, warm.observed, entry.steps)).toThrow(/modules/);
  });

  it("records the synchronous unresolved-import answer, including built-in and declared exclusions", async () => {
    const root = await mkTmpDir("cg-record-external-");
    const file = path.join(root, "main.ts");
    fs.writeFileSync(file, 'import "node:fs";\nimport "declared";\nimport "missing";\n');
    fs.writeFileSync(path.join(root, "package.json"), JSON.stringify({ dependencies: { declared: "*" } }));
    const trace = createCapture([root]);
    trace.begin("test", "unresolved imports");
    const index = await trace.invoke("buildProjectIndex", [root], () => buildProjectIndex(root));
    const args = [index.graph, { projectRoot: root }] as const;
    const missing = trace.invoke("getUnresolvedImports", args, () => getUnresolvedImports(...args));
    expect(missing).toEqual([{ name: "missing", importers: [{ file: file.replaceAll("\\", "/"), raw: "missing" }] }]);
    const { cases, blobs, excluded } = trace.finish();
    expect(excluded).toEqual([]);
    expect((await replayCase(cases[0], blobs, await mkTmpDir("cg-other-"))).questions).toBe(3);
  });

  it("retains session discovery inputs, not only the subset that produced modules", async () => {
    const root = await mkTmpDir("cg-record-discovery-");
    const file = path.join(root, "main.ts");
    fs.writeFileSync(file, "export const entry = 1;\n");
    const context = createProjectDiscoveryContext(root);
    const options = { discovery: { globRoot: root }, discoveryContext: context, cache: "off", threads: 1 } as const;
    const sourceListing = await discoverIndexSources(root, options, context);
    const trace = createCapture([root]);
    trace.begin("test", "session discovery");
    const args = [root, options, { sourceListing }] as const;
    await trace.invoke("buildDiscoveredProjectIndex", args, () => buildDiscoveredProjectIndex(...args));
    const { cases, blobs } = trace.finish();
    const build = cases[0].steps.find((step: { op: string }) => step.op === "build");
    expect(decode(root, build.input).plan).toEqual({ kind: "sourceListing", files: sourceListing.files });
    expect(build.effective.discovery.globRoot.$path).toBe(".");
    expect(JSON.stringify(cases)).not.toContain(path.basename(root));
    expect((await replayCase(cases[0], blobs, await mkTmpDir("cg-other-"))).questions).toBe(2);
  });

  it("applies the fixture privacy boundary to supplied query context bytes as well as files", async () => {
    const root = await mkTmpDir("cg-record-context-");
    const file = path.join(root, "source.ts");
    fs.writeFileSync(file, "const x = 1;\n");
    const trace = createCapture([root], {
      protect(bytes: Buffer) {
        if (bytes.includes("private")) throw new Ineligible("private source");
      },
    });
    trace.begin("test", "alternate source");
    const index = await trace.invoke("buildProjectIndexFromFiles", [root, [file]], () =>
      buildProjectIndexFromFiles(root, [file]),
    );
    const context = await parseNavigationContext(file, undefined, "const privateValue = 2;\n");
    const args = [index, { file, line: 1, column: 7 }, context] as const;
    await trace.invoke("goToDefinition", args, () => goToDefinition(...args));
    expect(trace.finish()).toMatchObject({
      cases: [],
      blobs: {},
      excluded: [{ test: "test", reason: "private source" }],
    });
  });

  it("hydrates a closed disk generation from its own manifest before querying it", async () => {
    useTypeScriptEngine("snapshot files");
    const root = await mkTmpDir("cg-record-reopen-");
    const file = path.join(root, "lib.ts");
    fs.writeFileSync(file, "export const value = 42;\n");
    const trace = createCapture([root]);
    trace.begin("test", "direct snapshot reopen");
    const options = { cache: "disk", threads: 1 } as const;
    const index = await trace.invoke("buildProjectIndex", [root, options], () => buildProjectIndex(root, options));
    trace.invoke("closeDiskCacheDatabase", [root, options], () => closeDiskCacheDatabase(root, options));
    const manifest = await loadManifest(root, options);
    if (!manifest) throw new Error("Expected a disk manifest");
    const args = [
      root,
      options,
      manifest,
      undefined,
      index.resolverConfigInputs?.signature,
      manifest.resolverEnvironmentFingerprint,
    ] as const;
    const reopened = await trace.invoke("tryLoadProjectIndexSnapshot", args, () =>
      tryLoadProjectIndexSnapshot(...args),
    );
    const request = { file, line: 1, column: 14 };
    const answer = await trace.invoke("goToDefinition", [reopened.index, request], () =>
      goToDefinition(reopened.index, request),
    );
    expect(answer.definition.localName).toBe("value");
    closeDiskCacheDatabase(root, options);
    const { cases, blobs, excluded } = trace.finish();
    expect(excluded).toEqual([]);
    expect(cases[0].steps).toContainEqual(expect.objectContaining({ op: "reopen", parent: "g1" }));
    const other = await mkTmpDir("cg-other-");
    const anchor = path.join(other, ".codegraph");
    fs.mkdirSync(anchor);
    fs.writeFileSync(path.join(anchor, "manifest.json"), "{}");
    expect((await replayCase(cases[0], blobs, other)).questions).toBe(5);
    expect(fs.readdirSync(anchor)).toEqual(["manifest.json"]);
  });

  it("recreates a warm discovery plan when the fixture cache predates the test", async () => {
    const root = await mkTmpDir("cg-record-prime-");
    fs.writeFileSync(path.join(root, "lib.ts"), "export const value = 42;\n");
    runGit(root, ["init", "-q"]);
    runGit(root, ["add", "lib.ts"]);
    runGit(root, ["commit", "-qm", "seed"]);
    const options = { cache: "disk", threads: 1, keepParsed: true } as const;
    await buildProjectIndex(root, options);
    const incrementalPlan = await resolveIncrementalFilePlan(root, options);
    if (!incrementalPlan) throw new Error("Expected a warm plan");
    const trace = createCapture([root]);
    trace.begin("test", "pre-existing cache");
    const args = [root, options, { incrementalPlan }] as const;
    const warm = await trace.invoke("buildDiscoveredProjectIndex", args, () => buildDiscoveredProjectIndex(...args));
    expect(warm.analysis?.mode).toBe("semantic");
    const { cases, blobs, excluded } = trace.finish();
    expect(excluded).toEqual([]);
    expect((await replayCase(cases[0], blobs, await mkTmpDir("cg-other-"))).questions).toBe(2);
  });

  it("keeps a disk generation that the engine emptied before the source was restored", async () => {
    const root = await mkTmpDir("cg-record-empty-");
    const file = path.join(root, "lib.rs");
    const trace = createCapture([root]);
    trace.begin("test", "empty disk update");
    const options = { cache: "disk", threads: 1 } as const;
    const update = () =>
      trace.invoke("buildProjectIndexIncremental", [root, options], () => buildProjectIndexIncremental(root, options));
    fs.writeFileSync(file, "fn entry() {}\n");
    await update();
    fs.unlinkSync(file);
    expect((await update()).byFile.size).toBe(0);
    fs.writeFileSync(file, "fn entry() {}\n");
    expect((await update()).byFile.size).toBe(1);
    const { cases, blobs, excluded } = trace.finish();
    expect(excluded).toEqual([]);
    expect((await replayCase(cases[0], blobs, await mkTmpDir("cg-other-"))).questions).toBe(6);
  });

  it("does not replay a disk snapshot that the test itself replaced", async () => {
    const root = await mkTmpDir("cg-record-forged-");
    fs.writeFileSync(path.join(root, "lib.ts"), "export const value = 42;\n");
    const trace = createCapture([root]);
    trace.begin("test", "external mutation");
    const options = { cache: "disk", threads: 1 } as const;
    const build = () => trace.invoke("buildProjectIndex", [root, options], () => buildProjectIndex(root, options));
    const index = await build();
    const snapshot = path.join(index.cacheRootDir, "project-index-snapshot.json");
    fs.writeFileSync(snapshot, "changed outside the engine");
    await build();
    expect(trace.finish()).toMatchObject({
      cases: [],
      blobs: {},
      excluded: [{ test: "test", reason: "disk cache changed outside engine" }],
    });
  });

  it("keeps the configured case mode when the same selection is indexed twice", async () => {
    const root = await mkTmpDir("cg-record-casing-");
    const files = ["Lib.ts", "lib.ts"].map((name) => path.join(root, name));
    for (const file of files) fs.writeFileSync(file, "export const value = 42;\n");
    const trace = createCapture([root]);
    trace.begin("test", "case overrides");
    const prior = isFileIdentityCaseInsensitive();
    try {
      for (const mode of [true, false]) {
        trace.invoke("resetFileIdentityCaseSensitivityForTests", [mode], () =>
          resetFileIdentityCaseSensitivityForTests(mode),
        );
        const index = await trace.invoke("buildProjectIndexFromFiles", [root, files], () =>
          buildProjectIndexFromFiles(root, files),
        );
        expect(index.byFile.size).toBe(mode ? 1 : 2);
      }
    } finally {
      resetFileIdentityCaseSensitivityForTests(prior);
    }
    const { cases, blobs, excluded } = trace.finish();
    expect(excluded).toEqual([]);
    expect((await replayCase(cases[0], blobs, await mkTmpDir("cg-other-"))).questions).toBe(4);
  });

  it("moves a directory with its children, then replaces the nonempty directory with a file", async () => {
    const root = await mkTmpDir("cg-record-replace-");
    const other = await mkTmpDir("cg-other-");
    const dir = path.join(root, "package");
    const renamed = path.join(root, "Package");
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, "lib.rs"), "pub fn entry() {}\n");
    const steps: object[] = [];
    const blobs = {};
    const image = journal(root, blobs, steps, () => {});
    image();
    fs.renameSync(dir, renamed);
    image();
    steps.splice(0).forEach((step) => apply(other, blobs, step));
    expect(fs.readdirSync(other)).toEqual(["Package"]);
    expect(fs.readFileSync(path.join(other, "Package/lib.rs"), "utf8")).toBe("pub fn entry() {}\n");
    fs.rmSync(renamed, { recursive: true });
    fs.writeFileSync(renamed, "not a directory");
    image();
    steps.forEach((step) => apply(other, blobs, step));
    expect(fs.readFileSync(path.join(other, "Package"), "utf8")).toBe("not a directory");
  });

  it("retains caller order for parallel questions even when request preparation completes out of order", async () => {
    const root = await mkTmpDir("cg-record-parallel-");
    const file = path.join(root, "lib.ts");
    fs.writeFileSync(file, "export const first = 1;\nexport const second = 2;\n");
    const trace = createCapture([root]);
    trace.begin("test", "parallel requests");
    const index = await trace.invoke("buildProjectIndex", [root], () => buildProjectIndex(root));
    const ask = trace.concurrent(async (line: number) => {
      const request = { file, line, column: 14 };
      return trace.invoke("goToDefinition", [index, request], () => goToDefinition(index, request));
    });
    await ask(2, 1);
    await ask(1, 0);
    const { cases, blobs } = trace.finish();
    const answers = cases[0].steps.filter((step: { kind?: string }) => step.kind === "goToDefinition");
    expect(
      answers.map(
        (step: { observed: { value: { definition: { localName: string } } } }) =>
          step.observed.value.definition.localName,
      ),
    ).toEqual(["first", "second"]);
    expect((await replayCase(cases[0], blobs, await mkTmpDir("cg-other-"))).questions).toBe(4);
  });

  it("keeps the staged and committed versions separate from live and untracked files", async () => {
    const root = await mkTmpDir("cg-record-git-");
    const other = await mkTmpDir("cg-other-git-");
    const blobs = {};
    const version = (value: string) => ({
      path: "value.ts",
      mode: "100644",
      blob: putBlob(blobs, Buffer.from(value)),
    });
    apply(root, blobs, { op: "git", head: [version("old")], staged: [version("staged")] });
    fs.writeFileSync(path.join(root, "value.ts"), "live");
    runGit(root, ["config", "core.autocrlf", "false"]);
    const info = path.join(root, ".git", "info");
    fs.mkdirSync(info, { recursive: true });
    fs.writeFileSync(path.join(info, "exclude"), "ignored.ts\n");
    fs.writeFileSync(path.join(root, "ignored.ts"), "ignored");
    fs.writeFileSync(path.join(root, "extra.ts"), "untracked");
    const steps: object[] = [];
    journal(root, blobs, steps, () => {})();
    for (const step of steps) apply(other, blobs, step);
    expect(runGit(other, ["show", "HEAD:value.ts"])).toBe("old");
    expect(runGit(other, ["show", ":value.ts"])).toBe("staged");
    expect(runGit(other, ["ls-files", "--others", "--exclude-standard"])).toBe("extra.ts");
    expect(runGit(other, ["config", "--local", "--get", "core.autocrlf"])).toBe("false");
    expect(fs.readFileSync(path.join(other, "value.ts"), "utf8")).toBe("live");
  });

  it("rejects an escaping fixture or mutated byte source before writing outside the case", async () => {
    const root = await mkTmpDir("cg-record-boundary-");
    const dir = path.join(root, "case");
    fs.mkdirSync(dir);
    const blob = digest("expected");
    const blobs = { [blob]: Buffer.from("modified").toString("base64") };
    const write = (file: string) => apply(dir, blobs, { op: "write", path: file, blob, stamp: 1 });
    expect(() => write("../escaped.ts")).toThrow(/invalid fixture path/);
    expect(() => write("source.ts")).toThrow(/incorrect blob/);
    expect(fs.readdirSync(root)).toEqual(["case"]);
    expect(fs.readdirSync(dir)).toEqual([]);
  });

  it("preserves typed values and spelling, and only treats diagnostic prose and confidence as advisory", () => {
    const root = process.cwd();
    const input = {
      files: new Set([path.join(root, "a.ts").replaceAll("\\", "/"), path.join(root, "b.ts")]),
      code: "a\\b",
      imports: [{ from: "/literal/path", kind: "star" }],
      map: new Map([["x", undefined]]),
    };
    expect(decode(root, JSON.parse(JSON.stringify(encode(root, input))))).toStrictEqual(input);
    const coverage = { reasons: ["truncated"], unaccountedOccurrence: { range: { start: { column: 4 } } } };
    const expected = { coverage, conflicts: [{ message: "bad" }], confidence: "low", safe: false };
    expect(compare(expected, { ...expected, conflicts: [{ message: "different" }], confidence: "high" })).toHaveLength(
      2,
    );
    expect(() => compare(expected, { ...expected, safe: true })).toThrow(/safe/);
    expect(() => compare(expected, { ...expected, coverage: { ...coverage, reasons: [] } })).toThrow(/reasons/);
    expect(() => compare(expected, { ...expected, coverage: { ...coverage, unaccountedOccurrence: null } })).toThrow(
      /unaccountedOccurrence/,
    );
  });
});
