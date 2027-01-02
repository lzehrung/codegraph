import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { previewRenameInSnapshot } from "../src/agent/rename-preview.js";
import { engineViewOf, type EngineHistory } from "../src/engine/view.js";
import {
  buildProjectIndex,
  buildProjectIndexIncremental,
  buildSymbolGraphDetailed,
  findDetailedCycles,
  findReferences,
  getReverseDependencies,
  goToDefinition,
  symbolId,
  type ProjectIndex,
} from "../src/index.js";
import { buildDiscoveredProjectIndex } from "../src/indexer/build-index.js";
import { fileIdentityKey, normalizePath } from "../src/util/paths.js";
import { everything } from "./helpers/engine-answers.js";
import { coldSnapshot, probeAnswers, REOPENED, requestAt, snapshotOf, warmBuildsWith } from "./helpers/warm-builds.js";
import { createTempProjectRoot } from "./helpers/filesystem.js";

const options = { logLevel: "silent", threads: 1, useNativeWorkers: false } as const;
afterEach(() => vi.unstubAllEnvs());

async function target(index: ProjectIndex, file: string, line: number, column: number) {
  const result = await goToDefinition(index, { file, line, column });
  if (result.status !== "ok") return result.status;
  const { definition } = result;
  return `${path.basename(definition.file)}:${definition.range.start.line}`;
}

function fileEdges(root: string, index: ProjectIndex): string[] {
  const relative = (file: string): string => normalizePath(path.relative(root, file));
  const edges = index.graph.edges.flatMap(({ from, to }) =>
    to.type === "file" ? [`${relative(from)} -> ${relative(to.path)}`] : [],
  );
  return [...new Set(edges)].sort();
}

it("respects shadowing, guard and closure scopes and leaves custom macro tokens open", async () => {
  const contents = [
    "fn read(x: i32) {",
    "    let x = x + 1;",
    "    if let Some(x) = Some(x) {",
    "        let get = || x;",
    "    } else { consume(x); }",
    "    custom!(x);",
    "}",
  ].join("\n");
  const root = await createTempProjectRoot("cg-rust-scope-", [{ path: "lib.rs", contents }]);
  const file = normalizePath(path.join(root, "lib.rs"));
  vi.stubEnv("CODEGRAPH_ENGINE", "rust");

  const index = await buildProjectIndex(root, options);
  expect(index.buildReport?.engine?.families.rust?.engine).toBe("rust");
  expect(await target(index, file, 2, 13)).toBe("lib.rs:1");
  expect(await target(index, file, 3, 27)).toBe("lib.rs:2");
  expect(await target(index, file, 4, 22)).toBe("lib.rs:3");
  expect(await target(index, file, 5, 22)).toBe("lib.rs:2");
  expect(await target(index, file, 6, 13)).toBe("lib.rs:2");
  const refs = await findReferences(index, { file, line: 2, column: 9 });
  expect(refs.status === "ok" && refs.referenceCoverage.state).toBe("partial");
  vi.stubEnv("CODEGRAPH_ENGINE", "typescript");
  const requestedOlder = await buildProjectIndex(root, options);
  expect(requestedOlder.buildReport?.engine?.families.rust?.engine).toBe("rust");
  expect(await target(requestedOlder, file, 4, 22)).toBe("lib.rs:3");
});

it("forgets a receiver type only after a statement macro that can bind its argument", async () => {
  vi.stubEnv("CODEGRAPH_ENGINE", "rust");
  const file = "src/lib.rs";
  const contents = [
    "mod tools;",
    "struct Old;",
    "impl Old { fn name(&self) {} }",
    "struct New;",
    "impl New { fn name(&self) {} }",
    "fn run(item: Old) {",
    "    pin!(item); item.name();",
    "    { crate::wrap!(0, /*keep*/ item, 1);",
    "      item.name();",
    "      let item = Old; item.name(); }",
    "    item.name();",
    "}",
  ].join("\n");
  const root = await createTempProjectRoot("cg-rust-rebind-", [
    { path: "Cargo.toml", contents: '[package]\nname="probe"\nversion="1.0.0"\nedition="2024"\n' },
    { path: file, contents },
  ]);
  const tools = path.join(root, "src/tools.rs");
  const probe = {
    uses: [7, 9, 10, 11].map((line) => ({ file, line, token: "name" })).concat({ file, line: 9, token: "item" }),
    declarations: [3, 5].map((line) => ({ file, line, token: "name" })),
    rename: true,
  };
  const old = "src/lib.rs:3:15";
  for (const { build } of [...warmBuildsWith(options), REOPENED]) {
    for (const pattern of ["mut $x", "ignored", "($x,)", "", "$x"]) {
      if (pattern) {
        const value = pattern.startsWith("(") ? "($crate::New,)" : "$crate::New";
        const body = `let ${pattern} = ${value}; let _ = &$x;`;
        await fs.writeFile(tools, `#[macro_export] macro_rules! wrap { (0, $x:ident, 1) => { ${body} }; }`);
      } else {
        await fs.unlink(tools);
      }
      const cold = await probeAnswers(root, await coldSnapshot(root, options), probe);
      const shadow = pattern.includes("$x");
      expect(cold.gotos).toEqual([old, shadow ? "not_found" : old, old, old, "src/lib.rs:6:8"]);
      const edge = "src/lib.rs:run -> src/lib.rs:name @src/lib.rs:9:12";
      expect(cold.calls.includes(edge)).toBe(!shadow);
      if (shadow) {
        expect(cold.references).toMatchObject([{ coverage: "partial" }, { coverage: "partial" }]);
        expect(cold.renames).toMatchObject([{ safe: false }, { safe: false }]);
      }
      const warm = await snapshotOf(root, await build(root, { timings: {} }));
      expect(await probeAnswers(root, warm, probe)).toEqual(cold);
    }
  }
});

it("retargets renamed dependencies, module declarations, glob re-exports and alias calls after edits", async () => {
  vi.stubEnv("CODEGRAPH_ENGINE", "rust");

  const manifest = (dependency: string) =>
    '[package]\nname = "app"\nversion = "1.0.0"\nedition = "2021"\n[dependencies]\n' +
    `kit = { package = "model", path = "../${dependency}" }\n`;
  const lib = '[package]\nname = "model"\nversion = "1.0.0"\nedition = "2021"\n';
  const api = "mod model;\npub use model::*;\n";
  const source = "use kit::read as load;\nfn read() {}\nfn run() { load(); }\n";
  const files = {
    "app/Cargo.toml": manifest("a"),
    "app/src/main.rs": source,
    "a/Cargo.toml": lib,
    "a/src/lib.rs": api,
    "b/Cargo.toml": lib,
    "b/src/lib.rs": api,
    "b/src/model.rs": "pub fn read() {}",
  };
  const root = await createTempProjectRoot(
    "cg-rust-modules-",
    Object.entries(files).map(([file, contents]) => ({ path: file, contents })),
  );
  const at = (file: string) => normalizePath(path.join(root, file));
  const engineHistory: EngineHistory = { newest: undefined };
  const inspect = async (index: ProjectIndex) => {
    const graph = await buildSymbolGraphDetailed(index, options);
    const calls = graph.edges.flatMap(({ label, from, to }) => {
      if (label !== "calls" || graph.nodes.get(from)?.name !== "run") return [];
      const callee = graph.nodes.get(to)!;
      return [normalizePath(path.relative(root, callee.file)) + ":" + callee.name];
    });
    const answer = await goToDefinition(index, { file: at("app/src/main.rs"), line: 3, column: 12 });
    const file = answer.status === "ok" ? normalizePath(path.relative(root, answer.definition.file)) : answer.status;
    return { calls, file, all: await everything(root, index, graph) };
  };
  const states = [
    ["a/src/model.rs", "pub fn read() {}", "a"],
    ["a/src/model.rs", null, null],
    ["a/src/model.rs", "pub fn read() {}", "a"],
    ["a/src/lib.rs", "mod model;", null],
    ["a/src/lib.rs", api, "a"],
    ["app/Cargo.toml", manifest("b"), "b"],
    ["app/Cargo.toml", null, null],
    ["app/Cargo.toml", manifest("a"), "a"],
  ] as const;
  for (const [file, text, owner] of states) {
    if (text === null) await fs.rm(at(file));
    else await fs.writeFile(at(file), text);
    const cold = await inspect(await buildProjectIndex(root, { ...options, cache: "off" }));
    const wanted = owner ? owner + "/src/model.rs" : "not_found";
    expect(cold.file, file).toBe(wanted);
    expect(cold.calls, file).toEqual(owner ? [wanted + ":read"] : []);
    expect(await inspect(await buildDiscoveredProjectIndex(root, options, { engineHistory })), file).toEqual(cold);
    for (const mode of ["disk", "reopened"]) {
      expect(await inspect(await buildProjectIndexIncremental(root, { ...options, cache: "disk" })), mode).toEqual(
        cold,
      );
    }
  }
});

it("distinguishes written receivers, literal fields, methods and bounded parameters", async () => {
  vi.stubEnv("CODEGRAPH_ENGINE", "rust");

  const contents = [
    "struct Boxed { value: usize }",
    "struct Other { value: usize }",
    "impl Boxed { fn pick(&self) -> usize { self.value } }",
    "impl Other { fn pick(&self) -> usize { self.value } }",
    "trait Show { fn show(&self); }",
    "fn display<T: Show>(x: &T) { x.show(); }",
    "fn run(b: &Boxed, other: Other) {",
    "    let item = Boxed { value: b.value };",
    "    item.pick();",
    "    other.pick();",
    "    unknown.pick();",
    "}",
  ].join("\n");
  const root = await createTempProjectRoot("cg-rust-members-", [{ path: "lib.rs", contents }]);
  const file = normalizePath(path.join(root, "lib.rs"));
  const index = await buildProjectIndex(root, options);
  expect(await target(index, file, 3, 45)).toBe("lib.rs:1");
  expect(await target(index, file, 4, 45)).toBe("lib.rs:2");
  expect(await target(index, file, 6, 32)).toBe("lib.rs:5");
  expect(await target(index, file, 8, 24)).toBe("lib.rs:1");
  expect(await target(index, file, 8, 33)).toBe("lib.rs:1");
  expect(await target(index, file, 9, 10)).toBe("lib.rs:3");
  expect(await target(index, file, 10, 11)).toBe("lib.rs:4");
  expect(await target(index, file, 11, 13)).toBe("not_found");
});

it("follows a known written call result directly and through a let binding", async () => {
  vi.stubEnv("CODEGRAPH_ENGINE", "rust");

  const contents = [
    "struct Packet { answer: i32 }",
    "struct Other { answer: f32 }",
    "impl Packet { fn make() -> Self { Self { answer: 42 } } }",
    "fn build() -> Packet { Packet::make() }",
    "fn run() {",
    "    let x = build();",
    "    x.answer;",
    "    Packet::make().answer;",
    "    unknown().answer;",
    "}",
  ].join("\n");
  const root = await createTempProjectRoot("cg-rust-", [{ path: "lib.rs", contents }]);
  const file = normalizePath(path.join(root, "lib.rs"));
  const index = await buildProjectIndex(root, options);
  expect(await target(index, file, 7, 7)).toBe("lib.rs:1");
  expect(await target(index, file, 8, 13)).toBe("lib.rs:3");
  expect(await target(index, file, 8, 20)).toBe("lib.rs:1");
  expect(await target(index, file, 9, 15)).toBe("not_found");
});

it("shows public Rust items and field owners without listing the implicit receiver", async () => {
  vi.stubEnv("CODEGRAPH_ENGINE", "rust");

  const root = await createTempProjectRoot("cg-rust-api-", [
    { path: "lib.rs", contents: "mod data; pub fn run(x: data::Row) { x.read(); }" },
    {
      path: "data.rs",
      contents:
        "pub struct Row { pub value: i32 } impl Row { pub fn read(&self) -> i32 { self.value } fn private() {} }",
    },
  ]);
  const index = await buildProjectIndex(root, options);
  const data = index.byFile.get(fileIdentityKey(path.join(root, "data.rs")))!;
  const graph = await buildSymbolGraphDetailed(index, options);
  const published = data.exports.flatMap((entry) => (entry.type === "local" ? [entry.exportedAs] : []));
  expect(published.sort()).toEqual(["Row", "read"]);
  expect(data.locals.map((entry) => entry.localName)).not.toContain("self");
  const owner = graph.edges.find(({ label, from }) => label === "member_of" && graph.nodes.get(from)?.name === "value");
  expect(owner && graph.nodes.get(owner.to)?.name).toBe("Row");
});

