/** PHP projects as a user of the library sees them. PHP itself ran each program and said which declaration answers. */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  buildProjectIndex,
  buildProjectIndexFromFiles,
  buildProjectIndexIncremental,
  buildSymbolGraphDetailed,
  chunkFile,
  findReferences,
  goToDefinition,
  LANG_CONFIGS,
  listSymbols,
  symbolId,
  type BuildOptions,
  type ProjectIndex,
} from "../src/index.js";
import {
  __resetNativeTreeSitterBindingForTests,
  __setNativeTreeSitterBindingForTests,
  loadBinding,
} from "../src/native/runtime.js";
import { findImplementations } from "../src/indexer/type-hierarchy.js";
import { fileIdentityKey, normalizePath } from "../src/util/paths.js";
import { captureCli } from "./helpers/cli.js";
import { createTempProjectRoot, tryCreateDirectorySymlink, tryCreateFileSymlink } from "./helpers/filesystem.js";
import { runGit } from "./helpers/git.js";
import {
  coldSnapshot,
  probeAnswers,
  REOPENED,
  snapshotOf,
  writeFiles,
  type ProbeSites,
} from "./helpers/warm-builds.js";

const BUILD: BuildOptions = { cache: "off", threads: 2, useNativeWorkers: false, logLevel: "silent" };
const FILES = {
  "composer.json": '{"autoload": {"psr-4": {"App\\\\": "src/"}}}\n',
  "src/Row.php":
    "<?php\nnamespace App;\nclass Row {\n  public ?Row $next = null;\n  public function read(): void {}\n}\n",
  "src/go.php": "<?php\nnamespace App;\nfunction go(Row $row): void { $row->next->read(); }\n",
  "bin/tool": "#!/usr/bin/env php\n<?php\nuse App\\Row;\n(new Row)->read();\n",
  "bin/other": "#!/bin/sh\nphp bin/tool\n",
};

let root = "";

beforeEach(async () => {
  vi.stubEnv("CODEGRAPH_ENGINE", "rust");
  root = await createTempProjectRoot(
    "cg-rust-php-",
    Object.entries(FILES).map(([file, contents]) => ({ path: file, contents })),
  );
});

