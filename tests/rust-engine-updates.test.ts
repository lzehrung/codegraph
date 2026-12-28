/**
 * An update of the Rust engine is a transaction: it works beside the earlier state, and only a finished build becomes
 * the state that the next one starts from.
 */
import { execFileSync } from "node:child_process";
import fsp from "node:fs/promises";
import path from "node:path";
import v8 from "node:v8";
import vm from "node:vm";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { resolveCodegraphTargetWithSession } from "../src/agent/explain.js";
import { searchCodegraphWithSession, type AgentSearchResult } from "../src/agent/search.js";
import { createAgentSession, withRequestSession } from "../src/agent/session.js";
import { workspaceSymbolsWithSession } from "../src/agent/workspace-symbols.js";
import type { EngineGeneration, EngineUpdate } from "../src/engine/contracts.js";
import { engineViewOf, type EngineHistory, type EngineView } from "../src/engine/view.js";
import {
  buildProjectIndex,
  buildProjectIndexIncremental,
  buildSymbolGraphDetailed,
  goToDefinition,
  type BuildOptions,
} from "../src/index.js";
import { clearMemoryCache, memoryEngineHistory } from "../src/indexer/build-cache.js";
import { buildDiscoveredProjectIndex } from "../src/indexer/build-index.js";
import type { ModuleIndex, ProjectIndex } from "../src/indexer/types.js";
import { normalizePath } from "../src/util/paths.js";
import { createTempProjectRoot } from "./helpers/filesystem.js";

const BUILD: BuildOptions = { cache: "memory", threads: 2, useNativeWorkers: false, logLevel: "silent" };
const LIB = "export function run(): void {}\nexport function walk(): void {}\n";
const USER = 'import { run, walk } from "./lib";\nrun();\nwalk();\n';
const NOTES = "def note():\n    pass\n\nnote()\n";

let root: string;

