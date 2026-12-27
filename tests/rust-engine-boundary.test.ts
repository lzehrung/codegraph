/**
 * Where the Rust engine meets the rest of the product: which files it takes, what an index shows of them, and what
 * happens to an index or a file that somebody changed. Today's engine is the measure wherever both can answer.
 */
import fsp from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { findCallersWithSession } from "../src/agent/call-hierarchy.js";
import { previewRenameInSnapshot } from "../src/agent/rename-preview.js";
import { createAgentSession } from "../src/agent/session.js";
import { selectEngine } from "../src/engine/selection.js";
import { engineFileOf, engineViewOf } from "../src/engine/view.js";
import {
  buildGraphDelta,
  buildProjectIndex,
  buildSymbolGraph,
  buildSymbolGraphDetailed,
  findReferences,
  goToDefinition,
  resolveExport,
  type BuildOptions,
  type BuildReport,
  type ModuleIndex,
  type ProjectIndex,
  type SymbolDef,
} from "../src/index.js";
import { createCodegraphMcpHandlers } from "../src/mcp/handlers.js";
import { __resetNativeTreeSitterBindingForTests, getCurrentNativeBindingOrigin } from "../src/native/runtime.js";
import { fileIdentityKey, normalizePath } from "../src/util/paths.js";
import { loadOtherAddon } from "./helpers/engine.js";
import { createTempProjectRoot } from "./helpers/filesystem.js";

const BUILD: BuildOptions = { cache: "off", threads: 2, useNativeWorkers: false, logLevel: "silent" };
const ENGINES = ["typescript", "rust"] as const;
type Engine = (typeof ENGINES)[number];

afterEach(() => {
  vi.unstubAllEnvs();
});

const project = async (files: Readonly<Record<string, string>>): Promise<string> =>
  await createTempProjectRoot(
    "cg-rust-boundary-",
    Object.entries(files).map(([file, contents]) => ({ path: file, contents })),
  );

async function build(root: string, engine: Engine | "", opts: BuildOptions = BUILD): Promise<ProjectIndex> {
  vi.stubEnv("CODEGRAPH_ENGINE", engine);
  return await buildProjectIndex(root, opts);
}

const at = (root: string, file: string): string => normalizePath(path.join(root, file));
const byText = (left: unknown, right: unknown): number => (JSON.stringify(left) < JSON.stringify(right) ? -1 : 1);
const shown = (root: string, value: unknown): unknown =>
  JSON.parse(JSON.stringify(value).replaceAll(normalizePath(root), ""));

function declared(index: ProjectIndex, name: string): SymbolDef {
  const found = [...index.byFile.values()].flatMap(({ locals }) => locals).find(({ localName }) => localName === name);
  if (!found) throw new Error(`${name} is not declared`);
  return found;
}

/** Whether the list of uses is complete, then every use as `file:line:column`. */
async function uses(root: string, index: ProjectIndex, name: string): Promise<string[]> {
  const found = await findReferences(index, { def: declared(index, name) });
  if (found.status !== "ok") return [found.reason];
  const places = found.references.map(({ file, range: { start } }) => {
    return `${normalizePath(path.relative(root, file))}:${start.line}:${start.column}`;
  });
  return [found.referenceCoverage.state, ...places.sort()];
}

const API = "export function send(): void {}\nsend();\n";
const GO = "package main\n\nfunc run() {}\n\nfunc main() { run() }\n";
const SCRIPT = 'import { send } from "./api";\nsend();\n';

