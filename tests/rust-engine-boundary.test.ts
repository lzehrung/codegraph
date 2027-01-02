/**
 * Where the Rust engine meets the rest of the product: which files it takes, what an index shows of them, and what
 * happens to an index or a file that somebody changed. Today's engine is the measure wherever both can answer.
 */
import fsp from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { findCallersWithSession } from "../src/agent/call-hierarchy.js";
import { previewRenameInSnapshot } from "../src/agent/rename-preview.js";
import { searchCodegraphWithSession } from "../src/agent/search.js";
import { createAgentSession } from "../src/agent/session.js";
import { selectEngine } from "../src/engine/selection.js";
import { engineFileOf, engineViewOf } from "../src/engine/view.js";
import type { GraphBuildOptions } from "../src/graphs/types.js";
import {
  buildGraphDelta,
  buildProjectIndex,
  buildProjectIndexIncremental,
  buildSymbolGraph,
  buildSymbolGraphDetailed,
  findReferences,
  goToDefinition,
  getUnresolvedImports,
  listSymbols,
  resolveExport,
  resolveSymbolTarget,
  symbolId,
  type BuildOptions,
  type BuildReport,
  type ModuleIndex,
  type ProjectIndex,
  type Pos,
  type Range,
  type SymbolDef,
} from "../src/index.js";
import { dependencyFamilyOfLanguage } from "../src/languages/families.js";
import { getAllLanguages } from "../src/languages/registry.js";
import { createCodegraphMcpHandlers } from "../src/mcp/handlers.js";
import { __resetNativeTreeSitterBindingForTests, getCurrentNativeBindingOrigin } from "../src/native/runtime.js";
import { fileIdentityKey, normalizePath } from "../src/util/paths.js";
import { loadOtherAddon } from "./helpers/engine.js";
import { createTempProjectRoot } from "./helpers/filesystem.js";
import { runGit } from "./helpers/git.js";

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

const placesOf = (root: string, found: readonly { file: string; range: Range }[]): string[] =>
  found.map(({ file, range: { start } }) => {
    return `${normalizePath(path.relative(root, file))}:${start.line}:${start.column}`;
  });

/** Whether the list of uses is complete, then every use as `file:line:column`. */
async function uses(root: string, index: ProjectIndex, name: string): Promise<string[]> {
  const found = await findReferences(index, { def: declared(index, name) });
  if (found.status !== "ok") return [found.reason];
  return [found.referenceCoverage.state, ...placesOf(root, found.references).sort()];
}

const API = "export function send(): void {}\nsend();\n";
const GO = "package main\n\nfunc run() {}\n\nfunc main() { run() }\n";
const SCRIPT = 'import { send } from "./api";\nsend();\n';