it("publishes a trait, restricted items and public variants with callable and type edges", async () => {
  vi.stubEnv("CODEGRAPH_ENGINE", "rust");

  const contents = [
    "/// Parse a record.",
    "/// Return its state.",
    "pub trait Parse { fn parse(&self, id: usize) -> State; }",
    "pub enum State { Ready, Missing }",
    "pub(crate) enum Mode { Short, Long }",
    "enum Private { Hidden }",
    "pub(crate) struct Row { id: usize }",
    "struct Pair(usize);",
    "pub(crate) fn make(id: usize) -> Row { Row { id } }",
    "fn consume(_: Row) { let _ = Pair(1); }",
    "pub ( self ) fn local_only() {}",
  ].join("\n");
  const root = await createTempProjectRoot("cg-rust-api-", [{ path: "lib.rs", contents }]);
  const index = await buildProjectIndex(root, options);
  const mod = index.byFile.get(fileIdentityKey(path.join(root, "lib.rs")))!;
  const exported = mod.exports.flatMap((entry) => (entry.type === "local" ? [entry.exportedAs] : []));
  expect(exported.sort()).toEqual([
    "Long",
    "Missing",
    "Mode",
    "Parse",
    "Ready",
    "Row",
    "Short",
    "State",
    "make",
    "parse",
  ]);
  const local = (name: string) => mod.locals.find((entry) => entry.localName === name);
  expect(local("Parse")).toMatchObject({ kind: "class", docstring: "Parse a record.\nReturn its state." });
  expect(local("Ready")?.kind).toBe("variable");
  expect(local("parse")?.callable?.arity).toEqual({ minArgs: 1, maxArgs: 1 });
  const graph = await buildSymbolGraphDetailed(index, options);
  const relationships = graph.edges.map(
    ({ from, label, to }) => `${graph.nodes.get(from)?.name} ${label} ${graph.nodes.get(to)?.name}`,
  );
  expect(relationships).toContain("make instantiates Row");
  expect(relationships).toContain("consume calls Pair");
  expect(relationships).not.toContain("consume uses Private");
});

it("links a type used across inline modules but not one used in its declaring module", async () => {
  vi.stubEnv("CODEGRAPH_ENGINE", "rust");

  const contents = ["pub struct Row;", "fn local(_: Row) {}", "mod tests { use super::Row; fn check(_: Row) {} }"].join(
    "\n",
  );
  const root = await createTempProjectRoot("cg-rust-inline-use-", [{ path: "lib.rs", contents }]);
  const index = await buildProjectIndex(root, options);
  const graph = await buildSymbolGraphDetailed(index, options);
  const users = graph.edges.filter(({ label, to }) => label === "uses" && graph.nodes.get(to)?.name === "Row");
  expect(users.map(({ from }) => graph.nodes.get(from)?.name)).toEqual(["check"]);
});

it("edits both spellings of a raw identifier without editing another scope", async () => {
  vi.stubEnv("CODEGRAPH_ENGINE", "rust");

  const file = "src/main.rs";
  const contents = ["fn r#read() {}", "fn main() { read(); r#read(); }", "mod other { fn read() {} }"].join("\n");
  const root = await createTempProjectRoot("cg-rust-raw-", [{ path: file, contents }]);
  const answer = await probeAnswers(root, await coldSnapshot(root, options), {
    uses: [{ file, line: 2, token: "read" }],
    declarations: [{ file, line: 1, token: "r#read" }],
    rename: true,
  });
  expect(answer.gotos).toEqual(["src/main.rs:1:4"]);
  expect(answer.renames[0]).toEqual({
    safe: true,
    sites: ["src/main.rs:1:4", "src/main.rs:2:13", "src/main.rs:2:21"],
  });
});

it("follows a named module import and reports its true origin, with no empty or self edges", async () => {
  vi.stubEnv("CODEGRAPH_ENGINE", "rust");

  const root = await createTempProjectRoot("cg-rust-paths-", [
    { path: "src/main.rs", contents: "mod data; mod caller; extern crate external;" },
    { path: "src/data.rs", contents: "pub mod nested;" },
    { path: "src/data/nested.rs", contents: "pub fn read() {}" },
    { path: "src/caller.rs", contents: "use crate::data::nested;\nfn invoke() { nested::read(); }" },
  ]);
  const index = await buildProjectIndex(root, options);
  const file = normalizePath(path.join(root, "src/caller.rs"));
  expect(await target(index, file, 2, 23)).toBe("nested.rs:1");
  const edges = index.graph.edges;
  expect(edges.find(({ from, to }) => from === file && to.type === "file" && to.path.endsWith("/nested.rs"))?.raw).toBe(
    "crate::data::nested",
  );
  expect(edges.some(({ from, to, raw }) => !raw || (to.type === "file" && from === to.path))).toBe(false);
});

it("keeps Rust facades in reverse dependencies without adding test-only paths or parent cycles", async () => {
  vi.stubEnv("CODEGRAPH_ENGINE", "rust");
  const packageOf = (name: string) => `[package]\nname = "${name}"\nversion = "1.0.0"\nedition = "2021"\n`;
  const source = "use facade::{printer::Color, nested::leaf::Row, relay::row::Row as OtherRow};";
  const root = await createTempProjectRoot("cg-rust-facade-deps-", [
    { path: "app/Cargo.toml", contents: `${packageOf("app")}[dependencies]\nfacade = { path = "../facade" }\n` },
    { path: "app/src/main.rs", contents: "mod consumer;" },
    { path: "app/src/consumer.rs", contents: source },
    {
      path: "facade/Cargo.toml",
      contents: `${packageOf("facade")}[dependencies]\nbackend = { path = "../backend" }\n`,
    },
    { path: "facade/src/lib.rs", contents: "" },
    { path: "facade/src/nested.rs", contents: "pub mod leaf;" },
    { path: "facade/src/nested/leaf.rs", contents: "use crate::nested::leaf; pub struct Row;" },
    { path: "facade/src/relay.rs", contents: "pub use crate::nested::leaf as row;" },
    { path: "backend/Cargo.toml", contents: packageOf("backend") },
    { path: "backend/src/lib.rs", contents: "pub struct Color;" },
  ]);
  const consumer = "app/src/consumer.rs";
  const facade = "facade/src/lib.rs";
  const at = (file: string) => normalizePath(path.join(root, file));
  const extern = "pub extern crate backend as printer;";
  const named = "pub use backend as printer;";
  for (const [forward, inProduction] of [
    [extern, true],
    [named, true],
    [named, false],
    [extern, true],
  ] as const) {
    await fs.writeFile(at(facade), `${forward} pub mod nested; pub mod relay;`);
    await fs.writeFile(at(consumer), inProduction ? source : `#[cfg(test)] mod tests { ${source} }`);
    for (const read of [
      () => buildProjectIndex(root, { ...options, cache: "off" }),
      ...warmBuildsWith(options).map((warm) => () => warm.build(root, { timings: {} })),
      () => REOPENED.build(root, { timings: {} }),
    ]) {
      const index = await read();
      const parents = getReverseDependencies(index.graph, at(facade), { depth: 1 }).map(({ file }) => file);
      expect(parents).toEqual(inProduction ? [at(consumer)] : []);
      expect(fileEdges(root, index).filter((edge) => edge.startsWith(`${consumer} -> `))).toEqual(
        inProduction
          ? [facade, "backend/src/lib.rs", "facade/src/nested.rs", "facade/src/nested/leaf.rs", "facade/src/relay.rs"]
              .sort()
              .map((file) => `${consumer} -> ${file}`)
          : [],
      );
      expect(findDetailedCycles(index.graph)).toEqual([]);
    }
  }
});

it("keeps inline self and super inside their own module", async () => {
  vi.stubEnv("CODEGRAPH_ENGINE", "rust");

  const contents = [
    "fn shared() {}",
    "mod outer {",
    "    fn shared() {}",
    "    mod nested {",
    "        fn run() { super::shared(); }",
    "    }",
    "    fn run() { self::shared(); }",
    "}",
    "mod other { fn test() { self::shared(); } }",
  ].join("\n");
  const root = await createTempProjectRoot("cg-rust-", [{ path: "lib.rs", contents }]);
  const file = normalizePath(path.join(root, "lib.rs"));
  const index = await buildProjectIndex(root, options);
  expect(await target(index, file, 5, 27)).toBe("lib.rs:3");
  expect(await target(index, file, 7, 23)).toBe("lib.rs:3");
  expect(await target(index, file, 9, 32)).toBe("not_found");
});

it("distinguishes named structs from values and parenthesized fields from methods", async () => {
  vi.stubEnv("CODEGRAPH_ENGINE", "rust");

  const contents = [
    "struct render { go: fn() }",
    "fn render() {}",
    "impl render { fn go(&self) {} }",
    "fn run(x: render) {",
    "    render();",
    "    x.go();",
    "    (x.go)();",
    "    let render { go } = x;",
    "    go();",
    "}",
  ].join("\n");
  const root = await createTempProjectRoot("cg-rust-", [{ path: "lib.rs", contents }]);
  const file = normalizePath(path.join(root, "lib.rs"));
  const index = await buildProjectIndex(root, options);
  expect(await target(index, file, 5, 7)).toBe("lib.rs:2");
  expect(await target(index, file, 6, 7)).toBe("lib.rs:3");
  expect(await target(index, file, 7, 8)).toBe("lib.rs:1");
  expect(await target(index, file, 9, 6)).toBe("lib.rs:8");
});

it("resolves a block glob before a file binding without leaking out of the block", async () => {
  vi.stubEnv("CODEGRAPH_ENGINE", "rust");

  const contents = [
    "fn helper() {}",
    "mod tools { pub fn helper() {} }",
    "fn run() {",
    "    helper();",
    "    { use crate::tools::*; helper(); }",
    "    helper();",
    "}",
  ].join("\n");
  const root = await createTempProjectRoot("cg-rust-", [{ path: "lib.rs", contents }]);
  const file = normalizePath(path.join(root, "lib.rs"));
  const index = await buildProjectIndex(root, options);
  expect(await target(index, file, 4, 6)).toBe("lib.rs:1");
  expect(await target(index, file, 5, 29)).toBe("lib.rs:2");
  expect(await target(index, file, 6, 6)).toBe("lib.rs:1");
});

it("reads guarded expressions and paths in alternative patterns without hiding other uses", async () => {
  vi.stubEnv("CODEGRAPH_ENGINE", "rust");

  const contents = [
    "enum Mode { First, Last }",
    "fn read(m: Mode) {",
    "    match m { Mode::First | Mode::Last => {} }",
    '    #[cfg(feature = "extra")]',
    "    consume(Mode::Last);",
    "    let end = Mode::First;",
    "}",
  ].join("\n");
  const root = await createTempProjectRoot("cg-rust-", [{ path: "lib.rs", contents }]);
  const file = normalizePath(path.join(root, "lib.rs"));
  const index = await buildProjectIndex(root, options);
  expect(await target(index, file, 2, 13)).toBe("lib.rs:1");
  expect(await target(index, file, 3, 21)).toBe("lib.rs:1");
  expect(await target(index, file, 3, 30)).toBe("lib.rs:1");
  expect(await target(index, file, 5, 15)).toBe("lib.rs:1");
  expect(await target(index, file, 6, 22)).toBe("lib.rs:1");
});

it("keeps the item when only a derive is conditional, and takes the end of a name for the name", async () => {
  vi.stubEnv("CODEGRAPH_ENGINE", "rust");

  const contents = [
    '#[cfg_attr(feature = "checks", derive(Debug))]',
    "struct Entry;",
    "fn take(items: &[Entry], index: usize) {",
    "    let _ = items[index];",
    "}",
  ].join("\n");
  const root = await createTempProjectRoot("cg-rust-", [{ path: "lib.rs", contents }]);
  const file = normalizePath(path.join(root, "lib.rs"));
  const index = await buildProjectIndex(root, options);
  expect(await target(index, file, 3, 18)).toBe("lib.rs:2");
  expect(await target(index, file, 4, 18)).toBe("lib.rs:3");
  expect(await target(index, file, 4, 19)).toBe("lib.rs:3");
});