describe("the files of the Rust engine", () => {
  it.each([
    ["App.vue", `<script lang="ts">\n${SCRIPT}</script>\n`],
    ["App.svelte", `<script lang="ts">\n${SCRIPT}</script>\n`],
    ["App.astro", `---\n${SCRIPT}---\n`],
  ])("do not include one half of a family: %s", async (component, text) => {
    const root = await project({ "api.ts": API, "main.go": GO, [component]: text });
    const [today, rust] = [await build(root, "typescript"), await build(root, "rust")];
    expect(engineFileOf(rust, at(root, "main.go"))).toBeDefined();
    expect(engineFileOf(rust, at(root, "api.ts"))).toBeUndefined();
    expect(await uses(root, rust, "send")).toEqual(await uses(root, today, "send"));
    expect(await uses(root, rust, "run")).toEqual(["complete", "main.go:3:6", "main.go:5:15"]);
  });

  it("include scripts again once the last component is gone", async () => {
    const root = await project({ "api.ts": API, "page.ts": SCRIPT, "App.vue": `<script>\n${SCRIPT}</script>\n` });
    expect(engineViewOf(await build(root, "rust"))).toBeUndefined();
    await fsp.rm(path.join(root, "App.vue"));
    const index = await build(root, "rust");
    expect(engineFileOf(index, at(root, "api.ts"))).toBeDefined();
    expect(await uses(root, index, "send")).toEqual([
      "complete",
      "api.ts:1:17",
      "api.ts:2:1",
      "page.ts:1:10",
      "page.ts:2:1",
    ]);
  });

  it("are read again when their family changes its engine, whatever the other one stored", async () => {
    // Only the Rust engine follows what a package exports, so the two engines store different edges for `page.ts`.
    const files = {
      "package.json": '{ "name": "kit", "exports": { "./api": "./src/api.ts" } }',
      "src/api.ts": API,
      "page.ts": 'import { send } from "kit/api";\nimport { gone } from "./gone";\nsend();\ngone();\n',
      "gone.ts": "export function gone(): void {}\n",
      "App.vue": `<script>\n${SCRIPT}</script>\n`,
    };
    const root = await project(files);
    const read = async (opts: BuildOptions): Promise<unknown> => {
      const { byFile, graph } = await build(root, "rust", opts);
      return shown(root, [[...byFile.values()], [...graph.nodes].sort(), graph.edges.map((edge) => edge).sort(byText)]);
    };
    const steps: (() => Promise<void>)[] = [
      async () => {},
      async () => {
        await fsp.rm(path.join(root, "App.vue"));
        await fsp.rm(path.join(root, "gone.ts"));
      },
      async () => await fsp.writeFile(path.join(root, "App.vue"), files["App.vue"]),
      async () => await fsp.rm(path.join(root, "App.vue")),
    ];
    for (const [at, step] of steps.entries()) {
      await step();
      const cold = await read(BUILD);
      expect(await read({ ...BUILD, cache: "disk" }), `disk cache, step ${at}`).toEqual(cold);
      expect(await read({ ...BUILD, cache: "memory" }), `memory cache, step ${at}`).toEqual(cold);
    }
  });

  it("do not include a project whose options send imports elsewhere", async () => {
    const root = await project({ "api.ts": API });
    const index = await build(root, "rust", { ...BUILD, graph: { resolutionHints: ["."] } });
    expect(engineViewOf(index)).toBeUndefined();
  });
});

describe("a native addon without the engine that this version reads", () => {
  afterEach(() => __resetNativeTreeSitterBindingForTests());

  const owned = { engine: "typescript", files: 1 };
  const left = { ...owned, fallback: { reason: "addon-unavailable", files: 1 } };
  const unported = { ...owned, fallback: { reason: "unported-family", files: 1 } };

  it.each([1, undefined])("is an error only for whoever asks for that engine (layout %s)", async (layout) => {
    const root = await project({ "api.ts": API });
    loadOtherAddon(layout);
    await expect(build(root, "rust")).rejects.toThrow("does not contain the Rust engine");
    for (const [engine, js] of [
      ["typescript", owned],
      ["", left],
    ] as const) {
      const report: BuildReport = { timings: {} };
      const index = await build(root, engine, { ...BUILD, report });
      expect(await uses(root, index, "send")).toEqual(["complete", "api.ts:1:17", "api.ts:2:1"]);
      expect(report.engine).toEqual({ families: { js } });
    }
  });

  it("leaves the project to the TypeScript engine, and says why for each family", () => {
    vi.stubEnv("CODEGRAPH_ENGINE", "");
    const files = ["/p/api.ts", "/p/main.go", "/p/notes.py"];
    const select = (): [readonly string[] | undefined, unknown] => {
      const report: BuildReport = { timings: {} };
      const selected = selectEngine(files, BUILD, report);
      return [selected?.families, report.engine?.families];
    };
    expect(select()).toEqual([["js", "go"], { js: owned, go: owned, python: unported }]);
    for (const layout of [1, undefined]) {
      loadOtherAddon(layout);
      expect(select()).toEqual([undefined, { js: left, go: left, python: unported }]);
      __resetNativeTreeSitterBindingForTests();
    }
  });

  it("is no reason to load it for a project without these languages", () => {
    vi.stubEnv("CODEGRAPH_ENGINE", "");
    __resetNativeTreeSitterBindingForTests();
    const report: BuildReport = { timings: {} };
    expect(selectEngine(["/p/notes.py"], BUILD, report)).toBeUndefined();
    expect(report.engine).toEqual({ families: { python: unported } });
    expect(getCurrentNativeBindingOrigin()).toBeUndefined();
    expect(selectEngine(["/p/notes.py", "/p/main.go"], BUILD)?.families).toEqual([]);
    expect(getCurrentNativeBindingOrigin()).toBeDefined();
  });
});