describe("the files of the Rust engine", () => {
  it("finds method parameters after another reader has listed the module's declarations", async () => {
    const root = await project({ "Child.java": "class Child { int find(int keyword) { return keyword; } }" });
    vi.stubEnv("CODEGRAPH_ENGINE", "rust");
    const session = createAgentSession({ root, buildOptions: BUILD });
    const { index } = await session.loadProject({ symbolGraph: "basic" });
    const file = at(root, "Child.java");
    const module = index.byFile.get(fileIdentityKey(file))!;
    expect(module.locals.some((def) => def.localName === "find")).toBe(true);
    const { results } = await searchCodegraphWithSession(session, { root, mode: "symbol", query: "keyword" });
    expect(results).toContainEqual(expect.objectContaining({ kind: "symbol", label: "keyword", file: "Child.java" }));
    expect(resolveSymbolTarget(index, "Child.java::keyword")).toMatchObject({ status: "exact" });
    expect(listSymbols(index, { file }).map(({ name }) => name)).not.toContain("keyword");
  });

  it("keeps a parameter as a candidate when its name also belongs to a class", async () => {
    const root = await project({ "Item.java": "class Item { Item() {} int read(int Item) { return Item; } }" });
    const index = await build(root, "rust");
    const result = resolveSymbolTarget(index, "Item.java::Item");
    if (result.status !== "ambiguous") throw new Error(result.status);
    expect(result.candidates.map(({ definition }) => definition.kind).sort()).toEqual(["class", "variable"]);
  });

  it("resolves hidden parameter and constructor handles without listing them or retaining deleted names", async () => {
    const java = "class Box { Box(int amount) { this.value = amount; } int value; }";
    const csharp = "class Price { int Read(int count) { return count; } }";
    const root = await project({ "Box.java": java, "Price.cs": csharp });
    vi.stubEnv("CODEGRAPH_ENGINE", "rust");
    const load = () => createAgentSession({ root, buildOptions: BUILD }).loadProject();
    const snapshot = await load();
    const preview = async (file: string, column: number, listed = false) => {
      const found = await goToDefinition(snapshot.index, { file: at(root, file), line: 1, column });
      if (found.status !== "ok") throw new Error(found.reason);
      const def = found.definition;
      const symbols = listSymbols(snapshot.index, { file: def.file });
      expect(symbols.some((local) => local.id === symbolId(def))).toBe(listed);
      const result = await previewRenameInSnapshot(snapshot, { root, handle: symbolId(def), newName: "fresh" });
      expect(result.target.location.range.start.column).toBe(column);
      return result;
    };
    const amount = await preview("Box.java", java.indexOf("amount") + 1);
    expect(amount.safe).toBe(true);
    expect(amount.edits.map((edit) => edit.oldText)).toEqual(["amount", "amount"]);
    const count = await preview("Price.cs", csharp.indexOf("count") + 1, true);
    expect(count.edits.map((edit) => edit.oldText)).toEqual(["count", "count"]);
    expect(count.safe).toBe(true);
    const ctor = await preview("Box.java", java.indexOf("Box(") + 1);
    expect(ctor.target.localName).toBe("Box");
    expect(resolveSymbolTarget(snapshot.index, "Box.java::Box")).toMatchObject({
      status: "exact",
      target: { definition: { range: { start: { column: java.indexOf("Box") + 1 } } } },
    });
    const request = { root, handle: amount.target.handle, newName: "fresh" };
    expect((await previewRenameInSnapshot(snapshot, request)).edits).toEqual(amount.edits);
    await fsp.writeFile(at(root, "Box.java"), "class Box { Box() {} }");
    await expect(previewRenameInSnapshot(await load(), request)).rejects.toThrow(/stale or missing/);
  });

  it("renames one Java overload without taking a different signature along", async () => {
    const root = await project({
      "Use.java":
        'class Use { int read(int n){return n;} int read(String s){return 0;} int go(){return read(1)+read("x");} }',
    });
    vi.stubEnv("CODEGRAPH_ENGINE", "rust");
    const session = createAgentSession({ root, buildOptions: BUILD, freshness: { policy: "manual" } });
    const snapshot = await session.loadProject();
    const result = await previewRenameInSnapshot(snapshot, {
      root,
      handle: symbolId(declared(snapshot.index, "read")),
      newName: "load",
    });
    expect(result.safe).toBe(true);
    expect(result.edits.map((e) => e.range.start.column).sort((a, b) => a - b)).toEqual([17, 86]);
  });

  it("previews Java overrides together and explains runtime and source-file names", async () => {
    const root = await project({
      "Api.java": "package example; public interface Api { int quote(); }",
      "Invoice.java": [
        "package example;",
        "@Entity public class Invoice implements Api {",
        "  private int fee;",
        "  public int quote(){return fee;}",
        "  public static int cost(Api api){return api.quote();}",
        "}",
        "@Data class Entry { int count; }",
      ].join("\n"),
    });
    vi.stubEnv("CODEGRAPH_ENGINE", "rust");
    const session = createAgentSession({ root, buildOptions: BUILD, freshness: { policy: "manual" } });
    const snapshot = await session.loadProject();
    const rename = (name: string) =>
      previewRenameInSnapshot(snapshot, {
        root,
        handle: symbolId(declared(snapshot.index, name)),
        newName: "fresh",
      });
    const quote = await rename("quote");
    expect(quote.safe).toBe(true);
    expect(quote.edits.map(({ file, range }) => [path.basename(file), range.start.line]).sort()).toEqual([
      ["Api.java", 1],
      ["Invoice.java", 4],
      ["Invoice.java", 5],
    ]);
    for (const [name, reason] of [
      ["Invoice", /source file/],
      ["fee", /framework/],
      ["count", /accessor/],
    ] as const) {
      const preview = await rename(name);
      expect(preview.safe, name).toBe(false);
      expect(
        preview.unsafeSites.some((site) => reason.test(site.provenance.reason ?? "")),
        name,
      ).toBe(true);
    }
  });

  it("does not make a JVM class compete with a namesake in another language", async () => {
    const root = await project({
      "Box.java": "class Box { int target() { return 1; } }",
      "elsewhere.py": "class Box:\n    def target(self): return 1\n",
      "another.ts": "class Box {} export const use = new Box();",
    });
    const index = await build(root, "rust");
    const [box] = index.byFile.get(fileIdentityKey(at(root, "Box.java")))!.locals;
    const found = await findReferences(index, { def: box! });
    expect(found).toMatchObject({ status: "ok", referenceCoverage: { state: "complete" } });
    if (found.status === "ok") expect(placesOf(root, found.references).sort()).toEqual(["Box.java:1:7"]);
  });

  it("distinguishes a blanket implementation from a generic extension", async () => {
    const root = await project({
      "Api.kt": "fun <T> T.read() = value()\nfun value() = 42",
      "lib.rs": "trait Show { fn show(&self); } impl<I> Show for I { fn show(&self) {} }",
    });
    const graph = await buildSymbolGraphDetailed(await build(root, "rust"));
    const edges = graph.edges.map(
      ({ from, label, to }) => `${graph.nodes.get(from)!.name} ${label} ${graph.nodes.get(to)!.name}`,
    );
    expect(edges).toContain("read calls value");
    expect(edges).not.toContain("read member_of T");
    expect(edges).toContain("show member_of I");
  });

  it("keeps named and wildcard Java dependencies and the members of imported files", async () => {
    const root = await project({
      "Factory.java":
        "package clinic; public class Factory { public static int make() { return next(); } static int count; private static int next() { return 1; } }",
      "Use.java": "package app; import static clinic.Factory.make; class Use { int run() { return make(); } }",
      "Peer.java": "package clinic; import static clinic.Factory.count; public class Peer { int value = count; }",
      "One.java": "package app; import clinic.Peer; class One { Peer peer() { return new Peer(); } }",
      "All.java": "package app; import clinic.*; class All { Peer peer; }",
      "Static.java": "package app; import static clinic.Factory.*; class Static { int get() { return make(); } }",
      "Other.java": "package other; public class Factory {}",
      "Missing.java": "package app; import clinic.Missing; class Broken {}",
    });
    const index = await build(root, "rust");
    const graph = await buildSymbolGraphDetailed(index, { scope: "imported" });
    const edges = graph.edges.map(
      ({ from, label, to }) => `${graph.nodes.get(from)!.name} ${label} ${graph.nodes.get(to)!.name}`,
    );
    expect(edges).toEqual(
      expect.arrayContaining([
        "run calls make",
        "make calls next",
        "next member_of Factory",
        "get calls make",
        "peer member_of One",
      ]),
    );
    const basic = await buildSymbolGraph(index);
    const imported = basic.edges.filter(({ from }) => basic.nodes.get(from)?.file === at(root, "Static.java"));
    expect(imported.map(({ to }) => basic.nodes.get(to)?.name)).toEqual(["make"]);
    const targets = (file: string) =>
      basic.edges
        .filter(({ from }) => basic.nodes.get(from)?.file === at(root, file))
        .map(({ to }) => basic.nodes.get(to)?.name)
        .sort();
    expect(targets("All.java")).toEqual(["Factory", "Peer"]);
    expect(targets("Peer.java")).toEqual(["count"]);
    const dependencies = (file: string) =>
      index.graph.edges
        .filter(({ from }) => from === at(root, file))
        .flatMap(({ to }) => (to.type === "file" ? [path.basename(to.path)] : []))
        .sort();
    expect(dependencies("Use.java")).toEqual(["Factory.java"]);
    expect(dependencies("One.java")).toEqual(["Peer.java"]);
    expect(dependencies("All.java")).toEqual(["Factory.java", "Peer.java"]);
    expect(dependencies("Static.java")).toEqual(["Factory.java"]);
    expect(getUnresolvedImports(index.graph, { projectRoot: root }).map(({ name }) => name)).toEqual([
      "clinic.Missing",
    ]);
  });

  it("keeps Java methods, constructors and parameters searchable without publishing hidden names", async () => {
    const root = await project({
      "Task.java": "package p; public interface Task { int work(int input); }",
      "Job.java":
        "package p; public class Job implements Task { public Job() {} private int secret; public int work(int count) { return twice(count); } public static int twice(int by) { return 2 * by; } }",
    });
    const index = await build(root, "rust");
    const graph = await buildSymbolGraphDetailed(index);
    const edges = graph.edges.map(
      ({ from, label, to }) => `${graph.nodes.get(from)!.name} ${label} ${graph.nodes.get(to)!.name}`,
    );
    expect(edges).toEqual(
      expect.arrayContaining([
        "Job implements Task",
        "work implements_member work",
        "work calls twice",
        "twice member_of Job",
      ]),
    );
    expect(declared(index, "Job").functionScoped).toBeUndefined();
    const published = [...index.byFile.values()].flatMap(({ exports }) =>
      exports.map((item) => ("exportedAs" in item ? item.exportedAs : undefined)),
    );
    expect(published).toContain("twice");
    expect(published).not.toContain("secret");
    const vertices = [...graph.nodes.values()];
    expect(vertices.filter((node) => node.name === "Job").map((node) => node.kind)).toEqual(["class", "function"]);
    expect(vertices.find((node) => node.name === "twice")?.memberArity).toBe(1);
    expect(declared(index, "twice").callable).toMatchObject({
      kind: "static-method",
      arity: { minArgs: 1, maxArgs: 1 },
    });
    expect(vertices.map(({ name }) => name)).toContain("count");
    expect(published).not.toContain("count");
    const outline = listSymbols(index, { file: at(root, "Job.java") });
    expect(outline.filter(({ name }) => name === "Job").map(({ kind }) => kind)).toEqual(["class"]);
    expect(outline.map(({ name }) => name)).not.toContain("count");
  });

  it("uses Rust by default for Ruby and keeps the two readers' stored answers separate", async () => {
    const root = await project({
      "box.rb": "class Box\n  def size = 1\n  def twice = size * 2\nend\n",
      "use.rb": 'require_relative "box"\nputs Box.new.size\n',
    });
    const current = await build(root, "");
    const older = await build(root, "typescript");
    expect(current.buildReport?.engine?.families.ruby).toEqual({ engine: "rust", files: 2 });
    expect(older.buildReport?.engine?.families.ruby).toEqual({ engine: "typescript", files: 2 });
    expect(await uses(root, current, "size")).toEqual(["complete", "box.rb:2:7", "box.rb:3:15", "use.rb:2:14"]);
    const use = { file: at(root, "use.rb"), line: 2, column: 14 };
    for (const engine of ["rust", "typescript", "rust"] as const) {
      const disk = await build(root, engine, { ...BUILD, cache: "disk" });
      const cold = engine === "rust" ? current : older;
      expect(await goToDefinition(disk, use)).toEqual(await goToDefinition(cold, use));
      expect(listSymbols(disk, { file: at(root, "box.rb") }).map(({ name }) => name)).toContain("Box");
    }
  });

  it("uses Rust by default for PHP and keeps the two readers' stored answers separate", async () => {
    const root = await project({
      "Repo.php": "<?php\nclass Repo { function save() {} }\n",
      "Row.php": "<?php\nclass Row {\n  private Repo $repo;\n  function go() { $this->repo->save(); }\n}\n",
    });
    const current = await build(root, "");
    const older = await build(root, "typescript");
    expect(current.buildReport?.engine?.families.php).toEqual({ engine: "rust", files: 2 });
    expect(older.buildReport?.engine?.families.php).toEqual({ engine: "typescript", files: 2 });
    expect(await uses(root, current, "save")).toEqual(["complete", "Repo.php:2:23", "Row.php:4:32"]);
    const use = { file: at(root, "Row.php"), line: 4, column: 32 };
    expect(await goToDefinition(current, use)).toMatchObject({ status: "ok", definition: { localName: "save" } });
    expect(await goToDefinition(older, use)).toMatchObject({ status: "not_found" });
    for (const engine of ["rust", "typescript", "rust"] as const) {
      const disk = await build(root, engine, { ...BUILD, cache: "disk" });
      const cold = engine === "rust" ? current : older;
      expect(await goToDefinition(disk, use)).toEqual(await goToDefinition(cold, use));
      expect(listSymbols(disk, { file: at(root, "Repo.php") }).map(({ name }) => name)).toContain("Repo");
    }
  });

  it("uses Rust by default for Zig and keeps a local alias separate from its imported function", async () => {
    const root = await project({
      "api.zig": "pub fn add() void {}",
      "main.zig": 'const start = @import("api.zig").add;\nfn run() void { start(); }',
    });
    const current = await build(root, "");
    const older = await build(root, "typescript");
    expect(current.buildReport?.engine?.families.zig).toEqual({ engine: "rust", files: 2 });
    expect(older.buildReport?.engine?.families.zig).toEqual({ engine: "typescript", files: 2 });
    const use = { file: at(root, "main.zig"), line: 2, column: 17 };
    expect(await goToDefinition(current, use)).toMatchObject({ status: "ok", definition: { localName: "start" } });
    expect(await goToDefinition(older, use)).toMatchObject({ status: "ok", definition: { localName: "add" } });
    expect(await uses(root, current, "add")).toEqual(["complete", "api.zig:1:8", "main.zig:1:34"]);
    for (const engine of ["rust", "typescript", "rust"] as const) {
      const disk = await build(root, engine, { ...BUILD, cache: "disk" });
      const cold = engine === "rust" ? current : older;
      expect(await goToDefinition(disk, use)).toEqual(await goToDefinition(cold, use));
    }
  });

  it("finds Zig fields, tags and loop captures without inventing another name", async () => {
    const root = await project({
      "main.zig": [
        "const Entry = struct { weight: u8 };",
        "const Rank = enum { first, last };",
        "fn run(entries: []Entry) void { for (entries) |item| { _ = item.weight; } }",
      ].join("\n"),
    });
    vi.stubEnv("CODEGRAPH_ENGINE", "rust");
    const session = createAgentSession({ root, buildOptions: BUILD });
    const symbols = async (query: string) =>
      (await searchCodegraphWithSession(session, { root, mode: "symbol", query })).results;
    for (const label of ["weight", "first", "item"]) {
      expect(await symbols(label)).toContainEqual(expect.objectContaining({ kind: "symbol", label, file: "main.zig" }));
    }
    expect(await symbols("absentName")).toEqual([]);
  });

  it("uses Rust by default for Java and calls into Java from Kotlin", async () => {
    const java = "package p; class Box { Box peer; int size; void test(Box x) { x.test(x); } }";
    const root = await project({ "Box.java": java });
    const index = await build(root, "");
    expect(index.buildReport?.engine?.families.jvm?.engine).toBe("rust");
    expect(await uses(root, index, "Box")).toEqual(["complete", "Box.java:1:18", "Box.java:1:24", "Box.java:1:54"]);
    expect(await uses(root, index, "test")).toEqual(["complete", "Box.java:1:49", "Box.java:1:65"]);
    expect(engineViewOf(await build(root, "typescript"))).toBeUndefined();
    await fsp.writeFile(at(root, "Other.kt"), "package p\nval other = Box()\n");
    await fsp.writeFile(at(root, "api.ts"), API);
    const mixed = await build(root, "");
    expect(mixed.buildReport?.engine?.families.jvm).toEqual({ engine: "rust", files: 2 });
    expect(mixed.buildReport?.engine?.families.js?.engine).toBe("rust");
    const use = await goToDefinition(mixed, { file: at(root, "Other.kt"), line: 2, column: 13 });
    expect(use).toMatchObject({ status: "ok", definition: { file: at(root, "Box.java"), localName: "Box" } });
    const older = await build(root, "typescript");
    expect(older.buildReport?.engine?.families).toMatchObject({
      jvm: { engine: "typescript" },
      js: { engine: "rust" },
    });
  });

  it("keeps an anonymous object's supertype out of unresolved imports", async () => {
    const root = await project({
      "Host.kt": "package app\nimport external.View\nfun create() = object : View.Listener() { fun tick() = 1 }",
    });
    const index = await build(root, "rust");
    expect(getUnresolvedImports(index.graph, { projectRoot: root }).map(({ name }) => name)).toEqual(["external.View"]);
  });

  it("uses Rust by default for Kotlin imports, aliases and named arguments", async () => {
    const root = await project({
      "Api.kt": "package kit\nclass Item\nfun cost(n: Int) = n",
      "Use.kt": "package app\nimport kit.Item as Entry\nimport kit.cost\nfun read(i: Entry) = cost(n = 3)",
      "Star.kt": "package app\nimport kit.*\nfun use(i: Item) = cost(4)",
    });
    const index = await build(root, "");
    expect(index.buildReport?.engine?.families.jvm?.engine).toBe("rust");
    const graph = await buildSymbolGraphDetailed(index, { scope: "imported" });
    expect(
      graph.edges.map(({ from, label, to }) => `${graph.nodes.get(from)!.name} ${label} ${graph.nodes.get(to)!.name}`),
    ).toEqual(expect.arrayContaining(["read calls cost", "Entry Item Item", "Item Item Item", "cost cost cost"]));
    expect(getUnresolvedImports(index.graph, { projectRoot: root })).toEqual([]);
    const found = await goToDefinition(index, { file: at(root, "Use.kt"), line: 4, column: 13 });
    expect(found).toMatchObject({ status: "ok", definition: { file: at(root, "Api.kt"), localName: "Item" } });
    expect(engineViewOf(await build(root, "typescript"))).toBeUndefined();
  });

  it("lists Kotlin parameters once and exports public declarations, not implementation details", async () => {
    const root = await project({
      "Api.kt": [
        "package kit",
        "class Item(val id: Int) { private fun helper() = id }",
        "private val hidden = 0",
        "internal fun inside() = hidden",
        "fun make(n: Int) = Item(n)",
      ].join("\n"),
    });
    const index = await build(root, "rust");
    const module = index.byFile.get(fileIdentityKey(at(root, "Api.kt")))!;
    expect(module.locals.map(({ localName }) => localName)).toEqual([
      "Item",
      "id",
      "helper",
      "hidden",
      "inside",
      "make",
      "n",
    ]);
    expect(module.exports.map((entry) => entry.type === "local" && entry.exportedAs).sort()).toEqual(["Item", "make"]);
    expect(module.locals.find(({ localName }) => localName === "make")?.callable).toMatchObject({
      kind: "function",
      owner: "",
    });
  });

  it("edits Kotlin bindings, KDoc and templates while preserving the imported alias", async () => {
    const root = await project({
      "Api.kt": 'package kit\n/** [fee] */\nfun fee() = 7\nfun text() = "${fee()}"',
      "Use.kt": "package app\nimport kit.fee as amount\nfun view() = amount()",
    });
    vi.stubEnv("CODEGRAPH_ENGINE", "rust");
    const session = createAgentSession({ root, buildOptions: BUILD, freshness: { policy: "manual" } });
    const snapshot = await session.loadProject();
    const handle = symbolId(declared(snapshot.index, "fee"));
    const preview = await previewRenameInSnapshot(snapshot, { root, handle, newName: "cost" });
    expect(preview.safe).toBe(true);
    expect(preview.edits.map(({ file, range }) => [path.basename(file), range.start.line]).sort()).toEqual([
      ["Api.kt", 2],
      ["Api.kt", 3],
      ["Api.kt", 4],
      ["Use.kt", 2],
    ]);
    expect((await previewRenameInSnapshot(snapshot, { root, handle, newName: "text" })).safe).toBe(false);
  });

  it("renames just the selected Kotlin overload through the engine", async () => {
    const root = await project({
      "Print.kt":
        'class Printer { fun show(n:Int)=n\nfun show(s:String)=s }\nfun run(p:Printer)=p.show(1).toString()+p.show("a")',
    });
    vi.stubEnv("CODEGRAPH_ENGINE", "rust");
    const session = createAgentSession({ root, buildOptions: BUILD, freshness: { policy: "manual" } });
    const snapshot = await session.loadProject();
    const handle = symbolId(declared(snapshot.index, "show"));
    const result = await previewRenameInSnapshot(snapshot, { root, handle, newName: "display" });
    expect(result.safe).toBe(true);
    expect(result.edits.map(({ range }) => [range.start.line, range.start.column]).sort()).toEqual([
      [1, 21],
      [3, 22],
    ]);
  });

  it("quotes Kotlin replacements only where the new identifier needs it", async () => {
    const root = await project({ "Test.kt": "class Spec { fun `adds two`() = 2\n fun run() = `adds two`() }" });
    vi.stubEnv("CODEGRAPH_ENGINE", "rust");
    const session = createAgentSession({ root, buildOptions: BUILD, freshness: { policy: "manual" } });
    const snapshot = await session.loadProject();
    const handle = symbolId(declared(snapshot.index, "adds two"));
    const preview = (newName: string) => previewRenameInSnapshot(snapshot, { root, handle, newName });
    for (const [name, written] of [
      ["sums", "sums"],
      ["sums two", "`sums two`"],
      ["`when`", "`when`"],
    ] as const) {
      const result = await preview(name);
      expect(result.safe, name).toBe(true);
      expect(result.edits.map((e) => [e.oldText, e.newText])).toEqual([
        ["`adds two`", written],
        ["`adds two`", written],
      ]);
    }
    for (const name of ["`run`", "bad.name", "bad`name"]) expect((await preview(name)).safe).toBe(false);
  });

  it("belong to families that it reads as a whole", () => {
    const ported = new Map<string, Set<boolean>>();
    for (const { id, rustEngineManifests } of getAllLanguages()) {
      const family = dependencyFamilyOfLanguage(id);
      ported.set(family, (ported.get(family) ?? new Set()).add(!!rustEngineManifests));
    }
    expect([...ported].filter(([, each]) => each.size > 1)).toEqual([]);
    const isPorted = [...ported].filter(([, each]) => each.has(true)).map(([family]) => family);
    expect(isPorted.sort()).toEqual([
      "cfamily",
      "csharp",
      "go",
      "js",
      "jvm",
      "php",
      "python",
      "ruby",
      "rust",
      "sql",
      "terraform",
      "zig",
    ]);
  });

  it("stand beside Astro pages, whose script nobody reads", async () => {
    const script = `import { send, type Mail } from "./api";\nimport Card from "./Card.astro";\nsend();\n`;
    const page = `---\n${script}---\n<Card />\n<style>@import "./page.css";</style>\n`;
    const root = await project({
      "api.ts": `${API}export function quiet(): void {}\nfunction hidden(): void {}\nhidden();\nexport type Mail = 1;\n`,
      "decoy.ts": "export function send(): void {}\n",
      "main.ts": 'import Card from "./Card.astro";\nexport { Card };\n',
      "page.astro": page,
      "Card.astro": "<slot />\n",
      "page.css": "p {}\n",
    });
    const [today, rust] = [await build(root, "typescript"), await build(root, "rust")];
    expect(engineFileOf(rust, at(root, "api.ts"))).toBeDefined();
    expect(engineFileOf(rust, at(root, "page.astro"))).toBeUndefined();
    const edges = ({ graph }: ProjectIndex): unknown => shown(root, [...graph.edges].sort(byText));
    expect(edges(rust)).toEqual(edges(today));
    expect(edges(rust)).toHaveLength(4);
    for (const index of [today, rust]) {
      // The page imports the module and spells two of its names.
      expect((await uses(root, index, "send"))[0]).toBe("partial");
      expect((await uses(root, index, "Mail"))[0]).toBe("partial");
      expect((await uses(root, index, "quiet"))[0]).toBe("complete");
      expect(await uses(root, index, "hidden")).toEqual(["complete", "api.ts:4:10", "api.ts:5:1"]);
    }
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
    const elsewhere = { graph: { resolutionHints: ["."] } };
    const steps: [step: () => Promise<void>, opts: BuildOptions][] = [
      [async () => {}, elsewhere],
      [async () => await fsp.rm(path.join(root, "gone.ts")), {}],
      [async () => await fsp.rm(path.join(root, "App.vue")), elsewhere],
      [async () => await fsp.writeFile(path.join(root, "App.vue"), files["App.vue"]), {}],
    ];
    for (const [at, [step, opts]] of steps.entries()) {
      await step();
      const cold = await read({ ...BUILD, ...opts });
      expect(await read({ ...BUILD, ...opts, cache: "disk" }), `disk cache, step ${at}`).toEqual(cold);
      expect(await read({ ...BUILD, ...opts, cache: "memory" }), `memory cache, step ${at}`).toEqual(cold);
    }
  });

  it.each([
    [
      "heuristic",
      'const path = require("path");\nrequire(path.join(__dirname, "hidden", "kit"));\n',
      "./hidden/kit",
      "hidden/kit.js",
      { dynamicImportHeuristics: true },
    ],
    ["package", 'import "kit";\n', "kit", "node_modules/kit/index.js", { resolveNodeModules: true }],
    ["hint", 'import "kit";\n', "kit", "hidden/kit.js", { resolutionHints: ["hidden"] }],
  ] satisfies readonly [string, string, string, string, GraphBuildOptions][])(
    "invalidates cached %s edges when an unlisted target changes",
    async (name, source, raw, file, graph) => {
      const root = await project({ "main.js": source, ".gitignore": "hidden/\nnode_modules/\n" });
      if (name !== "package") await fsp.mkdir(path.dirname(at(root, file)), { recursive: true });
      runGit(root, ["init"]);
      runGit(root, ["add", "."]);
      runGit(root, ["commit", "-m", "start"]);
      const session = createAgentSession({
        root,
        buildOptions: { ...BUILD, cache: "memory", graph },
        freshness: { policy: "auto" },
      });
      const target = (index: ProjectIndex) => index.graph.edges.find((edge) => edge.raw === raw)?.to;
      const absent = { type: "external", name: raw };
      const present = { type: "file", path: at(root, file) };
      const create = async () => {
        await fsp.mkdir(path.dirname(at(root, file)), { recursive: true });
        await fsp.writeFile(at(root, file), "module.exports = 1;\n");
      };
      const remove = () => fsp.rm(at(root, file));
      const move = (from: string, to: string) => fsp.rename(at(root, from), at(root, to));
      const disk = () => buildProjectIndexIncremental(root, { ...BUILD, cache: "disk", graph });
      const check = async (expected: typeof absent | typeof present) => {
        expect(target(await buildProjectIndex(root, { ...BUILD, graph }))).toEqual(expected);
        expect(target(await disk())).toEqual(expected);
        expect(target(await disk())).toEqual(expected);
        expect(target((await session.loadProject()).index)).toEqual(expected);
      };
      try {
        await check(absent);
        for (const [change, expected] of [
          [create, present],
          [() => move(file, `${file}.away`), absent],
          [() => move(`${file}.away`, file), present],
          [remove, absent],
          [create, present],
        ] as const) {
          await change();
          session.markChanged!();
          expect(await session.checkFreshness!()).toMatchObject({ state: "refreshed" });
          await check(expected);
        }
        if (name === "package") {
          const alternate = "node_modules/kit/alternate.js";
          await fsp.writeFile(at(root, alternate), "module.exports = 2;\n");
          await fsp.writeFile(at(root, "node_modules/kit/package.json"), '{"main":"./alternate.js"}');
          session.markChanged!();
          expect(await session.checkFreshness!()).toMatchObject({ state: "refreshed" });
          await check({ type: "file", path: at(root, alternate) });
        }
      } finally {
        session.invalidate();
      }
    },
  );

  it("lead imports where the options of a build say, and only as long as it says so", async () => {
    const api = "export function send(): void {}\n";
    const root = await project({
      "src/page.ts": 'import { send } from "kit/api";\nimport { pick } from "box";\nsend();\npick();\n',
      "src/old.cjs": 'const { pick } = require("box");\npick();\n',
      "src/loader.js": 'const path = require("path");\nrequire("./named");\nrequire(path.join(__dirname, "found"));\n',
      "src/found.js": 'require(path.join(__dirname, "named"));\nrequire("./named");\n',
      "src/named.js": "module.exports = 1;\n",
      "src/api.ts": api,
      "lib/kit/api.ts": api,
      "app/node_modules/box/index.js": "exports.pick = 1;\n",
      "node_modules/box/package.json":
        '{ "name": "box", "exports": { "import": "./esm.mjs", "require": "./cjs.cjs" } }',
      "node_modules/box/esm.mjs": "export function pick() {}\n",
      "node_modules/box/cjs.cjs": "exports.pick = () => {};\n",
    });
    const read = async (graph: BuildOptions["graph"], cache: "off" | "disk" | "memory"): Promise<string[]> => {
      const index = await build(root, "rust", { ...BUILD, cache, ...(graph ? { graph } : {}) });
      expect(engineFileOf(index, at(root, "src/page.ts"))).toBeDefined();
      const opened = await goToDefinition(index, { file: at(root, "src/page.ts"), line: 3, column: 1 });
      const own = (file: string): string => normalizePath(path.relative(root, file));
      const edges = index.graph.edges.map(({ from, to, resolved, confidence }) => {
        const target = to.type === "file" ? own(to.path) : to.name;
        return `${own(from)} -> ${target}${resolved ? ` ${resolved} ${confidence}` : ""}`;
      });
      return [opened.status === "ok" ? own(opened.definition.file) : opened.status, ...edges.sort()];
    };
    const always = ["src/found.js -> src/named.js", "src/loader.js -> path", "src/loader.js -> src/named.js"];
    const outside = ["src/old.cjs -> box", "src/page.ts -> box", "src/page.ts -> kit/api"];
    const plain = ["not_found", ...always, ...outside];
    const hinted = [
      "lib/kit/api.ts",
      ...always,
      "src/old.cjs -> box",
      "src/page.ts -> box",
      "src/page.ts -> lib/kit/api.ts",
    ];
    const installed = [
      "not_found",
      ...always,
      "src/old.cjs -> node_modules/box/cjs.cjs",
      "src/page.ts -> kit/api",
      "src/page.ts -> node_modules/box/esm.mjs",
    ];
    const guessed = ["not_found", ...[...always, "src/loader.js -> src/found.js heuristic 0.7", ...outside].sort()];
    const lib = path.join(root, "lib/kit/api.ts");
    const nothing = async (): Promise<void> => {};
    const steps: [name: string, step: () => Promise<void>, graph: BuildOptions["graph"], expected: string[]][] = [
      ["no option", nothing, undefined, plain],
      ["a hint", nothing, { resolutionHints: ["missing", "lib"] }, hinted],
      ["a hint without its file", async () => await fsp.rm(lib), { resolutionHints: ["lib"] }, plain],
      ["a hint with its file again", async () => await fsp.writeFile(lib, api), { resolutionHints: ["lib"] }, hinted],
      ["no hint any more", nothing, undefined, plain],
      ["packages", nothing, { resolveNodeModules: true }, installed],
      ["heuristics", nothing, { dynamicImportHeuristics: true }, guessed],
      ["no option any more", nothing, undefined, plain],
    ];
    for (const [name, step, graph, expected] of steps) {
      await step();
      for (const cache of ["off", "disk", "memory"] as const) {
        expect(await read(graph, cache), `${name}, cache ${cache}`).toEqual(expected);
      }
    }
  });
});

