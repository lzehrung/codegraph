/**
 * What an index follows beside the texts of its listed files: configs and manifests that a project ignores or keeps
 * outside, places where an import looked for a file in vain or came upon one that nobody may read, and texts that changed
 * behind the same size and time. A live session, a reopened index and a saved graph all have to say what a cold build
 * says.
 */
import fsp from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createAgentSession, type AgentProjectSnapshot, type AgentSession } from "../src/agent/session.js";
import { attachSessionChangeWatch, runWithWatchedFreshness } from "../src/agent/watched-freshness.js";
import { engineViewOf } from "../src/engine/view.js";
import { goToDefinition, type BuildOptions } from "../src/index.js";
import { createInputCheck, type InputCheck } from "../src/indexer/index-inputs.js";
import type { Observation } from "../src/util/observation-types.js";
import { textDigest } from "../src/util/observation.js";
import { normalizePath } from "../src/util/paths.js";
import { createTempProjectRoot, tryCreateDirectorySymlink } from "./helpers/filesystem.js";
import { runGit } from "./helpers/git.js";

const BUILD: BuildOptions = { threads: 1, useNativeWorkers: false, logLevel: "silent" };
/** The time that every text of a project has which wants to hide a change. */
const HIDDEN = new Date(1_700_000_000_000);

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

type Files = Readonly<Record<string, string>>;

async function write(root: string, files: Files, hides: boolean): Promise<void> {
  for (const [file, text] of Object.entries(files)) {
    const place = path.join(root, file);
    await fsp.mkdir(path.dirname(place), { recursive: true });
    await fsp.writeFile(place, text);
    if (hides) await fsp.utimes(place, HIDDEN, HIDDEN);
  }
}

const open = (root: string, options: BuildOptions): AgentSession =>
  createAgentSession({ root, buildOptions: { ...BUILD, ...options }, freshness: { policy: "auto" } });

type Place = { file: string; line: number; column: number };

/** Where the name at a place leads, and every edge of the detailed graph. */
async function answers(root: string, snapshot: AgentProjectSnapshot, at: Place): Promise<unknown> {
  const local = (text: string): string => text.replaceAll(`${normalizePath(root)}/`, "");
  const found = await goToDefinition(snapshot.index, { ...at, file: normalizePath(path.join(root, at.file)) });
  const edges = snapshot.symbolGraph.edges.map(({ from, to, label }) => local(`${from} ${label} ${to}`));
  return { leads: found.status === "ok" ? local(found.definition.file) : found.reason, edges: edges.sort() };
}

const MAIN = 'import { load } from "#db";\nexport const all = load();\n';
const AT: Place = { file: "main.ts", line: 2, column: 20 };
const load = (value: number): string => `export function load(): number { return ${value}; }\n`;
const SOURCES = { "a.ts": load(1), "b.ts": load(2) };
const mapped = (to: string): string => JSON.stringify({ compilerOptions: { paths: { "#db": [to] } } });
const imports = (to: string): string => JSON.stringify({ imports: { "#db": to } });
const GO_LIB = "package lib\n\nfunc Rate() int { return 1 }\n";
const GO_APP = 'package app\n\nimport "sample/lib"\n\nfunc Now() int { return lib.Rate() }\n';
const GO_AT: Place = { file: "app/app.go", line: 5, column: 30 };

type Change = { name: string; files: Files; edit: Files; at?: Place; today?: true; hides?: true };

