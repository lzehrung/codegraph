/**
 * What the Rust engine keeps between two processes. Every build here has no owner, so it starts like a new process:
 * from the files and from what an earlier build left in the cache folder. The measure is always a build without a cache.
 */
import { execFile } from "node:child_process";
import fsp from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createAgentSession } from "../src/agent/session.js";
import type { EngineGeneration } from "../src/engine/contracts.js";
import { selectEngine } from "../src/engine/selection.js";
import {
  buildProjectIndexIncremental,
  buildSymbolGraphDetailed,
  type BuildOptions,
  type BuildReport,
} from "../src/index.js";
import type { IndexManifest } from "../src/indexer/build-cache.js";
import { closeDiskCacheDatabase } from "../src/indexer/build-cache/module-cache.js";
import { __resetNativeTreeSitterBindingForTests } from "../src/native/runtime.js";
import { SqliteDatabase } from "../src/sqlite-driver.js";
import { fileIdentityKey, normalizePath } from "../src/util/paths.js";
import { everything } from "./helpers/engine-answers.js";
import { cacheFolder, loadOtherAddon } from "./helpers/engine.js";
import { createTempProjectRoot } from "./helpers/filesystem.js";
import { runGit } from "./helpers/git.js";
import { coldSnapshot, probeAnswers, snapshotOf } from "./helpers/warm-builds.js";

const BUILD: BuildOptions = { cacheStrict: false, threads: 2, useNativeWorkers: false, logLevel: "silent" };
const FILES: Readonly<Record<string, string>> = {
  "go.mod": "module example.com/app\n",
  "main.go": 'package main\n\nimport "example.com/app/store"\n\nfunc main() { store.Open().Close() }\n',
  "kit/kit.go": "package kit\n\nfunc Run() {}\n\nfunc Stop() {}\n",
  "store/all.go": 'package store\n\nimport . "example.com/app/kit"\n\nfunc all() { Run() }\n',
  "store/box.go": "package store\n\ntype Box struct{}\n\nfunc (b *Box) Close() {}\n",
  "store/store.go": "package store\n\nfunc Open() *Box { return &Box{} }\n",
  "web/api.ts": "/** Sends. */\nexport function send(): void {}\n",
  "web/page.ts": 'import { send } from "./api";\nimport data from "./data.json";\nsend();\ndata;\n',
  "web/data.json": '{ "a": 1 }\n',
  "notes.php": "<?php\nrequire 'tools.php';\nrun();\n",
  "tools.php": "<?php\nfunction run() {}\n",
};

const COMPONENT = '<script>\nimport { send } from "./web/api";\nsend();\n</script>\n';

let root: string;

beforeEach(async () => {
  vi.stubEnv("CODEGRAPH_ENGINE", "rust");
  root = await createTempProjectRoot(
    "cg-rust-reopen-",
    Object.entries(FILES).map(([file, contents]) => ({ path: file, contents })),
  );
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  __resetNativeTreeSitterBindingForTests();
});

const at = (file: string): string => normalizePath(path.join(root, file));
const write = async (file: string, text: string): Promise<void> => await fsp.writeFile(at(file), text);
const rename = async (from: string, to: string): Promise<void> => await fsp.rename(at(from), at(to));

function commit(): void {
  runGit(root, ["init"]);
  runGit(root, ["add", "."]);
  runGit(root, ["commit", "-m", "start"]);
}

/** One new process. `read` has the sources of the engine whose text it had to read, `isBuilt` whether it indexed again. */
async function open(opts: BuildOptions = {}): Promise<{ said: string[]; read: string[]; isBuilt: boolean }> {
  const report: BuildReport = { timings: {} };
  const reading = vi.spyOn(fsp, "readFile");
  const index = await buildProjectIndexIncremental(root, { ...BUILD, cache: "disk", report, ...opts });
  const paths = reading.mock.calls.map(([file]) => normalizePath(String(file)));
  reading.mockRestore();
  const read = [...new Set(paths)]
    .filter((file) => /\.(?:go|java|php|py|ts|vue)$/.test(file) && !file.endsWith("/setup.py"))
    .map((file) => file.slice(root.length + 1));
  const isBuilt = !!report.timings.steps?.some(({ name }) => name === "index-manifest");
  // A session also keeps the whole graph for the next process.
  const session = createAgentSession({ root, buildOptions: { ...BUILD, cache: "disk", ...opts } });
  const { symbolGraph } = await session.loadProject();
  session.invalidate();
  return { said: await everything(root, index, symbolGraph), read: read.sort(), isBuilt };
}