describe("the choice of an engine", () => {
  it.each(["", " rust ", "typescript", " typescript"])("takes '%s'", async (value) => {
    vi.stubEnv("CODEGRAPH_ENGINE", value);
    const index = await buildProjectIndex(await project({ "api.ts": API }), BUILD);
    expect(!!engineViewOf(index)).toBe(!value.includes("typescript"));
  });

  it.each(["off", "Rust", "true"])("refuses '%s', and names both", async (value) => {
    vi.stubEnv("CODEGRAPH_ENGINE", value);
    const building = buildProjectIndex(await project({ "api.ts": API }), BUILD);
    await expect(building).rejects.toThrow(`must be "rust" or "typescript". Received: "${value}"`);
  });
});

describe("a module name without a path", () => {
  const LIB = "export function run(): void {}\n";
  const paths = (mapped: Record<string, string[]>, rest: object = {}): string =>
    JSON.stringify({ compilerOptions: { ...rest, paths: mapped } });

  const MAIN = ["main.ts:1:10", "main.ts:2:1", "src/lib.ts:1:17"];

  it.each<[string, string, Record<string, string>]>([
    ["a folder of baseUrl", "src/lib", { "tsconfig.json": '{ "compilerOptions": { "baseUrl": "." } }' }],
    ["a file below baseUrl", "lib", { "tsconfig.json": '{ "compilerOptions": { "baseUrl": "src" } }' }],
    ["a mapped folder", "@app/lib", { "tsconfig.json": paths({ "@app/*": ["./src/*"] }) }],
    ["a mapped name", "library", { "tsconfig.json": paths({ library: ["./src/lib.ts"] }) }],
    ["a mapped sign", "~lib", { "tsconfig.json": paths({ "~*": ["./src/*"] }) }],
    ["any name", "lib", { "tsconfig.json": paths({ "*": ["./types/*", "./src/*"] }) }],
    ["any name of one file", "anything", { "tsconfig.json": paths({ "*": ["./src/lib.ts"] }) }],
    [
      "a mapping of a base config",
      "@app/lib",
      { "tsconfig.json": '{ "extends": "./base.json" }', "base.json": paths({ "@app/*": ["./src/*"] }) },
    ],
    ["an import of the package", "#lib", { "package.json": '{ "imports": { "#lib": "./src/lib.ts" } }' }],
  ])("leads to the file when it is %s", async (_, name, files) => {
    const root = await project({ "src/lib.ts": LIB, "main.ts": `import { run } from "${name}";\nrun();\n`, ...files });
    expect(await uses(root, await build(root, "rust"), "run")).toEqual(["complete", ...MAIN]);
  });

  // Each name can lead to the library in a way that the Rust engine does not follow, so it must not say that it knows
  // every use.
  it.each<[string, string, Record<string, string>]>([
    ["a config with a syntax error", "@app/lib", { "tsconfig.json": '{ "compilerOptions": { "paths": { "@app/*": ' }],
    ["the package itself", "kit/src/lib", { "package.json": '{ "name": "kit" }' }],
    ["a linked package", "friend", { "package.json": '{ "dependencies": { "friend": "file:./src" } }' }],
  ])("leaves a doubt when it is %s", async (_, name, files) => {
    const root = await project({ "src/lib.ts": LIB, "main.ts": `import { run } from "${name}";\nrun();\n`, ...files });
    const [state] = await uses(root, await build(root, "rust"), "run");
    expect(state).toBe("partial");
  });

  it("leads outside when nothing in the project answers to it", async () => {
    const root = await project({
      "src/lib.ts": LIB,
      "main.ts": 'import { run } from "library";\nimport { run as other } from "node:test";\nrun();\nother();\n',
      "tsconfig.json": JSON.stringify({
        compilerOptions: { baseUrl: ".", paths: { "@app/*": ["./src/*"], "*": ["./types/*"] } },
      }),
      "package.json": '{ "name": "kit", "dependencies": { "library": "^1.0.0" } }',
    });
    expect(await uses(root, await build(root, "rust"), "run")).toEqual(["complete", "src/lib.ts:1:17"]);
  });

  it("is judged again when a session sees an edited base config", async () => {
    const root = await project({
      "src/lib.ts": LIB,
      "main.ts": 'import { run } from "@app/lib";\nrun();\n',
      "tsconfig.json": '{ "extends": "./configs/base.json" }',
      "configs/base.json": "{}",
      ".gitignore": "configs/\n",
    });
    vi.stubEnv("CODEGRAPH_ENGINE", "rust");
    const session = createAgentSession({
      root,
      buildOptions: { ...BUILD, cache: "disk" },
      freshness: { policy: "auto" },
    });
    const state = async (): Promise<string[]> => {
      await session.checkFreshness!();
      const { index } = await session.loadProject({ symbolGraph: "skip" });
      expect(engineViewOf(index)).toBeDefined();
      return await uses(root, index, "run");
    };
    expect(await state()).toEqual(["complete", "src/lib.ts:1:17"]);
    const mapped = JSON.stringify({ compilerOptions: { baseUrl: "..", paths: { "@app/*": ["./src/*"] } } });
    await fsp.writeFile(path.join(root, "configs/base.json"), mapped);
    session.markChanged!();
    expect(await state()).toEqual(["complete", ...MAIN]);
    session.invalidate();
  });
});