const CHANGES: readonly Change[] = [
  {
    name: "a source with the same size and time",
    files: { ...SOURCES, "main.ts": MAIN.replace("#db", "./a") },
    edit: { "main.ts": MAIN.replace("#db", "./b") },
    today: true,
    hides: true,
  },
  {
    name: "a base config with the same size and time",
    files: { ...SOURCES, "main.ts": MAIN, "tsconfig.json": '{ "extends": "./base" }', "base.json": mapped("./a.ts") },
    edit: { "base.json": mapped("./b.ts") },
    today: true,
    hides: true,
  },
  {
    name: "a base config outside the project",
    files: {
      ...SOURCES,
      "main.ts": MAIN,
      "tsconfig.json": '{ "extends": "../base" }',
      "../base.json": mapped("./app/a.ts"),
    },
    edit: { "../base.json": mapped("./app/b.ts") },
  },
  {
    name: "an ignored manifest",
    files: { ...SOURCES, "main.ts": MAIN, ".gitignore": "package.json\n", "package.json": imports("./a.ts") },
    edit: { "package.json": imports("./b.ts") },
  },
  {
    name: "an ignored manifest that was not there",
    files: { ...SOURCES, "main.ts": MAIN, ".gitignore": "package.json\n" },
    edit: { "package.json": imports("./b.ts") },
  },
  {
    name: "an ignored data file that was not there",
    files: { "main.ts": 'import data from "./gen/data.json";\nexport const all = data;\n', ".gitignore": "gen/\n" },
    edit: { "gen/data.json": "{}" },
    today: true,
  },
  {
    name: "an ignored workspace",
    files: {
      "app/go.mod": "module sample/app\n",
      "app/app.go": GO_APP,
      "lib/go.mod": "module sample/lib\n",
      "lib/lib.go": GO_LIB,
      "go.work": "go 1.23\nuse ./app\n",
      ".gitignore": "go.work\n",
    },
    edit: { "go.work": "go 1.23\nuse (\n\t./app\n\t./lib\n)\n" },
    at: GO_AT,
    today: true,
  },
  {
    name: "an ignored workspace that names another module",
    files: {
      "app/go.mod": "module sample/app\n",
      "app/app.go": GO_APP,
      "lib/go.mod": "module sample/lib\n",
      "lib/lib.go": GO_LIB,
      "next/go.mod": "module sample/lib\n",
      "next/lib.go": GO_LIB,
      "go.work": "go 1.23\nuse (\n\t./app\n\t./lib\n)\n",
      ".gitignore": "go.work\n",
    },
    edit: { "go.work": "go 1.23\nuse (\n\t./app\n\t./next\n)\n" },
    at: GO_AT,
    today: true,
  },
  {
    name: "the manifest of an ignored module",
    files: {
      "app/go.mod": "module sample/app\n",
      "app/app.go": GO_APP,
      "lib/go.mod": "module sample/lib\n",
      "go.work": "go 1.23\nuse (\n\t./app\n\t./lib\n)\n",
      ".gitignore": "lib/\n",
    },
    edit: { "lib/go.mod": "module sample/other\n" },
    at: GO_AT,
  },
];

const RUNS = CHANGES.flatMap((change) =>
  (change.today ? (["typescript", "rust"] as const) : (["rust"] as const)).map((engine) => ({ ...change, engine })),
);