it("rechecks the implementation behind a method after trait edits and reopening", async () => {
  vi.stubEnv("CODEGRAPH_ENGINE", "rust");

  const source = "mod model;\nuse model::{View, Row};\nfn read(row: Row) { row.view(); }";
  const model = "pub struct Row;\npub trait View { fn view(&self); }\n";
  const implementation = "impl View for Row { fn view(&self) {} }\n";
  const root = await createTempProjectRoot("cg-rust-impl-", [
    { path: "lib.rs", contents: source },
    { path: "model.rs", contents: model },
  ]);
  const file = normalizePath(path.join(root, "lib.rs"));
  const engineHistory: EngineHistory = { newest: undefined };
  const inspect = async (index: ProjectIndex) =>
    everything(root, index, await buildSymbolGraphDetailed(index, options));
  for (const block of ["", implementation, "", implementation]) {
    await fs.writeFile(path.join(root, "model.rs"), model + block);
    const cold = await buildProjectIndex(root, options);
    expect(await target(cold, file, 3, 25)).toBe(block ? "model.rs:3" : "not_found");
    const expected = await inspect(cold);
    expect(await inspect(await buildDiscoveredProjectIndex(root, options, { engineHistory }))).toEqual(expected);
    for (const mode of ["disk", "reopened"]) {
      const step = await buildProjectIndexIncremental(root, { ...options, cache: "disk" });
      expect(await inspect(step), mode).toEqual(expected);
    }
  }
});

it("suggests paths in attribute arguments without trusting the macro or opening its name", async () => {
  vi.stubEnv("CODEGRAPH_ENGINE", "rust");
  const file = "src/lib.rs";
  const contents = [
    "fn case() {} fn test() {} fn Debug() {}",
    "const Tar: u8 = 1;",
    "enum Kind { Tar }",
    'const DIRS: [&str; 1] = ["a"];',
    "fn validate() {}",
    "mod fixtures { pub fn server(n: u8) -> u8 { n } }",
    "use fixtures::server;",
    "#[cfg(test)]",
    "#[case(server(1), Kind::Tar)]",
    "#[case(DIRS[0])]",
    "fn check(#[case] n: u8) {}",
    "#[derive(Debug)]",
    "struct Args { #[arg(value_parser(validate))] dir: String }",
  ].join("\n");
  const root = await createTempProjectRoot("cg-rust-", [{ path: file, contents }]);
  const uses = [
    { file, line: 9, token: "server" },
    { file, line: 9, token: "Kind" },
    { file, line: 9, token: "Tar" },
    { file, line: 10, token: "DIRS" },
    { file, line: 13, token: "validate" },
  ];
  const snapshot = await coldSnapshot(root, options);
  const probe = {
    uses: [
      ...uses,
      { file, line: 8, token: "test" },
      { file, line: 9, token: "case" },
      { file, line: 12, token: "Debug" },
    ],
    declarations: [
      { file, line: 6, token: "server" },
      { file, line: 3, token: "Tar" },
    ],
    rename: true,
  };
  const answer = await probeAnswers(root, snapshot, probe);
  expect(answer.gotos).toEqual([
    "src/lib.rs:6:23",
    "src/lib.rs:3:6",
    "src/lib.rs:3:13",
    "src/lib.rs:4:7",
    "src/lib.rs:5:4",
    "not_found",
    "not_found",
    "not_found",
  ]);
  for (const site of uses) {
    expect(await goToDefinition(snapshot.index, await requestAt(root, site))).toMatchObject({
      status: "ok",
      provenance: { confidence: "low" },
    });
  }
  for (const list of answer.references) expect(list).toMatchObject({ coverage: "partial" });
  for (const rename of answer.renames) expect(rename).toMatchObject({ safe: false });
  for (const build of [...warmBuildsWith(options), REOPENED]) {
    const warm = await snapshotOf(root, await build.build(root, { timings: {} }));
    expect(await probeAnswers(root, warm, probe)).toEqual(answer);
  }
});

it("suggests paths in a macro replacement without treating the matcher or a method as a use", async () => {
  vi.stubEnv("CODEGRAPH_ENGINE", "rust");
  const file = "lib.rs";
  const contents = [
    "fn new() {}",
    "struct Csv;",
    "impl Csv { fn new() -> Self { Csv } }",
    "macro_rules! make {",
    "    (Csv) => {{",
    "        let mut csv = Csv::new();",
    "        csv.new();",
    "    }};",
    "    () => { fn read() -> Buffer { empty::<Buffer>() } };",
    "}",
    "type Buffer = Vec<Csv>;",
    "fn empty<T: Default>() -> T { T::default() }",
  ].join("\n");
  const root = await createTempProjectRoot("cg-rust-", [{ path: file, contents }]);
  const snapshot = await coldSnapshot(root, options);
  const uses = [
    { file, line: 6, token: "Csv" },
    { file, line: 6, token: "new" },
    { file, line: 5, token: "Csv" },
    { file, line: 7, token: "new" },
    { file, line: 9, token: "Buffer" },
    { file, line: 9, token: "empty" },
    { file, line: 9, token: "Buffer", occurrence: 2 },
  ];
  const answer = await probeAnswers(root, snapshot, {
    uses,
    declarations: [{ file, line: 3, token: "new" }],
    rename: true,
  });
  expect(answer.gotos).toEqual([
    "lib.rs:2:8",
    "lib.rs:3:15",
    "not_found",
    "not_found",
    "lib.rs:11:6",
    "lib.rs:12:4",
    "lib.rs:11:6",
  ]);
  for (const site of [...uses.slice(0, 2), ...uses.slice(4)]) {
    expect(await goToDefinition(snapshot.index, await requestAt(root, site))).toMatchObject({
      status: "ok",
      provenance: { confidence: "low" },
    });
  }
  expect(answer.references).toMatchObject([{ coverage: "partial", sites: ["lib.rs:3:15"] }]);
  expect(answer.renames).toMatchObject([{ safe: false }]);
  expect(answer.calls).toEqual([]);
});

it("suggests an outer variable on the right of a macro label but not the label or an arm binding", async () => {
  vi.stubEnv("CODEGRAPH_ENGINE", "rust");
  const file = "lib.rs";
  const contents = [
    "fn render(title: &str, input: Option<u8>) {",
    "    view! { span title=(title) {} }",
    "    view! { @if let Some(input) = input { (input) } }",
    "    view! { span title=(help) { (title) } }",
    "    select! { result = work() => { let title = result; Event::Done(title) } }",
    "}",
  ].join("\n");
  const root = await createTempProjectRoot("cg-rust-", [{ path: file, contents }]);
  const snapshot = await coldSnapshot(root, options);
  const uses = [
    { file, line: 2, token: "title" },
    { file, line: 2, token: "title", occurrence: 2 },
    { file, line: 3, token: "input", occurrence: 2 },
    { file, line: 3, token: "input", occurrence: 3 },
    { file, line: 4, token: "title", occurrence: 2 },
    { file, line: 5, token: "title", occurrence: 2 },
  ];
  const answer = await probeAnswers(root, snapshot, {
    uses,
    declarations: [{ file, line: 1, token: "title" }],
    rename: true,
  });
  expect(answer.gotos).toEqual(["not_found", "lib.rs:1:11", "lib.rs:1:24", "not_found", "lib.rs:1:11", "not_found"]);
  for (const site of [uses[1]!, uses[2]!, uses[4]!]) {
    expect(await goToDefinition(snapshot.index, await requestAt(root, site))).toMatchObject({
      status: "ok",
      provenance: { confidence: "low" },
    });
  }
  expect(answer.references).toMatchObject([{ coverage: "partial" }]);
  expect(answer.renames).toMatchObject([{ safe: false }]);
});

it("suggests the associated type of the enclosing implementation only when the trait is outside", async () => {
  vi.stubEnv("CODEGRAPH_ENGINE", "rust");
  const file = "lib.rs";
  const contents = [
    "struct Input;",
    "impl std::str::FromStr for Input {",
    "    type Err = ();",
    "    fn from_str(_: &str) -> Result<Self, Self::Err> { loop {} }",
    "}",
    "trait Encode { type Ok; fn encode(self) -> Self::Ok; }",
    "struct Encoder;",
    "impl serde::Serializer for Encoder {",
    "    fn end(self) -> Self::Ok { 1 }",
    "    type Ok = u8;",
    "}",
    "struct Local;",
    "impl Encode for Local {",
    "    type Ok = bool;",
    "    fn encode(self) -> Self::Ok { true }",
    "}",
  ].join("\n");
  const root = await createTempProjectRoot("cg-rust-", [{ path: file, contents }]);
  const snapshot = await coldSnapshot(root, options);
  const probe = {
    uses: [
      { file, line: 4, token: "Err" },
      { file, line: 9, token: "Ok" },
      { file, line: 15, token: "Ok" },
    ],
    declarations: [
      { file, line: 3, token: "Err" },
      { file, line: 10, token: "Ok" },
    ],
    rename: true,
  };
  const answer = await probeAnswers(root, snapshot, probe);
  expect(answer.gotos).toEqual(["lib.rs:3:10", "lib.rs:10:10", "lib.rs:6:21"]);
  for (const [i, site] of probe.uses.entries()) {
    expect(await goToDefinition(snapshot.index, await requestAt(root, site))).toMatchObject({
      status: "ok",
      provenance: { confidence: i === 2 ? "high" : "low" },
    });
  }
  expect(answer.references).toMatchObject([
    { coverage: "partial", sites: ["lib.rs:3:10"] },
    { coverage: "partial", sites: ["lib.rs:10:10"] },
  ]);
  for (const rename of answer.renames) expect(rename).toMatchObject({ safe: false });
  const reopened = await snapshotOf(root, await REOPENED.build(root, { timings: {} }));
  expect(await probeAnswers(root, reopened, probe)).toEqual(answer);
});

it("keeps tuple slot names separate from the type they contain", async () => {
  vi.stubEnv("CODEGRAPH_ENGINE", "rust");

  const contents = ["struct Row;", "struct Pair(Row, Row);", "struct Wrap(Row);"].join("\n");
  const root = await createTempProjectRoot("cg-rust-", [{ path: "lib.rs", contents }]);
  const file = normalizePath(path.join(root, "lib.rs"));
  const index = await buildProjectIndex(root, options);
  expect(await target(index, file, 2, 13)).toBe("lib.rs:1");
  expect(await target(index, file, 2, 18)).toBe("lib.rs:1");
  expect(await target(index, file, 3, 13)).toBe("lib.rs:1");
});
it("resolves repeated super from an inline module through either layout", async () => {
  vi.stubEnv("CODEGRAPH_ENGINE", "rust");

  const root = await createTempProjectRoot("cg-rust-super-", [
    { path: "lib.rs", contents: "mod outer; pub struct Row;" },
    { path: "outer/mod.rs", contents: "pub struct Row; mod checks;" },
    { path: "outer/checks.rs", contents: "mod inner { use super::super::Row as R; fn check(_: R) {} }" },
  ]);
  const index = await buildProjectIndex(root, options);
  const file = normalizePath(path.join(root, "outer/checks.rs"));
  expect(await target(index, file, 1, 31)).toBe("mod.rs:1");
  expect(await target(index, file, 1, 53)).toBe("mod.rs:1");
});

it("reads standard macro expressions, skips labels and marks shadowed macro arguments as possible", async () => {
  vi.stubEnv("CODEGRAPH_ENGINE", "rust");

  const contents = [
    "fn run(value: i32) {",
    "    assert_eq!(value, 2);",
    "    let _ = vec![value; 2];",
    '    let _ = format!("{label}", label = value);',
    "    macro_rules! assert { ($x:ident) => {} }",
    "    assert!(value);",
    "}",
  ].join("\n");
  const root = await createTempProjectRoot("cg-rust-", [{ path: "lib.rs", contents }]);
  const file = normalizePath(path.join(root, "lib.rs"));
  const index = await buildProjectIndex(root, options);
  expect(await target(index, file, 2, 16)).toBe("lib.rs:1");
  expect(await target(index, file, 3, 18)).toBe("lib.rs:1");
  expect(await target(index, file, 4, 32)).toBe("not_found");
  expect(await target(index, file, 4, 40)).toBe("lib.rs:1");
  expect(await target(index, file, 6, 13)).toBe("lib.rs:1");
  const refs = await findReferences(index, { file, line: 1, column: 9 });
  expect(refs.status).toBe("ok");
  if (refs.status !== "ok") return;
  expect(refs.referenceCoverage.state).toBe("partial");
  expect(refs.references.find((ref) => ref.range.start.line === 6)?.provenance?.confidence).toBe("medium");
});

