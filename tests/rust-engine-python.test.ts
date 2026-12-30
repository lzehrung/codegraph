/**
 * Python in the Rust engine. The rules for names and members have their tests in `engine/tests/python_names.rs` and
 * `python_members.rs`. Here stands what a build does with them: the manifests, and what is kept.
 */
import fsp from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { EngineHistory } from "../src/engine/view.js";
import { findCycles, getDependencies, getReverseDependencies, getUnresolvedImports } from "../src/graphs/queries.js";
import {
  buildProjectIndex,
  buildProjectIndexIncremental,
  buildSymbolGraphDetailed,
  findReferences,
  goToDefinition,
  type BuildOptions,
  type ProjectIndex,
} from "../src/index.js";
import { buildDiscoveredProjectIndex } from "../src/indexer/build-index.js";
import { fileIdentityKey, normalizePath } from "../src/util/paths.js";
import { everything } from "./helpers/engine-answers.js";
import { createTempProjectRoot } from "./helpers/filesystem.js";

const BUILD: BuildOptions = { cacheStrict: false, threads: 2, useNativeWorkers: false, logLevel: "silent" };
const FIND = (where: string): string => `[tool.setuptools.packages.find]\nwhere = ["${where}"]\n`;
const FILES: Readonly<Record<string, string>> = {
  "pyproject.toml": FIND("python"),
  "python/kit/__init__.py": "from .tools import run\nfrom .tools import *\n",
  "python/kit/tools.py": '__all__ = ["stop"]\ndef run(): pass\ndef stop(): pass\n',
  "app/main.py": "from kit import run, stop\nimport kit.tools as tools\nrun(); stop()\ntools.run()\n",
  "app/base.py": "class Base:\n    limit = 1\n    def go(self, size): return self\n",
  "app/own.py":
    "from .base import Base\nclass Own(Base):\n    def __init__(self): self.near = Base()\n" +
    "def use(it: Own):\n    it.go(size=1); it.near.go(2); return it.limit\n",
};

let root: string;

beforeEach(async () => {
  vi.stubEnv("CODEGRAPH_ENGINE", "rust");
  const files = Object.entries(FILES).map(([file, contents]) => ({ path: file, contents }));
  root = await createTempProjectRoot("cg-rust-python-", files);
});

afterEach(() => {
  vi.unstubAllEnvs();
});

const at = (file: string): string => normalizePath(path.join(root, file));

async function target(index: ProjectIndex, line: number, column: number, file = "app/main.py"): Promise<string> {
  const found = await goToDefinition(index, { file: at(file), line, column });
  if (found.status !== "ok") return found.status;
  const { definition } = found;
  return `${path.posix.relative(normalizePath(root), definition.file)}:${definition.range.start.line}`;
}

