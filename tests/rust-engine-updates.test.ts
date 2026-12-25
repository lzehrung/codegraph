/**
 * An update of the Rust engine is a transaction: it works beside the earlier state, and only a finished build becomes
 * the state that the next one starts from.
 */
import fsp from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createAgentSession } from "../src/agent/session.js";
import { buildWithEngine, type EngineBuild, type EngineHistory } from "../src/engine/build.js";
import type { EngineGeneration, EngineUpdate } from "../src/engine/contracts.js";
import { selectedEngine } from "../src/engine/selection.js";
import { buildProjectIndex, buildProjectIndexFromFiles, goToDefinition, type BuildOptions } from "../src/index.js";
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

type Step = "update" | "stale" | "finish" | "files" | "modules" | "between";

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

describe("an update of the Rust engine", () => {
  it.each<Step>(["update", "stale", "finish", "files", "modules", "between"])(
    "leaves the earlier state as it was when it breaks at %s",
    async (step) => {
      const engineHistory: EngineHistory = {};
      const old = await buildDiscoveredProjectIndex(root, BUILD, { engineHistory });
      const before = await answers(old);
      const newest = engineHistory.newest!;
      await write("lib.ts", `\n${LIB}`);

      engineHistory.newest = { ...newest, generation: breaking(newest.generation, step) };
      const { newest: breakable } = engineHistory;
      const onSourceFiles = (): void => {
        // The files of the Rust engine are done here, and those of the other engine are not.
        if (step === "between") throw new Error("broken at between");
      };
      const broken = buildDiscoveredProjectIndex(root, BUILD, { engineHistory, onSourceFiles });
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

  it("keeps two builds apart that overlap, and one that nobody finishes", async () => {
    const engine = selectedEngine()!;
    const files = ["lib.ts", "user.ts"].map((file) => normalizePath(path.join(root, file)));
    const history: EngineHistory = {};
    const read = async (file: string): Promise<string> => await fsp.readFile(file, "utf8");
    const rest = await buildProjectIndexFromFiles(root, [], { ...BUILD, cache: "off" });
    const start = async (listed: string[], readSource = read): Promise<EngineBuild> =>
      (await buildWithEngine(engine, root, listed, BUILD, readSource, history))!;
    const first = (await start(files)).complete(rest);
    const newest = history.newest;

    // One build has its listing and waits for a text while another one starts, adds a file and finishes.
    await write("lib.ts", LIB.replace("walk", "crawl"));
    let open = (): void => {};
    const gate = new Promise<void>((resolve) => (open = resolve));
    const held = start(files, async (file) => {
      await gate;
      return LIB.replace("walk", "crawl") + `// ${path.basename(file)}\n`;
    });
    const added = normalizePath(path.join(root, "added.ts"));
    await write("added.ts", "export function added(): void {}\n");
    await write("lib.ts", `// moved\n${LIB}`);
    const given = await start([added, ...files]);
    expect(history.newest, "nothing is published before a build is complete").toBe(newest);
    const second = given.complete(rest);
    const published = history.newest;
    expect(published).not.toBe(newest);
    open();
    const third = (await held).complete(rest);
    expect(history.newest, "a build that started earlier does not replace a newer state").toBe(published);

    const names = (index: ProjectIndex): string[] =>
      [...index.byFile.values()].flatMap(({ locals }) => locals.map(({ localName }) => localName));
    expect(names(first)).toEqual(["run", "walk"]);
    expect(names(second)).toEqual(["added", "run", "walk"]);
    expect(names(third)).toEqual(["run", "crawl"]);
    const lines = async (index: ProjectIndex): Promise<string[]> => (await answers(index)).slice(-2);
    expect(await lines(first)).toEqual(["2:1 1:17", "3:1 2:17"]);
    expect(await lines(second)).toEqual(["2:1 2:17", "3:1 3:17"]);
    expect(await lines(third)).toEqual(["2:1 1:17", "3:1 none"]);

    await write("lib.ts", LIB);
    await start(files);
    expect(history.newest, "a build that nobody finishes leaves no trace").toBe(published);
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

  it("keeps nothing for builds without an owner", async () => {
    const first = await buildProjectIndex(root, BUILD);
    await write("lib.ts", `// moved\n${LIB}`);
    const second = await buildProjectIndex(root, BUILD);
    expect(await answers(second)).toEqual(await freshAnswers());
    expect((await answers(first)).slice(-2)).toEqual(["2:1 1:17", "3:1 2:17"]);
  });
});