it("separates format labels, escaped braces and ordinary string data from captures", async () => {
  vi.stubEnv("CODEGRAPH_ENGINE", "rust");

  const file = "src/main.rs";
  const contents = [
    '#![recursion_limit = "256"]',
    "fn recursion_limit() {}",
    "fn show(total: u32, title: &str) {",
    '  assert_eq!(title, "Item { total: 1 }");',
    '  println!("{{total}} {title} {total}", title = title);',
    '  let _ = format!("{total}", total = 3);',
    "  dbg!(total);",
    "}",
  ].join("\n");
  const root = await createTempProjectRoot("cg-rust-template-", [{ path: file, contents }]);
  const answer = await probeAnswers(root, await coldSnapshot(root, options), {
    uses: [
      { file, line: 5, token: "total", occurrence: 2 },
      { file, line: 6, token: "total" },
    ],
    declarations: [
      { file, line: 2, token: "recursion_limit" },
      { file, line: 3, token: "total" },
      { file, line: 3, token: "title" },
    ],
    rename: true,
  });
  expect(answer.gotos).toEqual(["src/main.rs:3:9", "not_found"]);
  const sites = [
    ["src/main.rs:2:4"],
    ["src/main.rs:3:9", "src/main.rs:5:32", "src/main.rs:7:8"],
    ["src/main.rs:3:21", "src/main.rs:4:14", "src/main.rs:5:49"],
  ];
  expect(answer.references).toEqual(sites.map((sites) => ({ coverage: "complete", sites })));
  expect(answer.renames).toEqual(sites.map((sites) => ({ safe: true, sites })));
});

it("does not mistake a macro for a local when a glob can also supply macros", async () => {
  vi.stubEnv("CODEGRAPH_ENGINE", "rust");

  const file = "src/main.rs";
  const contents = "fn run() {\n    use other::*;\n    let mut vec = vec![1];\n    vec.push(2);\n}";
  const root = await createTempProjectRoot("cg-rust-macro-glob-", [{ path: file, contents }]);
  const answer = await probeAnswers(root, await coldSnapshot(root, options), {
    uses: [{ file, line: 3, token: "vec", occurrence: 2 }],
    declarations: [{ file, line: 3, token: "vec" }],
    rename: true,
  });
  expect(answer.gotos).toEqual(["not_found"]);
  const sites = ["src/main.rs:3:13", "src/main.rs:4:5"];
  expect(answer.references).toEqual([{ coverage: "complete", sites }]);
  expect(answer.renames).toEqual([{ safe: true, sites }]);
});

it("reads the width of a format as a use, and renames it without its dollar", async () => {
  vi.stubEnv("CODEGRAPH_ENGINE", "rust");

  const file = "src/main.rs";
  const contents = [
    "fn print(width: usize, plain: usize) {",
    '    println!("{plain} {plain:>width$}");',
    "    let _ = plain;",
    "}",
  ].join("\n");
  const root = await createTempProjectRoot("cg-rust-width-", [{ path: file, contents }]);
  const answer = await probeAnswers(root, await coldSnapshot(root, options), {
    uses: [{ file, line: 3, token: "plain" }],
    declarations: [{ file, line: 1, token: "width" }],
    rename: true,
  });
  expect(answer.gotos).toEqual(["src/main.rs:1:24"]);
  const sites = ["src/main.rs:1:10", "src/main.rs:2:31"];
  expect(answer.references).toEqual([{ coverage: "complete", sites }]);
  expect(answer.renames).toEqual([{ safe: true, sites }]);
});

it("reads standard holders and slices but not same-named user types", async () => {
  vi.stubEnv("CODEGRAPH_ENGINE", "rust");

  const contents = [
    "struct Data { key: u8 }",
    "struct Other { key: u8 }",
    "fn test(input: Option<Data>, items: &[Data], boxed: Box<Data>, result: Result<Data, ()>) {",
    "    input.as_ref().unwrap().key;",
    "    if let Some(point) = input { point.key; }",
    "    for item in items { item.key; }",
    "    items[0].key;",
    "    items.first().unwrap().key;",
    "    boxed.key;",
    "    result?.key;",
    "}",
    "mod shadow {",
    "    struct Option<T>(T);",
    "    fn bad(input: Option<super::Data>) { input.unwrap().key; }",
    "}",
  ].join("\n");
  const root = await createTempProjectRoot("cg-rust-", [{ path: "lib.rs", contents }]);
  const file = normalizePath(path.join(root, "lib.rs"));
  const index = await buildProjectIndex(root, options);
  expect(await target(index, file, 4, 29)).toBe("lib.rs:1");
  expect(await target(index, file, 5, 40)).toBe("lib.rs:1");
  expect(await target(index, file, 6, 30)).toBe("lib.rs:1");
  expect(await target(index, file, 7, 14)).toBe("lib.rs:1");
  expect(await target(index, file, 8, 28)).toBe("lib.rs:1");
  expect(await target(index, file, 9, 11)).toBe("lib.rs:1");
  expect(await target(index, file, 10, 13)).toBe("lib.rs:1");
  expect(await target(index, file, 14, 57)).toBe("not_found");
});

it("expands shorthand and format captures but refuses conflicting names and outside contracts", async () => {
  vi.stubEnv("CODEGRAPH_ENGINE", "rust");

  const contents = [
    "fn add(value: i32, taken: i32) -> i32 { value + taken }",
    "struct Row { item: i32 }",
    "fn make(item: i32) -> Row { Row { item } }",
    'fn text(arg: i32) -> String { format!("{arg}") }',
    "trait Load { fn read(&self); }",
    "impl external::Load for Row { fn read(&self) {} }",
    "fn pattern(row: Row) { let Row { ref item } = row; consume(item); }",
  ].join("\n");
  const file = "lib.rs";
  const root = await createTempProjectRoot("cg-rust-edits-", [{ path: file, contents }]);
  const snapshot = await coldSnapshot(root, options);
  const check = async (line: number, token: string, newName = "freshName") => {
    const declarations = [{ file, line, token }];
    const { renames } = await probeAnswers(root, snapshot, { uses: [], declarations, rename: true, newName });
    return renames[0];
  };
  expect(await check(1, "value")).toEqual({ safe: true, sites: ["lib.rs:1:41", "lib.rs:1:8"] });
  expect(await check(1, "value", "taken")).toMatchObject({ safe: false });
  expect(await check(1, "value", "fn")).toMatchObject({ safe: false });
  expect(await check(2, "item")).toMatchObject({ safe: false });
  expect(await check(3, "item")).toMatchObject({ safe: true });
  expect(await check(4, "arg")).toMatchObject({ safe: true });
  expect(await check(6, "read")).toMatchObject({ safe: false });
  expect(await check(7, "item")).toMatchObject({ safe: false });
});

it("follows a written trait result through a try, match or iterator and edits its whole private family", async () => {
  vi.stubEnv("CODEGRAPH_ENGINE", "rust");

  const file = "src/main.rs";
  const records = "src/records.rs";
  const root = await createTempProjectRoot("cg-rust-family-", [
    { path: "Cargo.toml", contents: '[package]\nname = "ledger"\nversion = "0.1.0"\nedition = "2021"\n' },
    {
      path: file,
      contents: [
        "mod records;",
        "use records::{Data, Fetch};",
        "use std::sync::Arc;",
        "fn run(source: Arc<dyn Fetch>) -> Result<u64, records::Fault> {",
        "    let first = source.lookup()?;",
        "    let price = first.price;",
        "    let rows: Vec<Data> = source.rows();",
        "    let total = rows.iter().map(|row| row.price).sum::<u64>();",
        "    match source.lookup() {",
        '        Ok(row) => println!("{} {total}", row.price),',
        '        Err(err) => eprintln!("{}", err.message),',
        "    }",
        "    Ok(price + total)",
        "}",
      ].join("\n"),
    },
    {
      path: records,
      contents: [
        "#[derive(Clone)]",
        "pub struct Data { pub price: u64 }",
        "pub struct Fault { pub message: String }",
        "pub trait Fetch {",
        "    fn rows(&self) -> Vec<Data>;",
        "    fn lookup(&self) -> Result<Data, Fault>;",
        "}",
        "struct Memory { data: Vec<Data> }",
        "impl Fetch for Memory {",
        "    fn rows(&self) -> Vec<Data> { self.data.clone() }",
        "    fn lookup(&self) -> Result<Data, Fault> { self.data.first().cloned().ok_or(Fault { message: String::new() }) }",
        "}",
      ].join("\n"),
    },
  ]);
  const snapshot = await coldSnapshot(root, options);
  const { gotos, renames } = await probeAnswers(root, snapshot, {
    uses: [
      { file, line: 6, token: "price", occurrence: 2 },
      { file, line: 8, token: "price", occurrence: 1 },
      { file, line: 10, token: "price", occurrence: 1 },
      { file, line: 11, token: "message", occurrence: 1 },
      { file, line: 10, token: "total", occurrence: 1 },
    ],
    declarations: [
      { file: records, line: 5, token: "rows" },
      { file, line: 5, token: "first" },
      { file, line: 8, token: "total" },
    ],
    rename: true,
    newName: "updated",
  });
  expect(gotos).toEqual([
    "src/records.rs:2:23",
    "src/records.rs:2:23",
    "src/records.rs:2:23",
    "src/records.rs:3:24",
    "src/main.rs:8:9",
  ]);
  expect(renames).toEqual([
    { safe: true, sites: ["src/main.rs:7:34", "src/records.rs:10:8", "src/records.rs:5:8"] },
    { safe: true, sites: ["src/main.rs:5:9", "src/main.rs:6:17"] },
    { safe: true, sites: ["src/main.rs:10:34", "src/main.rs:13:16", "src/main.rs:8:9"] },
  ]);
});

it("keeps field shorthand, explicitly labeled patterns and tuple constructors distinct on rename", async () => {
  vi.stubEnv("CODEGRAPH_ENGINE", "rust");

  const file = "src/main.rs";
  const contents = [
    "struct Row { item: i32 }",
    "struct Limit(i32);",
    "fn number(row: Row) -> i32 { let Row { item: total } = row; total }",
    "fn other(row: Row) -> i32 { let Row { item } = row; item }",
  ].join("\n");
  const root = await createTempProjectRoot("cg-rust-rename-", [{ path: file, contents }]);
  const snapshot = await coldSnapshot(root, options);
  const field = { file, line: 1, token: "item" };
  const shorthand = { ...field, line: 4 };
  const answer = await probeAnswers(root, snapshot, {
    uses: [shorthand, { ...shorthand, occurrence: 2 }],
    declarations: [field, shorthand],
    rename: false,
  });
  expect(answer.gotos).toEqual(["src/main.rs:4:39", "src/main.rs:4:39"]);
  expect(answer.references).toEqual([
    { coverage: "complete", sites: ["src/main.rs:1:14", "src/main.rs:3:40", "src/main.rs:4:39"] },
    { coverage: "complete", sites: ["src/main.rs:4:39", "src/main.rs:4:53"] },
  ]);
  const rename = async (line: number, token: string, newName = "changed") => {
    const references = await findReferences(snapshot.index, {
      file: path.join(root, file),
      line,
      column: contents.split("\n")[line - 1]!.indexOf(token) + 1,
    });
    if (references.status !== "ok") throw new Error(references.status);
    const preview = await previewRenameInSnapshot(snapshot, { root, handle: symbolId(references.definition), newName });
    return { safe: preview.safe, text: preview.edits.map((edit) => edit.newText).sort() };
  };
  expect(await rename(3, "total")).toEqual({ safe: true, text: ["changed", "changed"] });
  expect(await rename(1, "item")).toEqual({ safe: true, text: ["changed", "changed", "changed: item"] });
  expect(await rename(3, "row", "Limit")).toMatchObject({ safe: false });
  expect(await rename(2, "Limit", "item")).toMatchObject({ safe: false });
  expect(await rename(2, "Limit", "Bound")).toMatchObject({ safe: true });
});
it("resolves literal path attributes and repeated super prefixes without choosing a decoy file", async () => {
  vi.stubEnv("CODEGRAPH_ENGINE", "rust");

  const root = await createTempProjectRoot("cg-rust-path-", [
    {
      path: "src/lib.rs",
      contents: [
        '#[path = "alternate.rs"] mod named;',
        "pub fn send() {}",
        "mod a { pub fn send() {} mod b { use super::super::send as action;",
        "fn call(){ action(); } } }",
        "fn run(){ named::run(); }",
      ].join("\n"),
    },
    { path: "src/alternate.rs", contents: "pub fn run() {}" },
    { path: "src/named.rs", contents: "pub fn run() {}" },
  ]);
  const file = normalizePath(path.join(root, "src/lib.rs"));
  const index = await buildDiscoveredProjectIndex(root, options, {});
  expect(await target(index, file, 4, 12)).toBe("lib.rs:2");
  expect(await target(index, file, 5, 18)).toBe("alternate.rs:1");
});