describe("Python in the Rust engine", () => {
  it("starts the imports of a project where its manifest says", async () => {
    const index = await buildProjectIndex(root, { ...BUILD, cache: "off" });
    expect(await target(index, 3, 1)).toBe("python/kit/tools.py:2");
    expect(await target(index, 3, 8)).toBe("python/kit/tools.py:3");
    expect(await target(index, 4, 7)).toBe("python/kit/tools.py:2");
    const def = index.byFile
      .get(fileIdentityKey(at("python/kit/tools.py")))!
      .locals.find(({ localName }) => localName === "stop")!;
    const uses = await findReferences(index, { def });
    expect(uses.status).toBe("ok");
    const lines =
      uses.status === "ok" ? uses.references.map((use) => `${path.basename(use.file)}:${use.range.start.line}`) : [];
    expect(lines.sort()).toEqual(["main.py:1", "main.py:3", "tools.py:3"]);
  });

  it("finds members through the classes of other files", async () => {
    const index = await buildProjectIndex(root, { ...BUILD, cache: "off" });
    const columns = ["it.go", "size=", "it.near", "near.go", "limit"];
    const line = FILES["app/own.py"]!.split("\n")[4]!;
    const found = columns.map((text) => line.indexOf(text) + 1 + (text.indexOf(".") + 1));
    const places = await Promise.all(found.map((column) => target(index, 5, column, "app/own.py")));
    expect(places).toEqual(["app/base.py:3", "app/base.py:3", "app/own.py:3", "app/base.py:3", "app/base.py:2"]);
  });

  it("updates field and method receiver doubt when another file changes", async () => {
    const file = "app/checker.py";
    const other = "app/caller.py";
    const source = [
      "class Matcher:",
      "    def split(self, sep): return ['own']",
      "class Checker:",
      "    def __init__(self): self.rule = Matcher()",
      "    def check(self): return self.rule.split(',')",
    ];
    await fsp.writeFile(at(file), source.join("\n"));
    const engineHistory: EngineHistory = { newest: undefined };
    const caller = "from checker import Checker\n";
    // Whether it is proven which method runs, and whether there is a likely one.
    const states = [
      [null, true, true],
      [caller + "value = Checker()\nvalue.rule = 'a,b'\n", false, true],
      [caller + "value = Checker()\nvalue.rule = None\n", true, true],
      [caller + "class Other:\n    check = Checker.check\n", false, false],
      [caller + "class Other(Checker):\n    def run(self): return Checker.check(self)\n", true, true],
      [null, true, true],
    ] as const;
    const inspect = async (index: ProjectIndex) => {
      const def = index.byFile.get(fileIdentityKey(at(file)))!.locals.find(({ localName }) => localName === "split")!;
      const refs = await findReferences(index, { def });
      const graph = await buildSymbolGraphDetailed(index, { logLevel: "silent" });
      return {
        target: await target(index, 5, source[4]!.indexOf("split") + 1, file),
        coverage: refs.status === "ok" ? refs.referenceCoverage.state : refs.status,
        calls: graph.edges.some(
          ({ from, to, label }) =>
            label === "calls" && graph.nodes.get(from)?.name === "check" && graph.nodes.get(to)?.name === "split",
        ),
      };
    };
    for (const [text, proven, likely] of states) {
      const label = text ?? "no use from another file";
      if (text === null) await fsp.rm(at(other), { force: true });
      else await fsp.writeFile(at(other), text);
      const cold = await inspect(await buildProjectIndex(root, { ...BUILD, cache: "off" }));
      expect(cold, label).toEqual({
        target: likely ? `${file}:2` : "not_found",
        coverage: proven ? "complete" : "partial",
        calls: proven,
      });
      expect(await inspect(await buildDiscoveredProjectIndex(root, BUILD, { engineHistory })), label).toEqual(cold);
      for (const mode of ["disk", "reopened"]) {
        expect(await inspect(await buildProjectIndexIncremental(root, { ...BUILD, cache: "disk" })), mode).toEqual(
          cold,
        );
      }
    }
  });

  it("uses the reaching write without changing the identity of a rebound parameter", async () => {
    const file = "app/switch.py";
    const models = "app/models.py";
    const importer = "app/importer.py";
    await fsp.writeFile(at(models), "class A:\n    def go(self): return 1\nclass B:\n    def go(self): return 2\n");
    await fsp.writeFile(at(importer), "from .switch import shared\nshared.go()\n");
    const engineHistory: EngineHistory = { newest: undefined };
    for (const [write, expected] of [
      ["    x = B()", `${models}:4`],
      ["    if flag: x = B()", "not_found"],
      ["    x = B()", `${models}:4`],
    ]) {
      const text = [
        "from .models import A, B",
        "shared = A()",
        "shared = B()",
        "def use(x, flag):",
        write,
        "    x.go()",
      ];
      await fsp.writeFile(at(file), text.join("\n"));
      const check = async (index: ProjectIndex) => {
        expect(await target(index, 6, 7, file)).toBe(expected);
        expect(await target(index, 6, 5, file)).toBe(`${file}:4`);
        expect(await target(index, 2, 8, importer)).toBe("not_found");
        const graph = await buildSymbolGraphDetailed(index, { logLevel: "silent" });
        expect(
          graph.edges.some(
            ({ from, to, label }) =>
              label === "calls" && graph.nodes.get(from)?.file === at(file) && graph.nodes.get(to)?.name === "go",
          ),
        ).toBe(expected !== "not_found");
      };
      await check(await buildProjectIndex(root, { ...BUILD, cache: "off" }));
      await check(await buildDiscoveredProjectIndex(root, BUILD, { engineHistory }));
      await check(await buildProjectIndexIncremental(root, { ...BUILD, cache: "disk" }));
      await check(await buildProjectIndexIncremental(root, { ...BUILD, cache: "disk" }));
    }
  });

  it("gives after each change what a build without a memory gives", async () => {
    const engineHistory: EngineHistory = { newest: undefined };
    const said = async (index: ProjectIndex): Promise<string[]> =>
      await everything(root, index, await buildSymbolGraphDetailed(index, { logLevel: "silent" }));
    const write = async (file: string, text: string): Promise<void> => {
      await fsp.mkdir(path.dirname(at(file)), { recursive: true });
      await fsp.writeFile(at(file), text);
    };
    const move = async (from: string, to: string): Promise<void> => {
      await fsp.mkdir(path.dirname(at(to)), { recursive: true });
      await fsp.rename(at(from), at(to));
    };
    const steps: [string, () => Promise<void>][] = [
      ["nothing", async () => {}],
      ["an edit", async () => await write("python/kit/tools.py", "# moved\ndef run(): pass\ndef stop(): pass\n")],
      [
        "a class with other members",
        async () => await write("app/base.py", "class Base:\n    def go(self, big): pass\n"),
      ],
      [
        "another value from elsewhere",
        async () => await write("app/far.py", "def tune(it, new):\n    it.near = new\n"),
      ],
      ["another name there", async () => await write("app/far.py", "def tune(it, new):\n    it.far = new\n")],
      [
        "a class below with a value of its own",
        async () => await write("app/far.py", "from .own import Own\nclass Far(Own):\n    near = 1\n"),
      ],
      ["another base", async () => await write("app/base.py", "from os import Base\n")],
      ["no base", async () => await fsp.rm(at("app/base.py"))],
      ["a new module", async () => await write("python/kit/stop.py", "def stop(): pass\n")],
      ["a package without a file", async () => await fsp.rm(at("python/kit/__init__.py"))],
      ["another file for it", async () => await write("python/kit/__init__.py", "from .stop import stop as run\n")],
      ["a module with another name", async () => await move("python/kit/tools.py", "python/kit/tool.py")],
      ["another manifest", async () => await write("pyproject.toml", FIND("lib"))],
      ["a package where it says", async () => await move("python/kit", "lib/kit")],
      ["no manifest", async () => await fsp.rm(at("pyproject.toml"))],
    ];
    let last: string[] = [];
    for (const [name, change] of steps) {
      await change();
      const fresh = await said(await buildProjectIndex(root, { ...BUILD, cache: "off" }));
      expect(await said(await buildDiscoveredProjectIndex(root, BUILD, { engineHistory })), `memory, ${name}`).toEqual(
        fresh,
      );
      for (const visit of ["disk", "opened again"]) {
        const index = await buildProjectIndexIncremental(root, { ...BUILD, cache: "disk" });
        expect(await said(index), `${visit}, ${name}`).toEqual(fresh);
      }
      expect(fresh, name).not.toEqual(last);
      last = fresh;
    }
  });

  it("updates listed namespace directories without mistaking outside imports for local packages", async () => {
    const directory = "python/acme";
    const child = `${directory}/tools`;
    const module = `${child}/text.py`;
    const app = "app/namespace.py";
    const write = async (file: string, text: string): Promise<void> => {
      await fsp.mkdir(path.dirname(at(file)), { recursive: true });
      await fsp.writeFile(at(file), text);
    };
    const engineHistory: EngineHistory = { newest: undefined };
    await write(
      app,
      "import acme.tools.text\nfrom acme.tools import text\nfrom acme import tools\nimport numpy\nimport json\n",
    );
    await write("app/dotted.py", "import acme.tools.text\n");
    await write("python/json/decoy.py", "pass\n");
    await write(module, "def clean(): pass\n");
    for (const state of ["namespace", "regular", "gone", "restored"]) {
      if (state === "regular") {
        await write(`${directory}/__init__.py`, "\n");
        await write(`${child}/__init__.py`, "\n");
      }
      if (state === "gone") {
        await fsp.unlink(at(`${directory}/__init__.py`));
        await fsp.unlink(at(`${child}/__init__.py`));
        await fsp.unlink(at(module));
      }
      if (state === "restored") await write(module, "def clean(): pass\n");
      const regular = state === "regular";
      const missing = state === "gone";
      const top = regular ? `${directory}/__init__.py` : directory;
      const sub = regular ? `${child}/__init__.py` : child;
      const paths = missing ? [] : [module, sub, top].map(at);
      if (regular) paths.sort();
      for (const mode of ["cold", "memory", "disk", "reopened"]) {
        let index: ProjectIndex;
        if (mode === "cold") index = await buildProjectIndex(root, { ...BUILD, cache: "off" });
        else if (mode === "memory") index = await buildDiscoveredProjectIndex(root, BUILD, { engineHistory });
        else index = await buildProjectIndexIncremental(root, { ...BUILD, cache: "disk" });
        const { graph } = index;
        const label = `${state}, ${mode}`;
        const deps = getDependencies(graph, at(app)).map(({ file }) => file);
        expect(regular ? deps.sort() : deps, label).toEqual(paths);
        if (!regular) {
          const dotted = getDependencies(graph, at("app/dotted.py")).map(({ file }) => file);
          expect(dotted, label).toEqual(missing ? [] : [at(module)]);
        }
        expect(getReverseDependencies(graph, at(sub)), label).toEqual(missing ? [] : [{ file: at(app), depth: 1 }]);
        const outside = graph.edges.flatMap(({ from, to }) =>
          from === at(app) && to.type === "external" ? [to.name] : [],
        );
        expect(outside, label).toEqual(expect.arrayContaining(["numpy", "json"]));
        expect(
          outside.some((name) => name.startsWith("acme")),
          label,
        ).toBe(missing);
        const unresolved = getUnresolvedImports(graph, { projectRoot: root });
        expect(
          unresolved.some(({ name }) => name.startsWith("acme")),
          label,
        ).toBe(missing);
        expect(findCycles(graph), label).toEqual([]);
        const found = await goToDefinition(index, { file: at(app), line: 1, column: 8 });
        if (regular) {
          expect(found, label).toMatchObject({ status: "ok", definition: { file: at(top) } });
        } else {
          expect(found, label).toEqual({
            status: "not_found",
            reason: missing
              ? "Declared outside the project"
              : "The name stands for a namespace package with no declaration file",
          });
        }
        expect(await goToDefinition(index, { file: at(app), line: 4, column: 8 }), label).toEqual({
          status: "not_found",
          reason: "Declared outside the project",
        });
      }
    }
  });
});