async function fresh(): Promise<string[]> {
  const index = await buildProjectIndexIncremental(root, { ...BUILD, cache: "off" });
  return await everything(root, index, await buildSymbolGraphDetailed(index, { logLevel: "silent" }));
}

/** Indexes the project while one file reads as something else. */
async function readingInstead(file: string, read: () => Promise<Buffer>): Promise<BuildReport> {
  const { readFile } = fsp;
  const reading = vi
    .spyOn(fsp, "readFile")
    .mockImplementation(async (...args) => await (String(args[0]).endsWith(`/${file}`) ? read() : readFile(...args)));
  const report: BuildReport = { timings: {} };
  await buildProjectIndexIncremental(root, { ...BUILD, cache: "disk", report });
  reading.mockRestore();
  return report;
}

const SOURCES = Object.keys(FILES)
  .filter((file) => /\.(?:go|php|ts)$/.test(file))
  .sort();

type Row = { file: string; sig: string; payload: Uint8Array };

/** Runs `change` on the rows that the engine has in the store. */
function withRows<T>(run: (rows: Row[], database: SqliteDatabase) => T): T {
  const database = new SqliteDatabase(path.join(cacheFolder(root), "index-cache.sqlite"));
  try {
    const rows = database.prepare("SELECT file, sig, payload FROM module_cache WHERE version = -1 ORDER BY file").all();
    return run(rows as Row[], database);
  } finally {
    database.close();
  }
}
const storedFiles = (): string[] => withRows((rows) => rows.map(({ file }) => file));