it("follows a file module inside of an inline one, by its name and by an address", async () => {
  vi.stubEnv("CODEGRAPH_ENGINE", "rust");

  const block = (rest: string): string => `mod block { pub mod leaf; #[path = "own.rs"] pub mod part; ${rest} }`;
  const run = "fn run(){ block::part::ping(); block::leaf::ping(); }";
  const root = await createTempProjectRoot("cg-rust-inline-path-", [
    { path: "Cargo.toml", contents: '[package]\nname="app"\nversion="1.0.0"\n' },
    { path: "src/lib.rs", contents: `mod kit;\n${block("fn go(){ part::ping(); }")}\n${run}` },
    { path: "src/kit.rs", contents: `mod own;\n${block("")}\n${run}` },
    { path: "src/block/own.rs", contents: "pub fn ping() {}" },
    { path: "src/block/leaf.rs", contents: "\npub fn ping() {}" },
    { path: "src/kit/block/own.rs", contents: "\n\npub fn ping() {}" },
    { path: "src/kit/block/leaf.rs", contents: "\n\n\npub fn ping() {}" },
    ...["src/own.rs", "src/part.rs", "src/leaf.rs", "src/kit/own.rs", "src/block/part.rs"].map((decoy) => ({
      path: decoy,
      contents: "\n\n\n\npub fn ping() {}",
    })),
  ]);
  const at = (file: string): string => normalizePath(path.join(root, file));
  const index = await buildDiscoveredProjectIndex(root, options, {});
  const inBlock = `${block("fn go(){ part::ping(); }")}`.lastIndexOf("ping") + 1;
  expect(await target(index, at("src/lib.rs"), 2, inBlock)).toBe("own.rs:1");
  expect(await target(index, at("src/lib.rs"), 3, 25)).toBe("own.rs:1");
  expect(await target(index, at("src/lib.rs"), 3, 46)).toBe("leaf.rs:2");
  expect(await target(index, at("src/kit.rs"), 3, 25)).toBe("own.rs:3");
  expect(await target(index, at("src/kit.rs"), 3, 46)).toBe("leaf.rs:4");
  expect(fileEdges(root, index)).toEqual([
    "src/kit.rs -> src/kit/block/leaf.rs",
    "src/kit.rs -> src/kit/block/own.rs",
    "src/kit.rs -> src/kit/own.rs",
    "src/lib.rs -> src/block/leaf.rs",
    "src/lib.rs -> src/block/own.rs",
    "src/lib.rs -> src/kit.rs",
  ]);
});

it("leaves what only tests need out of the dependencies, and still opens it", async () => {
  vi.stubEnv("CODEGRAPH_ENGINE", "rust");

  const root = await createTempProjectRoot("cg-rust-tests-only-", [
    { path: "Cargo.toml", contents: '[package]\nname="app"\nversion="1.0.0"\n' },
    {
      path: "src/lib.rs",
      contents: "mod kit;\npub mod part;\n#[cfg(test)]\nmod tests;\n#[cfg(test)] pub(crate) mod tool;\npub fn run() {}",
    },
    { path: "src/tests.rs", contents: "use super::run;\nuse crate::tool::make;\nfn it(){ run(); make(); }" },
    { path: "src/tool.rs", contents: "pub fn make() {}" },
    {
      path: "src/kit.rs",
      contents: "use crate::part::Row;\n#[cfg(test)]\nmod tests {\n  use crate::run;\n  fn it(){ run(); }\n}",
    },
    { path: "src/part.rs", contents: "#[cfg(test)] use crate::kit;\npub struct Row;\n#[cfg(unix)] use crate::kit;" },
  ]);
  const at = (file: string): string => normalizePath(path.join(root, file));
  const index = await buildDiscoveredProjectIndex(root, options, {});
  expect(await target(index, at("src/tests.rs"), 3, 10)).toBe("lib.rs:6");
  expect(await target(index, at("src/tests.rs"), 3, 17)).toBe("tool.rs:1");
  expect(await target(index, at("src/kit.rs"), 5, 12)).toBe("lib.rs:6");
  expect(fileEdges(root, index)).toEqual([
    "src/kit.rs -> src/part.rs",
    "src/lib.rs -> src/kit.rs",
    "src/lib.rs -> src/part.rs",
    "src/part.rs -> src/kit.rs",
    "src/tests.rs -> src/lib.rs",
    "src/tests.rs -> src/tool.rs",
  ]);
});

it("keeps a standalone module's own children and does not publish pub(self) to siblings", async () => {
  vi.stubEnv("CODEGRAPH_ENGINE", "rust");

  const root = await createTempProjectRoot("cg-rust-standalone-", [
    { path: "tool.rs", contents: "mod data;\nuse data::{read, internal};\nfn run(){ read(); internal(); }" },
    { path: "data.rs", contents: "pub fn read() {}\npub(self) fn internal() {}" },
  ]);
  const file = normalizePath(path.join(root, "tool.rs"));
  const index = await buildProjectIndex(root, options);
  expect(await target(index, file, 3, 11)).toBe("data.rs:1");
  expect(await target(index, file, 3, 19)).toBe("not_found");
  const answers = await probeAnswers(root, await coldSnapshot(root, options), {
    uses: [],
    declarations: [{ file: "data.rs", line: 2, token: "internal" }],
    rename: true,
  });
  expect(answers.renames[0]).toMatchObject({ safe: false });
});

it("does not give an ignored custom Cargo library's children to a decoy lib.rs", async () => {
  vi.stubEnv("CODEGRAPH_ENGINE", "rust");

  const root = await createTempProjectRoot("cg-rust-hidden-root-", [
    { path: "Cargo.toml", contents: '[package]\nname="app"\nversion="1.0.0"\n[lib]\npath="src/custom.rs"\n' },
    { path: "src/custom.rs", contents: "mod data; fn read() {}" },
    { path: "src/lib.rs", contents: "fn read() {}" },
    { path: "src/data.rs", contents: "fn run(){crate::read();}" },
  ]);
  const file = normalizePath(path.join(root, "src/data.rs"));
  const index = await buildProjectIndex(root, { ...options, discovery: { ignoreGlobs: ["src/custom.rs"] } });
  expect(await target(index, file, 1, 17)).toBe("not_found");
});

it("uses the bound of an impl Trait, as an argument and as a result", async () => {
  vi.stubEnv("CODEGRAPH_ENGINE", "rust");

  const contents = [
    "trait Read { fn contents(&self); }",
    "struct Row; impl Read for Row { fn contents(&self) {} }",
    "fn make() -> impl Read { Row }",
    "fn run(arg: impl Read) { arg.contents(); make().contents(); }",
  ].join("\n");
  const root = await createTempProjectRoot("cg-rust-opaque-", [{ path: "lib.rs", contents }]);
  const file = normalizePath(path.join(root, "lib.rs"));
  const index = await buildProjectIndex(root, options);
  expect(await target(index, file, 4, 30)).toBe("lib.rs:1");
  expect(await target(index, file, 4, 49)).toBe("lib.rs:1");
});

it("moves a module between Cargo roots without choosing one when both declare it", async () => {
  vi.stubEnv("CODEGRAPH_ENGINE", "rust");

  const root = await createTempProjectRoot("cg-rust-roots-", [
    { path: "Cargo.toml", contents: '[package]\nname="app"\nversion="1.0.0"\n' },
    { path: "src/consumer.rs", contents: "fn call(){crate::run();}" },
  ]);
  const file = normalizePath(path.join(root, "src/consumer.rs"));
  const lib = path.join(root, "src/lib.rs");
  const main = path.join(root, "src/main.rs");
  for (const owner of ["lib", "both", "main"]) {
    await fs.writeFile(lib, `pub fn run(){} ${owner === "main" ? "" : "mod consumer;"}`);
    await fs.writeFile(main, `fn run(){} ${owner === "lib" ? "" : '#[path="consumer.rs"] mod other;'}`);
    const index = await buildProjectIndexIncremental(root, { ...options, cache: "disk" });
    const expected = owner === "both" ? "not_found" : `${owner}.rs:1`;
    expect(await target(index, file, 1, 18)).toBe(expected);
    expect(await target(await buildProjectIndex(root, { ...options, cache: "off" }), file, 1, 18)).toBe(expected);
  }
});

it("shows the field of the usual build, and follows a constant in a type argument", async () => {
  vi.stubEnv("CODEGRAPH_ENGINE", "rust");

  const contents = [
    "const N:usize=1; struct Buf<const M:usize>;",
    "struct State { #[cfg(unix)] x:u32, #[cfg(not(unix))] x:u32 }",
    "fn run(a:State,b:Buf<N>){ let _=a.x; }",
  ].join("\n");
  const root = await createTempProjectRoot("cg-rust-conditions-", [{ path: "lib.rs", contents }]);
  const file = normalizePath(path.join(root, "lib.rs"));
  const index = await buildProjectIndex(root, options);
  expect(await target(index, file, 3, 35)).toBe("lib.rs:2");
  expect(await target(index, file, 3, 22)).toBe("lib.rs:1");
});

it("follows the implementation chosen by a trait-qualified call, not an inherent namesake", async () => {
  vi.stubEnv("CODEGRAPH_ENGINE", "rust");

  const contents = [
    "trait Store { fn find(&self, key:&str); }",
    "struct Memory;",
    "impl Store for Memory { fn find(&self, key:&str) {} }",
    "impl Memory { fn find(&self, key:&str) {} }",
    "fn run(store:Memory) {",
    '    Store::find(&store, "a");',
    '    <Memory as Store>::find(&store, "a");',
    '    Memory::find(&store, "a");',
    "}",
  ].join("\n");
  const root = await createTempProjectRoot("cg-rust-trait-call-", [{ path: "lib.rs", contents }]);
  const file = normalizePath(path.join(root, "lib.rs"));
  const index = await buildProjectIndex(root, options);
  expect(await target(index, file, 6, 12)).toBe("lib.rs:3");
  expect(await target(index, file, 7, 24)).toBe("lib.rs:3");
  expect(await target(index, file, 8, 13)).toBe("lib.rs:4");
});

it("retargets super on a moved path and follows only public inline forwards", async () => {
  vi.stubEnv("CODEGRAPH_ENGINE", "rust");

  const child = '#[path="nested/check.rs"] mod check;';
  const root = await createTempProjectRoot("cg-rust-forward-", [
    { path: "nested/check.rs", contents: "fn run(){super::ping();}" },
    { path: "consumer.rs", contents: "fn run(){crate::data::api::send();}" },
  ]);
  const data = path.join(root, "data.rs");
  const lib = path.join(root, "lib.rs");
  for (const moved of [false, true, false]) {
    await fs.writeFile(lib, `mod data; mod consumer; fn ping() {} ${moved ? child : ""}`);
    await fs.writeFile(
      data,
      `pub fn ping() {} pub mod api { ${moved ? "" : "pub "}use super::ping as send; } ${moved ? "" : child}`,
    );
    const index = await buildProjectIndexIncremental(root, { ...options, cache: "disk" });
    expect(await target(index, path.join(root, "nested/check.rs"), 1, 17)).toBe(moved ? "lib.rs:1" : "data.rs:1");
    expect(await target(index, path.join(root, "consumer.rs"), 1, 28)).toBe(moved ? "not_found" : "data.rs:1");
  }
});

it("lists the functions of each build and opens the one of the usual build", async () => {
  vi.stubEnv("CODEGRAPH_ENGINE", "rust");

  const contents = "#[cfg(unix)] pub fn run() {}\n#[cfg(windows)] pub fn run() {}\nfn test(){run();}";
  const root = await createTempProjectRoot("cg-rust-cfg-", [{ path: "lib.rs", contents }]);
  const file = normalizePath(path.join(root, "lib.rs"));
  const index = await buildProjectIndex(root, options);
  const decls = index.byFile.get(fileIdentityKey(file))!.locals.filter((entry) => entry.localName === "run");
  expect(decls.map((entry) => entry.range.start.line)).toEqual([1, 2]);
  expect(await target(index, file, 3, 11)).toBe("lib.rs:1");
  const refs = await findReferences(index, { file, line: 1, column: 21 });
  expect(refs.status === "ok" && refs.referenceCoverage.state).toBe("complete");
});

