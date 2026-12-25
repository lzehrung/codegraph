/**
 * What an index follows beside the texts of its listed files: configs and manifests that a project ignores or keeps
 * outside, places where an import looked for a file in vain, and texts that changed behind the same size and time. A
 * live session, a reopened index and a saved graph all have to say what a cold build says.
 */
import fsp from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createAgentSession, type AgentProjectSnapshot, type AgentSession } from "../src/agent/session.js";
import { goToDefinition, type BuildOptions } from "../src/index.js";
import { createInputCheck, type InputCheck } from "../src/indexer/index-inputs.js";
import { NO_FILE, SOME_FILE, textDigest } from "../src/util/file-state.js";
import { normalizePath } from "../src/util/paths.js";
import { createTempProjectRoot } from "./helpers/filesystem.js";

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
const GO_APP = 'package app\n\nimport "sample/lib"\n\nvar Now = lib.Rate()\n';
const GO_AT: Place = { file: "app/app.go", line: 5, column: 15 };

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
  (change.today ? (["", "rust"] as const) : (["rust"] as const)).map((engine) => ({ ...change, engine })),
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

  it.each(["", "rust"])(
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

  it("is not called fresh when one of them cannot be checked", async () => {
    const root = await createTempProjectRoot("cg-index-inputs-", []);
    await write(root, CHANGES[1]!.files, false);
    const session = open(root, { cache: "memory" });
    await session.loadProject();
    const stat = fsp.stat;
    const denied = Object.assign(new Error("denied"), { code: "EACCES" });
    vi.spyOn(fsp, "stat").mockImplementation(async (...args: Parameters<typeof stat>) => {
      if (String(args[0]).endsWith("base.json")) throw denied;
      return await stat(...args);
    });
    session.markChanged!();
    await expect(session.checkFreshness!()).rejects.toThrow(/Unable to verify freshness for .*base\.json/);
    session.invalidate();
  });
});

describe("a question whether the inputs are still there", () => {
  it("compares contents once, and then takes one look at each place", async () => {
    const root = normalizePath(await createTempProjectRoot("cg-input-check-", []));
    await write(root, { "a.json": "{}", "b.json": "[]", "src/main.ts": "" }, false);
    const missing = Array.from({ length: 40 }, (_, at) => [`${root}/src/missing${at}.ts`, NO_FILE] as const);
    const inputs = new Map([
      [`${root}/a.json`, textDigest("{}")],
      [`${root}/b.json`, SOME_FILE],
      ...missing,
      [`${root}/gone/deep.ts`, NO_FILE],
    ]);
    const now = Date.now();
    // A stamp proves nothing until the clock of the disk has moved on.
    vi.spyOn(Date, "now").mockImplementation(() => now + 60_000);
    const check = createInputCheck(inputs);
    expect(await check.changes()).toEqual([]);
    const spies = [vi.spyOn(fsp, "stat"), vi.spyOn(fsp, "readFile"), vi.spyOn(fsp, "readdir")];
    const callsOf = async (question: InputCheck): Promise<number[]> => {
      for (const spy of spies) spy.mockClear();
      expect(await question.changes()).toEqual([]);
      return spies.map(({ mock }) => mock.calls.length);
    };
    expect(await callsOf(check)).toEqual([4, 0, 0]);
    // The next index of a session found the same, except for one file that it had to read.
    expect(await callsOf(createInputCheck(inputs, undefined, check))).toEqual([4, 0, 0]);
    const read = new Map([...inputs, [`${root}/b.json`, textDigest("[]")]]);
    expect((await callsOf(createInputCheck(read, undefined, check)))[1]).toBe(1);

    await write(root, { "src/missing7.ts": "export {};\n", "a.json": "[]", "gone/deep.ts": "" }, true);
    const changed = (await check.changes()).map(({ file }) => file.slice(root.length + 1));
    expect(changed.sort()).toEqual(["a.json", "gone/deep.ts", "src/missing7.ts"]);
  });
});