describe("a list that a place asks for", () => {
  it("is about what go-to-definition opens there", async () => {
    const lines = {
      "a.ts": [
        "export interface Theme { color: string }",
        'const color = "red";',
        "export const theme: Theme = { color };",
        "export const box = { color };",
        "export const name = theme.color + color;",
        "export function run(a: string): void;",
        "export function run(a: unknown): void {}",
        "export const shade = box.color;",
      ],
      "a.go": [
        "package a",
        "type Base struct{ ID int }",
        "type Kit struct{ Base }",
        "func id(kit Kit) int { return kit.Base.ID }",
      ],
    };
    const text = Object.entries(lines).map(([file, each]) => [file, `${each.join("\n")}\n`]);
    const root = await project({ "go.mod": "module a\n\ngo 1.22\n", ...Object.fromEntries(text) });
    const index = await build(root, "rust");
    const asked = async (request: { file: string } & Pos): Promise<string[]> => {
      const found = await findReferences(index, { ...request, file: at(root, request.file) });
      return found.status === "ok" ? placesOf(root, [found.definition, ...found.references]) : [found.reason];
    };
    // The variable, and never only the property that the token declares as well.
    const variable = ["a.ts:2:7", "a.ts:3:31", "a.ts:4:22", "a.ts:5:35"];
    expect((await asked({ file: "a.ts", line: 3, column: 31 })).slice(1)).toEqual(variable);
    expect(await asked({ file: "a.ts", line: 4, column: 22 })).toEqual(["a.ts:2:7", ...variable]);
    // The signature itself, although go-to-definition opens the implementation.
    expect((await asked({ file: "a.ts", line: 6, column: 17 }))[0]).toBe("a.ts:6:17");
    // An embedded field has no other name to ask by.
    const embedded = ["a.go:3:18", "a.go:3:18", "a.go:4:35"];
    expect(await asked({ file: "a.go", line: 3, column: 18 })).toEqual(embedded);

    // Whoever asks by the symbol of the property still gets the property.
    const shade = await goToDefinition(index, { file: at(root, "a.ts"), line: 8, column: 26 });
    const found = shade.status === "ok" && (await findReferences(index, { def: shade.definition }));
    expect(found && found.status === "ok" && placesOf(root, found.references)).toEqual(["a.ts:4:22", "a.ts:8:26"]);
  });
});