it("keeps the members of a block's module reachable beside a same-named function", async () => {
  vi.stubEnv("CODEGRAPH_ENGINE", "rust");

  const contents = [
    "fn main() {",
    "    fn same() -> i32 { 1 }",
    "    mod same { pub const K: i32 = 2; }",
    "    let total = same() + same::K;",
    "}",
    "mod other { pub const K: i32 = 0; }",
  ].join("\n");
  const root = await createTempProjectRoot("cg-rust-nested-", [{ path: "main.rs", contents }]);
  const index = await buildProjectIndex(root, options);
  const file = normalizePath(path.join(root, "main.rs"));
  expect(await target(index, file, 4, 17)).toBe("main.rs:2");
  expect(await target(index, file, 4, 26)).toBe("main.rs:3");
  expect(await target(index, file, 4, 32)).toBe("main.rs:3");
  const refs = await findReferences(index, { file, line: 3, column: 26 });
  expect(refs.status === "ok" && refs.references.map((site) => site.range.start.line)).toEqual([3, 4]);
});

it("keeps the file behind mod navigable and its source name addressable but unsafe to rename", async () => {
  vi.stubEnv("CODEGRAPH_ENGINE", "rust");

  const root = await createTempProjectRoot("cg-rust-file-mod-", [
    { path: "main.rs", contents: "mod data;\nfn main() { data::start(); }" },
    { path: "data.rs", contents: "pub fn start() {}" },
  ]);
  const snapshot = await coldSnapshot(root);
  const file = normalizePath(path.join(root, "main.rs"));
  expect(await target(snapshot.index, file, 2, 13)).toBe("data.rs:1");
  const result = await probeAnswers(root, snapshot, {
    uses: [],
    declarations: [{ file: "main.rs", line: 1, token: "data" }],
    rename: true,
  });
  expect(result.references[0]).toMatchObject({ sites: ["main.rs:1:5", "main.rs:2:13"] });
  expect(result.renames[0]).toMatchObject({ safe: false });
});

it("reads a file that no target of the crate has as a root of its own", async () => {
  vi.stubEnv("CODEGRAPH_ENGINE", "rust");

  const root = await createTempProjectRoot("cg-rust-detached-", [
    { path: "Cargo.toml", contents: '[package]\nname="app"\nversion="1.0.0"\n' },
    { path: "main.rs", contents: "mod data;\nfn main() { data::start(); }" },
    { path: "extra.rs", contents: "mod data;\nfn other() { data::start(); }" },
    { path: "data.rs", contents: "pub fn start() {}" },
  ]);
  const index = await buildProjectIndex(root, options);
  const file = normalizePath(path.join(root, "data.rs"));
  const refs = await findReferences(index, { file, line: 1, column: 8 });
  expect(refs.status === "ok" && refs.references.map((site) => path.basename(site.file)).sort()).toEqual([
    "data.rs",
    "extra.rs",
    "main.rs",
  ]);
});

it("renames a public library item within the index but refuses ABI names and unedited doctests", async () => {
  vi.stubEnv("CODEGRAPH_ENGINE", "rust");

  const file = "src/lib.rs";
  const contents = [
    "pub fn start() {}",
    "pub fn run() { start(); }",
    "/// ```rust",
    "/// demo::example();",
    "/// ```",
    "pub fn example() {}",
    'pub extern "C" fn entry() {}',
    "#[no_mangle]",
    "pub fn exported() {}",
    'extern "C" { pub fn foreign(); }',
  ].join("\n");
  const root = await createTempProjectRoot("cg-rust-public-", [
    { path: "Cargo.toml", contents: '[package]\nname = "demo"\nversion = "0.1.0"\nedition = "2021"\n' },
    { path: file, contents },
  ]);
  const answer = await probeAnswers(root, await coldSnapshot(root, options), {
    uses: [],
    declarations: [
      { file, line: 1, token: "start" },
      { file, line: 6, token: "example" },
      { file, line: 7, token: "entry" },
      { file, line: 9, token: "exported" },
      { file, line: 10, token: "foreign" },
    ],
    rename: true,
  });
  expect(answer.renames[0]).toEqual({ safe: true, sites: ["src/lib.rs:1:8", "src/lib.rs:2:16"] });
  expect(answer.renames.slice(1)).toMatchObject([{ safe: false }, { safe: false }, { safe: false }, { safe: false }]);
});

it("lets Debug print renamed variants and fields but preserves names consumed by other derives", async () => {
  vi.stubEnv("CODEGRAPH_ENGINE", "rust");

  const file = "main.rs";
  const contents = [
    "#[derive(Debug)] enum Kind { Heavy { weight: u32 } }",
    "#[derive(Debug, Serialize)] struct Wire { amount: u32 }",
    "#[derive(Deserialize)] struct Input { count: u32 }",
    "#[derive(Custom)] struct Other { size: u32 }",
    'fn main() { let item = Kind::Heavy { weight: 3 }; println!("{:?}", item); }',
    "#[cfg_attr(unix, derive(Debug))] struct Local { color: u32 }",
    "#[cfg_attr(unix, derive(Serialize))] struct Message { quota: u32 }",
  ].join("\n");
  const root = await createTempProjectRoot("cg-rust-debug-", [{ path: file, contents }]);
  const declarations = [
    { file, line: 1, token: "Heavy" },
    { file, line: 1, token: "weight" },
    { file, line: 2, token: "amount" },
    { file, line: 3, token: "count" },
    { file, line: 4, token: "size" },
    { file, line: 6, token: "color" },
    { file, line: 7, token: "quota" },
  ];
  const result = await probeAnswers(root, await coldSnapshot(root, options), { uses: [], declarations, rename: true });
  expect(result.renames).toMatchObject([
    { safe: true, sites: ["main.rs:1:30", "main.rs:5:30"] },
    { safe: true, sites: ["main.rs:1:38", "main.rs:5:38"] },
    { safe: false },
    { safe: false },
    { safe: false },
    { safe: true },
    { safe: false },
  ]);
});

it("checks only glob bindings that can replace the renamed pattern", async () => {
  vi.stubEnv("CODEGRAPH_ENGINE", "rust");

  const file = "consumer.rs";
  const contents = [
    "use super::*;",
    "fn read(value: i32) -> i32 { value }",
    "mod other { use std::io::prelude::*; fn run(input: i32) -> i32 { input } }",
  ].join("\n");
  const root = await createTempProjectRoot("cg-rust-glob-name-", [
    { path: file, contents },
    { path: "lib.rs", contents: "mod consumer;\nmod items;\npub use items::*;\nuse items::CACHE as saved;" },
    {
      path: "items.rs",
      contents: [
        "pub const limit: i32 = 1;",
        "pub static CACHE: i32 = 2;",
        "pub struct Unit;",
        "pub struct Tuple(i32);",
        "pub struct Record { pub n: i32 }",
        "pub fn helper() {}",
      ].join("\n"),
    },
  ]);
  const snapshot = await coldSnapshot(root, options);
  const check = async (newName: string, safe: boolean, line = 2, token = "value") => {
    const declarations = [{ file, line, token }];
    const answer = await probeAnswers(root, snapshot, { uses: [], declarations, rename: true, newName });
    expect(answer.renames[0], newName).toMatchObject({ safe });
  };
  for (const name of ["limit", "CACHE", "saved", "Unit", "Tuple", "read"]) await check(name, false);
  for (const name of ["Record", "helper", "items", "Fresh", "fresh"]) await check(name, true);
  await check("lower", true, 3, "input");
  await check("Upper", false, 3, "input");
});

it("rechecks a pattern rename after adding or removing a constant behind a glob", async () => {
  vi.stubEnv("CODEGRAPH_ENGINE", "rust");

  const file = "consumer.rs";
  const source = "mod consumer;\n";
  const root = await createTempProjectRoot("cg-rust-star-cache-", [
    { path: "lib.rs", contents: source },
    { path: file, contents: "use super::*;\nfn run(value: i32) -> i32 { value }" },
  ]);
  const declarations = [{ file, line: 2, token: "value" }];
  const probe = { uses: [], declarations, rename: true, newName: "limit" };
  for (const build of [...warmBuildsWith(options), REOPENED]) {
    for (const added of [false, true, false]) {
      await fs.writeFile(path.join(root, "lib.rs"), source + (added ? "const limit: i32 = 3;" : ""));
      const cold = await probeAnswers(root, await coldSnapshot(root, options), probe);
      expect(cold.renames[0]).toMatchObject({ safe: !added });
      const warm = await snapshotOf(root, await build.build(root, { timings: {} }));
      expect(await probeAnswers(root, warm, probe), build.name).toEqual(cold);
    }
  }
});

it("keeps super relative to the caller across a prelude glob", async () => {
  vi.stubEnv("CODEGRAPH_ENGINE", "rust");

  const root = await createTempProjectRoot("cg-rust-super-star-", [
    { path: "lib.rs", contents: "mod other; mod app;" },
    { path: "other/mod.rs", contents: "pub mod prelude;\npub fn ping() {}" },
    { path: "other/prelude.rs", contents: "pub fn extra() {}" },
    { path: "app/mod.rs", contents: "mod sub;\npub fn ping() {}" },
    { path: "app/sub.rs", contents: "use crate::other::prelude::*;\nfn run() { extra(); super::ping(); }" },
  ]);
  const ping = { line: 2, token: "ping" };
  const result = await probeAnswers(root, await coldSnapshot(root, options), {
    uses: [{ file: "app/sub.rs", ...ping }],
    declarations: [
      { file: "app/mod.rs", ...ping },
      { file: "other/mod.rs", ...ping },
    ],
    rename: true,
  });
  expect(result.gotos).toEqual(["app/mod.rs:2:8"]);
  expect(result.renames).toEqual([
    { safe: true, sites: ["app/mod.rs:2:8", "app/sub.rs:2:28"] },
    { safe: true, sites: ["other/mod.rs:2:8"] },
  ]);
});

it("keeps fields out of associated calls and trait method edits", async () => {
  vi.stubEnv("CODEGRAPH_ENGINE", "rust");

  const file = "lib.rs";
  const root = await createTempProjectRoot("cg-rust-trait-field-", [
    {
      path: "model.rs",
      contents: [
        "use crate::Read;",
        "pub struct Row { pub get: i32, pub new: i32 }",
        "impl Row { pub fn new() -> Self { Row { get: 3, new: 1 } } }",
        "impl Read for Row { fn get(&self) -> i32 { self.get } }",
      ].join("\n"),
    },
    {
      path: file,
      contents: [
        "mod model; use model::Row;",
        "pub trait Read { fn get(&self) -> i32; }",
        "fn run() -> i32 { Row::new().get() }",
      ].join("\n"),
    },
  ]);
  const result = await probeAnswers(root, await coldSnapshot(root, options), {
    uses: [
      { file, line: 3, token: "new" },
      { file, line: 3, token: "get" },
    ],
    declarations: [
      { file, line: 2, token: "get" },
      { file: "model.rs", line: 3, token: "new" },
    ],
    rename: true,
  });
  expect(result.gotos).toEqual(["model.rs:3:19", "model.rs:4:24"]);
  expect(result.renames).toEqual([
    { safe: true, sites: ["lib.rs:2:21", "lib.rs:3:30", "model.rs:4:24"] },
    { safe: true, sites: ["lib.rs:3:24", "model.rs:3:19"] },
  ]);
});

it("only selects the trait visible at each call, including a default and a block import", async () => {
  vi.stubEnv("CODEGRAPH_ENGINE", "rust");

  const file = "lib.rs";
  const root = await createTempProjectRoot("cg-rust-visible-trait-", [
    {
      path: "model.rs",
      contents: [
        "pub struct Row;",
        "pub trait Read { fn get(&self) -> i32; }",
        "impl Read for Row { fn get(&self) -> i32 { 1 } }",
      ].join("\n"),
    },
    {
      path: file,
      contents: [
        "mod model; use model::Row;",
        "trait Local { fn get(&self) -> i32 { 2 } }",
        "impl Local for Row {}",
        "fn first() -> i32 { Row.get() }",
        "mod inner {",
        "    pub fn second() -> i32 { use crate::model::*; Row.get() }",
        "    pub fn third() -> i32 { use crate::model::{Read as _, Row}; Row.get() }",
        "}",
      ].join("\n"),
    },
  ]);
  const result = await probeAnswers(root, await coldSnapshot(root, options), {
    uses: [4, 6, 7].map((line) => ({ file, line, token: "get" })),
    declarations: [{ file: "model.rs", line: 2, token: "get" }],
    rename: true,
  });
  expect(result.gotos).toEqual(["lib.rs:2:18", "model.rs:3:24", "model.rs:3:24"]);
  expect(result.renames).toEqual([
    { safe: true, sites: ["lib.rs:6:55", "lib.rs:7:69", "model.rs:2:21", "model.rs:3:24"] },
  ]);
});

