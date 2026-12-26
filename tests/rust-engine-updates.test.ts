/**
 * An update of the Rust engine is a transaction: it works beside the earlier state, and only a finished build becomes
 * the state that the next one starts from.
 */
import fsp from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createAgentSession } from "../src/agent/session.js";
import type { EngineHistory } from "../src/engine/build.js";
import type { EngineGeneration, EngineUpdate } from "../src/engine/contracts.js";
import { engineViewOf } from "../src/engine/view.js";
import { buildProjectIndex, goToDefinition, type BuildOptions } from "../src/index.js";
import { buildDiscoveredProjectIndex } from "../src/indexer/build-index.js";
import type { ProjectIndex } from "../src/indexer/types.js";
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
            modules: (wanted) => {
              broken("modules");
              return next.modules(wanted);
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
      const engineHistory: EngineHistory = {};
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
    const engineHistory: EngineHistory = {};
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
    const engineHistory: EngineHistory = {};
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

  it("keeps nothing for builds without an owner", async () => {
    const first = await buildProjectIndex(root, BUILD);
    await write("lib.ts", `// moved\n${LIB}`);
    const second = await buildProjectIndex(root, BUILD);
    expect(await answers(second)).toEqual(await freshAnswers());
    expect((await answers(first)).slice(-2)).toEqual(["2:1 1:17", "3:1 2:17"]);
  });
});