beforeEach(async () => {
  vi.stubEnv("CODEGRAPH_ENGINE", "rust");
  root = await createTempProjectRoot("cg-rust-updates-", [
    { path: "lib.ts", contents: LIB },
    { path: "user.ts", contents: USER },
    { path: "notes.py", contents: NOTES },
  ]);
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

const write = async (file: string, text: string): Promise<void> => await fsp.writeFile(path.join(root, file), text);

/** Where every name of the user file leads, and the shape of the index. */
async function answers(index: ProjectIndex): Promise<string[]> {
  const lines = [...index.byFile.values()].map(
    (module) => `${path.basename(module.file)} ${module.locals.map(({ localName }) => localName).join()}`,
  );
  const file = normalizePath(path.join(root, "user.ts"));
  for (const [line, column] of [
    [1, 10],
    [1, 15],
    [2, 1],
    [3, 1],
  ] as const) {
    const found = await goToDefinition(index, { file, line, column });
    const { start } = found.status === "ok" ? found.definition.range : { start: undefined };
    lines.push(`${line}:${column} ${start ? `${start.line}:${start.column}` : "none"}`);
  }
  return lines;
}

const freshAnswers = async (): Promise<string[]> =>
  await answers(await buildProjectIndex(root, { ...BUILD, cache: "off" }));

/** The files of which somebody has asked for every declaration. The engine keeps the others in its columns. */
function readFiles(index: ProjectIndex): string[] {
  const isUnread = (module: ModuleIndex): boolean => !!Object.getOwnPropertyDescriptor(module, "locals")?.get;
  const read = [...index.byFile.values()].filter((module) => !isUnread(module));
  return read.map(({ file }) => path.basename(file)).sort();
}

/** The calls of the engine that an update makes, then the first file of the index and its last message. */
type Step = "update" | "stale" | "finish" | "files" | "modules" | "file" | "complete";

/** The same generation, except that the update made from it breaks at `step`. */
function breaking(generation: EngineGeneration, step: Step): EngineGeneration {
  const broken = (at: Step): void => {
    if (at === step) throw new Error(`broken at ${step}`);
  };
  const wrap = <T extends object>(target: T, changes: Partial<T>): T =>
    new Proxy(target, {
      get(on, name) {
        const known: unknown = Reflect.get(name in changes ? changes : on, name);
        return typeof known === "function" ? known.bind(on) : known;
      },
    });
  return wrap(generation, {
    update: (files) => {
      broken("update");
      const update = generation.update(files);
      const changes: Partial<EngineUpdate> = {
        stale: () => {
          broken("stale");
          return update.stale();
        },
        finish: (...args) => {
          broken("finish");
          const next = update.finish(...args);
          return wrap(next, {
            files: () => {
              broken("files");
              return next.files();
            },
            modules: (wanted, word) => {
              broken("modules");
              return next.modules(wanted, word, generation);
            },
          });
        },
      };
      return wrap(update, changes);
    },
  });
}

/** Lets `around` make the engine's next read of a file. A build reads it once before, for its signature. */
function onEngineRead(file: string, around: (read: () => Promise<Buffer>) => Promise<Buffer>): { mockRestore(): void } {
  const { readFile } = fsp;
  let reads = 0;
  return vi.spyOn(fsp, "readFile").mockImplementation(async (...args) => {
    const isEngine = String(args[0]).endsWith(`/${file}`) && ++reads === 2;
    return isEngine ? await around(async () => await readFile(path.join(root, file))) : await readFile(...args);
  });
}

describe("an update of the Rust engine", () => {
  it.each<Step>(["update", "stale", "finish", "files", "modules", "file", "complete"])(
    "leaves the earlier state as it was when it breaks at %s",
    async (step) => {
      const engineHistory: EngineHistory = { newest: undefined };
      const old = await buildDiscoveredProjectIndex(root, BUILD, { engineHistory });
      const before = await answers(old);
      const newest = engineHistory.newest!;
      await write("lib.ts", `\n${LIB}`);

      engineHistory.newest = { ...newest, generation: breaking(newest.generation, step) };
      const { newest: breakable } = engineHistory;
      const onProgress: BuildOptions["onProgress"] = ({ phase, message }) => {
        if (step === "file" && message.startsWith("Indexed ")) throw new Error("broken at file");
        if (step === "complete" && phase === "complete") throw new Error("broken at complete");
      };
      const broken = buildDiscoveredProjectIndex(root, { ...BUILD, onProgress }, { engineHistory });
      await expect(broken).rejects.toThrow(`broken at ${step}`);
      expect(engineHistory.newest).toBe(breakable);
      expect(await answers(old)).toEqual(before);

      engineHistory.newest = newest;
      const next = await buildDiscoveredProjectIndex(root, BUILD, { engineHistory });
      expect(engineHistory.newest).not.toBe(newest);
      expect(await answers(next)).toEqual(await freshAnswers());
      expect(await answers(old)).toEqual(before);
    },
  );

  it("keeps two builds apart that overlap", async () => {
    const engineHistory: EngineHistory = { newest: undefined };
    const build = async (): Promise<ProjectIndex> => await buildDiscoveredProjectIndex(root, BUILD, { engineHistory });
    const first = await build();
    const newest = engineHistory.newest;

    // One build has read a text and waits, while another one starts, sees a new file and finishes.
    let open = (): void => {};
    const gate = new Promise<void>((resolve) => (open = resolve));
    let reach = (): void => {};
    const reached = new Promise<void>((resolve) => (reach = resolve));
    const reading = onEngineRead("lib.ts", async (read) => {
      const text = await read();
      reach();
      await gate;
      return text;
    });
    await write("lib.ts", LIB.replace("walk", "crawl"));
    const held = build();
    await reached;
    await write("added.ts", "export function added(): void {}\n");
    await write("lib.ts", `// moved\n${LIB}`);
    const second = await build();
    const published = engineHistory.newest;
    expect(published).not.toBe(newest);
    open();
    const third = await held;
    reading.mockRestore();
    expect(engineHistory.newest, "a build that started earlier does not replace a newer state").toBe(published);

    const names = (index: ProjectIndex): string[] =>
      [...index.byFile.values()].flatMap(({ locals }) => locals.map(({ localName }) => localName));
    expect(names(first)).toEqual(["run", "walk", "note"]);
    expect(names(second)).toEqual(["added", "run", "walk", "note"]);
    expect(names(third)).toEqual(["run", "crawl", "note"]);
    const lines = async (index: ProjectIndex): Promise<string[]> => (await answers(index)).slice(-2);
    expect(await lines(first)).toEqual(["2:1 1:17", "3:1 2:17"]);
    expect(await lines(second)).toEqual(["2:1 2:17", "3:1 3:17"]);
    expect(await lines(third)).toEqual(["2:1 1:17", "3:1 none"]);
    expect(await answers(await build())).toEqual(await answers(second));
  });

  it("reads a file again that changed between its signature and its text", async () => {
    const engineHistory: EngineHistory = { newest: undefined };
    const build = async (): Promise<ProjectIndex> => await buildDiscoveredProjectIndex(root, BUILD, { engineHistory });
    await build();
    const listed = `// listed\n${LIB}`;
    await write("lib.ts", listed);
    const reading = onEngineRead("lib.ts", async (read) => {
      await write("lib.ts", LIB);
      return await read();
    });
    expect((await answers(await build())).slice(-2)).toEqual(["2:1 1:17", "3:1 2:17"]);
    reading.mockRestore();
    await write("lib.ts", listed);
    expect(await answers(await build())).toEqual(await freshAnswers());
  });

  it("serves a session whose build was given up", async () => {
    const session = createAgentSession({ root, buildOptions: BUILD, freshness: { policy: "auto" } });
    const before = await session.loadProject({ symbolGraph: "skip" });
    await write("lib.ts", `// moved\n${LIB}`);
    session.invalidate();
    const abandoned = session.loadProject({ symbolGraph: "skip" });
    session.invalidate();
    await write("lib.ts", `// moved\n// again\n${LIB}`);
    const loaded = await session.loadProject({ symbolGraph: "skip" });
    await abandoned;
    expect(await answers(loaded.index)).toEqual(await freshAnswers());
    expect((await answers(before.index)).slice(-2)).toEqual(["2:1 1:17", "3:1 2:17"]);
  });

  it("keeps what it knows about the importers of a file that nobody lists", async () => {
    const importer = (name: string): string => `import data from "./${name}.json";\nexport const all = data;\n`;
    for (let at = 0; at < 12; at += 1) await write(`use${at}.ts`, importer("shared"));
    for (const [file, text] of [
      ["shared.json", "{}"],
      ["own.json", "{}"],
      ["own.ts", importer("own")],
    ] as const) {
      await write(file, text);
    }
    const session = createAgentSession({ root, buildOptions: BUILD, freshness: { policy: "auto" } });
    await session.loadProject();
    /** How many files keep their results over an edit and how many do not, and where an import of each data file leads. */
    const after = async (edit: Promise<void>): Promise<unknown[]> => {
      await edit;
      session.markChanged!();
      expect(await session.checkFreshness!()).toMatchObject({ state: "refreshed" });
      const { index } = await session.loadProject();
      const { keptResults, droppedResults } = engineViewOf(index)!.generation.work();
      const targets = ["use7.ts", "own.ts"].map((file) => {
        const edge = index.graph.edges.find(({ from }) => path.basename(from) === file)!;
        return edge.to.type === "file" ? path.basename(edge.to.path) : edge.to.type;
      });
      return [keptResults, droppedResults, ...targets];
    };
    expect(await after(write("lib.ts", `${LIB}// more\n`))).toEqual([14, 1, "shared.json", "own.json"]);
    expect(await after(fsp.rm(path.join(root, "own.json")))).toEqual([14, 1, "shared.json", "external"]);
    expect(await after(write("own.json", "[]"))).toEqual([14, 1, "shared.json", "own.json"]);
    session.invalidate();
  });

  it("shows the lists of a module as they were, whenever somebody first reads them", async () => {
    const engineHistory: EngineHistory = { newest: undefined };
    const build = async (): Promise<ProjectIndex> => await buildDiscoveredProjectIndex(root, BUILD, { engineHistory });
    const old = await build();
    await write("lib.ts", "export const other = 1;\n");
    const next = await build();
    const lib = (index: ProjectIndex): ModuleIndex =>
      [...index.byFile.values()].find(({ file }) => file.endsWith("/lib.ts"))!;
    const names = ({ locals, exports }: Pick<ModuleIndex, "locals" | "exports">): string[][] => [
      locals.map(({ localName }) => localName),
      exports.map((entry) => ("exportedAs" in entry ? entry.exportedAs : entry.type)),
    ];
    expect(names(lib(next))).toEqual([["other"], ["other"]]);
    // To whoever copies, lists or changes a module they are properties like any other.
    const module = lib(old);
    expect(Object.keys(module)).toEqual(expect.arrayContaining(["file", "imports", "locals", "exports"]));
    expect(names({ ...module })).toEqual(names(structuredClone(module)));
    expect(names(module)).toEqual([
      ["run", "walk"],
      ["run", "walk"],
    ]);
    const [entry] = module.exports;
    expect(entry?.type === "local" && entry.target).toBe(module.locals[0]);
    const changed = lib(await build());
    changed.locals = module.locals;
    expect(names(changed)).toEqual([["run", "walk"], ["other"]]);
  });

  it("keeps the module of each file that says the same as before", async () => {
    await write("user.ts", `${USER}import { late } from "./late";\nlate();\n`);
    const engineHistory: EngineHistory = { newest: undefined };
    type Shown = Pick<ModuleIndex, "locals" | "exports" | "imports">;
    const modulesOf = (index: ProjectIndex): Map<string, ModuleIndex> =>
      new Map(Array.from(index.byFile.values(), (module) => [path.basename(module.file, ".ts"), module]));
    const shown = (modules: Map<string, ModuleIndex>): (Shown & { name: string })[] =>
      Array.from(modules, ([name, { locals, exports, imports }]) => ({ name, locals, exports, imports }));
    let last = modulesOf(await buildDiscoveredProjectIndex(root, BUILD, { engineHistory }));
    /** The files whose modules an update makes, while the index before it stays as it was. */
    const update = async (): Promise<string[]> => {
      const before = structuredClone(shown(last));
      const next = modulesOf(await buildDiscoveredProjectIndex(root, BUILD, { engineHistory }));
      expect(shown(last)).toEqual(before);
      expect(shown(next)).toEqual(shown(modulesOf(await buildProjectIndex(root, { ...BUILD, cache: "off" }))));
      const news = [...next].filter(([name, module]) => module !== last.get(name)).map(([name]) => name);
      last = next;
      return news.filter((name) => name !== "notes.py");
    };
    expect(await update()).toEqual([]);
    await write("lib.ts", `// moved\n${LIB}`);
    expect(await update()).toEqual(["lib"]);
    await write("late.ts", "export function late(): void {}\n");
    expect(await update(), "an import leads to the new file").toEqual(["late", "user"]);
    await fsp.rm(path.join(root, "late.ts"));
    expect(await update(), "and no longer does").toEqual(["user"]);
    last.get("lib")!.locals = [];
    const next = modulesOf(await buildDiscoveredProjectIndex(root, BUILD, { engineHistory }));
    expect(next.get("lib")!.locals.map(({ localName }) => localName)).toEqual(["run", "walk"]);
  });

  it.each<[string, (module: ModuleIndex) => unknown]>([
    ["frozen", Object.freeze],
    ["sealed", Object.seal],
  ])("goes on from modules that somebody has read and %s", async (_, close) => {
    await write("app.js", 'angular.module("app", []).controller("Main", function () {});\n');
    const engineHistory: EngineHistory = { newest: undefined };
    const modulesOf = async (index: Promise<ProjectIndex>): Promise<ModuleIndex[]> => [
      ...(await index).byFile.values(),
    ];
    const build = (): Promise<ModuleIndex[]> => modulesOf(buildDiscoveredProjectIndex(root, BUILD, { engineHistory }));
    const first = await build();
    const plain = (modules: ModuleIndex[]): unknown => JSON.parse(JSON.stringify(modules));
    const before = plain(first);
    first.forEach(close);
    await write("lib.ts", `// moved\n${LIB}`);
    const next = await build();
    const kept = next.filter((module) => first.includes(module)).map(({ file }) => path.basename(file));
    expect(kept).toEqual(["app.js", "notes.py", "user.ts"]);
    expect(next.find(({ file }) => file.endsWith("app.js"))?.angularJsFacts).toBeDefined();
    expect(plain(next)).toEqual(plain(await modulesOf(buildProjectIndex(root, { ...BUILD, cache: "off" }))));
    expect(plain(first)).toEqual(before);
  });

  it("asks again where the blocks of a component lead", async () => {
    const component = `<script>\nimport { run } from "./lib";\nrun();\n</script>\n<style>@import "./page.css";</style>\n`;
    await write("App.vue", component);
    const engineHistory: EngineHistory = { newest: undefined };
    const update = async () => await buildDiscoveredProjectIndex(root, BUILD, { engineHistory });
    const leads = ({ byFile, graph }: ProjectIndex) => {
      const { imports } = [...byFile.values()].find(({ file }) => file.endsWith("App.vue"))!;
      return [imports.map(({ resolved }) => resolved), graph.edges.filter(({ from }) => from.endsWith("App.vue"))];
    };
    const [css, lib] = ["page.css", "lib.ts"].map((file) => normalizePath(path.join(root, file)));
    const first = await update();
    expect(leads(first)[0]).toEqual([lib, { external: "./page.css" }]);
    await write("page.css", "p {}\n");
    const second = await update();
    expect(engineViewOf(second)!.generation.work().lowered).toBe(0);
    expect(leads(second)[0]).toEqual([lib, css]);
    expect(leads(second)).toEqual(leads(await buildProjectIndex(root, { ...BUILD, cache: "off" })));
    expect(leads(first)[0]).toEqual([lib, { external: "./page.css" }]);
  });

  it("closes the files that a look at all of them has opened", async () => {
    for (let at = 0; at < 40; at += 1) {
      const next = `import { part${at + 1} } from "./part${at + 1}";\n`;
      await write(`part${at}.ts`, `${next}export const part${at} = () => part${at + 1}();\n`);
    }
    // Which name such a file has for the module stands in its code, so the index has to open it.
    await write("part40.ts", 'const lib = await import("./lib");\nexport const part40 = () => lib.run();\n');
    const index = await buildProjectIndex(root, BUILD);
    const { generation } = engineViewOf(index)!;
    expect(generation.opened()).toBe(0);
    const at = { file: normalizePath(path.join(root, "part7.ts")), line: 2, column: 30 };
    expect((await goToDefinition(index, at)).status).toBe("ok");
    expect(generation.opened()).toBeLessThan(5);
    const { edges } = await buildSymbolGraphDetailed(index);
    expect(edges.filter(({ label }) => label === "calls").length).toBeGreaterThan(40);
    expect(generation.opened()).toBeLessThan(5);
  });

  it("closes all files once nobody has asked for a while", async () => {
    const index = await buildProjectIndex(root, BUILD);
    const { generation } = engineViewOf(index)!;
    vi.useFakeTimers({ toFake: ["setTimeout"] });
    onTestFinished(() => void vi.useRealTimers());
    const first = await answers(index);
    vi.advanceTimersByTime(9_000);
    expect(await answers(index)).toEqual(first);
    vi.advanceTimersByTime(9_000);
    expect(generation.opened()).toBeGreaterThan(0);
    vi.advanceTimersByTime(1_000);
    expect(generation.opened()).toBe(0);
    // The next question starts the clock again.
    expect(await answers(index)).toEqual(first);
    expect(generation.opened()).toBeGreaterThan(0);
    vi.advanceTimersByTime(10_000);
    expect(generation.opened()).toBe(0);
  });

  it("asks for the declarations of few files at first, and of all in few steps", async () => {
    for (let at = 0; at < 60; at += 1) await write(`part${at}.ts`, `export const part${at} = ${at};\n`);
    const index = await buildProjectIndex(root, BUILD);
    const view = engineViewOf(index)!;
    const asked = vi.spyOn(Object.getPrototypeOf(view.generation) as EngineGeneration, "declarations");
    const files = (): number[] => asked.mock.calls.map(([wanted]) => wanted.length);
    await goToDefinition(index, { file: normalizePath(path.join(root, "user.ts")), line: 2, column: 1 });
    expect(files()).toEqual([1]);
    // Questions here and there decode no file but their own, however many there are.
    const modules = [...index.byFile.values()].filter(({ file }) => file.endsWith(".ts"));
    for (const at of [50, 20, 45, 10, 30]) expect(modules[at]!.locals).toHaveLength(1);
    expect(files()).toEqual([1, 1, 1, 1, 1, 1]);
    for (const { locals } of modules) expect(locals.length).toBeLessThan(3);
    const steps = files().slice(6);
    expect(steps.length).toBeLessThan(8);
    expect(steps.reduce((sum, step) => sum + step, 0)).toBe(modules.length - 6);
  });

  it("reads only what changed for a library caller with the memory cache", async () => {
    const other = await createTempProjectRoot("cg-rust-other-", []);
    await fsp.writeFile(path.join(other, "lib.ts"), "export const other = 1;\n");
    clearMemoryCache();
    const first = await buildProjectIndexIncremental(root, BUILD);
    /** How many texts a build has to take apart, and whether it answers as a new engine does. */
    const build = async (make: () => Promise<ProjectIndex>): Promise<unknown[]> => {
      const index = await make();
      const isRight = JSON.stringify(await answers(index)) === JSON.stringify(await freshAnswers());
      return [engineViewOf(index)!.generation.work().lowered, isRight];
    };
    expect(await build(() => buildProjectIndexIncremental(root, BUILD))).toEqual([0, true]);
    await write("lib.ts", `// moved\n${LIB}`);
    // Another project in between does not take its place, and each way to build an index starts from the last one.
    await buildProjectIndex(other, BUILD);
    expect(await build(() => buildProjectIndexIncremental(root, BUILD))).toEqual([1, true]);
    expect(await build(() => buildProjectIndex(root, BUILD))).toEqual([0, true]);
    const request = { root, buildOptions: BUILD };
    expect(await build(() => withRequestSession(request, async (one) => (await one.loadProject()).index))).toEqual([
      0,
      true,
    ]);
    expect((await answers(first)).slice(-2)).toEqual(["2:1 1:17", "3:1 2:17"]);
    clearMemoryCache();
    expect((await build(() => buildProjectIndexIncremental(root, BUILD)))[0]).toBeGreaterThan(1);
  });

  it("makes the graph without an object for each declaration", async () => {
    await write(
      "store.ts",
      `${LIB}export class Store {\n  get(): number {\n    return hidden();\n  }\n}\nfunction hidden(): number {\n  return 1;\n}\n`,
    );
    // Receiver calls of the other engine compare their names with those of every function.
    await write(
      "notes.py",
      "class Store:\n    def get(self):\n        pass\n\n\ndef note(store: Store):\n    store.get()\n",
    );
    const index = await buildProjectIndex(root, BUILD);
    const { nodes, edges } = await buildSymbolGraphDetailed(index);
    const names = [...nodes.values()].map(({ name, kind }) => `${kind} ${name}`);
    expect(names).toEqual(expect.arrayContaining(["function hidden", "class Store", "function get", "function run"]));
    expect(edges.map(({ label }) => label)).toEqual(expect.arrayContaining(["calls", "member_of"]));
    expect(readFiles(index)).toEqual(["notes.py"]);
  });

  it("searches without an object for each declaration, and reads one file for a handle", async () => {
    await write("store.ts", `/** Keeps a run. */\nexport class Store {\n  walk(): void {}\n}\n`);
    const session = createAgentSession({ root, buildOptions: BUILD });
    const { results } = await searchCodegraphWithSession(session, { root, query: "run", mode: "symbol" });
    expect(results.map(({ label, file }) => `${label} ${file}`)).toEqual(["run lib.ts", "Store store.ts"]);
    const { index } = await session.loadProject();
    expect(readFiles(index)).toEqual(["notes.py"]);

    const [{ handle, range }] = results as [AgentSearchResult];
    const { symbols } = await workspaceSymbolsWithSession(session, { root, query: "walk" });
    expect(symbols.map(({ location }) => location.file)).toEqual(["lib.ts", "store.ts"]);
    const resolved = await resolveCodegraphTargetWithSession(session, { target: handle });
    expect(resolved).toMatchObject({ kind: "symbol", label: "run", file: "lib.ts" });
    expect(range?.start).toEqual({ line: 1, column: 17, index: 16 });
    expect(readFiles(index)).toEqual(["lib.ts", "notes.py"]);
    session.invalidate();
  });

  it("lets go of every state but the newest, also of those whose lists somebody has read", async () => {
    v8.setFlagsFromString("--expose-gc");
    const collect = vm.runInNewContext("gc") as () => void;
    const engineHistory: EngineHistory = { newest: undefined };
    const update = async (at: number): Promise<WeakRef<EngineView>> => {
      await write("late.ts", `export const late = ${at};\n`);
      const index = await buildDiscoveredProjectIndex(root, BUILD, { engineHistory });
      const read = [...index.byFile.values()].flatMap(({ locals, exports }) => [...locals, ...exports]);
      expect(read.length).toBeGreaterThan(5);
      return new WeakRef(engineHistory.newest!);
    };
    const states: WeakRef<EngineView>[] = [];
    for (let at = 0; at < 6; at += 1) states.push(await update(at));
    // A state that somebody has just looked at stays until the end of the turn.
    await new Promise((resolve) => setTimeout(resolve, 0));
    collect();
    expect(states.map((state) => !!state.deref())).toEqual([false, false, false, false, false, true]);
  });

  it("lets the garbage collector find the states that nobody holds any more", () => {
    const addon = pathToFileURL(path.resolve("packages/codegraph-native/index.js")).href;
    // A process of its own, because the garbage of a test runner starts the collector as well.
    const session = `
      import binding from ${JSON.stringify(addon)};
      const text = "// " + "x".repeat(2_000_000);
      const states = [];
      let newest = binding.EngineGeneration.empty("/p", false);
      for (let round = 0; round < 40; round += 1) {
        newest = newest.update([{ path: "/p/large.ts", language: "ts" }]).finish([text], [null], [true], [true], [], 1);
        states.push(new WeakRef(newest));
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      console.log(states.filter((state) => state.deref()).length);`;
    const node = ["--input-type=module", "-e", session];
    const living = Number(execFileSync(process.execPath, node, { encoding: "utf8", windowsHide: true }));
    // To the collector they are small objects, for which it would not start. It only knows what it was told of them.
    expect(living).toBeGreaterThan(0);
    expect(living).toBeLessThan(20);
  });

  it("keeps no more projects for them than the memory cache has room for", async () => {
    const view = engineViewOf(await buildProjectIndex(root, BUILD))!;
    const [some] = view.files.values();
    const state = (files: number): EngineView => ({
      ...view,
      files: new Map(Array.from({ length: files }, (_, at) => [at, some!] as const)),
    });
    clearMemoryCache();
    const histories = (): EngineHistory[] =>
      ["first", "second", "third"].map((name) => memoryEngineHistory(path.join(root, name)));
    const [first, second, third] = histories();
    const kept = (): number[] => histories().map((each) => each.newest?.files.size ?? 0);
    first!.newest = state(2_000);
    second!.newest = state(2_500);
    expect(histories()[0]!.newest?.files.size).toBe(2_000);
    third!.newest = state(3_000);
    expect(kept(), "the one that nobody asked for since makes room").toEqual([2_000, 0, 3_000]);
    third!.newest = state(5_001);
    expect(kept(), "the newest one stays, however large it is").toEqual([0, 0, 5_001]);
    expect(first!.newest?.files.size, "an owner has its own last state all the same").toBe(2_000);
    first!.newest = state(1);
    expect(kept(), "and makes room like any other").toEqual([1, 0, 0]);
  });

  it.each(["disk", "memory"] as const)("starts a new session from what the last one left, %s cache", async (cache) => {
    clearMemoryCache();
    /** How many files keep their results from the session before, and whether the answers are those of a new engine. */
    const open = async (options: BuildOptions = {}): Promise<unknown[]> => {
      const buildOptions = { ...BUILD, cache, ...options };
      const session = createAgentSession({ root, buildOptions, freshness: { policy: "auto" } });
      const { index } = await session.loadProject();
      session.invalidate();
      indexes.push(index);
      const isRight = JSON.stringify(await answers(index)) === JSON.stringify(await freshAnswers());
      return [engineViewOf(index)!.generation.work().keptResults, isRight];
    };
    const indexes: ProjectIndex[] = [];
    expect(await open()).toEqual([0, true]);
    expect(await open()).toEqual([2, true]);
    await write("lib.ts", `// moved\n${LIB}`);
    expect(await open()).toEqual([1, true]);
    // One that lists a part of the project leaves the state of the whole one in place.
    await open({ discovery: { ignoreGlobs: ["user.ts"] } });
    expect(await open()).toEqual([2, true]);
    expect((await answers(indexes[0]!)).slice(-2), "the first index answers as before").toEqual([
      "2:1 1:17",
      "3:1 2:17",
    ]);
  });
});