afterEach(() => {
  __resetNativeTreeSitterBindingForTests();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

const at = (file: string): string => normalizePath(path.join(root, file));
const has = (index: ProjectIndex, file: string): boolean => index.byFile.has(fileIdentityKey(at(file)));

/** The file and line that the last word of this spelling on a line leads to. */
async function targetOf(index: ProjectIndex, file: string, line: number, name: string): Promise<string> {
  const text = await fsp.readFile(at(file), "utf8");
  const column = text.split("\n")[line - 1]!.lastIndexOf(name) + 1;
  const found = await goToDefinition(index, { file: at(file), line, column });
  if (found.status !== "ok") return found.status;
  return `${normalizePath(path.relative(root, found.definition.file))}:${found.definition.range.start.line}`;
}

/** The names of the files without an ending that somebody has opened since. */
function watchScripts(): () => string[] {
  const open = vi.spyOn(fs, "openSync");
  return () => {
    const names = open.mock.calls.map(([file]) => path.basename(String(file))).filter((name) => !name.includes("."));
    open.mockClear();
    return names.sort();
  };
}

describe("PHP in the Rust engine", () => {
  it("calls a static method on an object, and a method of the same object by its class", async () => {
    const declared = ["class Cfg {", "  function read() {}", "  static function make() {}"];
    const run = "  function run() { $cfg = new Cfg(); $cfg->make(); Cfg::read(); static::make(); }";
    const other = "class Other { function read() {} static function make() {} }";
    await writeFiles(root, { "src/Cfg.php": ["<?php", ...declared, run, "}", other, ""].join("\n") });
    const index = await buildProjectIndex(root, BUILD);
    for (const [call, line] of [
      ["make(); Cfg", 4],
      ["read(); static", 3],
      ["make(); }", 4],
    ] as const) {
      expect(await targetOf(index, "src/Cfg.php", 5, call), call).toBe(`src/Cfg.php:${line}`);
    }
    const graph = await buildSymbolGraphDetailed(index);
    const calls = graph.edges.filter(({ from, label }) => label === "calls" && graph.nodes.get(from)?.name === "run");
    const lines = calls.map(
      ({ to }) =>
        index.byFile.get(fileIdentityKey(at("src/Cfg.php")))!.locals.find((def) => symbolId(def) === to)?.range.start
          .line,
    );
    expect(lines.sort()).toEqual([3, 4, 4]);
  });

  it("reads scripts without an ending, and finds classes where Composer looks for them", async () => {
    const index = await buildProjectIndex(root, BUILD);
    expect(index.buildReport?.engine?.families.php).toEqual({ engine: "rust", files: 3 });
    expect(await targetOf(index, "src/go.php", 3, "read")).toBe("src/Row.php:5");
    expect(await targetOf(index, "bin/tool", 4, "read")).toBe("src/Row.php:5");
    expect(has(index, "bin/other")).toBe(false);
    const read = index.byFile.get(fileIdentityKey(at("src/Row.php")))!.locals.find((def) => def.localName === "read")!;
    const uses = await findReferences(index, { def: read });
    if (uses.status !== "ok") throw new Error(uses.reason);
    expect(uses.referenceCoverage.state).toBe("complete");
    expect(uses.references.map(({ file, range }) => `${path.basename(file)}:${range.start.line}`).sort()).toEqual([
      "Row.php:5",
      "go.php:3",
      "tool:4",
    ]);

    await fsp.writeFile(at("composer.json"), '{"autoload": {"psr-4": {"Other\\\\": "src/"}}}\n');
    const moved = await buildProjectIndex(root, BUILD);
    expect(await targetOf(moved, "src/go.php", 3, "Row")).toBe("not_found");
  });

  it.each(["off", "memory", "disk"] as const)("follows the first line of a script (%s cache)", async (cache) => {
    const text = await fsp.readFile(at("bin/tool"), "utf8");
    const isRead = async (engine = "rust"): Promise<boolean> => {
      vi.stubEnv("CODEGRAPH_ENGINE", engine);
      const index = await buildProjectIndexIncremental(root, { ...BUILD, cache });
      const listed = await buildProjectIndexFromFiles(root, [at("bin/tool"), at("src/Row.php")], BUILD);
      expect(listSymbols(index, { file: at("src/Row.php") }).map(({ name }) => name)).toContain("Row");
      expect(!!listed.byFile.get(fileIdentityKey(at("bin/tool")))?.imports.length).toBe(has(index, "bin/tool"));
      return has(index, "bin/tool");
    };
    expect(await isRead()).toBe(true);
    await fsp.writeFile(at("bin/tool"), text.replace("env php", "env sh"));
    expect(await isRead()).toBe(false);
    await fsp.writeFile(at("bin/tool"), text);
    expect(await isRead()).toBe(true);
    // The older rules never read such a file.
    expect(await isRead("typescript")).toBe(false);
  });

  it("lists a class, a function and a constant that clauses call by one name as three imports", async () => {
    await fsp.writeFile(
      at("src/three.php"),
      "<?php\nnamespace Kit;\nuse App\\Row as Same;\nuse function App\\go as Same;\nuse const App\\SIZE as Same;\n",
    );
    const index = await buildProjectIndex(root, BUILD);
    const entries = listSymbols(index, { file: at("src/three.php"), includeImports: true });
    const ids = entries.filter(({ name, kind }) => name === "Same" && kind === "import").map(({ id }) => id);
    expect(ids.map((id) => id.slice(id.lastIndexOf(":") + 1)).sort()).toEqual(["class", "const", "function"]);
  });

  it.each(["listed by Git", "without Git"])(
    "neither reads nor lists a script outside of the project (%s)",
    async (how) => {
      const outside = await createTempProjectRoot("cg-rust-php-outside-", [
        { path: "far", contents: "#!/usr/bin/env php\n<?php\nfunction far() {}\n" },
      ]);
      const isFolder = await tryCreateDirectorySymlink(outside, at("linked"));
      const isFile = await tryCreateFileSymlink(path.join(outside, "far"), at("bin/far"));
      if (!isFolder && !isFile) return;
      if (how === "listed by Git") {
        runGit(root, ["init"]);
        runGit(root, ["add", "."]);
      }
      const opened = watchScripts();
      for (const build of [buildProjectIndex, buildProjectIndexIncremental]) {
        const index = await build(root, { ...BUILD, cache: "disk" });
        const names = [...index.byFile.values()].map(({ file }) => path.basename(file));
        expect(names.sort()).toEqual(["Row.php", "composer.json", "go.php", "tool"]);
        expect(opened()).not.toContain("far");
      }
    },
  );

  it("does not wait for a pipe", async (context) => {
    try {
      execFileSync("mkfifo", [at("bin/pipe")], { windowsHide: true, stdio: "ignore" });
    } catch {
      return context.skip();
    }
    const index = await buildProjectIndex(root, BUILD);
    expect([has(index, "bin/tool"), has(index, "bin/pipe")]).toEqual([true, false]);
  });

  it.each(["listed by Git", "without Git"])("looks for scripts only beside other PHP (%s)", async (how) => {
    for (const file of ["composer.json", "src/Row.php", "src/go.php"]) await fsp.rm(at(file));
    await writeFiles(root, { "main.ts": "export const main = 1;\n", LICENSE: "Free.\n", Makefile: "all:\n" });
    if (how === "listed by Git") {
      runGit(root, ["init"]);
      runGit(root, ["add", "."]);
      runGit(root, ["commit", "-m", "start"]);
    }
    const opened = watchScripts();
    /** Whether an update and a new index list the script, and what they open to find out. */
    const look = async (): Promise<[boolean, string[]]> => {
      const index = await buildProjectIndexIncremental(root, { ...BUILD, cache: "disk" });
      expect(has(index, "bin/tool")).toBe(has(await buildProjectIndex(root, BUILD), "bin/tool"));
      return [has(index, "bin/tool"), [...new Set(opened())]];
    };
    expect(await look()).toEqual([false, []]);
    expect(await look()).toEqual([false, []]);
    await writeFiles(root, { "src/Row.php": FILES["src/Row.php"] });
    expect(await look()).toEqual([true, ["LICENSE", "other", "tool"]]);
    await fsp.rm(at("src/Row.php"));
    expect(await look()).toEqual([false, []]);
    expect(await look()).toEqual([false, []]);
  });

  it.each([
    [
      "PHP",
      {
        "kit.php": "<?php\nfunction run() {}\n",
        "app.php": "<?php\nrequire_once 'kit.php';\nfunction go() { run(); }\n",
      },
    ],
    ["Ruby", { "kit.rb": "def run\nend\n", "app.rb": "require_relative 'kit'\ndef go\n  run\nend\n" }],
  ])("makes the graph without the older parser beside an include in %s", async (_language, files) => {
    await fsp.rm(at("src"), { recursive: true });
    await fsp.rm(at("bin"), { recursive: true });
    await writeFiles(root, files);
    const index = await buildProjectIndex(root, BUILD);
    const state = loadBinding();
    if (!state.loaded) throw new Error("The addon is not built");
    const parsed = vi.fn(state.binding.parseSyntaxTree!);
    __setNativeTreeSitterBindingForTests({ ...state, binding: { ...state.binding, parseSyntaxTree: parsed } });
    const { nodes, edges } = await buildSymbolGraphDetailed(index);
    const calls = edges.filter(({ label }) => label === "calls");
    expect(calls.map(({ from, to }) => [nodes.get(from)?.name, nodes.get(to)?.name])).toEqual([["go", "run"]]);
    expect(parsed).not.toHaveBeenCalled();
  });

  /** Each list with its coverage and whether a new name is safe, in a new index and in one that was opened again. */
  const listsOf = async (files: Record<string, string>, declarations: ProbeSites["declarations"]) => {
    await writeFiles(root, files);
    const probe = { uses: [], declarations, rename: true };
    const cold = await probeAnswers(root, await coldSnapshot(root), probe);
    await REOPENED.build(root, { timings: {} });
    const reopened = await snapshotOf(root, await REOPENED.build(root, { timings: {} }));
    expect(await probeAnswers(root, reopened, probe)).toEqual(cold);
    return cold.references.map((list, at) => {
      const rename = cold.renames[at]!;
      if (typeof list === "string" || typeof rename === "string") return String(list);
      return [list.coverage, rename.safe ? "safe" : "unsafe", ...list.sites].join(" ");
    });
  };

  it("leaves a parameter open that the keys of an array can name", async () => {
    const take = "<?php\nfunction take($size) { return $size; }\n";
    const size = [{ file: "kit.php", line: 2, token: "$size" }];
    const named = "$all = ['size' => 1];\ntake(...$all);\n";
    expect(await listsOf({ "kit.php": take + named }, size)).toEqual(["partial unsafe kit.php:2:15 kit.php:2:31"]);
    expect(await listsOf({ "kit.php": `${take}take(1);\n` }, size)).toEqual([
      "complete safe kit.php:2:15 kit.php:2:31",
    ]);
  });

  it("leaves the variables of a function open that includes a view", async () => {
    const pages = [
      "<?php",
      "function show($title) { include 'view.php'; return $title; }",
      "function other($title) { return $title; }",
      "",
    ].join("\n");
    const lists = await listsOf({ "pages.php": pages, "view.php": "<h1><?= $title ?></h1>\n" }, [
      { file: "pages.php", line: 2, token: "$title" },
      { file: "pages.php", line: 3, token: "$title" },
    ]);
    expect(lists).toEqual([
      "partial unsafe pages.php:2:15 pages.php:2:52",
      "complete safe pages.php:3:16 pages.php:3:33",
    ]);
  });

  it("lists the variables of a function in the outline, and not its parameters", async () => {
    await writeFiles(root, { "src/kit.php": "<?php\nfunction take($size) { $width = $size; return $width; }\n" });
    const index = await buildProjectIndex(root, BUILD);
    expect(listSymbols(index, { file: at("src/kit.php") }).map(({ name }) => name)).toEqual(["take", "$width"]);
  });

  it.each([
    ["src/kit.php", ""],
    ["bin/kit", "#!/usr/bin/env php\n"],
  ])("names the chunks of %s", (filePath, head) => {
    const source = `${head}<?php\nfunction take($size) { return $size; }\n\nclass Row { public function read() {} }\n`;
    const chunks = chunkFile({ language: LANG_CONFIGS.php!, source, filePath, minTokens: 1 });
    expect(chunks.filter(({ name }) => name).map(({ kind, name }) => `${kind} ${name}`)).toEqual([
      "function take",
      "class Row",
    ]);
  });

  /** The files that a file depends on, as paths below the root or names of what is outside. */
  const edgesOf = (index: ProjectIndex, from: string): string[] => {
    const own = index.graph.edges.filter((edge) => normalizePath(path.relative(root, edge.from)) === from);
    return own.map(({ to }) => (to.type === "file" ? normalizePath(path.relative(root, to.path)) : to.name)).sort();
  };

  it("finds what extends an abstract class, also through a class between", async () => {
    await writeFiles(root, {
      "src/Pass.php": "<?php\nnamespace App;\nabstract class Pass {}\nclass Plain {}\n",
      "src/passes.php":
        "<?php\nnamespace App;\nabstract class Mid extends Pass {}\nclass One extends Pass {}\nclass Two extends Mid {}\nclass Other extends Plain {}\n",
    });
    const index = await buildProjectIndex(root, BUILD);
    const graph = await buildSymbolGraphDetailed(index);
    const namesBelow = (name: string): string[] | string => {
      const type = [...graph.nodes.values()].find((node) => node.name === name && node.kind === "class")!;
      const found = findImplementations(index, graph, type.id);
      return found.status === "ok"
        ? found.implementations.map(({ symbolId }) => graph.nodes.get(symbolId)?.name ?? symbolId).sort()
        : found.status;
    };
    expect(namesBelow("Pass")).toEqual(["Mid", "One", "Two"]);
    expect(namesBelow("Plain")).toBe("unsupported_target");
    const shown = await captureCli(["implementations", "src/Pass.php:3:16", "--root", root, "--cache", "off"]);
    for (const name of ["Mid", "One", "Two"]) expect(shown.stdout).toContain(name);
  });

  it("follows a path that starts at a folder above, also once its file is there", async () => {
    const load = (path: string): string => `<?php\nrequire_once ${path};\nhelper();\n`;
    await writeFiles(root, {
      "web/a.php": load("dirname(__DIR__) . '/lib/kit.php'"),
      "web/b.php": load("dirname(dirname(__FILE__)) . '/lib/kit.php'"),
      "web/c.php": load("dirname(__DIR__) . '/vendor/autoload.php'"),
      "web/d.php": load("ABSPATH . 'lib/kit.php'"),
      "other/kit.php": "<?php\nfunction helper() {}\n",
    });
    const options: BuildOptions = { ...BUILD, cache: "disk" };
    const look = async (index: ProjectIndex): Promise<string[]> =>
      await Promise.all(
        ["a", "b", "c", "d"].map(async (name) => {
          const file = `web/${name}.php`;
          return [...edgesOf(index, file), ">", await targetOf(index, file, 3, "helper")].join(" ");
        }),
      );
    const before = await look(await buildProjectIndexIncremental(root, options));
    expect(before.map((each) => each.split(" > ")[0])).toEqual([
      "../lib/kit.php other/kit.php",
      "../lib/kit.php other/kit.php",
      "../vendor/autoload.php other/kit.php",
      "other/kit.php",
    ]);
    await writeFiles(root, { "lib/kit.php": "<?php\nfunction helper() {}\n" });
    const after = await look(await buildProjectIndexIncremental(root, options));
    expect(after.slice(0, 2)).toEqual(["lib/kit.php > lib/kit.php:2", "lib/kit.php > lib/kit.php:2"]);
    expect(after).toEqual(await look(await buildProjectIndex(root, BUILD)));
  });

  it("finds a class beside the one with the name of the file, and a function that makes room for another", async () => {
    await writeFiles(root, {
      "src/Factory.php": "<?php\nnamespace App;\nclass Factory {}\nclass Spy {}\n",
      "src/info.php": "<?php\nnamespace App;\nif (!\\function_exists('App\\info')) {\n  function info() {}\n}\n",
      "src/Sub/use.php": "<?php\nnamespace App\\Sub;\nuse App\\Spy;\nfunction spied() { return Spy::class; }\n",
      "src/shell.php": "<?php\nnamespace App;\nfunction shell() { \\App\\info(); }\n",
    });
    const index = await buildProjectIndex(root, BUILD);
    expect(await targetOf(index, "src/Sub/use.php", 3, "Spy")).toBe("src/Factory.php:4");
    expect(edgesOf(index, "src/Sub/use.php")).toEqual(["src/Factory.php"]);
    expect(edgesOf(index, "src/shell.php")).toEqual(["src/info.php"]);
    const { nodes, edges } = await buildSymbolGraphDetailed(index);
    const named = edges.map(({ from, label, to }) => `${nodes.get(from)?.name} ${label} ${nodes.get(to)?.name}`);
    expect(named).toEqual(expect.arrayContaining(["spied uses Spy", "shell calls info"]));
    // Of two nobody knows which one is loaded first.
    await writeFiles(root, { "src/Other.php": "<?php\nnamespace App;\nclass Other {}\nclass Spy {}\n" });
    const both = await buildProjectIndex(root, BUILD);
    const column = "use App\\Spy;".indexOf("Spy") + 1;
    const found = await goToDefinition(both, { file: at("src/Sub/use.php"), line: 3, column });
    if (found.status !== "ok") throw new Error(found.reason);
    expect([path.basename(found.definition.file), found.provenance?.confidence]).toEqual(["Factory.php", "low"]);
  });

  it("keeps the class of an object that a function gets, unless the function takes the variable", async () => {
    const kit = "class User { public function save() {} }\nclass Hasher { public function hash(User $user) {} }\n";
    const use = (call: string): string =>
      `function go(Hasher $hasher) { $user = new User(); ${call} $user->save(); }\n`;
    const save = [{ file: "kit.php", line: 2, token: "save" }];
    for (const call of ["$hasher->hash($user);", "var_dump($user);", "(new \\Lib\\Box($user))->open();"]) {
      const [list] = await listsOf({ "kit.php": `<?php\n${kit}${use(call)}` }, save);
      expect(list, call).toMatch(/^complete safe kit\.php:2:\d+ kit\.php:4:\d+$/);
    }
    const swapped = kit.replace("User $user", "User &$user");
    const [list] = await listsOf({ "kit.php": `<?php\n${swapped}${use("$hasher->hash($user);")}` }, save);
    expect(list).toMatch(/^partial unsafe kit\.php:2:\d+ kit\.php:4:\d+$/);
  });

  it("shows what most likely is a use, and leaves it out of the edits and the call graph", async () => {
    await writeFiles(root, {
      "src/Named.php": "<?php\nnamespace App;\ntrait Named {\n  function label() { return $this->tail(); }\n}\n",
      "src/Host.php": "<?php\nnamespace App;\nclass Host {\n  use Named;\n  function tail() {}\n}\n",
    });
    const index = await buildProjectIndex(root, BUILD);
    expect(await targetOf(index, "src/Named.php", 4, "tail")).toBe("src/Host.php:5");
    const tail = index.byFile.get(fileIdentityKey(at("src/Host.php")))!.locals.find((def) => def.localName === "tail")!;
    const uses = await findReferences(index, { def: tail });
    if (uses.status !== "ok") throw new Error(uses.reason);
    expect(uses.referenceCoverage.state).toBe("partial");
    const shown = uses.references.map(({ file, provenance }) => `${path.basename(file)} ${provenance?.confidence}`);
    expect(shown.sort()).toEqual(["Host.php undefined", "Named.php low"]);
    const graph = await buildSymbolGraphDetailed(index);
    expect(
      graph.edges.filter(({ from, label }) => label === "calls" && graph.nodes.get(from)?.name === "label"),
    ).toEqual([]);
    const asked = ["rename-preview", "src/Host.php:5:12", "end_of", "--root", root, "--json", "--cache", "off"];
    const preview = JSON.parse((await captureCli(asked)).stdout) as {
      safe: boolean;
      edits: { file: string }[];
      unsafeSites: { location: { file: string; range: { start: { line: number } } } }[];
    };
    expect(preview.safe).toBe(false);
    expect(preview.edits.map(({ file }) => file)).toEqual(["src/Host.php"]);
    const open = preview.unsafeSites.map(({ location }) => `${location.file}:${location.range.start.line}`);
    expect(open).toContain("src/Named.php:4");
  });
});