describe("an index with files of the Rust engine", () => {
  const FILES = {
    "api.ts": `${API}export class Mail {\n  open(): void {}\n}\nexport const limit = 3;\n`,
    "again.ts": 'export { send as post } from "./api";\nexport * as all from "./api";\n',
    "page.ts":
      'import { send, limit, Mail } from "./api";\nimport { post, all } from "./again";\n\n' +
      "export function show(): number {\n  send();\n  post();\n  all.send();\n  new Mail().open();\n  return limit;\n}\n",
    "alone.ts": "function quiet(): void {}\nquiet();\n",
    "notes.py": "def note():\n    pass\n\nnote()\n",
  };

  it("reports the graph edges that an edit adds and removes", async () => {
    const reports = [];
    for (const engine of ENGINES) {
      const root = await project(FILES);
      const opts: BuildOptions = { ...BUILD, cache: "disk" };
      await build(root, engine, opts);
      const steps: unknown[] = [];
      const step = async (file: string, text: string | undefined): Promise<void> => {
        if (text === undefined) await fsp.rm(path.join(root, file));
        else await fsp.writeFile(path.join(root, file), text);
        steps.push(shown(root, await buildGraphDelta(root, opts)));
      };
      await step("alone.ts", 'import { send } from "./api";\nsend();\n');
      await step("alone.ts", "function quiet(): void {}\n// moved\nquiet();\n");
      await step("again.ts", undefined);
      await step("notes.py", "def other():\n    pass\n");
      reports.push(steps);
    }
    const [today, rust] = reports;
    expect(rust).toEqual(today);
    const edge = { from: "alone.ts", to: { type: "file", path: "api.ts" }, raw: "./api" };
    expect(rust!.slice(0, 2)).toMatchObject([{ added: [edge] }, { removed: [edge] }]);
  });

  it.each([
    ["the imported part", { scope: "imported" }],
    ["members only", { membersOnly: true }],
  ] as const)("draws %s of its graph as today", async (_, narrow) => {
    const root = await project(FILES);
    const draw = async (engine: Engine): Promise<unknown> => {
      const { nodes, edges } = await buildSymbolGraphDetailed(await build(root, engine), narrow);
      // The nodes of a file and the edges of an import stand in another order.
      return shown(root, [[...nodes.keys()].sort(), edges.map((edge) => JSON.stringify(edge)).sort()]);
    };
    expect(await draw("rust")).toEqual(await draw("typescript"));
  });

  const LIB = "function go() {}\nclass Kit {}\nconst held = [go][0];\n";
  const PAIRS = `${LIB}module.exports = { run: go, Kit: Kit, held: held };\n`;
  const callers = (lead: string, on = ""): string =>
    `${lead}\n${on}run();\nfunction inside() {\n  ${on}run();\n  new ${on}Kit();\n  ${on}held();\n}\nmodule.exports = inside;\n`;
  const PUBLISHED = [
    "inside calls lib.js::go",
    "inside calls lib.js::held",
    "inside instantiates lib.js::Kit",
    "inside uses lib.js::go",
    "inside uses lib.js::Kit",
    "inside uses lib.js::held",
    "module calls lib.js::go",
  ];
  it.each<[string, Record<string, string>, string[]]>([
    [
      "files that comments refer to",
      {
        "globals.d.ts": "declare const version: string;\n",
        "user.ts":
          '/// <reference path="./globals.d.ts" />\n/// <reference path="./lost.d.ts" />\nexport const shown = version;\n',
      },
      ["file ./lost.d.ts type-only", "file globals.d.ts type-only"],
    ],
    [
      "data that functions read",
      {
        "data.json": '{ "name": "it" }\n',
        "user.js":
          'const data = require("./data.json");\nfunction title() {\n  return data.name;\n}\nfunction none() {}\nmodule.exports = { title, none };\n',
      },
      ["file data.json", "title uses data.json::default"],
    ],
    [
      "calls of published properties",
      { "lib.js": PAIRS, "user.js": callers('const { run, Kit, held } = require("./lib");') },
      ["file lib.js", ...PUBLISHED],
    ],
    [
      "calls through the name of a module",
      { "lib.js": PAIRS, "user.js": callers('const lib = require("./lib");', "lib.") },
      ["file lib.js", ...PUBLISHED],
    ],
    [
      "what is made of a variable",
      {
        "lib.ts": "export const Kit = class {};\n",
        "user.ts":
          'import * as lib from "./lib";\nimport { Kit } from "./lib";\nexport function a() {\n  return new Kit();\n}\nexport function b() {\n  return new lib.Kit();\n}\nexport function c(Own: new () => object) {\n  return new Own();\n}\n',
      },
      [
        "a instantiates lib.ts::Kit",
        "a uses lib.ts::Kit",
        "b instantiates lib.ts::Kit",
        "b uses lib.ts::Kit",
        "c instantiates user.ts::Own",
        "file lib.ts",
      ],
    ],
  ])("draws %s as today", async (_, files, expected) => {
    const root = await project(files);
    const user = at(root, Object.keys(files).find((file) => file.startsWith("user."))!);
    const nameOf = (id: string): string => normalizePath(id).split("/").pop()!.split("::").slice(0, 2).join("::");
    const draw = async (engine: Engine): Promise<string[]> => {
      const index = await build(root, engine);
      const {
        nodes,
        edges,
        callerContextCalls = [],
      } = await buildSymbolGraphDetailed(index, {
        files: new Set([user]),
      });
      const shown = edges.filter(({ label }) => ["calls", "instantiates", "uses"].includes(label ?? ""));
      expect(shown.filter(({ to }) => !nodes.has(to))).toEqual([]);
      const named = shown.map(({ from, to, label }) => `${nameOf(from).split("::")[1]} ${label} ${nameOf(to)}`);
      const outer = callerContextCalls.map(({ origin, to }) => `${origin.kind} calls ${nameOf(to)}`);
      const loads = index.graph.edges
        .filter(({ from }) => from === user)
        .map(({ to, typeOnly }) => {
          const target = to.type === "file" ? normalizePath(path.relative(root, to.path)) : to.name;
          return `file ${target}${typeOnly ? " type-only" : ""}`;
        });
      return [...named, ...outer, ...loads].sort();
    };
    const drawn = await draw("rust");
    expect(drawn).toEqual([...expected].sort());
    expect(drawn).toEqual(await draw("typescript"));
  });

  it.each<[string, Record<string, string>]>([
    [
      "lib.js::help",
      {
        "lib.js":
          "function help() {}\nexports.first = function own() {\n  help();\n};\nvar later;\nlater = function () {\n  help();\n};\nexports.second = later;\n",
        "user.js":
          'const { first, second } = require("./lib");\nfunction main() {\n  first();\n  second();\n}\nmodule.exports = main;\n',
      },
    ],
    [
      "lib.ts::help",
      {
        "lib.ts":
          "function help(): void {}\nexport const first = function own(): void {\n  help();\n};\nexport let later: () => void;\nlater = () => {\n  help();\n};\n",
        "user.ts": 'import { first, later } from "./lib";\nexport function main(): void {\n  first();\n  later();\n}\n',
      },
    ],
    // Whoever is asked about has to count as a function too.
    [
      "lib.ts::later",
      {
        "lib.ts": "export let later: () => void;\nlater = () => {};\n",
        "user.ts": 'import { later } from "./lib";\nexport function main(): void {\n  later();\n}\n',
      },
    ],
  ])("finds the callers of callers of %s behind a function expression as today", async (handle, files) => {
    const root = await project(files);
    const found = [];
    for (const engine of ENGINES) {
      vi.stubEnv("CODEGRAPH_ENGINE", engine);
      const session = createAgentSession({ root, buildOptions: BUILD });
      const { entries } = await findCallersWithSession(session, { root, handle, depth: 3 });
      found.push(entries.map(({ symbol, depth }) => `${depth} ${symbol.name}`).sort());
      session.invalidate();
    }
    expect(found[1]).toEqual(found[0]);
    expect(found[1]).toContain(handle.endsWith("later") ? "1 main" : "2 main");
  });

  it.each([
    ["function", "export default function (n: number): number {\n  return n;\n}\n"],
    ["class", "export default class {\n  run(): void {}\n}\n"],
  ])("leads an import to a %s that has no name but its export", async (_, lib) => {
    const root = await project({ "lib.ts": lib, "user.ts": 'import own from "./lib";\nexport const kept = own;\n' });
    for (const engine of ENGINES) {
      const index = await build(root, engine);
      const start = { line: 1, column: 1, index: 0 };
      expect(resolveExport(index, at(root, "lib.ts"), "default"), engine).toMatchObject({ def: { range: { start } } });
      const { edges } = await buildSymbolGraph(index);
      const ends = edges.map(({ from, to, label }) => [from, label, to].join(" "));
      expect(ends, engine).toEqual([
        expect.stringMatching(/\/user\.ts::own::import default .*\/lib\.ts::(default|__default_export__)::0$/),
      ]);
    }
  });

  it("lets a property that a script publishes take a reserved word", async () => {
    const user = 'const lib = require("./lib");\nlib.drop();\n';
    const root = await project({ "lib.js": "exports.drop = () => 1;\n", "user.js": user });
    vi.stubEnv("CODEGRAPH_ENGINE", "rust");
    const snapshot = await createAgentSession({ root, buildOptions: BUILD }).loadProject();
    const preview = await previewRenameInSnapshot(snapshot, { root, handle: "lib.js::drop", newName: "delete" });
    expect(preview).toMatchObject({ safe: true, conflicts: [] });
    expect(preview.edits).toHaveLength(2);
  });

  it("knows the module behind a variable that loads it", async () => {
    const root = await project({
      "api.ts": API,
      "mail.py": "class Mail:\n    def send(self):\n        pass\n",
      "user.ts":
        'const api = await import("./api");\napi.send();\nexport async function later() {\n  const inner = await import("./api");\n  inner.send();\n}\nexport const promise = import("./api");\n',
    });
    for (const engine of ENGINES) {
      const index = await build(root, engine);
      const { imports } = index.byFile.get(fileIdentityKey(at(root, "user.ts")))!;
      const names = imports.map((each) => each.kind === "namespace" && [each.localNS, each.localRange?.start.line]);
      expect(names, engine).toEqual([
        ["api", 1],
        ["inner", 4],
      ]);
      // Whoever asks about another language learns from it that no call there means its own `send`.
      const { locals } = index.byFile.get(fileIdentityKey(at(root, "mail.py")))!;
      const found = await findReferences(index, { def: locals.find(({ localName }) => localName === "send")! });
      expect(found, engine).toMatchObject({ status: "ok", referenceCoverage: { state: "complete" } });
    }
  });

  it("keeps an export of types only if the import is", async () => {
    const root = await project({
      "kit.ts": "export interface Kit {}\nexport const run = 1;\n",
      "user.ts": 'import type { Kit } from "./kit";\nimport { run } from "./kit";\nexport { Kit, run };\n',
    });
    for (const engine of ENGINES) {
      const { exports } = (await build(root, engine)).byFile.get(fileIdentityKey(at(root, "user.ts")))!;
      const marks = exports.map((entry) => entry.type === "reexport" && [entry.exportedAs, !!entry.typeOnly]);
      expect(marks, engine).toEqual([
        ["Kit", true],
        ["run", false],
      ]);
    }
  });

  it("draws a graph of some files, and a bounded one, as parts of the whole", async () => {
    const root = await project(FILES);
    const index = await build(root, "rust");
    const { edges } = await buildSymbolGraphDetailed(index);
    const page = at(root, "page.ts");
    const some = await buildSymbolGraphDetailed(index, { files: new Set([page]) });
    expect(some.edges).toEqual(edges.filter(({ from }) => from.startsWith(page)));
    const bounded = await buildSymbolGraphDetailed(index, { maxEdges: 3 });
    expect(bounded).toMatchObject({
      truncated: true,
      limits: { edges: 3 },
      omittedCounts: { edges: edges.length - 3 },
    });
    expect(bounded.edges).toEqual(edges.slice(0, 3));
  });

  it.each<[string, (module: ModuleIndex) => unknown]>([
    ["frozen", Object.freeze],
    ["sealed", Object.seal],
  ])("gives the lists of a module that somebody has %s", async (_, close) => {
    const root = await project(FILES);
    const index = await build(root, "rust");
    const module = [...index.byFile.values()].find(({ file }) => file === at(root, "api.ts"))!;
    close(module);
    const { locals, exports } = module;
    expect(locals.map(({ localName }) => localName)).toEqual(["send", "Mail", "open", "limit"]);
    expect(exports).toHaveLength(3);
    // Every reader gets the same list, as from any other property.
    expect(module.locals).toBe(locals);
    expect((await uses(root, index, "limit"))[0]).toBe("complete");
  });

  it("is updated although somebody has read and frozen its modules", async () => {
    const root = await project(FILES);
    vi.stubEnv("CODEGRAPH_ENGINE", "rust");
    const session = createAgentSession({
      root,
      buildOptions: { ...BUILD, cache: "memory" },
      freshness: { policy: "auto" },
    });
    const load = async (): Promise<ProjectIndex> => {
      await session.checkFreshness!();
      return (await session.loadProject({ symbolGraph: "skip" })).index;
    };
    const first = await load();
    expect(await uses(root, first, "limit")).toHaveLength(4);
    first.byFile.forEach((module) => Object.freeze(module));
    await fsp.writeFile(path.join(root, "alone.ts"), 'import { limit } from "./api";\nlimit;\n');
    session.markChanged!();
    expect(await uses(root, await load(), "limit")).toHaveLength(6);
    session.invalidate();
  });

  it("is answered from its own maps once somebody exchanged a module", async () => {
    const root = await project(FILES);
    const index = await build(root, "rust");
    const file = at(root, "page.ts");
    expect(await goToDefinition(index, { file, line: 5, column: 3 })).toMatchObject({ status: "ok" });
    const [key, module] = [...index.byFile].find(([, each]) => each.file === at(root, "api.ts"))!;
    index.byFile.set(key, { ...module, exports: [], locals: [] });
    expect(engineViewOf(index)).toBeUndefined();
    expect(await goToDefinition(index, { file, line: 5, column: 3 })).toMatchObject({ status: "not_found" });
    index.byFile.set(key, module);
    expect(engineViewOf(index)).toBeDefined();
    index.byFile.delete(key);
    expect(engineViewOf(index)).toBeUndefined();
    index.byFile = new Map((await build(root, "rust")).byFile);
    expect(engineViewOf(index)).toBeUndefined();
  });

  it("does not walk its modules to answer about one of them", async () => {
    const visits: number[] = [];
    for (const size of [2, 40]) {
      const others = Array.from({ length: size }, (_, id) => [`other${id}.ts`, `export const other${id} = 0;\n`]);
      const root = await project({ ...Object.fromEntries(others), "page.ts": "const own = 1;\nexport { own };\n" });
      const index = await build(root, "rust");
      const place = { file: at(root, "page.ts"), line: 2, column: 10 };
      const ask = async (): Promise<void> => {
        expect(await goToDefinition(index, place)).toMatchObject({ definition: { localName: "own" } });
        expect(await findReferences(index, place)).toMatchObject({ status: "ok" });
      };
      // The first question of an index looks for scripts that no parser reads.
      await ask();
      const walks = [vi.spyOn(index.byFile, "values"), vi.spyOn(index.byFile, "entries")];
      await ask();
      visits.push(...walks.map(({ mock }) => mock.calls.length));
    }
    expect(visits).toEqual([0, 0, 0, 0]);
  });

  it("says through which module a member of a namespace came, and its name there", async () => {
    const root = await project({
      "lib.ts": "export function send(): void {}\n",
      "barrel.ts": 'export { send as run } from "./lib";\nexport * from "./lib";\n',
      "main.ts":
        'import * as api from "./barrel";\nimport * as lib from "./lib";\napi.run();\napi.send();\nlib.send();\n',
    });
    vi.stubEnv("CODEGRAPH_ENGINE", "rust");
    const session = createAgentSession({ root, buildOptions: BUILD });
    const { index } = await session.loadProject();
    const handlers = createCodegraphMcpHandlers({ root, session });
    const from = at(root, "barrel.ts");
    for (const [line, via] of [
      [3, { exportedName: "run", importedFrom: from }],
      [4, { exportedName: "send", importedFrom: from }],
      [5, { exportedName: "send", importedFrom: at(root, "lib.ts") }],
    ] as const) {
      const place = { file: "main.ts", line, column: 5 };
      const found = await goToDefinition(index, { ...place, file: at(root, "main.ts") });
      expect(found).toMatchObject({ status: "ok", definition: { localName: "send" } });
      expect(found.status === "ok" && found.via, `line ${line}`).toEqual(via);
      const told = await handlers.goto(place);
      expect(told.status === "ok" && told.via?.exportedName, `line ${line}`).toBe(via?.exportedName);
    }
    const found = await findReferences(index, { def: declared(index, "send") });
    const members = found.status === "ok" ? found.references.map(({ via }) => via?.namespaceMember) : [];
    expect(members.filter((name) => name)).toEqual(["run", "send", "send"]);
    handlers.dispose();
    session.invalidate();
  });

  it("names the other type that a new name for a Go field would part from its own", async () => {
    const root = await project({
      "go.mod": "module example.com/app\n",
      "row.go": "package app\n\ntype Row struct{ Count int }\n",
      "view.go": "package app\n\ntype View struct{ Count int }\n\nfunc into(r Row) View { return View(r) }\n",
    });
    vi.stubEnv("CODEGRAPH_ENGINE", "rust");
    const session = createAgentSession({ root, buildOptions: BUILD });
    const snapshot = await session.loadProject();
    const preview = await previewRenameInSnapshot(snapshot, { root, handle: "row.go::Count", newName: "Total" });
    expect(preview).toMatchObject({ safe: false, edits: [{ file: "row.go" }] });
    expect(preview.unsafeSites).toMatchObject([
      { location: { file: "view.go", range: { start: { line: 3, column: 19 } } }, reason: "ambiguous_target" },
    ]);
    const handlers = createCodegraphMcpHandlers({ root, session });
    const callees = await handlers.calls({ handle: "view.go::into", direction: "callees" });
    expect(callees).toMatchObject({ entries: [] });
    handlers.dispose();
    session.invalidate();
  });

  it("does not join its places with a text that changed", async () => {
    const root = await project(FILES);
    const index = await build(root, "rust");
    const request = { def: declared(index, "send") };
    const lines = async (): Promise<(string | undefined)[]> => {
      const found = await findReferences(index, request, { context: "line", lines: 0 });
      return found.status === "ok" ? found.references.map(({ context }) => context) : [];
    };
    expect(await lines()).toContain("  all.send();");
    const next = await build(root, "rust");
    await fsp.writeFile(path.join(root, "page.ts"), `// moved\n${FILES["page.ts"]}`);
    await expect(findReferences(next, { def: declared(next, "send") }, { context: "line" })).rejects.toThrow(/changed/);
    // Without the text there is nothing to join, and the index still answers for what it was built from.
    expect(await uses(root, next, "send")).toContain("page.ts:7:7");
  });

  it("says that a file could not be read, and claims nothing about it", async () => {
    const deep = `import { send } from "./api";\nsend();\nlet x = ${"(".repeat(600)}send${")".repeat(600)};\n`;
    const root = await project({ ...FILES, "deep.ts": deep });
    for (const engine of ENGINES) {
      const report: BuildReport = { timings: {} };
      const index = await build(root, engine, { ...BUILD, report });
      const place = { file: at(root, "deep.ts"), line: 2, column: 1 };
      expect(await goToDefinition(index, place)).toMatchObject({
        status: "not_found",
        reason: expect.stringMatching(/^Syntax tree unavailable: /) as string,
      });
      const found = await findReferences(index, { def: declared(index, "send") });
      expect(found).toMatchObject({
        status: "ok",
        referenceCoverage: { state: "partial", reasons: ["parser_degraded"], affectedFiles: [at(root, "deep.ts")] },
      });
      const others = await findReferences(index, { def: declared(index, "quiet") });
      expect(others, "a name that only its own file can use").toMatchObject({
        referenceCoverage: { state: "complete" },
      });
    }
  });

  it("calls a list complete only if the engine does", async () => {
    const root = await project(FILES);
    const index = await build(root, "rust");
    const send = declared(index, "send");
    const all = await findReferences(index, { def: send });
    expect(all).toMatchObject({ referenceCoverage: { state: "complete" } });
    const { generation } = engineViewOf(index)!;
    const references = generation.references.bind(generation);
    // An engine that leaves a step out of its search has no doubts to show for it.
    vi.spyOn(generation, "references").mockImplementation((...asked) => ({ ...references(...asked), complete: false }));
    const open = { state: "partial", reasons: ["strategy_unavailable"] };
    expect(await findReferences(index, { def: send })).toMatchObject({ ...all, referenceCoverage: open });
  });

  it("places calls over several lines and after every kind of line break as today", async () => {
    const root = await project({
      "api.ts": API,
      "calls.ts":
        'import * as api from "./api";\r\nfunction start(): void {\r\n  const grin = "\u{1F600}"; api\r\n    .send();\r\n}\rstart();\n' +
        "[1].forEach(() => {\n  api.\n    send();\n});\n",
      "main.go": GO.replaceAll("\n", "\r\n"),
    });
    const draw = async (engine: Engine): Promise<unknown> => {
      const index = await build(root, engine);
      const { edges, callerContextCalls } = await buildSymbolGraphDetailed(index);
      const calls = edges.filter(({ label }) => label === "calls");
      const locals = [...index.byFile.values()].flatMap((module) => module.locals);
      return shown(root, [calls, callerContextCalls, locals.map(({ localName, range }) => [localName, range])]);
    };
    const rust = await draw("rust");
    expect(rust).toEqual(await draw("typescript"));
    expect(JSON.stringify(rust)).toContain('"start":{"line":3,"column":22,"index":78},"end":{"line":4,"column":10');
  });
});