describe("a component", () => {
  const script = `
import { send, type Mail } from "./api";
import RowItem from "./RowItem.EXT";
const count = 1;
const quiet = 2;
const mail: Mail = { title: "x", size: 1 };
send(quiet + mail.size);
`;
  const API = "export interface Mail { title: string; size: number }\nexport function send(size: number): void {}\n";
  const FORMS: Record<string, string> = {
    vue: `<template>
  <!-- \u{1F642} count quiet -->
  <p @click="send">{{ count }} quiet {{ mail.title }}</p>
  <row-item class="size" />
</template>
<script setup lang="ts">${script}</script>
<style>p { color: red; }</style>
`,
    svelte: `<!-- \u{1F642} count quiet -->
<p on:click={send}>{count} quiet {mail.title}</p>
<RowItem />
<script lang="ts">${script}</script>
<style>.size { color: red; }</style>
`,
  };
  const DECOY = "const count = 1;\nfunction send() {}\nsend();\ncount;\nexport {};\n";
  const component = async (extension: string, text = FORMS[extension]!): Promise<string> =>
    await project({
      "api.ts": API,
      [`Card.${extension}`]: text.replace("EXT", extension),
      [`RowItem.${extension}`]: "<script>\nexport const size = 1;\n</script>\n",
      "decoy.ts": DECOY,
      "app.ts": `import Card from "./Card.${extension}";\nexport const all = [Card];\n`,
    });
  /** The list of a declaration, by its name or its place, and the first place that keeps it open. */
  async function listed(root: string, index: ProjectIndex, file: string, name: string | Pos): Promise<string[]> {
    const { locals } = index.byFile.get(fileIdentityKey(at(root, file)))!;
    const def = locals.find(({ localName }) => localName === name)!;
    const found = await findReferences(index, typeof name === "string" ? { def } : { file: at(root, file), ...name });
    if (found.status !== "ok") return [found.reason];
    const place = (each: { file: string; range: Range }): string =>
      `${normalizePath(path.relative(root, each.file))}:${each.range.start.line}:${each.range.start.column}`;
    const { state, unaccountedOccurrence: open } = found.referenceCoverage;
    const places = found.references.map(place).sort(byPlace);
    return [open ? `${state} ${place(open)}` : state, ...places];
  }
  const byPlace = new Intl.Collator("en", { numeric: true }).compare;

  it.each([
    ["a plain attribute", '<Card title="x" />'],
    ["a binding", "<Card bind:title={value} />"],
    ["a shorthand", "<Card {title} />"],
    ["an attribute behind an arrow function", "<Card onclose={() => (value = '')} title={value} />"],
    [
      "one behind a whole body",
      '<Card\n  on:close={() => {\n    if (value > 1) close({ all: 1 });\n  }}\n  title="x"\n/>',
    ],
    ["one behind an attachment", '<Card {@attach (node) => use(node)} title="x" />'],
    ["one behind a brace that nothing closes", '<!-- one { --><Card title="x" />'],
    ["a dynamic component", '<svelte:component this={Card} title="x" />'],
    ["a snippet", "<Card>{#snippet title()}x{/snippet}</Card>"],
    ["nothing", "<Card onclose={() => (value = '')} />{title} the title = none", "complete"],
    ["an element of any name", '<svelte:element this="b" title="x" />', "complete"],
  ])("finds what a Svelte tag sets in a component: %s", async (_form, markup, state = "partial") => {
    const page = `<script lang="ts">\nimport Card from "./Card.svelte";\nlet value, title;\n</script>\n${markup}\n`;
    const props = "export interface Props { title: string }\n";
    const card = (script: string): string =>
      `<script lang="ts">\n${script}\nconst size = title.length;\n</script>{size}\n`;
    const legacy = await project({ "Card.svelte": card("export let title = '';"), "Page.svelte": page });
    expect((await listed(legacy, await build(legacy, "rust"), "Card.svelte", "title"))[0]).toMatch(state);
    const runes = card('import type { Props } from "./props";\nconst { title }: Props = $props();');
    const typed = await project({ "props.ts": props, "Card.svelte": runes, "Page.svelte": page });
    const session = createAgentSession({ root: typed, buildOptions: BUILD, freshness: { policy: "manual" } });
    vi.stubEnv("CODEGRAPH_ENGINE", "rust");
    const preview = await previewRenameInSnapshot(await session.loadProject(), {
      root: typed,
      handle: "symbol:props.ts:title:1:26",
      newName: "fresh",
    });
    expect(preview.safe).toBe(state === "complete");
  });

  it.each([
    ["a property by its bare name", "vue", "<b>{{ title }}</b>", "title: string", "partial"],
    ["one with hyphens", "vue", '<Card card-title="x" />', "cardTitle: string", "partial"],
    ["an event with hyphens", "vue", '<Card @card-title="go" />', "cardTitle: []", "partial"],
    ["one of a dynamic component", "vue", '<component :is="go" title="x" />', "title: string", "partial"],
    ["the variable of a directive", "vue", "<input v-title />", "vTitle: string", "complete"],
    ["an element of the page", "vue", "<svg><title>x</title></svg>", "title: string", "complete"],
    ["a modifier", "vue", '<b @click.title="go">x</b>', "title: string", "complete"],
    ["a part of a name", "vue", '<b :aria-title="1">x</b>', "title: string", "complete"],
    ["a value from a slot", "svelte", '<b slot="all" let:title>x</b>', "title: string", "partial"],
    ["the class of an element", "svelte", "<b class:title={go}>x</b>", "title: string", "complete"],
    ["a pattern", "svelte", "{#each go() as { title }}x{/each}", "title: string", "partial"],
    ["the key of an object", "svelte", "<b use:go={{ title: 1 }}>x</b>", "title: string", "partial"],
    ["a variable", "svelte", "<b>{title}</b>", "title: string", "complete"],
    ["a variable in front of quotes", "svelte", "<b>{title + go()['size']}</b>", "title: string", "complete"],
    ["one beside quotes", "svelte", "<b class={go('size')}>{'}'} {title}</b>", "title: string", "complete"],
    ["a name in quotes", "svelte", "<b>{go()['title']}</b>", "title: string", "partial"],
    ["a name in the text of a template", "svelte", "<b>{go()[`a ${1} title`]}</b>", "title: string", "partial"],
  ])("reads %s in the markup of %s: %s", async (_form, extension, markup, member, state) => {
    const script = 'import type { All } from "./all";\nfunction go(all?: All) {}';
    const text = `<script setup lang="ts">\n${script}\n</script>\n<template>${markup}</template>\n`;
    const root = await project({
      "all.ts": `export interface All { ${member} }\n`,
      "values.ts": "export const title = 1;\nexport const cardTitle = 2;\nexport const vTitle = 3;\n",
      [`Card.${extension}`]: extension === "vue" ? text : text.replaceAll(/ setup|<.?template>/g, ""),
    });
    const index = await build(root, "rust");
    expect((await listed(root, index, "all.ts", { line: 1, column: 24 }))[0]).toMatch(state);
    expect((await listed(root, index, "values.ts", member.split(":")[0]!))[0]).toBe("complete");
  });

  it.each([
    ["Card.svelte", "<a href={`https://kit.dev/${kit.title}`}>x</a>"],
    ["Card.vue", '<template><a :href="`https://kit.dev/${kit.title}`">x</a></template>'],
  ])("reads a member of a module behind an address (%s)", async (file, markup) => {
    const setup = file.endsWith("vue") ? " setup" : "";
    const root = await project({
      "kit.ts": "export const title = 1;\nexport const size = 2;\n",
      [file]: `<script${setup}>\nimport * as kit from "./kit";\n</script>\n${markup}\n`,
    });
    const index = await build(root, "rust");
    expect((await listed(root, index, "kit.ts", "title"))[0]).toMatch("partial");
    expect((await listed(root, index, "kit.ts", "size"))[0]).toBe("complete");
  });

  it.each([
    ['<Card title={2} aria-title="x" on:title={go} />', "complete"],
    ["<Card {title} />", "partial"],
    ["<Card size={title} />", "partial"],
    ["<Card {...pick(all-title)} />", "partial"],
    ["<input bind:title />", "partial"],
  ])("tells what a tag sets from the variable that it reads: %s", async (markup, state) => {
    const script = 'import Card from "kit";\nlet title = 1;\nconst go = () => title;';
    const root = await project({ "Page.svelte": `<script lang="ts">\n${script}\n</script>\n${markup}\n` });
    expect((await listed(root, await build(root, "rust"), "Page.svelte", "title"))[0]).toMatch(state);
  });

  it("reads a Svelte store behind `$`, and no variable that a rune of its name has made", async () => {
    const script = [
      "const count = make();",
      "const query = $derived(create());",
      "const _hidden = make();",
      "const { ...props }: Props = $props();",
      "const derived = $derived.by(() => $count);",
      "let state: Row[] = $state<Row[]>([]);",
    ];
    const markup = "<p>{$query.data} {$_hidden} costs $props</p>";
    const card = `<script lang="ts">\n${script.join("\n")}\n</script>\n${markup}\n`;
    const root = await project({ "Card.svelte": card, "Row.vue": card });
    const rust = await build(root, "rust");
    const stores: Record<string, string> = { count: "6:36", query: "9:6", _hidden: "9:20" };
    for (const name of ["count", "query", "_hidden", "props", "derived", "state"]) {
      const line = script.findIndex((text) => new RegExp(`^(?:const|let) (?:{ ...)?${name}\\b`).test(text));
      const place = `${line + 2}:${script[line]!.indexOf(name) + 1}`;
      const state = stores[name] ? `partial Card.svelte:${stores[name]}` : "complete";
      expect(await listed(root, rust, "Card.svelte", name), name).toEqual([state, `Card.svelte:${place}`]);
      expect(await listed(root, rust, "Row.vue", name), name).toEqual(["complete", `Row.vue:${place}`]);
    }
  });

  it("says nothing with a rune about a name that the component does not have", async () => {
    const card = `<script lang="ts">
let { size } = $props();
let count = $state(0);
$effect(() => console.log(count * size));
</script>
<p>{$state.snapshot(count)}</p>
`;
    const names = ["state", "props", "effect"];
    const root = await project({
      "Card.svelte": card,
      "global.js": names.map((name) => `var ${name}s = 1, ${name} = 1;\n`).join(""),
      "kit.ts": names.map((name) => `export const ${name} = 1;\n`).join(""),
      "use.ts": `import { ${names.join(", ")} } from "./kit";\nexport const all = [${names.join(", ")}];\n`,
    });
    const session = createAgentSession({ root, buildOptions: BUILD, freshness: { policy: "manual" } });
    const snapshot = await session.loadProject();
    for (const file of ["global.js", "kit.ts"]) {
      for (const name of names) {
        expect((await listed(root, snapshot.index, file, name))[0], `${file} ${name}`).toBe("complete");
        const def = snapshot.index.byFile
          .get(fileIdentityKey(at(root, file)))!
          .locals.find(({ localName }) => localName === name)!;
        const preview = await previewRenameInSnapshot(snapshot, { root, handle: symbolId(def), newName: "fresh" });
        expect(preview.safe, `${file} ${name}`).toBe(true);
      }
    }
  });

  it.each([
    ["vue", '<script lang="ts">', '<script setup lang="ts">', "<template><p>{{ inside }}</p></template>"],
    ["svelte", '<script module lang="ts">', '<script lang="ts">', "<p>{inside}</p>"],
    ["svelte", '<script context="module">', "<script>", "<p>{inside}</p>"],
  ])("gives each of two scripts its own names (%s, %s)", async (extension, shared, instance, markup) => {
    const once = `${shared}\nexport const title = "Catalog";\nexport const heading = title;\n</script>\n`;
    const each = `${instance}\nconst title = String(Date.now());\nconst inside = title + heading;\n</script>\n`;
    const file = `Card.${extension}`;
    const root = await project({
      [file]: once + each + markup,
      "use.ts": `import { title } from "./${file}";\nexport const page = title;\n`,
    });
    const rust = await build(root, "rust");
    const outer = ["complete", `${file}:2:14`, `${file}:3:24`, "use.ts:1:10", "use.ts:2:21"];
    expect(await listed(root, rust, file, { line: 3, column: 24 })).toEqual(outer);
    expect(await listed(root, rust, "use.ts", { line: 2, column: 21 })).toEqual(outer);
    const own = ["complete", `${file}:6:7`, `${file}:7:16`];
    expect(await listed(root, rust, file, { line: 7, column: 16 })).toEqual(own);
    expect(await listed(root, rust, file, "heading")).toEqual(["complete", `${file}:3:14`, `${file}:7:24`]);

    // Neither rename touches the other one.
    const session = createAgentSession({ root, buildOptions: BUILD, freshness: { policy: "manual" } });
    const snapshot = await session.loadProject();
    const renamed = async (line: number): Promise<unknown[]> => {
      const { locals } = snapshot.index.byFile.get(fileIdentityKey(at(root, file)))!;
      const def = locals.find(({ localName, range }) => localName === "title" && range.start.line === line)!;
      const preview = await previewRenameInSnapshot(snapshot, { root, handle: symbolId(def), newName: "fresh" });
      return [preview.safe, ...preview.edits.map((edit) => `${edit.file}:${edit.range.start.line}`)];
    };
    expect(await renamed(2)).toEqual([true, `${file}:2`, `${file}:3`, "use.ts:1", "use.ts:2"]);
    expect(await renamed(6)).toEqual([true, `${file}:6`, `${file}:7`]);
  });

  it.each(["vue", "svelte"])("is read in its script and doubted around it (%s)", async (extension) => {
    const root = await component(extension);
    const card = `Card.${extension}`;
    const text = (await fsp.readFile(path.join(root, card), "utf8")).replaceAll("\n", "\r\n");
    await fsp.writeFile(path.join(root, card), text);
    const lines = text.split("\r\n");
    const spot = (line: string, name: string): string => {
      const at = lines.findIndex((each) => each.includes(line));
      return `${card}:${at + 1}:${lines[at]!.indexOf(name) + 1}`;
    };
    const [today, rust] = [await build(root, "typescript"), await build(root, "rust")];
    expect(engineFileOf(rust, at(root, card))).toBeDefined();
    const markup = extension === "vue" ? "@click" : "on:click";
    const lists = {
      count: [`partial ${spot(markup, "count")}`, spot("const count", "count")],
      quiet: ["complete", spot("const quiet", "quiet"), spot("quiet + mail", "quiet")],
      mail: [`partial ${spot(markup, "mail")}`, spot("const mail", "mail"), spot("quiet + mail", "mail")],
    };
    for (const [name, list] of Object.entries(lists)) {
      expect(await listed(root, rust, card, name), name).toEqual(list);
      expect((await listed(root, today, card, name))[0], name).toBe(list[0]);
    }
    const sends = ["api.ts:2:17", spot("import { send", "send"), spot("send(quiet", "send")];
    expect(await listed(root, rust, "api.ts", "send")).toEqual([`partial ${spot(markup, "send")}`, ...sends]);
    expect((await listed(root, rust, "api.ts", "title"))[0]).toBe(`partial ${spot(markup, "title")}`);
    expect(await listed(root, rust, "decoy.ts", "count")).toEqual(["complete", "decoy.ts:1:7", "decoy.ts:4:1"]);

    // Whoever imports the component gets its file, and the tag may be a use of it.
    const [, line, column] = spot("import RowItem", "RowItem").split(":").map(Number);
    const file = at(root, card);
    const row = await goToDefinition(rust, { file, line: line!, column: column! });
    expect(row).toMatchObject({ definition: { file: at(root, `RowItem.${extension}`), kind: "module" } });
    const named = await findReferences(rust, { file, line: line!, column: column! });
    const tag = extension === "vue" ? "<row-item" : "<RowItem";
    const place = {
      line: Number(spot(tag, tag).split(":")[1]),
      column: lines.find((each) => each.includes(tag))!.indexOf(tag) + 2,
    };
    expect(named).toMatchObject({
      referenceCoverage: { state: "partial", unaccountedOccurrence: { file, range: { start: place } } },
    });

    // A new name reaches every place in the script, and is refused where the markup has the old one.
    const session = createAgentSession({ root, buildOptions: BUILD, freshness: { policy: "manual" } });
    const snapshot = await session.loadProject();
    const rename = async (name: string) => {
      const def = declared(snapshot.index, name);
      return await previewRenameInSnapshot(snapshot, { root, handle: symbolId(def), newName: "fresh" });
    };
    const safe = await rename("quiet");
    expect([safe.safe, safe.edits.map(({ range }) => `${range.start.line}:${range.start.column}`)]).toEqual([
      true,
      lists.quiet.slice(1).map((each) => each.slice(card.length + 1)),
    ]);
    for (const name of ["count", "mail", "send", "title"]) expect((await rename(name)).safe, name).toBe(false);
  });

  it("has two scripts, or one in another file", async () => {
    const root = await project({
      "Card.vue": `<script
  src="./logic"
></script>
<script lang="ts">
export type Size = "s";
export function helper(): Size { return "s"; }
</script>
<script setup lang="ts">
const size: Size = helper();
defineExpose({ size });
</script>
`,
      "logic.ts": "export default {};\n",
      "app.ts": 'import Card, { helper } from "./Card.vue";\nhelper();\nexport { Card };\n',
    });
    const index = await build(root, "rust");
    expect(await listed(root, index, "Card.vue", "Size")).toEqual([
      "complete",
      "Card.vue:5:13",
      "Card.vue:6:27",
      "Card.vue:9:13",
    ]);
    expect(await listed(root, index, "Card.vue", "helper")).toEqual([
      "complete",
      "app.ts:1:16",
      "app.ts:2:1",
      "Card.vue:6:17",
      "Card.vue:9:20",
    ]);
    const logic = await findReferences(index, { file: at(root, "Card.vue"), line: 2, column: 9 });
    expect(logic).toMatchObject({
      references: [{ file: at(root, "Card.vue"), range: { start: { line: 2, column: 8 } } }],
      referenceCoverage: { state: "complete" },
    });
    const edges = index.graph.edges.map(({ to }) => (to.type === "file" ? to.path : to.name));
    expect(edges.sort()).toEqual([at(root, "Card.vue"), at(root, "logic.ts")]);
  });

  it("holds plain JavaScript without a language, whose members the markup reads", async () => {
    const script = "export default {\n  data() {\n    return { open: false, hidden: 1 };\n  },\n};\n";
    const root = await project({
      "Card.vue": `<template><p v-if="open" /></template>\n<script>\n${script}</script>\n`,
    });
    const index = await build(root, "rust");
    const open = await listed(root, index, "Card.vue", { line: 5, column: 14 });
    expect(open).toEqual(["partial Card.vue:1:20", "Card.vue:5:14"]);
    const hidden = await listed(root, index, "Card.vue", { line: 5, column: 27 });
    expect(hidden).toEqual(["complete", "Card.vue:5:27"]);
  });

  it("names the properties that it gives another one", async () => {
    const root = await project({
      "Row.svelte": '<script lang="ts">\nexport let label: string;\nexport let other = 1;\n</script>\n',
      "Card.svelte": '<script>\nimport Row from "./Row.svelte";\n</script>\n<Row label="one" />\n<p title="other" />\n',
    });
    const index = await build(root, "rust");
    expect((await listed(root, index, "Row.svelte", "label"))[0]).toBe("partial Card.svelte:4:6");
    expect(await listed(root, index, "Row.svelte", "other")).toEqual(["complete", "Row.svelte:3:12"]);
  });

  it("leaves a doubt about everything that nobody can read", async () => {
    const style = '<style>@import "./card.css";</style>\n';
    const deep = `const deep = ${"[".repeat(4000)}${"]".repeat(4000)};`;
    const files = { "api.ts": API, "card.css": "p {}\n" };
    for (const text of [
      `${style}<script>\nimport { send } from "./api";\nsend(1);\n`,
      `${style}<script>\nimport { send } from "./api";\nsend(1);\n${deep}\n</script>\n`,
      `${style}<script>\nlet x = 1;\n</script>\n<template>\n<p @click="send">\n`,
    ]) {
      const root = await project({ ...files, "Card.vue": text });
      const index = await build(root, "rust");
      expect((await listed(root, index, "api.ts", "send"))[0], text.slice(0, 90)).toMatch(
        /^partial Card\.vue:\d+:\d+$/,
      );
      expect((await listed(root, index, "api.ts", "size"))[0]).toBe("complete");
      const edges = index.graph.edges.map(({ to }) => (to.type === "file" ? to.path : to.name));
      expect(edges).toContain(at(root, "card.css"));
    }
  });

  it("can have another extension", async () => {
    const root = await project({ "api.ts": API, "Card.page": FORMS.vue!.replace("EXT", "page") });
    const index = await build(root, "rust", { ...BUILD, languageExtensions: { ".page": "vue" } });
    expect((await listed(root, index, "Card.page", "quiet"))[0]).toBe("complete");
    expect((await listed(root, index, "Card.page", "count"))[0]).toBe("partial Card.page:3:23");
  });
});