describe("an index that follows files beside its listing", () => {
  it.each(RUNS)("sees $name (engine '$engine')", async ({ engine, files, edit, at = AT, hides = false }) => {
    vi.stubEnv("CODEGRAPH_ENGINE", engine);
    const root = path.join(await createTempProjectRoot("cg-index-inputs-", []), "app");
    await fsp.mkdir(root);
    await write(root, files, hides);
    const session = open(root, { cache: "disk" });
    const before = await answers(root, await session.loadProject(), at);
    expect(await session.checkFreshness!()).toEqual({ state: "fresh" });

    await write(root, edit, hides);
    session.markChanged!();
    const changed = path.posix.join(normalizePath(root), Object.keys(edit)[0]!);
    // Outside the project a file has no shorter name.
    const shown = changed.replace(`${normalizePath(root)}/`, "");
    expect(await session.checkFreshness!()).toEqual({ state: "refreshed", changedFiles: [shown] });
    const cold = await answers(root, await open(root, { cache: "off" }).loadProject(), at);
    expect(cold).not.toEqual(before);
    expect(await answers(root, await session.loadProject(), at)).toEqual(cold);
    session.invalidate();
    const reopened = open(root, { cache: "disk" });
    expect(await answers(root, await reopened.loadProject(), at)).toEqual(cold);
    reopened.invalidate();
  });

  it.each(["typescript", "rust"])(
    "does not open the graph of another data file beside a component (engine '%s')",
    async (engine) => {
      vi.stubEnv("CODEGRAPH_ENGINE", engine);
      const root = await createTempProjectRoot("cg-index-inputs-", []);
      const files = {
        "lib.go": "package lib\n\nfunc Box() {}\n",
        "main.ts": 'import data from "./gen/data.json";\nexport const all = data;\n',
        "App.vue": '<script setup lang="ts">\nconst one = 1;\n</script>\n',
        ".gitignore": "gen/\n",
      };
      await write(root, files, false);
      const first = open(root, { cache: "disk" });
      await first.loadProject();
      first.invalidate();
      await write(root, { "gen/data.json": "{}" }, false);
      for (const again of ["the next session", "the one after it"]) {
        const next = open(root, { cache: "disk" });
        const cold = await answers(root, await open(root, { cache: "off" }).loadProject(), AT);
        expect(await answers(root, await next.loadProject(), AT), again).toEqual(cold);
        next.invalidate();
      }
    },
  );

  type Refusal = "lists" | "looks" | "reads";

  /** Lets the system refuse to list, to look at or to read everything below a path until somebody calls the result. */
  function refuse(place: string, kinds: readonly Refusal[]): () => void {
    let refuses = true;
    const { readdir, stat, readFile } = fsp;
    const guard = (at: unknown): void => {
      if (refuses && normalizePath(String(at)).startsWith(place)) {
        throw Object.assign(new Error(`EBUSY: ${place}`), { code: "EBUSY" });
      }
    };
    const fake = { lists: ["readdir", readdir], looks: ["stat", stat], reads: ["readFile", readFile] } as const;
    for (const kind of kinds) {
      const [name, real] = fake[kind];
      vi.spyOn(fsp, name).mockImplementation((async (...args: Parameters<typeof real>) => {
        guard(args[0]);
        return await (real as (...args: unknown[]) => Promise<unknown>)(...args);
      }) as never);
    }
    return () => {
      refuses = false;
    };
  }

  const DATA = 'import data from "./gen/data.json";\nexport const all = data;\n';
  const LOADS = 'import { load } from "./gen/lib";\nexport const all = load();\n';
  type Undo = () => void | Promise<void>;
  type Trick = {
    name: string;
    engines: readonly string[];
    files: Files;
    isRepository?: true;
    /** Prepares the project, and returns what changes it later. */
    start: (root: string) => Promise<Undo>;
    /** Where the import leads before the change and after it. */
    leads: readonly [string, string];
    /** How many of the two files beside it keep their results, if not both. */
    kept?: number;
  };

  /** Lets `gen` lead to one folder and later to another one. */
  const retargets = (from: string, to: string) => async (root: string) => {
    const link = path.join(root, "gen");
    if (!(await tryCreateDirectorySymlink(path.join(root, from), link))) return () => undefined;
    return async () => {
      await fsp.rm(link);
      await tryCreateDirectorySymlink(path.join(root, to), link);
    };
  };
  /** Moves `gen` out of the project and leaves a junction to it, until somebody calls the result. */
  const junctionOut = async (root: string): Promise<Undo> => {
    const [folder, outside] = [path.join(root, "gen"), path.join(root, "../out")];
    await fsp.rename(folder, outside);
    await tryCreateDirectorySymlink(outside, folder);
    return async () => {
      await fsp.rm(folder);
      await fsp.rename(outside, folder);
    };
  };
  const TARGETS = { ".gitignore": "gen\nreal/\n", "real/data.json": "{}", "../out/data.json": "{}" };

  const TRICKS: readonly Trick[] = [
    {
      name: "a link that led out of the project and leads into it",
      engines: ["typescript", "rust"],
      files: { "main.ts": DATA, ...TARGETS },
      start: retargets("../out", "real"),
      leads: ["nowhere", "gen/data.json"],
    },
    {
      name: "a link that led into the project and leads out of it",
      engines: ["typescript", "rust"],
      files: { "main.ts": DATA, ...TARGETS },
      start: retargets("real", "../out"),
      leads: ["gen/data.json", "nowhere"],
    },
    {
      name: "a file that a link kept out, in front of a listed one",
      engines: ["rust"],
      files: {
        "main.ts": LOADS,
        ".gitignore": "/gen/lib/lib.ts\n/gen/lib.ts\n",
        "gen/lib/index.ts": load(1),
        "../out/lib.ts/x": "",
      },
      start: async (root) => {
        const link = path.join(root, "gen/lib.ts");
        await fsp.rm(path.join(root, "../out/lib.ts"), { recursive: true });
        await fsp.writeFile(path.join(root, "../out/lib.ts"), load(2));
        const made = await fsp.symlink(path.join(root, "../out/lib.ts"), link, "file").then(
          () => true,
          () => false,
        );
        return made ? async () => await fsp.rm(link) : () => undefined;
      },
      leads: ["nowhere", "gen/lib/index.ts"],
    },
    {
      name: "a name that a star stops to pass on",
      engines: ["rust"],
      files: { "main.ts": LOADS, "gen/lib.ts": 'export * from "./far";\n', "gen/far.ts": load(1) },
      // The file still declares and exports it, and only a star makes a difference between the two ways.
      start: (root) =>
        Promise.resolve(
          async () => await write(root, { "gen/far.ts": load(1).replace("export", "export default") }, false),
        ),
      leads: ["gen/far.ts", "nowhere"],
    },
    {
      name: "a tracked folder that a junction led out of the project",
      engines: ["typescript", "rust"],
      files: { "main.ts": LOADS, "gen/lib.ts": load(1) },
      isRepository: true,
      // The texts are the same, so Git reports neither the junction nor its end.
      start: junctionOut,
      leads: ["nowhere", "gen/lib.ts"],
    },
    {
      name: "a junction that takes a tracked folder out of the project",
      engines: ["typescript", "rust"],
      files: { "main.ts": LOADS, "gen/lib.ts": load(1) },
      isRepository: true,
      start: (root) => Promise.resolve(async () => void (await junctionOut(root))),
      leads: ["gen/lib.ts", "nowhere"],
    },
    {
      name: "a file that the system refused to look at",
      engines: ["rust"],
      files: { "main.ts": DATA, ".gitignore": "gen/\n", "gen/data.json": "{}" },
      isRepository: true,
      start: async (root) => refuse(normalizePath(path.join(root, "gen")), ["lists", "looks"]),
      leads: ["nowhere", "gen/data.json"],
    },
    {
      name: "a base config that the system refused to read",
      engines: ["rust"],
      files: {
        ...SOURCES,
        "main.ts": MAIN,
        ".gitignore": "gen/\n",
        "tsconfig.json": '{ "extends": "./gen/base" }',
        "gen/base.json": mapped("../a.ts"),
      },
      start: async (root) => refuse(normalizePath(path.join(root, "gen/base.json")), ["reads"]),
      leads: ["nowhere", "a.ts"],
    },
    {
      name: "a source of a repository that the system refused to read",
      engines: ["rust"],
      files: { "main.ts": LOADS, "gen/lib.ts": load(1) },
      isRepository: true,
      start: async (root) => refuse(normalizePath(path.join(root, "gen/lib.ts")), ["reads"]),
      leads: ["nowhere", "gen/lib.ts"],
      // A script that nobody can read may declare any global name, so whoever looked for one asks again.
      kept: 1,
    },
  ];
  const TRICK_RUNS = TRICKS.flatMap((trick) => trick.engines.map((engine) => ({ ...trick, engine })));

  it.each(TRICK_RUNS)(
    "sees $name (engine '$engine')",
    async ({ engine, files, isRepository, start, leads, kept = 2 }) => {
      vi.stubEnv("CODEGRAPH_ENGINE", engine);
      const root = path.join(await createTempProjectRoot("cg-index-inputs-", []), "app");
      await fsp.mkdir(root);
      // Nothing that happens to the import of the main file is news for this one.
      await write(
        root,
        { ...files, "own.ts": 'import { one } from "./other";\none;\n', "other.ts": "export const one = 1;\n" },
        false,
      );
      if (isRepository) for (const args of [["init"], ["add", "."], ["commit", "-m", "start"]]) runGit(root, args);
      // A stamp proves nothing until the clock of the disk has moved on.
      const now = Date.now();
      vi.spyOn(Date, "now").mockImplementation(() => now + 60_000);
      const change = await start(root);
      const session = open(root, { cache: "disk" });
      const target = async (snapshot: AgentProjectSnapshot): Promise<string> => {
        const { leads } = (await answers(root, snapshot, AT)) as { leads: string };
        return leads.includes("/") || leads.endsWith(".ts") ? leads : "nowhere";
      };
      expect(await target(await session.loadProject())).toBe(leads[0]);
      // The second question already trusts what the first one proved.
      for (const again of ["once", "twice"]) {
        session.markChanged!();
        expect(await session.checkFreshness!(), again).toEqual({ state: "fresh" });
      }

      await change();
      session.markChanged!();
      expect(await session.checkFreshness!()).toMatchObject({ state: "refreshed" });
      const live = await session.loadProject();
      expect(await target(live)).toBe(leads[1]);
      const cold = await answers(root, await open(root, { cache: "off" }).loadProject(), AT);
      expect(await answers(root, live, AT)).toEqual(cold);
      if (engine === "rust") {
        expect(engineViewOf(live.index)!.generation.work().keptResults).toBeGreaterThanOrEqual(kept);
      }
      session.invalidate();
      const reopened = open(root, { cache: "disk" });
      expect(await answers(root, await reopened.loadProject(), AT)).toEqual(cold);
      reopened.invalidate();
    },
  );

  it("says the same as a cold build while the system refuses to read one of them", async () => {
    const root = await createTempProjectRoot("cg-index-inputs-", []);
    await write(root, CHANGES[1]!.files, false);
    vi.stubEnv("CODEGRAPH_ENGINE", "rust");
    const session = open(root, { cache: "memory" });
    const before = await answers(root, await session.loadProject(), AT);
    const grant = refuse(normalizePath(path.join(root, "base.json")), ["looks", "reads"]);
    let clock = Date.now();
    vi.spyOn(Date, "now").mockImplementation(() => clock);
    const ask = async (): Promise<unknown[]> => {
      clock += 6_000;
      const { state } = await runWithWatchedFreshness(session, async () => await session.checkFreshness!());
      const cold = await answers(root, await open(root, { cache: "off" }).loadProject(), AT);
      expect(await answers(root, await session.loadProject(), AT)).toEqual(cold);
      return [state, JSON.stringify(cold) === JSON.stringify(before)];
    };
    expect(await ask()).toEqual(["refreshed", false]);
    // Nobody writes the file when the system grants it, so a watch that reports every change stays quiet.
    attachSessionChangeWatch(session, { coverage: () => 1, reportsChangesTo: () => true, settled: () => true });
    expect(await ask()).toEqual(["fresh", false]);
    expect(await ask()).toEqual(["fresh", false]);
    grant();
    expect(await ask()).toEqual(["refreshed", true]);
    session.invalidate();
  });
});