describe("a project that the Rust engine opens again", () => {
  it("reopens a split CRLF re-export after it switches away from a same-named decoy", async () => {
    await write("web/decoy.ts", FILES["web/api.ts"]!);
    await write("web/barrel.ts", 'export { send } from "./decoy";\n');
    await write("web/client.ts", 'import { send } from "./barrel";\nexport function call() { send(); }\n');
    await write("web/control.ts", 'import { send } from "./decoy";\nexport function other() { send(); }\n');
    const probe = {
      uses: [{ file: "web/client.ts", line: 2, token: "send" }],
      declarations: ["web/api.ts", "web/decoy.ts"].map((file) => ({ file, line: 2, token: "send" })),
      rename: true,
    };
    commit();
    const warm = (report?: BuildReport) =>
      buildProjectIndexIncremental(root, { ...BUILD, cache: "disk", ...(report ? { report } : {}) });
    expect((await probeAnswers(root, await snapshotOf(root, await warm()), probe)).gotos).toEqual([
      "web/decoy.ts:2:17",
    ]);
    closeDiskCacheDatabase(root, { cache: "disk" });

    await write("web/barrel.ts", 'export\r\n{ send }\r\nfrom "./api";\r\n');
    runGit(root, ["add", "web/barrel.ts"]);
    runGit(root, ["commit", "-m", "Switch barrel"]);
    await warm();
    closeDiskCacheDatabase(root, { cache: "disk" });
    const report: BuildReport = { timings: {} };
    const answers = await probeAnswers(root, await snapshotOf(root, await warm(report)), probe);
    expect(report.files?.parsed).toBe(0);
    expect(answers).toEqual(await probeAnswers(root, await coldSnapshot(root), probe));
    expect(answers.gotos).toEqual(["web/api.ts:2:17"]);
    const api = [
      "web/api.ts:2:17",
      "web/barrel.ts:2:3",
      "web/client.ts:1:10",
      "web/client.ts:2:26",
      "web/page.ts:1:10",
      "web/page.ts:3:1",
    ];
    const decoy = ["web/control.ts:1:10", "web/control.ts:2:27", "web/decoy.ts:2:17"];
    expect(answers.references).toEqual([
      { coverage: "complete", sites: api },
      { coverage: "complete", sites: decoy },
    ]);
    expect(answers.renames).toEqual([
      { safe: true, sites: api },
      { safe: true, sites: decoy },
    ]);
    expect(answers.calls.filter((edge) => /web\/(?:client|control)\.ts:/.test(edge))).toEqual([
      "web/client.ts:call -> web/api.ts:send @web/client.ts:2:26",
      "web/control.ts:other -> web/decoy.ts:send @web/control.ts:2:27",
    ]);
  });

  it("reads no source that Git calls unchanged, and says the same", async () => {
    commit();
    const first = await open();
    expect(first).toMatchObject({ read: SOURCES, isBuilt: true });
    expect(first.said).toEqual(await fresh());
    expect(await open()).toEqual({ said: first.said, read: [], isBuilt: false });
  });

  it.each([
    ["Git knows the files", true],
    ["nothing knows them", false],
  ])("reads what changed, and nothing else, when %s", async (_name, isRepository) => {
    if (isRepository) commit();
    await open();
    const git = (...args: string[]) => (isRepository ? runGit(root, args) : "");
    const store = FILES["store/store.go"]!;
    // The files that have to be read then, and those that every later process has to read as well.
    const steps: [label: string, change: () => unknown, read: string[], always?: string[]][] = [
      ["a body", () => write("store/store.go", store.replace("{}", "{ }")), ["store/store.go"]],
      ["a type", () => write("store/store.go", "package store\n\nfunc Open() int { return 1 }\n"), ["store/store.go"]],
      ["the first text again", () => write("store/store.go", store), ["store/store.go"]],
      // Only its text says whether a file that Git does not know has changed.
      ["a new file", () => write("web/more.ts", 'export * from "./api";\n'), ["web/more.ts"], ["web/more.ts"]],
      ["the new file in Git", () => git("add", "."), ["web/more.ts"]],
      ["no box", () => fsp.rm(at("store/box.go")), []],
      ["the box again", () => write("store/box.go", FILES["store/box.go"]!), ["store/box.go"]],
      ["another name", () => rename("web/more.ts", "web/most.ts").then(() => git("add", ".")), ["web/most.ts"]],
      ["the module path", () => write("go.mod", "module example.com/other\n"), []],
      ["a component", () => write("App.vue", COMPONENT).then(() => git("add", ".")), ["App.vue"]],
      ["its markup", () => write("App.vue", `${COMPONENT}<template>{{ send }}</template>\n`), ["App.vue"]],
      ["its script", () => write("App.vue", COMPONENT.replace("</script>", "send();\n</script>")), ["App.vue"]],
      ["no component", () => fsp.rm(at("App.vue")), []],
      ["a PHP file", () => write("tools.php", "<?php\nfunction walk() {}\n"), ["tools.php"]],
    ];
    for (const [label, change, read, always = []] of steps) {
      await change();
      const expected = await fresh();
      const opened = await open();
      const again = await open();
      expect(opened.said, label).toEqual(expected);
      expect(again.said, `${label}, opened again`).toEqual(expected);
      expect(again.isBuilt, label).toBe(false);
      if (isRepository) expect([opened.read, again.read], label).toEqual([read, always]);
    }
    expect(storedFiles()).toEqual([...SOURCES, "web/most.ts"].sort());
  });

  it("does not take a text of the same size and time for the same text", async () => {
    await open();
    const { atime, mtime } = await fsp.stat(at("web/api.ts"));
    await write("web/api.ts", FILES["web/api.ts"]!.replace("send", "sent"));
    await fsp.utimes(at("web/api.ts"), atime, mtime);
    const { said } = await open();
    expect(said).toEqual(await fresh());
    expect(said.some((line) => line.startsWith("uses of sent"))).toBe(true);
  });

  it.each<[string, (row: Row) => { sig?: string; payload?: Uint8Array | string }]>([
    ["cut short", ({ payload }) => ({ payload: payload.slice(0, payload.length / 2) })],
    ["empty", () => ({ payload: new Uint8Array() })],
    ["changed in one byte", ({ payload }) => ({ payload: payload.with(payload.length - 9, payload.at(-9)! ^ 1) })],
    ["for another language", ({ sig }) => ({ sig: sig.replace(":ts:", ":js:") })],
    ["the text of another program", () => ({ payload: "{bad json" })],
  ])("reads a file again whose facts are %s, and keeps them anew", async (_name, damage) => {
    commit();
    const { said } = await open();
    withRows((rows, database) => {
      const row = rows.find(({ file }) => file === "web/api.ts")!;
      const { sig, payload } = { ...row, ...damage(row) };
      database.prepare("UPDATE module_cache SET sig = ?, payload = ? WHERE file = ?").run(sig, payload, row.file);
    });
    expect(await open()).toEqual({ said, read: ["web/api.ts"], isBuilt: false });
    expect(await open()).toEqual({ said, read: [], isBuilt: false });
  });

  it("rebuilds a 3.18.0 declaration cache before opening its marks", async () => {
    const box = [
      "class Box:",
      "    @classmethod",
      "    def make(cls): return cls()",
      "    @staticmethod",
      "    def static(): return 1",
      "    def instance(self): return 2",
      "",
    ].join("\n");
    await write("box.py", box);
    commit();
    const said = await fresh();
    expect(said).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/"localName":"make".*?"callable":\{"kind":"class-method"/),
        expect.stringMatching(/"localName":"static".*?"callable":\{"kind":"static-method"/),
        expect.stringMatching(/"localName":"instance".*?"callable":\{"kind":"instance-method"/),
      ]),
    );
    await open();
    closeDiskCacheDatabase(root, { cache: "disk" });

    const manifestPath = path.join(cacheFolder(root), "manifest.json");
    const manifest: IndexManifest = JSON.parse(await fsp.readFile(manifestPath, "utf8"));
    const oldEpoch = 5554663135237492;
    manifest.buildOptions = { ...manifest.buildOptions, coreAlgorithmEpoch: oldEpoch };
    await fsp.writeFile(manifestPath, JSON.stringify(manifest));
    withRows((_rows, database) => {
      // The native row for box.py written by the released 3.18.0 Windows addon (layout 31).
      const sig = `e4ae9f07ebfdcfa4b4f2cb9a0502e8ea89cee0f4:python:d9dcd0228ad46995:${oldEpoch}`;
      const payload = Buffer.from(
        "SOg046hQscQAAUQehv14+/ACBQAAigEAAAADD3oBAAUPMLbExWndvw0BAAIRGwEBAi8BAQIyFgEBAmABAwIbHAEBAoEBAQQGBAYDAAEBAeILK3iL/N2eMLbExWndvw0tHgQCAAEi+548SEfgie4ByaHNs7g/KJUwtsTFad2/DQEAAwUDAwYBiIKAAUx9h2bCZE/VAgICJS0GBQABgoCAgAEw2qeWAq2AHAEhQm0XU9kqiwEBJBsIBgABBpxHcnjdPQ1F+QhdOC0gFCYBAgcJBAcGAYiCgAGy3vJOOP9kkwQBCGtEY5giCqfTCQ4GAwAAAAEBFAoLAQoBDhQEAgABAQEGBQMDAAIBHQ0DAwECAgEAAQIUCwwECgEOFQYFAAMBAQ4bCAYABAEBBgkEBwAFAQoAAQECMLbExWndvw0AAQQEAwEAAQUDAQIwtsTFad2/DQEaBAcDAQQAAAcAAQIBBwEFIAADAAAAAAEAAQAAAAEAAQEAAQAAAAIBAwEBAQEAAAAAAAAAAAAABTDap5YCrYAcA5xHcnjdPQ1FBLLe8k44/2STBeILK3iL/N2eAPuePEhH4InuAQAGcHl0aG9uBwALHDxOaYoBigEIAwsEAwwGCARCb3hjbGFzc21ldGhvZG1ha2VjbHNzdGF0aWNtZXRob2RzdGF0aWNpbnN0YW5jZXNlbGYAAAAAAAAAAAEAAAEAAA==",
        "base64",
      );
      const change = database
        .prepare("UPDATE module_cache SET sig = ?, payload = ? WHERE file = ?")
        .run(sig, payload, "box.py");
      expect(change.changes).toBe(1);
    });

    expect(await open()).toEqual({ said, read: ["box.py"], isBuilt: true });
    expect(await open()).toEqual({ said, read: [], isBuilt: false });
  });

  it("takes nothing that another build of the engine left", async () => {
    commit();
    const { said } = await open();
    const generation = selectEngine(["a.ts"], undefined)!.engine.EngineGeneration.empty("", false);
    const build = vi.spyOn(Reflect.getPrototypeOf(generation) as EngineGeneration, "builtFrom");
    build.mockReturnValue("another");
    expect(await open()).toEqual({ said, read: SOURCES, isBuilt: true });
    expect(await open()).toEqual({ said, read: [], isBuilt: false });
    build.mockRestore();
    expect(await open()).toEqual({ said, read: SOURCES, isBuilt: true });
  });

  it("does without a store that is no database, and makes a new one", async () => {
    commit();
    const { said } = await open();
    await write(".codegraph/cache/index-v1/index-cache.sqlite", "no database ".repeat(1000));
    expect(await open()).toMatchObject({ said, read: SOURCES });
    expect((await open()).said).toEqual(said);
    expect(await open()).toEqual({ said, read: [], isBuilt: false });
  });

  it("keeps what several processes write at once", async () => {
    await open();
    const module = pathToFileURL(path.resolve("dist/indexer/build-cache/module-cache.js")).href;
    const script = `
      const { engineFactsStore } = await import(${JSON.stringify(module)});
      const [, root, writer] = process.argv;
      const store = engineFactsStore(root, { cache: "disk" }, "1");
      for (let at = 10; at < 50; at++) {
        const facts = new Uint8Array(9000).fill(writer);
        store.keep([{ file: \`\${root}/\${writer}-\${at}.ts\`, language: "ts", signature: "1", facts }]);
      }`;
    const run = async (writer: number) =>
      await promisify(execFile)(
        process.execPath,
        ["--input-type=module", "-e", script, normalizePath(root), `${writer}`],
        { windowsHide: true },
      );
    await Promise.all([1, 2, 3].map(run));
    const written = withRows((rows) => rows.filter(({ payload }) => payload.length === 9000));
    expect(written).toHaveLength(120);
    expect(written.every(({ file, payload }) => payload.every((byte) => byte === Number(file[0])))).toBe(true);
  });

  it("does without a folder that it cannot write to", async () => {
    commit();
    await write("taken", "a file where the cache folder should be");
    const cacheDir = path.join(root, "taken");
    const expected = await fresh();
    for (const _time of [1, 2]) expect(await open({ cacheDir })).toMatchObject({ said: expected, read: SOURCES });
    expect(await fsp.readFile(cacheDir, "utf8")).toContain("a file where");
  });

  it("opens a copy under its own folder, with what the original left", async () => {
    commit();
    const withoutRoot = ({ said }: { said: string[] }): string[] =>
      said.map((line) => line.replaceAll(fileIdentityKey(normalizePath(root)), ""));
    const said = withoutRoot(await open());
    closeDiskCacheDatabase(root, { cache: "disk" });
    const original = root;
    root = await createTempProjectRoot("cg-rust-copy-", []);
    await fsp.cp(original, root, { recursive: true, preserveTimestamps: true });
    // A file of the original that changes later is no news for the copy.
    await fsp.writeFile(path.join(original, "web/api.ts"), "export function other(): void {}\n");
    const copy = await open();
    expect(withoutRoot(copy)).toEqual(said);
    expect(copy.read).toEqual([]);
    await write("web/api.ts", FILES["web/api.ts"]!.replace("send", "sent"));
    const edited = await open();
    expect(edited.said).toEqual(await fresh());
    expect(edited.read).toEqual(["web/api.ts"]);
  });

  it("sees a manifest that no listing has", async () => {
    await write(".gitignore", "go.work\n");
    await fsp.mkdir(at("aid"));
    await write("aid/go.mod", "module example.com/aid\n");
    await write("aid/aid.go", "package aid\n\nfunc Run() {}\n");
    await write("main.go", 'package main\n\nimport "example.com/aid"\n\nfunc main() { aid.Run() }\n');
    commit();
    await open();
    for (const text of ["go 1.22\n\nuse .\nuse ./aid\n", "go 1.22\n\nuse .\n"]) {
      await write("go.work", text);
      const expected = await fresh();
      expect((await open()).said).toEqual(expected);
      expect(await open()).toEqual({ said: expected, read: [], isBuilt: false });
    }
  });

  it("sees a file that an import looked for in vain, and that it is gone again", async () => {
    await write(".gitignore", "made/\n");
    await write("web/page.ts", 'import { send } from "./api";\nimport box from "../made/box.json";\nsend();\nbox;\n');
    commit();
    const before = (await open()).said;
    expect(before).toEqual(await fresh());
    await fsp.mkdir(at("made"));
    await write("made/box.json", "{}\n");
    for (const change of [() => {}, () => fsp.rm(at("made"), { recursive: true })]) {
      await change();
      const expected = await fresh();
      expect(await open()).toEqual({ said: expected, read: [], isBuilt: true });
      expect(await open()).toEqual({ said: expected, read: [], isBuilt: false });
    }
    expect((await open()).said).toEqual(before);
  });

  it("knows the AngularJS names of a file again", async () => {
    await write("web/shop.js", 'angular.module("shop", []).controller("CartCtrl", function CartCtrl() {});\n');
    await write("web/cart.html", '<div ng-app="shop" ng-controller="CartCtrl"></div>\n');
    commit();
    const { said } = await open();
    expect(said).toEqual(await fresh());
    expect(said.some((line) => line.includes("angularJsFacts"))).toBe(true);
    expect(await open()).toMatchObject({ said, isBuilt: false });
  });

  it.each([
    ["at first", false],
    ["when its facts are gone", true],
  ])("tries a file again that nobody could read %s", async (_name, wasIndexed) => {
    commit();
    if (wasIndexed) {
      await open();
      withRows((_rows, database) => database.exec("DELETE FROM module_cache WHERE file = 'web/api.ts'"));
    }
    for (const _time of [1, 2]) {
      const report = await readingInstead("web/api.ts", () => Promise.reject(new Error("not now")));
      expect(report.files?.failed).toBe(1);
    }
    expect(storedFiles()).toEqual(SOURCES.filter((file) => file !== "web/api.ts"));
    const expected = await fresh();
    expect(await open()).toEqual({ said: expected, read: ["web/api.ts"], isBuilt: true });
    expect(await open()).toEqual({ said: expected, read: [], isBuilt: false });
  });

  it("keeps nothing of a text that came after the signature", async () => {
    commit();
    await readingInstead("web/page.ts", async () => Buffer.from('import "./other";\n'));
    expect(storedFiles()).toEqual(SOURCES.filter((file) => file !== "web/page.ts"));
    expect((await open()).said).toEqual(await fresh());
  });

  it("opens a file that Git stores in another form like any other, but has to read it", async () => {
    await write(".gitattributes", "* text=auto\n");
    await write("web/page.ts", FILES["web/page.ts"]!.replace("\n", "\r\n"));
    commit();
    const { said } = await open();
    expect(said).toEqual(await fresh());
    expect(await open()).toEqual({ said, read: ["web/page.ts"], isBuilt: false });
  });

  it("reopens consistently as a component that uses a package export comes and goes", async () => {
    await write("package.json", '{ "name": "kit", "exports": { "./api": "./web/api.ts" } }');
    // Git-normalized sources are read directly instead of restored from stored facts.
    await write(".gitattributes", "* text=auto\n");
    await write("web/page.ts", 'import { send } from "kit/api";\r\nsend();\n');
    await write("web/api.ts", FILES["web/api.ts"]!.replace("\n", "\r\n"));
    for (const directory of ["kit", "store"]) await fsp.rm(at(directory), { recursive: true });
    await fsp.rm(at("main.go"));
    commit();
    const add = async (): Promise<void> => await write("App.vue", COMPONENT);
    const remove = async (): Promise<void> => await fsp.rm(at("App.vue"));
    for (const change of [add, remove, add, remove]) {
      await change();
      const expected = await fresh();
      expect((await open()).said).toEqual(expected);
      expect((await open()).said).toEqual(expected);
    }
  });
});