describe("a native addon without the engine that this version reads", () => {
  afterEach(() => __resetNativeTreeSitterBindingForTests());

  const owned = { engine: "typescript", files: 1 };
  const left = { ...owned, fallback: { reason: "addon-unavailable", files: 1 } };
  const unported = { ...owned, fallback: { reason: "unported-family", files: 1 } };

  // Layout 31 predates the split between shared flags and language presentation.
  it.each([1, 31, undefined])("is an error for a language without older rules (layout %s)", async (layout) => {
    const [script, java] = [await project({ "api.ts": API }), await project({ "Box.java": "class Box {}\n" })];
    loadOtherAddon(layout);
    for (const engine of ["rust", "typescript", ""] as const) {
      await expect(build(script, engine), engine).rejects.toThrow("does not match this version of Codegraph");
    }
    await expect(build(java, "rust")).rejects.toThrow("does not match this version of Codegraph");
    for (const [engine, jvm] of [
      ["typescript", owned],
      ["", left],
    ] as const) {
      const report: BuildReport = { timings: {} };
      await build(java, engine, { ...BUILD, report });
      expect(report.engine).toEqual({ families: { jvm } });
    }
  });

  it("leaves the languages with older rules to the TypeScript engine, and says why for each family", () => {
    vi.stubEnv("CODEGRAPH_ENGINE", "");
    const files = ["/p/Box.java", "/p/Kit.cs", "/p/notes.html"];
    const select = (): [readonly string[] | undefined, unknown] => {
      const report: BuildReport = { timings: {} };
      const selected = selectEngine(files, BUILD, report);
      return [selected?.families, report.engine?.families];
    };
    expect(select()).toEqual([["jvm", "csharp"], { jvm: owned, csharp: owned, html: unported }]);
    for (const layout of [1, undefined]) {
      loadOtherAddon(layout);
      expect(select()).toEqual([undefined, { jvm: left, csharp: left, html: unported }]);
      __resetNativeTreeSitterBindingForTests();
    }
  });

  it("is no reason to load it for a project without these languages", () => {
    vi.stubEnv("CODEGRAPH_ENGINE", "");
    __resetNativeTreeSitterBindingForTests();
    const report: BuildReport = { timings: {} };
    expect(selectEngine(["/p/notes.html"], BUILD, report)).toBeUndefined();
    expect(report.engine).toEqual({ families: { html: unported } });
    expect(getCurrentNativeBindingOrigin()).toBeUndefined();
    expect(selectEngine(["/p/notes.html", "/p/main.go"], BUILD)?.families).toEqual([]);
    expect(getCurrentNativeBindingOrigin()).toBeDefined();
  });
});