describe("a question whether the inputs are still there", () => {
  it("compares contents once, and then takes one look at each place", async () => {
    const root = normalizePath(await createTempProjectRoot("cg-input-check-", []));
    await write(root, { "a.json": "{}", "b.json": "[]", "src/main.ts": "" }, false);
    const missing = Array.from({ length: 40 }, (_, at) => [`${root}/src/missing${at}.ts`, "absent"] as const);
    const inputs = new Map<string, Observation>([
      [`${root}/a.json`, textDigest("{}")],
      [`${root}/b.json`, "file"],
      ...missing,
      [`${root}/gone/deep.ts`, "absent"],
    ]);
    const now = Date.now();
    // A stamp proves nothing until the clock of the disk has moved on.
    vi.spyOn(Date, "now").mockImplementation(() => now + 60_000);
    const check = createInputCheck(root, inputs);
    expect(await check.changes()).toEqual([]);
    const spies = [vi.spyOn(fsp, "stat"), vi.spyOn(fsp, "readFile"), vi.spyOn(fsp, "readdir")];
    const callsOf = async (question: InputCheck): Promise<number[]> => {
      for (const spy of spies) spy.mockClear();
      expect(await question.changes()).toEqual([]);
      return spies.map(({ mock }) => mock.calls.length);
    };
    expect(await callsOf(check)).toEqual([4, 0, 0]);
    // The next index of a session found the same, except for one file that it had to read.
    expect(await callsOf(createInputCheck(root, inputs, undefined, check))).toEqual([4, 0, 0]);
    const read = new Map([...inputs, [`${root}/b.json`, textDigest("[]")]]);
    expect((await callsOf(createInputCheck(root, read, undefined, check)))[1]).toBe(1);

    await write(root, { "src/missing7.ts": "export {};\n", "a.json": "[]", "gone/deep.ts": "" }, true);
    const changed = (await check.changes()).map(({ file }) => file.slice(root.length + 1));
    expect(changed.sort()).toEqual(["a.json", "gone/deep.ts", "src/missing7.ts"]);
  });
});