describe("one cache that both engines open", () => {
  const kit = "package kit;\npublic class Kit { public static void run() {} }\n";
  const tool = "package kit;\npublic class Tool { public static void run() {} }\n";

  // Only languages with two readers can open the same source through either engine.
  beforeEach(async () => {
    root = await createTempProjectRoot("cg-two-engine-reopen-", [
      { path: "kit/Kit.java", contents: kit },
      { path: "kit/Tool.java", contents: tool },
      {
        path: "client/Client.java",
        contents: "package client;\nimport kit.Kit;\npublic class Client { void go() { Kit.run(); } }\n",
      },
    ]);
  });

  /** What a new process runs: Rust unless its addon has no such engine, or somebody asks for the other one. */
  const start = {
    rust: () => vi.stubEnv("CODEGRAPH_ENGINE", ""),
    older: () => {
      vi.stubEnv("CODEGRAPH_ENGINE", "");
      loadOtherAddon();
    },
    typescript: () => vi.stubEnv("CODEGRAPH_ENGINE", "typescript"),
  };

  it("gives each the answers of a new index, whoever opened it before", async () => {
    commit();
    const turns = ["rust", "older", "typescript", "rust", "typescript", "older", "rust"] as const;
    for (const [at, engine] of turns.entries()) {
      start[engine]();
      expect((await open()).said, `turn ${at}: ${engine}`).toEqual(await fresh());
      await write("kit/Kit.java", kit.replace("run()", `turn${at}()`));
      await write("kit/Tool.java", tool.replace("run()", `turn${at}()`));
      const { said } = await open();
      expect(said, `turn ${at}: ${engine}, after an edit`).toEqual(await fresh());
      expect(said.filter((line) => line.startsWith(`uses of turn${at}`))).toHaveLength(2);
      __resetNativeTreeSitterBindingForTests();
    }
  });

  it("keeps what each has stored, so that neither builds again after the other", async () => {
    commit();
    await open();
    start.typescript();
    expect(await open()).toMatchObject({ said: await fresh(), isBuilt: true });
    const take = async (engine: keyof typeof start) => {
      start[engine]();
      const { said, ...work } = await open();
      expect(said, engine).toEqual(await fresh());
      return work;
    };
    const none = { read: [], isBuilt: false };
    for (const engine of ["rust", "typescript", "rust"] as const) expect(await take(engine), engine).toEqual(none);
    await write("kit/Kit.java", kit.replace("run()", "walk()"));
    // The older reader re-extracts the importer whose declaration input changed.
    const reads = { typescript: ["client/Client.java", "kit/Kit.java"], rust: ["kit/Kit.java"] };
    for (const engine of ["typescript", "rust"] as const) {
      expect((await take(engine)).read, engine).toEqual(reads[engine]);
    }
    for (const engine of ["typescript", "rust"] as const) expect(await take(engine), engine).toEqual(none);
  });

  it("lets two processes with different engines work at the same time", async () => {
    commit();
    const code = `
      const { buildProjectIndexIncremental } = await import(process.argv[1]);
      const report = { timings: {} };
      const options = { cache: "disk", cacheStrict: false, threads: 1, logLevel: "silent", report };
      const index = await buildProjectIndexIncremental(process.argv[2], options);
      const names = [...index.byFile.values()].flatMap(({ locals }) => locals.map(({ localName }) => localName));
      console.log(JSON.stringify({ engine: report.engine.families.jvm.engine, parsed: report.files.parsed, names }));`;
    const dist = pathToFileURL(path.resolve("dist", "index.js")).href;
    const run = async (engine: string): Promise<{ engine: string; parsed: number; names: string[] }> => {
      const args = ["--input-type=module", "--eval", code, dist, root];
      const env = { ...process.env, CODEGRAPH_ENGINE: engine };
      const { stdout } = await promisify(execFile)(process.execPath, args, { env, windowsHide: true });
      return JSON.parse(stdout) as { engine: string; parsed: number; names: string[] };
    };
    for (const round of [0, 1, 2, 3]) {
      await write("kit/Kit.java", kit.replace("run()", `round${round}()`));
      const both = await Promise.all(["rust", "typescript"].map(run));
      expect(both.map(({ engine }) => engine)).toEqual(["rust", "typescript"]);
      for (const { engine, parsed, names } of both) {
        expect(names.filter((name) => name.startsWith("round"))).toEqual([`round${round}`]);
        // The edited file, and at most the one that imports it.
        if (round) expect(parsed, engine).toBeLessThanOrEqual(2);
      }
    }
  });
});