describe("the choice of an engine", () => {
  it("warns once after a silent build when the older engine is requested", async () => {
    vi.stubEnv("CODEGRAPH_ENGINE", "typescript");
    vi.resetModules();
    // Load a fresh copy so earlier tests cannot consume this process's one notice.
    const { buildProjectIndex: build } = await import("../src/index.js");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const root = await project({ "api.ts": API });
      await build(root, BUILD);
      expect(warn).not.toHaveBeenCalled();
      for (const _ of [1, 2]) await build(root, { ...BUILD, logLevel: "warn" });
      const messages = warn.mock.calls.flat().filter((message) => String(message).includes("now applies only"));
      expect(messages).toEqual([expect.stringContaining("no longer have other rules")]);
    } finally {
      warn.mockRestore();
    }
  });

  it("warns once when the older rules answer because the addon does not match", async () => {
    vi.resetModules();
    // A fresh copy, with its own loaded addon and its own unused notice.
    const { buildProjectIndex: build } = await import("../src/index.js");
    const { loadOtherAddon: loadOther } = await import("./helpers/engine.js");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const notices = (): unknown[] =>
      warn.mock.calls.flat().filter((message) => String(message).includes("codegraph doctor"));
    try {
      const root = await project({ "Box.java": "class Box {}\n" });
      const buildAs = async (engine: Engine | "", logLevel: "warn" | "silent"): Promise<void> => {
        vi.stubEnv("CODEGRAPH_ENGINE", engine);
        await build(root, { ...BUILD, logLevel });
      };
      await buildAs("", "warn");
      expect(notices()).toEqual([]);

      loadOther();
      await buildAs("typescript", "warn");
      await buildAs("", "silent");
      expect(notices()).toEqual([]);

      for (const _ of [1, 2]) await buildAs("", "warn");
      expect(notices()).toEqual([expect.stringContaining("Reinstall @lzehrung/codegraph")]);
    } finally {
      warn.mockRestore();
    }
  });

  it.each(["", " rust ", "typescript", " typescript"])("takes '%s'", async (value) => {
    vi.stubEnv("CODEGRAPH_ENGINE", value);
    const index = await buildProjectIndex(await project({ "Box.java": "class Box {}\n" }), BUILD);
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