it("renames a trait method in conditional implementations as well, and not without a specialized one", async () => {
  vi.stubEnv("CODEGRAPH_ENGINE", "rust");

  const file = "lib.rs";
  const contents = [
    "trait Run { fn run(&self); }",
    "struct Wrap<T>(T);",
    "impl Run for Wrap<i32> { fn run(&self) {} }",
    "impl Run for Box<u32> { fn run(&self) {} }",
    "impl Run for (i32,i32) { fn run(&self) {} }",
    "impl Run for &[u32] { fn run(&self) {} }",
    "trait Read { fn read(&self); }",
    "#[cfg(unix)] impl Read for i32 { fn read(&self) {} }",
    "#[cfg(not(unix))] impl Read for i32 { fn read(&self) {} }",
  ].join("\n");
  const root = await createTempProjectRoot("cg-rust-specialized-", [{ path: file, contents }]);
  const result = await probeAnswers(root, await coldSnapshot(root, options), {
    uses: [],
    declarations: [
      { file, line: 1, token: "run" },
      { file, line: 7, token: "read" },
    ],
    rename: true,
  });
  const read = ["lib.rs:7:17", "lib.rs:8:37", "lib.rs:9:42"];
  expect(result.renames).toMatchObject([{ safe: false }, { safe: true, sites: read }]);
});

it("opens a name that one glob brings, and none that two globs bring", async () => {
  vi.stubEnv("CODEGRAPH_ENGINE", "rust");
  const run = "fn run() -> i32 { shared() }\n";
  const root = await createTempProjectRoot("cg-rust-two-globs-", [
    { path: "lib.rs", contents: "mod left; mod right; mod one; mod two; mod decoy;\n" },
    { path: "left.rs", contents: "pub fn shared() -> i32 { 1 }\n" },
    { path: "right.rs", contents: "pub fn shared() -> i32 { 2 }\n" },
    { path: "one.rs", contents: `use crate::left::*;\n${run}` },
    { path: "two.rs", contents: `use crate::left::*;\nuse crate::right::*;\n${run}` },
    { path: "decoy.rs", contents: `fn shared() -> i32 { 3 }\n${run}` },
  ]);
  const at = (file: string): string => normalizePath(path.join(root, file));
  const index = await buildProjectIndex(root, options);
  expect(await target(index, at("one.rs"), 2, 19)).toBe("left.rs:1");
  expect(await target(index, at("two.rs"), 3, 19)).toBe("not_found");
  expect(await target(index, at("decoy.rs"), 2, 19)).toBe("decoy.rs:1");

  const uses = await findReferences(index, { file: at("left.rs"), line: 1, column: 8 });
  if (uses.status !== "ok") throw new Error(uses.reason);
  expect(uses.referenceCoverage.state).toBe("partial");
  const places = uses.references.map(({ file, range }) => `${path.basename(file)}:${range.start.line}`);
  expect(places.sort()).toEqual(["left.rs:1", "one.rs:2"]);
});

it.each(["pub(crate)", "pub(super)", "pub(in crate)"])(
  "checks %s collisions through glob forwards",
  async (visibility) => {
    vi.stubEnv("CODEGRAPH_ENGINE", "rust");

    const root = await createTempProjectRoot("cg-rust-export-collision-", [
      { path: "lib.rs", contents: "mod a; mod b; mod hub;\nfn run() { hub::one(); hub::two(); }" },
      { path: "a.rs", contents: `${visibility} fn one() {}` },
      { path: "b.rs", contents: `${visibility} fn two() {}` },
      { path: "hub.rs", contents: `${visibility} use crate::a::*;\n${visibility} use crate::b::*;` },
    ]);
    const snapshot = await coldSnapshot(root, options);
    const probe = { uses: [], declarations: [{ file: "a.rs", line: 1, token: "one" }], rename: true };
    expect((await probeAnswers(root, snapshot, { ...probe, newName: "two" })).renames[0]).toMatchObject({
      safe: false,
    });
    expect((await probeAnswers(root, snapshot, { ...probe, newName: "another" })).renames[0]).toMatchObject({
      safe: true,
    });
  },
);

it("separates constructor patterns and associated bindings from the names they resemble", async () => {
  vi.stubEnv("CODEGRAPH_ENGINE", "rust");

  const file = "lib.rs";
  const contents = [
    "fn residual(None: Option<std::convert::Infallible>) -> Option<i32> { None }",
    "trait Fold<Item> {",
    "    fn consume<I: IntoIterator<Item = Item>>(input: I);",
    "}",
    "struct Buf<const M: usize>;",
    "impl<const N: usize> Buf<N> { fn new() -> Buf<N> { Buf } }",
  ].join("\n");
  const root = await createTempProjectRoot("cg-rust-generic-roles-", [{ path: file, contents }]);
  const answer = await probeAnswers(root, await coldSnapshot(root, options), {
    uses: [
      { file, line: 1, token: "None" },
      { file, line: 1, token: "None", occurrence: 2 },
      { file, line: 3, token: "Item" },
      { file, line: 3, token: "Item", occurrence: 2 },
      { file, line: 6, token: "N", occurrence: 2 },
      { file, line: 6, token: "N", occurrence: 3 },
    ],
    declarations: [
      { file, line: 2, token: "Item" },
      { file, line: 6, token: "N" },
    ],
    rename: false,
  });
  expect(answer.gotos).toEqual(["not_found", "not_found", "not_found", "lib.rs:2:12", "lib.rs:6:12", "lib.rs:6:12"]);
  expect(answer.references[0]).toMatchObject({ sites: ["lib.rs:2:12", "lib.rs:3:39"] });
  expect(answer.references[1]).toEqual({ coverage: "complete", sites: ["lib.rs:6:12", "lib.rs:6:26", "lib.rs:6:47"] });
});

it("collects a block alias without editing it, and leaves implicit operators open", async () => {
  vi.stubEnv("CODEGRAPH_ENGINE", "rust");

  const file = "lib.rs";
  const contents = [
    "enum Cause { Bad }",
    "fn use_it() { use Cause as C; let _ = C::Bad; }",
    "struct Count(i32);",
    "impl std::ops::SubAssign for Count { fn sub_assign(&mut self, rhs: Self) { self.0 -= rhs.0; } }",
    "fn change(mut value: Count) { value -= Count(1); }",
  ].join("\n");
  const root = await createTempProjectRoot("cg-rust-alias-operators-", [{ path: file, contents }]);
  const answer = await probeAnswers(root, await coldSnapshot(root, options), {
    uses: [{ file, line: 2, token: "C", occurrence: 3 }],
    declarations: [
      { file, line: 1, token: "Cause" },
      { file, line: 4, token: "sub_assign" },
    ],
    rename: true,
  });
  expect(answer.gotos).toEqual(["lib.rs:1:6"]);
  expect(answer.references[0]).toMatchObject({ sites: ["lib.rs:1:6", "lib.rs:2:19", "lib.rs:2:28", "lib.rs:2:39"] });
  expect(answer.renames[0]).toEqual({ safe: true, sites: ["lib.rs:1:6", "lib.rs:2:19"] });
  expect(answer.references[1]).toMatchObject({ coverage: "partial" });
  expect(answer.renames[1]).toMatchObject({ safe: false });
});

it.each([
  ["tests", "autotests"],
  ["examples", "autoexamples"],
  ["benches", "autobenches"],
  ["src/bin", "autobins"],
])("treats a file in %s as a Cargo root unless the package disables %s", async (dir, option) => {
  vi.stubEnv("CODEGRAPH_ENGINE", "rust");

  const file = dir + "/sample.rs";
  const manifest = '[package]\nname = "shop"\nversion = "0.1.0"\nedition = "2021"\n';
  const root = await createTempProjectRoot("cg-rust-discover-", [
    { path: "Cargo.toml", contents: manifest },
    { path: "src/lib.rs", contents: "pub fn answer() {}" },
    { path: file, contents: "fn answer() {}\nfn test() { crate::answer(); }" },
  ]);
  for (const build of [...warmBuildsWith(options), REOPENED]) {
    for (const enabled of [true, false, true]) {
      await fs.writeFile(path.join(root, "Cargo.toml"), manifest + option + " = " + String(enabled));
      const probe = { uses: [{ file, line: 2, token: "answer" }], declarations: [], rename: false };
      const cold = await probeAnswers(root, await coldSnapshot(root, options), probe);
      expect(cold.gotos).toEqual([enabled ? file + ":1:4" : "not_found"]);
      expect(await probeAnswers(root, await snapshotOf(root, await build.build(root, { timings: {} })), probe)).toEqual(
        cold,
      );
    }
  }
});

it("keeps ordinary reads around cfg statements, block globs and debug assertions", async () => {
  vi.stubEnv("CODEGRAPH_ENGINE", "rust");

  const file = "lib.rs";
  const contents = [
    "mod left { pub const INC: i32 = 1; }",
    "mod right { pub const STEP: i32 = 2; }",
    "#[cfg_attr(unix, allow(unused_variables))]",
    "fn check(input: i32) {",
    "    use left::*; use right::*;",
    "    #[cfg(unix)] let extra = input;",
    "    let total = input + INC + STEP;",
    "    debug_assert_eq!(total, INC);",
    "    debug_assert_ne!(total, STEP);",
    "}",
  ].join("\n");
  const root = await createTempProjectRoot("cg-rust-cfg-let-", [{ path: file, contents }]);
  const answer = await probeAnswers(root, await coldSnapshot(root, options), {
    uses: ["input", "INC", "STEP"].map((token) => ({ file, line: 7, token })),
    declarations: [{ file, line: 7, token: "total" }],
    rename: true,
  });
  expect(answer.gotos).toEqual(["lib.rs:4:10", "lib.rs:1:22", "lib.rs:2:23"]);
  expect(answer.renames).toEqual([{ safe: true, sites: ["lib.rs:7:9", "lib.rs:8:22", "lib.rs:9:22"] }]);
});

it("binds both sides of an alternative to the arm, not to the outer name", async () => {
  vi.stubEnv("CODEGRAPH_ENGINE", "rust");

  const file = "lib.rs";
  const contents = [
    "enum E { A(u32), B(u32), C }",
    "fn read(e: E, val: u32) -> u32 {",
    "    match e { E::A(val) | E::B(val) => val, E::C => val }",
    "}",
  ].join("\n");
  const root = await createTempProjectRoot("cg-rust-or-", [{ path: file, contents }]);
  const answer = await probeAnswers(root, await coldSnapshot(root, options), {
    uses: [2, 3, 4].map((occurrence) => ({ file, line: 3, token: "val", occurrence })),
    declarations: [{ file, line: 3, token: "val" }],
    rename: true,
  });
  expect(answer.gotos).toEqual(["lib.rs:3:20", "lib.rs:3:20", "lib.rs:2:15"]);
  expect(answer.renames).toEqual([{ safe: true, sites: ["lib.rs:3:20", "lib.rs:3:32", "lib.rs:3:40"] }]);
});

it("follows a public inline star and a private parent item from its child", async () => {
  vi.stubEnv("CODEGRAPH_ENGINE", "rust");

  const file = "lib.rs";
  const root = await createTempProjectRoot("cg-rust-inline-star-", [
    {
      path: file,
      contents:
        "mod facade { mod inner { pub fn one() {} } pub use self::inner::*; }\nfn run() { facade::one(); }\nmod holder;",
    },
    { path: "holder.rs", contents: "pub(self) fn secret() {}\nmod child;" },
    { path: "holder/child.rs", contents: "fn run() { super::secret(); }" },
  ]);
  const answer = await probeAnswers(root, await coldSnapshot(root, options), {
    uses: [
      { file, line: 2, token: "one" },
      { file: "holder/child.rs", line: 1, token: "secret" },
    ],
    declarations: [{ file, line: 1, token: "one" }],
    rename: true,
  });
  expect(answer.gotos).toEqual(["lib.rs:1:33", "holder.rs:1:14"]);
  expect(answer.renames).toEqual([{ safe: true, sites: ["lib.rs:1:33", "lib.rs:2:20"] }]);
});

it("shows a conditional destructuring binding of the usual build before the outer variable", async () => {
  vi.stubEnv("CODEGRAPH_ENGINE", "rust");

  const contents = "fn run(x: i32, y: i32) {\n    #[cfg(unix)] let (x, _) = (1, y);\n    consume(x, y);\n}";
  const root = await createTempProjectRoot("cg-rust-cfg-pattern-", [{ path: "lib.rs", contents }]);
  const file = normalizePath(path.join(root, "lib.rs"));
  const index = await buildProjectIndex(root, options);
  expect(await target(index, file, 3, 13)).toBe("lib.rs:2");
  expect(await target(index, file, 3, 16)).toBe("lib.rs:1");
});

it("reads the body of a conditional function but does not choose a same-named primitive module", async () => {
  vi.stubEnv("CODEGRAPH_ENGINE", "rust");

  const file = "lib.rs";
  const contents = [
    "mod extras { pub mod str {} pub fn read() {} }",
    "use extras::*;",
    "#[cfg(unix)] fn run(arg: u32) { read(); consume(arg); }",
    "fn other() { read(); let f = str::to_owned; }",
  ].join("\n");
  const root = await createTempProjectRoot("cg-rust-cfg-item-", [{ path: file, contents }]);
  const answer = await probeAnswers(root, await coldSnapshot(root, options), {
    uses: [
      { file, line: 4, token: "str" },
      { file, line: 4, token: "read" },
      { file, line: 3, token: "arg", occurrence: 2 },
      { file, line: 3, token: "read" },
    ],
    declarations: [{ file, line: 1, token: "read" }],
    rename: true,
  });
  expect(answer.gotos).toEqual(["not_found", "lib.rs:1:36", "lib.rs:3:21", "lib.rs:1:36"]);
  expect(answer.references[0]).toMatchObject({ sites: ["lib.rs:1:36", "lib.rs:3:33", "lib.rs:4:14"] });
});

it("reads a block and a method that only some builds have", async () => {
  vi.stubEnv("CODEGRAPH_ENGINE", "rust");

  const file = "lib.rs";
  const contents = [
    "fn limit() {}",
    "fn choose() { #[cfg(unix)] { let limit = 1; read(limit); } limit(); }",
    "struct Row;",
    "impl Row { #[cfg(unix)] fn show(&self) { read(self); } }",
  ].join("\n");
  const root = await createTempProjectRoot("cg-rust-guarded-block-", [{ path: file, contents }]);
  const answer = await probeAnswers(root, await coldSnapshot(root, options), {
    uses: [
      { file, line: 2, token: "limit", occurrence: 2 },
      { file, line: 2, token: "limit", occurrence: 3 },
      { file, line: 4, token: "self", occurrence: 2 },
    ],
    declarations: [{ file, line: 1, token: "limit" }],
    rename: true,
  });
  expect(answer.gotos).toEqual(["lib.rs:2:34", "lib.rs:1:4", "lib.rs:4:34"]);
  const sites = ["lib.rs:1:4", "lib.rs:2:60"];
  expect(answer.references).toEqual([{ coverage: "complete", sites }]);
  expect(answer.renames).toEqual([{ safe: true, sites }]);
});

it("visits a trait family once when renaming across 150 and 300 implementations", async () => {
  vi.stubEnv("CODEGRAPH_ENGINE", "rust");

  async function work(count: number) {
    const implementations = Array.from(
      { length: count },
      (_, i) => `struct S${i}; impl Worker for S${i} { fn work(&self) {} } fn run${i}() { S${i}.work(); }`,
    );
    const contents = ["trait Worker { fn work(&self); }", ...implementations].join("\n");
    const root = await createTempProjectRoot("cg-rust-rename-cost-", [{ path: "lib.rs", contents }]);
    const snapshot = await coldSnapshot(root, options);
    const generation = engineViewOf(snapshot.index)!.generation;
    const calls = vi.spyOn(generation, "references");
    try {
      const file = normalizePath(path.join(root, "lib.rs"));
      const declared = await goToDefinition(snapshot.index, { file, line: 1, column: 19 });
      if (declared.status !== "ok") throw new Error(declared.reason);
      const rename = await previewRenameInSnapshot(snapshot, {
        root,
        handle: symbolId(declared.definition),
        newName: "compute",
        maxEdits: 10_000,
      });
      expect(rename.unsafeSites).toEqual([]);
      expect(rename.safe).toBe(true);
      expect(rename.edits).toHaveLength(2 * count + 1);
      return calls.mock.results.reduce((seen, result) => {
        if (result.type !== "return") throw new Error("No reference answer");
        return seen + result.value.sites.length + result.value.twins.length;
      }, 0);
    } finally {
      calls.mockRestore();
    }
  }
  const small = await work(150);
  expect(small).toBeGreaterThan(150);
  expect(await work(300)).toBeLessThanOrEqual(2 * small);
});

it("reads nested standard macro arguments and keeps a matches guard in its own arm", async () => {
  vi.stubEnv("CODEGRAPH_ENGINE", "rust");

  const file = "lib.rs";
  const contents = [
    "enum Choice { Ready(i32), Other }",
    "fn f(value: Choice, x: i32) {",
    "  assert!(matches!(value, Choice::Ready(x) if x > 0,));",
    "  assert_eq!(vec![vec![x]], vec![]);",
    "  consume(x);",
    "}",
  ].join("\n");
  const root = await createTempProjectRoot("cg-rust-fragments-", [{ path: file, contents }]);
  const answer = await probeAnswers(root, await coldSnapshot(root, options), {
    uses: [
      { file, line: 3, token: "value" },
      { file, line: 3, token: "Ready" },
      { file, line: 3, token: "x", occurrence: 2 },
      { file, line: 4, token: "x" },
      { file, line: 5, token: "x" },
    ],
    declarations: [{ file, line: 2, token: "x" }],
    rename: true,
  });
  expect(answer.gotos).toEqual(["lib.rs:2:6", "lib.rs:1:15", "lib.rs:3:41", "lib.rs:2:21", "lib.rs:2:21"]);
  expect(answer.references[0]).toMatchObject({ sites: ["lib.rs:2:21", "lib.rs:4:24", "lib.rs:5:11"] });
});

it("offers a possible use inside an unread macro, not a label, macro name, metavariable or out-of-scope binding", async () => {
  vi.stubEnv("CODEGRAPH_ENGINE", "rust");

  const contents = [
    "fn visit(x: i32) {",
    "  custom!(x, |x: i32| x, x);",
    "  custom!(x: x, x!(), $x, missing);",
    "  custom!(x => x);",
    "  consume(x);",
    "}",
  ].join("\n");
  const root = await createTempProjectRoot("cg-rust-macro-hints-", [{ path: "lib.rs", contents }]);
  const file = normalizePath(path.join(root, "lib.rs"));
  const probe = {
    uses: [
      { file: "lib.rs", line: 2, token: "x", occurrence: 3 },
      { file: "lib.rs", line: 2, token: "x", occurrence: 4 },
      { file: "lib.rs", line: 3, token: "x", occurrence: 2 },
      // An arm of its own can bind the name.
      { file: "lib.rs", line: 4, token: "x", occurrence: 2 },
    ],
    declarations: [{ file: "lib.rs", line: 1, token: "x" }],
    rename: true,
  };

  const snap = await coldSnapshot(root, options);
  const answer = await probeAnswers(root, snap, probe);
  expect(answer.gotos).toEqual(["lib.rs:2:15", "lib.rs:1:10", "lib.rs:1:10", "not_found"]);
  expect(answer.references[0]).toMatchObject({
    coverage: "partial",
    sites: ["lib.rs:1:10", "lib.rs:2:11", "lib.rs:2:26", "lib.rs:3:14", "lib.rs:5:11"],
  });
  expect(answer.renames[0]).toMatchObject({ safe: false });
  expect(await goToDefinition(snap.index, { file, line: 2, column: 11 })).toMatchObject({
    status: "ok",
    provenance: { confidence: "medium" },
  });
  for (const column of [11, 17, 24, 27]) expect(await target(snap.index, file, 3, column)).toBe("not_found");
  for (const build of [...warmBuildsWith(options), REOPENED]) {
    expect(await probeAnswers(root, await snapshotOf(root, await build.build(root, { timings: {} })), probe)).toEqual(
      answer,
    );
  }
});

it("keeps a constant in a macro closure separate from a visible constant", async () => {
  vi.stubEnv("CODEGRAPH_ENGINE", "rust");

  const file = "lib.rs";
  const contents = [
    "const LIMIT: usize = 4;",
    "custom!(run, || {",
    "    const LIMIT: usize = 2;",
    "    consume(LIMIT);",
    "});",
    "fn elsewhere() { consume(LIMIT); }",
  ].join("\n");
  const root = await createTempProjectRoot("cg-rust-macro-constant-", [{ path: file, contents }]);
  const answer = await probeAnswers(root, await coldSnapshot(root, options), {
    uses: [4, 6].map((line) => ({ file, line, token: "LIMIT" })),
    declarations: [{ file, line: 1, token: "LIMIT" }],
    rename: false,
  });
  expect(answer.gotos).toEqual(["lib.rs:3:11", "lib.rs:1:7"]);
  expect(answer.references[0]).toMatchObject({ sites: ["lib.rs:1:7", "lib.rs:6:26"] });
});

it("links a case that a pattern names, and the methods of a type inside a function", async () => {
  vi.stubEnv("CODEGRAPH_ENGINE", "rust");

  const kinds = "pub enum Kind { Utf8 { pos: u32 }, Plain }\npub struct Utf8 { pub pos: u32 }";
  const user = [
    "use crate::kinds::Kind;",
    "pub fn read(it: &Kind) -> u32 { match it { Kind::Utf8 { pos } => *pos, Kind::Plain => 0 } }",
    "pub fn outer() {",
    "    struct Guard;",
    "    impl Guard { fn get(&self) {} }",
    "    impl Drop for Guard { fn drop(&mut self) {} }",
    "    Guard.get();",
    "}",
  ].join("\n");
  const root = await createTempProjectRoot("cg-rust-graph-cases-", [
    { path: "Cargo.toml", contents: '[package]\nname = "app"\nversion = "1.0.0"\nedition = "2021"\n' },
    { path: "src/lib.rs", contents: "mod kinds;\nmod user;" },
    { path: "src/kinds.rs", contents: kinds },
    { path: "src/user.rs", contents: user },
  ]);
  const graph = await buildSymbolGraphDetailed(await buildProjectIndex(root, options), { logLevel: "silent" });
  const edges = graph.edges.map(({ from, label, to }) => `${path.basename(from)} ${label} ${path.basename(to)}`);
  const at = (file: string, text: string, name: string, before: string) =>
    `${file}::${name}::${text.indexOf(before) + before.length}`;
  const read = at("user.rs", user, "read", "pub fn ");
  const guard = at("user.rs", user, "Guard", "struct ");
  expect(edges).toContain(`${read} uses ${at("kinds.rs", kinds, "Utf8", "Kind { ")}`);
  expect(edges).not.toContain(`${read} uses ${at("kinds.rs", kinds, "Utf8", "pub struct ")}`);
  expect(edges).toContain(`${at("user.rs", user, "get", "impl Guard { fn ")} member_of ${guard}`);
  expect(edges).toContain(`${at("user.rs", user, "drop", "for Guard { fn ")} member_of ${guard}`);
});

it("links each Rust glob to its own items, including re-exports, across edits", async () => {
  vi.stubEnv("CODEGRAPH_ENGINE", "rust");

  const root = await createTempProjectRoot("cg-rust-glob-graph-", [
    { path: "lib.rs", contents: "mod data; mod facade; mod use_it; mod cases;" },
    { path: "facade.rs", contents: "pub use crate::data::*;" },
    { path: "data.rs", contents: "pub enum Mode { On, Off } pub fn run() {} fn private() {}" },
    { path: "use_it.rs", contents: "use crate::facade::*; fn call() { run(); }" },
    { path: "cases.rs", contents: "use crate::data::Mode::*; fn pick() { let _ = On; }" },
  ]);
  const imports = async (index: ProjectIndex) => {
    const graph = await buildSymbolGraphDetailed(index, options);
    return graph.edges
      .flatMap(({ from, to }) => {
        const importing = graph.nodes.get(from);
        if (importing?.kind !== "import") return [];
        const imported = graph.nodes.get(to)!;
        return [`${path.basename(importing.file)}:${imported.name}:${path.basename(imported.file)}`];
      })
      .sort();
  };
  const index = await buildProjectIndex(root, { ...options, cache: "disk" });
  const keep = ["cases.rs:Off:data.rs", "cases.rs:On:data.rs", "facade.rs:Mode:data.rs", "use_it.rs:Mode:data.rs"];
  const expected = (name: string) => [...keep, `facade.rs:${name}:data.rs`, `use_it.rs:${name}:data.rs`].sort();
  expect(await imports(index)).toEqual(expected("run"));
  await fs.writeFile(path.join(root, "data.rs"), "pub enum Mode { On, Off } pub fn next() {} fn private() {}");
  for (const { build } of [...warmBuildsWith(options), REOPENED]) {
    expect(await imports(await build(root, { timings: {} }))).toEqual(expected("next"));
  }
});
