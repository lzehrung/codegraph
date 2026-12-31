/**
 * The Rust engine behind its internal switch, through the real addon and the public calls: one index with the files of
 * both engines, old generations beside new ones, and a rename preview.
 */
import fsp from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { previewRenameInSnapshot } from "../src/agent/rename-preview.js";
import { createAgentSession, type AgentProjectSnapshot, type AgentSession } from "../src/agent/session.js";
import { selectEngine } from "../src/engine/selection.js";
import { engineFileOf, engineViewOf } from "../src/engine/view.js";
import { defNodeId } from "../src/graphs/symbol-graph.js";
import {
  buildProjectIndex,
  buildProjectIndexFromFiles,
  buildSymbolGraphDetailed,
  findReferences,
  goToDefinition,
  type BuildOptions,
  type FindReferencesResult,
  type ModuleIndex,
  type ProjectIndex,
  type Range,
  type SymbolDef,
} from "../src/index.js";
import { findCallerContexts } from "../src/indexer/call-hierarchy.js";
import { findUsageReferences } from "../src/indexer/navigation.js";
import { StaleQuerySourceError } from "../src/indexer/parsed-cache.js";
import { fileIdentityKey, normalizePath } from "../src/util/paths.js";
import { createTempProjectRoot } from "./helpers/filesystem.js";

const BUILD: BuildOptions = { cache: "disk", threads: 2, useNativeWorkers: false, logLevel: "silent" };

const MAIN = `package main

import "example.com/store"

func compute(n int) int { return n }

func main() {
	compute := compute(2)
	println(compute)
	größe := store.Open("a"); größe.Close()
	item := größe.Read()
	println(item.Name, platform())
}
`;

const STORE = `package store

type Item struct{ Name string }

type base struct{}

func (b *base) Close() error { return nil }

type Store struct {
	base
	items []Item
}

func Open(name string) *Store { return &Store{} }

func (s *Store) Read() (value Item) {
	value, err := first(s)
	if err != nil {
		panic(err)
	}
	return value
}

func first(s *Store) (Item, error) { return s.items[0], nil }
`.replaceAll("\n", "\r\n");

/** The same names in a package that nothing imports. */
const DECOY = `package decoy

type Item struct{ Name string }

type Store struct{}

func (s *Store) Close() error { return nil }

func (s *Store) Read() Item { return Item{} }

func Open(name string) *Store { return &Store{} }
`;

const WORKSPACE = "go 1.22\n\nuse (\n\t./app\n\t./store\n)\n";

const FILES: Readonly<Record<string, string>> = {
  "go.work": WORKSPACE,
  "app/go.mod": "module example.com/app\n\ngo 1.22\n",
  "app/main.go": MAIN,
  "app/platform_fast.go": '//go:build fast\n\npackage main\n\nfunc platform() string { return "fast" }\n',
  "app/platform_slow.go": '//go:build !fast\n\npackage main\n\nfunc platform() string { return "slow" }\n',
  "store/go.mod": "module example.com/store\n\ngo 1.22\n",
  "store/store.go": STORE,
  "store/decoy/decoy.go": DECOY,
  "decoy/go.mod": "module example.com/store\n\ngo 1.22\n",
  "decoy/store.go": DECOY.replace("package decoy", "package store"),
  "web/client.ts": "export class Client {\n  close(): void {}\n}\n",
  "web/page.ts": 'import { Client } from "./client";\n\nconst client = new Client();\nclient.close();\n',
};

/** One published state with the texts it was built from. */
type State = { index: ProjectIndex; snapshot: AgentProjectSnapshot; sources: Map<string, string> };

let root: string;
let session: AgentSession;
let files: Map<string, string>;

beforeEach(async () => {
  vi.stubEnv("CODEGRAPH_ENGINE", "rust");
  files = new Map(Object.entries(FILES));
  root = await createTempProjectRoot(
    "cg-rust-engine-",
    [...files].map(([file, contents]) => ({ path: file, contents })),
  );
  session = openSession();
});

afterEach(() => {
  session.invalidate();
  vi.unstubAllEnvs();
});

function openSession(): AgentSession {
  return createAgentSession({ root, buildOptions: BUILD, freshness: { policy: "auto" } });
}

/** Writes a file, or deletes it, and returns what the session then publishes. */
async function edit(file: string, text: string | undefined): Promise<State> {
  if (text === undefined) {
    files.delete(file);
    await fsp.rm(path.join(root, file));
  } else {
    files.set(file, text);
    await fsp.writeFile(path.join(root, file), text);
  }
  session.markChanged!();
  expect(await session.checkFreshness!()).toMatchObject({ state: "refreshed", changedFiles: [file] });
  return await load();
}

async function load(): Promise<State> {
  const snapshot = await session.loadProject();
  expect(engineViewOf(snapshot.index), "the Rust engine must have built its part").toBeDefined();
  return { index: snapshot.index, snapshot, sources: new Map(files) };
}

type Place = { file: string; line: number; column: number };

function placeAt(file: string, source: string, offset: number): Place {
  const before = source.slice(0, offset);
  const line = before.split("\n").length;
  return { file: normalizePath(path.join(root, file)), line, column: offset - before.lastIndexOf("\n") };
}

const show = (file: string, range: Range, name = ""): string =>
  `${normalizePath(path.relative(root, file))}:${range.start.line}:${range.start.column}${name && ` ${name}`}`;

/** The definition of the name after the `|` in `quote`, or the reason why there is none. */
async function ask(state: State, file: string, quote: string): Promise<string> {
  const source = state.sources.get(file)!;
  const at = source.indexOf(quote.replace("|", ""));
  expect(at, `${file} contains ${quote}`).toBeGreaterThanOrEqual(0);
  const result = await goToDefinition(state.index, placeAt(file, source, at + quote.indexOf("|")));
  if (result.status !== "ok") return "none";
  return show(result.definition.file, result.definition.range, result.definition.localName);
}

function declared(state: State, file: string, name: string): SymbolDef {
  const module = state.index.modules.get([...state.index.modules.keys()].find((key) => key.endsWith(`/${file}`))!)!;
  return module.locals.find((each) => each.localName === name && !each.functionScoped)!;
}

/**
 * Everything the public calls say about the source files of an index that `includes` accepts: the maps, the target of
 * every word, every reference, the graph.
 */
async function everything({ index, sources }: State, includes = (_file: string): boolean => true): Promise<string[]> {
  const lines: string[] = [];
  const add = (label: string, value: unknown): void => {
    lines.push(`${label} ${JSON.stringify(value).replaceAll(normalizePath(root), "")}`);
  };
  for (const module of index.byFile.values()) {
    if (!includes(module.file)) continue;
    add("module", module);
    for (const definition of module.locals) {
      add(show(module.file, definition.range), await findReferences(index, { def: definition }));
    }
  }
  add("file graph", [...index.graph.nodes, ...index.graph.edges]);
  const code = [...sources].sort().filter(([file]) => /\.(?:go|py|ts)$/.test(file) && includes(path.join(root, file)));
  for (const [file, source] of code) {
    for (const word of source.matchAll(/[\p{L}_][\p{L}\p{N}_]*/gu)) {
      const place = placeAt(file, source, word.index);
      add(`${file}:${place.line}:${place.column}`, await goToDefinition(index, place));
    }
  }
  const among = new Set(code.map(([file]) => path.join(root, file)));
  const graph = await buildSymbolGraphDetailed(index, { logLevel: "silent", files: among });
  add("graph", [...graph.nodes.values(), ...graph.edges, ...(graph.callerContextCalls ?? [])]);
  return lines;
}

/**
 * What the Rust engine says about its own files. The TypeScript engine reads the disk again for its answers and refuses
 * a file that changed, a manifest included, so an older index can only be asked about the others.
 */
async function everythingOwned(state: State): Promise<string[]> {
  return await everything(state, (file) => !!engineFileOf(state.index, file));
}

/** The same files indexed by an engine that never saw another state. */
async function fresh(): Promise<string[]> {
  const index = await buildProjectIndex(root, { ...BUILD, cache: "off" });
  return await everything({ index, snapshot: undefined!, sources: new Map(files) });
}

describe("the Rust engine behind its switch", () => {
  it("answers a project of two languages in one index", async () => {
    const state = await load();
    expect(await ask(state, "app/main.go", "compute := |compute(2)")).toBe("app/main.go:5:6 compute");
    expect(await ask(state, "app/main.go", "println(|compute)")).toBe("app/main.go:8:2 compute");
    expect(await ask(state, "app/main.go", "store.|Open")).toBe("store/store.go:14:6 Open");
    // The column counts UTF-16 units, and the method comes through the embedded `base`.
    expect(await ask(state, "app/main.go", "größe.|Close")).toBe("store/store.go:7:16 Close");
    expect(await ask(state, "app/main.go", "item.|Name")).toBe("store/store.go:3:19 Name");
    // The named result is assigned, not declared again.
    expect(await ask(state, "store/store.go", "|value, err")).toBe("store/store.go:16:25 value");
    expect(await ask(state, "store/store.go", "panic(|err)")).toBe("store/store.go:17:9 err");
    expect(await ask(state, "web/page.ts", "client.|close")).toBe("web/client.ts:2:3 close");

    const close = await findReferences(state.index, { def: declared(state, "store/store.go", "Close") });
    expect(close).toMatchObject({ status: "ok", referenceCoverage: { state: "complete" } });
    const sites = close.status === "ok" ? close.references.map(({ file, range }) => show(file, range)) : [];
    expect(sites).toEqual(["app/main.go:10:34", "store/store.go:7:16"]);

    const { edges } = await buildSymbolGraphDetailed(state.index, { logLevel: "silent" });
    const callers = (name: string): string[] =>
      edges.filter(({ to, label }) => label === "calls" && to.includes(`::${name}::`)).map(({ from }) => from);
    const main = defNodeId(declared(state, "app/main.go", "main"));
    expect(callers("Close")).toEqual([main]);
    expect(callers("close")).toHaveLength(0);
    expect(callers("first")).toEqual([defNodeId(declared(state, "store/store.go", "Read"))]);
  });

  it("offers likely library definitions without claiming a use, edge or safe rename", async () => {
    const calls = [
      "[new Row()].map(x => x.visit())",
      "rows.map((x) => x.visit())",
      "rows.forEach(function(x) { x.visit() })",
      "rows.filter(x => x.id > 0).map(x => x.visit())",
      "rows.find(Boolean)!.visit()",
      "rows.at(0)!.visit()",
      "rows.slice().pop()!.visit()",
      "rows.toSorted().shift()!.visit()",
      "rows.some(x => x.visit())",
      "rows.every(x => x.visit())",
      "rows.findIndex(x => x.visit())",
      "rows.sort((a,b) => b.visit())",
      "byId.get('one')?.visit()",
      "new WeakMap<Row, Row>().get(rows[0])!.visit()",
      "for (const [, x] of byId) x.visit()",
      "for (const [x] of byRow.entries()) x.visit()",
      "for (const x of byId.values()) x.visit()",
      "for (const x of byRow.keys()) x.visit()",
      "byRow.forEach((value, key) => key.visit())",
      "new Set<Row>().forEach(x => x.visit())",
      "pending.then(x => x.visit())",
      "table.item.visit()",
      "for (const x of Object.values(table)) x.visit()",
      "for (const [, x] of Object.entries(table)) x.visit()",
      "const [, item] = pair; item.visit()",
      "pair[1].visit()",
      "const [, value] = labelled; value.visit()",
      "id(new Row()).visit()",
      "first([new Row()]).visit()",
      "if (input instanceof Row) input.visit()",
    ];
    const file = "web/library.ts";
    const source = [
      "export class Row { id = 1;",
      ...calls.map((_, i) => `visit${i}() { return 1 }`),
      "}",
      "function id<T>(x: T): T { return x }",
      "function first<T>(xs: T[]): T { return xs[0] }",
      "export function read(rows: Row[], byId: Map<string, Row>, byRow: Map<Row, string>, pending: Promise<Row>,",
      "  table: Record<string, Row>, pair: [string, Row], labelled: [key: string, value: Row], input: unknown) {",
      ...calls.map((call, i) => `${call.replace("visit", `visit${i}`)};`),
      "}",
    ].join("\n");
    await load();
    const state = await edit(file, source);
    const graph = await buildSymbolGraphDetailed(state.index, { logLevel: "silent" });
    for (const [i, call] of calls.entries()) {
      const name = `visit${i}`;
      const target = declared(state, file, name);
      const at = placeAt(file, source, source.indexOf(`.${name}(`) + 1);
      expect(await goToDefinition(state.index, at), call).toMatchObject({
        definition: { file: target.file, range: target.range },
        provenance: { confidence: "low" },
      });
      const list = await findReferences(state.index, { def: target });
      expect(list, call).toMatchObject({
        referenceCoverage: {
          state: "partial",
          unaccountedOccurrence: { file: at.file, range: { start: { line: at.line, column: at.column } } },
        },
      });
      if (list.status === "ok")
        expect(
          list.references.map((r) => r.range.start.line),
          call,
        ).toEqual([i + 2]);
      const handle = defNodeId(target);
      expect(
        graph.edges.some((edge) => edge.label === "calls" && edge.to === handle),
        call,
      ).toBe(false);
      const preview = await previewRenameInSnapshot(state.snapshot, { root, handle, newName: "openRow" });
      expect(preview.safe, call).toBe(false);
    }
  });

  it("does not suggest TypeScript library definitions in JavaScript with JSDoc types", async () => {
    const file = "web/library.js";
    const source = `class Row { visit() {} }
new Row().visit();
/**
 * @param {Row[]} rows
 * @param {Map<string, Row>} byId
 * @param {[number, Row]} pair
 * @param {unknown} input
 * @param {Promise<Row>} pending
 */
export function read(rows, byId, pair, input, pending) {
  rows.map(row => row.visit());
  byId.get("a").visit();
  const [, second] = pair;
  second.visit();
  if (input instanceof Row) input.visit();
  pending.then(result => result.visit());
}`;
    await load();
    const state = await edit(file, source);
    expect(await ask(state, file, "new Row().|visit")).toBe("web/library.js:1:13 visit");
    for (const receiver of ["row", 'byId.get("a")', "second", "input", "result"]) {
      const offset = source.indexOf(`${receiver}.visit`);
      expect(offset, receiver).toBeGreaterThanOrEqual(0);
      const at = placeAt(file, source, offset + receiver.length + 1);
      expect((await goToDefinition(state.index, at)).status, receiver).toBe("not_found");
    }
  });

  it("suggests the array element's method inside JSX", async () => {
    const file = "web/list.tsx";
    const source = `class Row { visit() { return 1 } }
export const List = (rows: Row[]) => rows.map(row => <li>{row.visit()}</li>);`;
    await load();
    const state = await edit(file, source);
    const at = placeAt(file, source, source.indexOf("row.visit") + 4);
    expect(await goToDefinition(state.index, at)).toMatchObject({
      definition: { range: declared(state, file, "visit").range },
      provenance: { confidence: "low" },
    });
  });

  it("refreshes likely library definitions after edits to the declaration or the use, in memory and on disk", async () => {
    const file = "web/consumer.ts";
    const model = "web/model.ts";
    const source = 'import { rows, check } from "./model";\nrows.map(r => { check(r); r.visit() });\n';
    const original = [
      "export class Row { visit() {} }",
      "export class Other { visit() {} }",
      "export const rows: Row[] = [];",
      "export function check(r: Row): void {}",
    ].join("\n");
    const narrowed = original.replace(": void {}", ": asserts r is Other {}");
    await load();
    await edit(file, source);
    const callback = `import { Row, Other } from "./model";
declare function run(cb: (other: Other, row: Row) => void): void;
run(r => r.visit());`;
    for (const [changed, text, expected] of [
      [model, original, "web/model.ts:1:20 visit"],
      [model, narrowed, "web/model.ts:1:20 visit"],
      [model, original.replace("rows: Row[]", "rows: Other[]"), "web/model.ts:2:22 visit"],
      [model, undefined, "none"],
      [model, original.replace("rows:", "items:"), "none"],
      [model, original, "web/model.ts:1:20 visit"],
      [file, callback, "web/model.ts:2:22 visit"],
      [file, callback.replace("r =>", "(_, r) =>"), "web/model.ts:1:20 visit"],
    ] as const) {
      const state = await edit(changed, text);
      expect(await ask(state, file, "r.|visit")).toBe(expected);
      const cold = await fresh();
      expect(await everything(state)).toEqual(cold);
      session.invalidate();
      session = openSession();
      expect(await everything(await load())).toEqual(cold);
    }
  });

  it("shows a call once that the declarations of two builds answer", async () => {
    await load();
    const state = await edit("app/current.go", "package main\n\nvar current = platform()\n");
    const graph = await buildSymbolGraphDetailed(state.index, { logLevel: "silent" });
    for (const file of ["app/platform_fast.go", "app/platform_slow.go"]) {
      const { matches } = findCallerContexts(graph, defNodeId(declared(state, file, "platform")));
      expect(matches.map(({ callsites }) => callsites.map(({ start }) => start.line))).toEqual([[3]]);
    }
  });

  it("sends no edge of a graph twice, because nobody behind it looks for repeated ones", async () => {
    for (const corpus of ["typescript", "go"]) {
      const files = path.resolve("tests/edge-corpus", corpus);
      const index = await buildProjectIndex(files, { cache: "off", logLevel: "silent" });
      const { edges, callerContextCalls = [] } = await buildSymbolGraphDetailed(index, { logLevel: "silent" });
      const all = [...edges, ...callerContextCalls].map((edge) => JSON.stringify(edge));
      expect(all.length).toBeGreaterThan(100);
      expect(all.filter((edge, at) => all.indexOf(edge) !== at)).toEqual([]);
    }
  });

  it("says how a use or a definition goes through an import, in both languages", async () => {
    await load();
    await edit("store/a.go", "package store\n");
    await edit("app/dots.go", 'package main\n\nimport . "example.com/store"\n\nvar opened = Open("b")\n');
    await edit("web/whole.ts", 'import * as kit from "./client";\nnew kit.Client();\n');
    const barrel = 'export { Client as Customer } from "./client";\nexport { Client as default } from "./client";\n';
    await edit("web/barrel.js", barrel);
    const state = await edit(
      "web/shop.ts",
      'import Buyer, { Customer as Guest } from "./barrel";\nnew Buyer();\nnew Guest();\n',
    );
    const uses = async (file: string, name: string): Promise<string[]> => {
      const result = await findReferences(state.index, { def: declared(state, file, name) });
      if (result.status !== "ok") return [result.reason];
      return result.references.map(({ file, range, via, provenance }) => {
        const binding = via?.import && `${via.import.kind} ${via.import.from}`;
        const role = via?.namespaceMember ?? via?.importBinding ?? (via?.reexport && "reexport");
        return [show(file, range), binding, role, provenance?.resolution].filter(Boolean).join(" ");
      });
    };
    expect(await uses("store/store.go", "Open")).toEqual([
      "app/dots.go:5:14 star example.com/store import-star",
      "app/main.go:10:17 namespace example.com/store Open",
      "store/store.go:14:6",
    ]);
    // Another file of the package has the name without an import.
    expect(await uses("app/platform_fast.go", "platform")).toEqual([
      "app/main.go:12:21 exact",
      "app/platform_fast.go:5:6",
      "app/platform_slow.go:5:6",
    ]);
    expect(await uses("web/client.ts", "Client")).toEqual([
      "web/barrel.js:1:10 reexport",
      "web/barrel.js:1:20 reexport",
      "web/barrel.js:2:10 reexport",
      "web/barrel.js:2:20 reexport",
      "web/client.ts:1:14",
      "web/page.ts:1:10 named ./client imported",
      "web/page.ts:3:20 named ./client import",
      "web/shop.ts:1:8 default ./barrel local",
      "web/shop.ts:1:17 named ./barrel imported",
      "web/shop.ts:1:29 named ./barrel local",
      "web/shop.ts:2:5 default ./barrel import",
      "web/shop.ts:3:5 named ./barrel import",
      "web/whole.ts:2:9 namespace ./client Client",
    ]);
    const usages = await findUsageReferences(state.index, { def: declared(state, "web/client.ts", "Client") });
    const lines = usages.status === "ok" && usages.references.map(({ file, range }) => show(file, range));
    expect(lines, "neither names in clauses nor the declaration").toEqual([
      "web/page.ts:3:20",
      "web/shop.ts:2:5",
      "web/shop.ts:3:5",
      "web/whole.ts:2:9",
    ]);

    const assertOrigins = async ({ index, sources }: State): Promise<void> => {
      const origin = async (file: string, quote: string): Promise<string> => {
        const source = sources.get(file)!;
        const at = source.indexOf(quote.replace("|", "")) + quote.indexOf("|");
        const result = await goToDefinition(index, placeAt(file, source, at));
        if (result.status !== "ok" || !result.via) return result.status;
        return `${result.via.exportedName} of ${normalizePath(path.relative(root, result.via.importedFrom!))}`;
      };
      expect(await origin("web/shop.ts", "new |Buyer")).toBe("default of web/barrel.js");
      expect(await origin("web/shop.ts", "new |Guest")).toBe("Customer of web/barrel.js");
      expect(await origin("web/barrel.js", "{ |Client as Customer")).toBe("Client of web/client.ts");
      expect(await origin("app/dots.go", "= |Open")).toBe("Open of store/store.go");
      expect(await origin("app/main.go", "store.|Open")).toBe("Open of store/store.go");
      expect(await origin("web/whole.ts", "kit.|Client")).toBe("Client of web/client.ts");
      // An import edge still needs a single representative for the package.
      const from = normalizePath(path.join(root, "app/main.go"));
      const targets = index.graph.edges.flatMap((edge) =>
        edge.from === from && edge.to.type === "file" ? [normalizePath(path.relative(root, edge.to.path))] : [],
      );
      expect(targets).toEqual(["store/a.go"]);
    };
    await assertOrigins(state);
    session.invalidate();
    session = openSession();
    await assertOrigins(await load());
  });

  it("lists nothing for blank functions and for type parameters that a receiver repeats", async () => {
    const source =
      "package store\n\ntype Box[T any] struct{ v T }\n\nfunc (b *Box[Q]) Get() Q { return b.v }\n\nfunc _() { load() }\n\nfunc (b *Box[Q]) _() {}\n\nfunc load() {}\n";
    await load();
    const state = await edit("store/gen.go", source);
    const module = state.index.byFile.get(fileIdentityKey(normalizePath(path.join(root, "store/gen.go"))))!;
    expect(module.locals.map(({ localName }) => localName)).toEqual(["Box", "T", "v", "b", "Get", "b", "load"]);
    expect(module.exports.map((entry) => "exportedAs" in entry && entry.exportedAs)).toEqual(["Box", "Get", "load"]);
    expect(await ask(state, "store/gen.go", "func |_()")).toBe("none");
    expect(await ask(state, "store/gen.go", "Get() |Q")).toBe("store/gen.go:5:14 Q");
    const graph = await buildSymbolGraphDetailed(state.index, { logLevel: "silent" });
    const called = defNodeId(declared(state, "store/gen.go", "load"));
    expect(graph.callerContextCalls?.filter(({ to }) => to === called) ?? []).toEqual([]);
    expect(graph.edges.filter(({ label, to }) => label === "calls" && to === called)).toEqual([]);
    const isDangling = ({ from, to }: { from: string; to: string }) => !graph.nodes.has(from) || !graph.nodes.has(to);
    expect(graph.edges.filter(isDangling)).toEqual([]);
  });

  it.each([0, 1])("warns about interface conversions only when the parameter count agrees (%s)", async (count) => {
    const source = [
      "package store",
      "type Box struct{}",
      "func (Box) draw(n int) {}",
      `type Shape interface { draw(${count ? "int" : ""}) }`,
      "func paint(box Box) { box.draw(1) }",
    ].join("\n");
    await load();
    const state = await edit("store/shape.go", source);
    const preview = await previewRenameInSnapshot(state.snapshot, {
      root,
      handle: defNodeId(declared(state, "store/shape.go", "draw")),
      newName: "render",
    });
    expect(preview.unsafeSites.some(({ provenance }) => provenance.reason?.includes("Values of one type"))).toBe(
      !!count,
    );
    expect(preview.edits.map(({ range }) => range.start.line)).toEqual([3, 5]);
  });

  it("shows the edits in both Go builds without calling a build-dependent rename safe", async () => {
    const state = await load();
    const preview = async (definition: SymbolDef) => {
      const request = { root, handle: defNodeId(definition), newName: "renamed" };
      const { safe, edits, unsafeSites } = await previewRenameInSnapshot(state.snapshot, request);
      return {
        safe,
        edits: edits.map(({ file, range }) => show(path.join(root, file), range)).sort(),
        doubts: unsafeSites.map(({ reason, location }) => `${reason} ${location.file}:${location.range.start.line}`),
      };
    };
    expect(await preview(declared(state, "app/platform_fast.go", "platform"))).toEqual({
      safe: false,
      edits: ["app/main.go:12:21", "app/platform_fast.go:5:6", "app/platform_slow.go:5:6"],
      doubts: ["ambiguous_target app/platform_slow.go:5"],
    });
    expect(await preview(declared(state, "store/store.go", "first"))).toEqual({
      safe: true,
      edits: ["store/store.go:17:16", "store/store.go:24:6"],
      doubts: [],
    });
  });

  it("previews a rename of an embedded type with the field that has its name", async () => {
    const source =
      "package store\n\nfunc (s *Store) close() error { return s.base.Close() }\n\nvar empty = Store{base: base{}}\n";
    await load();
    const state = await edit("store/embed.go", source);
    const preview = async (newName: string): Promise<{ safe: boolean; edits: string[]; conflicts: string[] }> => {
      const request = { root, handle: defNodeId(declared(state, "store/store.go", "base")), newName };
      const { safe, edits, conflicts } = await previewRenameInSnapshot(state.snapshot, request);
      return {
        safe,
        edits: edits.map(({ file, range }) => show(path.join(root, file), range)).sort(),
        conflicts: conflicts.map(({ file, location, reason }) => `${reason} ${file}:${location?.range.start.line}`),
      };
    };
    const edits = [
      "store/embed.go:3:42",
      "store/embed.go:5:19",
      "store/embed.go:5:25",
      "store/store.go:10:2",
      "store/store.go:5:6",
      "store/store.go:7:10",
    ];
    expect(await preview("core")).toEqual({ safe: true, edits, conflicts: [] });
    // The struct has a field of the new name, or a method.
    expect(await preview("items")).toEqual({ safe: false, edits, conflicts: ["name_collision store/store.go:11"] });
    expect(await preview("close")).toMatchObject({ safe: false, conflicts: ["name_collision store/embed.go:3"] });
  });

  it("refuses a new name that other packages cannot see", async () => {
    const state = await load();
    const preview = async (name: string, newName: string) => {
      const request = { root, handle: defNodeId(declared(state, "store/store.go", name)), newName };
      const { safe, conflicts } = await previewRenameInSnapshot(state.snapshot, request);
      return {
        safe,
        conflicts: conflicts.map(({ reason, file, location }) => `${reason} ${file}:${location?.range.start.line}`),
      };
    };
    expect(await preview("Open", "Create")).toEqual({ safe: true, conflicts: [] });
    expect(await preview("Open", "create")).toEqual({
      safe: false,
      conflicts: ["invalid_identifier app/main.go:10"],
    });
    // Nothing outside the package spells its name.
    expect(await preview("Store", "holder")).toEqual({ safe: true, conflicts: [] });
  });

  it("sees that a new name is taken where a file imports the declaration", async () => {
    const page = `${FILES["web/page.ts"]}const Customer = 1;\nconsole.log(Customer);\n`;
    await load();
    const state = await edit("web/page.ts", page);
    const request = { root, handle: defNodeId(declared(state, "web/client.ts", "Client")), newName: "Customer" };
    const { safe, conflicts } = await previewRenameInSnapshot(state.snapshot, request);
    expect({ safe, conflicts: conflicts.map(({ file, reason }) => `${reason} ${file}`) }).toEqual({
      safe: false,
      conflicts: ["shadowing web/page.ts"],
    });
  });

  it("renames a member when the source proves all the edits", async () => {
    const state = await load();
    const preview = async (name: string) => {
      const request = { root, handle: defNodeId(declared(state, "web/client.ts", name)), newName: "Renamed" };
      const { safe, edits, unsafeSites } = await previewRenameInSnapshot(state.snapshot, request);
      return {
        safe,
        edits: edits.map(({ file, range }) => show(path.join(root, file), range)).sort(),
        unsafeSites,
      };
    };
    const close = await findReferences(state.index, { def: declared(state, "web/client.ts", "close") });
    expect(close).toMatchObject({ status: "ok", referenceCoverage: { state: "complete" } });
    expect(await preview("close")).toEqual({
      safe: true,
      edits: ["web/client.ts:2:3", "web/page.ts:4:8"],
      unsafeSites: [],
    });
    expect(await preview("Client")).toEqual({
      safe: true,
      edits: ["web/client.ts:1:14", "web/page.ts:1:10", "web/page.ts:3:20"],
      unsafeSites: [],
    });
  });

  it("renames a type and its members together with what another module adds to them", async () => {
    const block = (module: string): string =>
      `declare module "${module}" {\n  interface Client {\n    label: string;\n  }\n}\nexport {};\n`;
    const preview = async (state: State, file: string, name: string) => {
      const request = { root, handle: defNodeId(declared(state, file, name)), newName: "Renamed" };
      const { safe, edits } = await previewRenameInSnapshot(state.snapshot, request);
      return { safe, edits: edits.map((each) => show(path.join(root, each.file), each.range)).sort() };
    };
    await load();
    await edit("web/more.ts", block("./client"));
    const state = await edit("web/page.ts", `${FILES["web/page.ts"]}client.label;\n`);
    expect(await ask(state, "web/page.ts", "client.|label")).toBe("web/more.ts:3:5 label");
    const label = { safe: true, edits: ["web/more.ts:3:5", "web/page.ts:5:8"] };
    expect(await preview(state, "web/more.ts", "label")).toEqual(label);
    const client = ["web/client.ts:1:14", "web/more.ts:2:13", "web/page.ts:1:10", "web/page.ts:3:20"];
    for (const file of ["web/client.ts", "web/more.ts"]) {
      expect(await preview(state, file, "Client"), file).toEqual({ safe: true, edits: client });
    }
    // Now the block adds to a module that has no such type.
    const moved = await edit("web/more.ts", block("./page"));
    expect(await ask(moved, "web/page.ts", "client.|label")).toBe("none");
    expect(await preview(moved, "web/more.ts", "Client")).toEqual({ safe: true, edits: ["web/more.ts:2:13"] });
    expect(await everything(moved)).toEqual(await fresh());
  });

  /** The names of whole modules: a file, a file of each build, and a package of several files. */
  const MODULES: Readonly<Record<string, string>> = {
    "app/dot.go": 'package main\n\nimport . "example.com/store"\n\nvar opened = Open("b")\n',
    "store/more.go": "package store\n\nfunc More() {}\n",
    "web/browser.ts": "export function run(): void {}\n",
    "web/build.ts": 'import * as kit from "#kit";\nkit.run();\n',
    "web/more.ts": "export function third(): void {}\n",
    "web/names.ts":
      'import * as tools from "./tools";\nimport * as more from "./more";\n' +
      'export * as again from "./tools";\ntools.second();\nmore.third();\n',
    "web/node.ts": "export function run(): void {}\n",
    "web/old.js": 'const tools = require("./tools");\ntools.first();\n',
    "web/package.json": '{ "imports": { "#kit": { "browser": "./browser.ts", "default": "./node.ts" } } }\n',
    "web/tools.ts": "export function first(): void {}\nexport function second(): void {}\n",
    "web/user.ts": 'import { again } from "./names";\nagain.first();\n',
  };

  it("opens a whole module by any name for it, and lists the places that write one", async () => {
    for (const [file, text] of Object.entries(MODULES)) {
      files.set(file, text);
      await fsp.writeFile(path.join(root, file), text);
    }
    const listed = async ({ index }: State, definition: SymbolDef): Promise<string[]> => {
      const result = await findReferences(index, { def: definition });
      if (result.status !== "ok") return [result.reason];
      const places = result.references.map((each) => show(each.file, each.range));
      return [result.referenceCoverage.state, ...places];
    };
    const check = async (state: State, moved: 1 | 2): Promise<void> => {
      const tools = [
        "complete",
        ...[`names.ts:${moved}:13`, `names.ts:${moved}:25`, "names.ts:3:13", "names.ts:3:25", "names.ts:4:1"],
        ...["old.js:1:7", "old.js:1:24", "old.js:2:1", "user.ts:1:10", "user.ts:2:1"],
      ].map((place, at) => (at ? `web/${place}` : place));
      const builds = ["web/build.ts:1:13", "web/build.ts:1:23", "web/build.ts:2:1"];
      const store = ["complete", "app/main.go:3:8", "app/main.go:10:11"];
      const names: [file: string, quote: string, opens: string, list: string[]][] = [
        ["web/names.ts", "as |tools", "web/tools.ts:1:1 tools", tools],
        ["web/names.ts", 'tools from "|./tools', "web/tools.ts:1:1 tools", tools],
        ["web/names.ts", "|tools.second", "web/tools.ts:1:1 tools", tools],
        ["web/names.ts", "as |again", "web/tools.ts:1:1 tools", tools],
        ["web/old.js", "|tools = ", "web/tools.ts:1:1 tools", tools],
        ["web/old.js", '("|./tools', "web/tools.ts:1:1 tools", tools],
        ["web/user.ts", "|again.first", "web/tools.ts:1:1 tools", tools],
        ["web/build.ts", "|kit.run", "web/node.ts:1:1 node", ["complete", ...builds]],
        ["app/main.go", "|store.Open", "app/main.go:3:8 store", store],
        ["app/main.go", '"example.com/|store"', "app/main.go:3:8 store", store],
        ["app/dot.go", '"example.com/|store"', "app/dot.go:3:10 store", ["complete", "app/dot.go:3:10"]],
      ];
      for (const [file, quote, opens, list] of names) {
        const source = files.get(file)!;
        const place = placeAt(file, source, source.indexOf(quote.replace("|", "")) + quote.indexOf("|"));
        const found = await goToDefinition(state.index, place);
        if (found.status !== "ok") throw new Error(`${file} ${quote}: ${found.reason}`);
        const { definition } = found;
        expect(show(definition.file, definition.range, definition.localName), quote).toBe(opens);
        expect(definition.kind, quote).toBe("module");
        expect(await listed(state, definition), quote).toEqual(list);
        const here = await findReferences(state.index, place);
        expect(here, quote).toEqual({
          ...(await findReferences(state.index, { def: definition })),
          provenance: found.provenance,
        });
      }
      // What a module declares has its own uses, and none of these.
      const first = declared(state, "web/tools.ts", "first");
      expect(await listed(state, first)).toEqual([
        ...["complete", "web/old.js:2:7", "web/tools.ts:1:17", "web/user.ts:2:7"],
      ]);
      expect(await ask(state, "app/dot.go", "|Open(")).toBe("store/store.go:14:6 Open");
    };
    const state = await load();
    await check(state, 1);
    const [tools, more, ...rest] = MODULES["web/names.ts"]!.split("\n");
    const swapped = await edit("web/names.ts", [more, tools, ...rest].join("\n"));
    await check(swapped, 2);
    expect(await everything(swapped)).toEqual(await fresh());
    session.invalidate();
    session = openSession();
    await check(await load(), 2);
  });

  it("refuses to rename a whole module, and says that it renames no files", async () => {
    await load();
    const state = await edit("web/page.ts", `import * as all from "./client";\n${FILES["web/page.ts"]}all;\n`);
    const preview = async (handle: string): Promise<unknown> =>
      await previewRenameInSnapshot(state.snapshot, { root, handle, newName: "server" });
    for (const [place, name] of [
      ["web/page.ts:1:13", "client"],
      ["web/page.ts:1:27", "client"],
      ["app/main.go:10:11", "store"],
    ] as const) {
      await expect(preview(place), place).rejects.toThrow(
        `"${name}" names a whole module, and this needs a symbol that code declares. Nothing here renames files.`,
      );
    }
    await expect(preview("web/page.ts:1:1")).rejects.toThrow("was not found");
  });

  it("gives each generation its own answers, and an edited project those of a fresh build", async () => {
    const published: { state: State; owned: string[]; step: string }[] = [];
    const publish = async (step: string, state: State): Promise<State> => {
      expect(await everything(state), `${step}: updated equals fresh`).toEqual(await fresh());
      for (const older of published) {
        expect(await everythingOwned(older.state), `${older.step}, asked after: ${step}`).toEqual(older.owned);
      }
      published.push({ state, owned: await everythingOwned(state), step });
      return state;
    };
    const target = async (state: State): Promise<string[]> => [
      await ask(state, "app/main.go", "store.|Open"),
      await ask(state, "app/main.go", "größe.|Close"),
      await ask(state, "app/main.go", "item.|Name"),
    ];
    const first = ["store/store.go:14:6 Open", "store/store.go:7:16 Close", "store/store.go:3:19 Name"];
    expect(await target(await publish("built", await load()))).toEqual(first);

    const body = await publish("body edit", await edit("app/main.go", MAIN.replace("compute(2)", "compute(2 + 3)")));
    expect(await target(body)).toEqual(first);

    const signature = STORE.replace(
      "func Open(name string) *Store { return &Store{}",
      "func Open(name string) Item { return Item{}",
    );
    const changed = await publish("signature edit", await edit("store/store.go", signature));
    expect(await target(changed)).toEqual([first[0], "none", "none"]);
    await publish("signature back", await edit("store/store.go", STORE));

    const moved = await publish("workspace edit", await edit("go.work", WORKSPACE.replace("./store", "./decoy")));
    expect(await target(moved)).toEqual([
      "decoy/store.go:11:6 Open",
      "decoy/store.go:7:17 Close",
      "decoy/store.go:3:19 Name",
    ]);
    await publish("workspace back", await edit("go.work", WORKSPACE));

    const without = await publish("deleted", await edit("store/store.go", undefined));
    expect(await target(without)).toEqual(["none", "none", "none"]);
    const restored = await publish("restored", await edit("store/store.go", STORE));
    expect(await target(restored)).toEqual(first);
    const earlier = published.find(({ step }) => step === "workspace back")!;
    expect(await everythingOwned(restored)).toEqual(earlier.owned);
  });

  it("follows imports through manifests, and to files that discovery leaves out", async () => {
    const mapping = (folder: string): string =>
      `{ "compilerOptions": { "paths": { "@/*": ["./${folder}/*"] } } } // end`;
    const kit = (name: string, folder: string): string =>
      JSON.stringify({ name, exports: { "./*": `./${folder}/*.ts` } });
    const tool = "export function tool() {}\n";
    const added: Record<string, string> = {
      "package.json": '{ "workspaces": ["kit"] }',
      "kit/package.json": kit("@app/kit", "src"),
      "kit/src/part.ts": "export function part() {}\n",
      "kit/old/part.ts": "export const part = () => {};\n",
      "site/tsconfig.json": mapping("src"),
      "site/src/tool.ts": tool,
      "site/next/tool.ts": tool,
      "site/data.json": '{ "size": 1 }',
      "site/page.ts":
        'import { tool } from "@/tool";\nimport { part } from "@app/kit/part";\nimport data from "./data.json";\ntool(data.size, part);\n',
      "site/menu.js": 'angular.module("site").controller("Menu", ["store", function Menu(store) {}]);\n',
      "site/store.js": 'angular.module("site").factory("store", function store() {});\n',
    };
    for (const [file, text] of Object.entries(added)) {
      files.set(file, text);
      await fsp.mkdir(path.dirname(path.join(root, file)), { recursive: true });
      await fsp.writeFile(path.join(root, file), text);
    }
    const leads = async (state: State): Promise<string[]> => {
      expect(await everything(state), "updated equals fresh").toEqual(await fresh());
      return [await ask(state, "site/page.ts", "|tool(data"), await ask(state, "site/page.ts", ", |part)")];
    };
    const edges = ({ index }: State): string[] =>
      index.graph.edges
        .filter(({ from }) => from.includes("/site/"))
        .map(({ from, to }) => `${path.basename(from)} ${to.type === "file" ? path.basename(to.path) : to.name}`);
    const first = await load();
    expect(await leads(first)).toEqual(["site/src/tool.ts:1:17 tool", "kit/src/part.ts:1:17 part"]);
    const [toTool, toPart, toData, toStore] = [
      "page.ts tool.ts",
      "page.ts part.ts",
      "page.ts data.json",
      "menu.js store.js",
    ];
    expect(edges(first)).toEqual([toTool, toPart, toData, toStore]);
    expect([...first.index.modules.keys()].some((file) => file.endsWith("/site/data.json"))).toBe(true);
    // JSON has one value and no declaration, and its keys are none of the code's names.
    expect(await ask(first, "site/page.ts", "import |data")).toBe("site/data.json:1:1 default");
    expect(await ask(first, "site/page.ts", "tool(|data")).toBe("site/data.json:1:1 default");
    expect(await ask(first, "site/page.ts", "data.|size")).toBe("none");

    const mapped = await edit("site/tsconfig.json", mapping("next"));
    expect(await leads(mapped)).toEqual(["site/next/tool.ts:1:17 tool", "kit/src/part.ts:1:17 part"]);
    const exported = await edit("kit/package.json", kit("@app/kit", "old"));
    expect(await leads(exported)).toEqual(["site/next/tool.ts:1:17 tool", "kit/old/part.ts:1:14 part"]);
    const renamed = await edit("kit/package.json", kit("@app/other", "old"));
    expect(await leads(renamed)).toEqual(["site/next/tool.ts:1:17 tool", "none"]);
    const without = await edit("site/next/tool.ts", undefined);
    expect(await leads(without)).toEqual(["none", "none"]);
    expect(edges(without)).toEqual(["page.ts @/tool", "page.ts @app/kit/part", toData, toStore]);
    const again = await edit("site/tsconfig.json", mapping("src"));
    expect(await leads(again)).toEqual(["site/src/tool.ts:1:17 tool", "none"]);
  });

  it("shows what modules pass on by the words of the index", async () => {
    const added: Record<string, string> = {
      "old/job.js": "class Job {}\nmodule.exports = Job;\nmodule.exports.run = function () {};\n",
      "old/user.js": 'const Job = require("./job");\nconst { run } = require("./job");\nnew Job();\nrun();\n',
      "old/types.ts":
        "interface Shape {}\nexport interface Plain extends Shape {}\ninterface Part {}\ninterface Part extends Shape {}\nexport { Shape as Form, Part };\n",
      "spread/kit.js": "function open() {}\nconst own = { open, shut: open };\nmodule.exports = { ...own };\n",
    };
    for (const [file, text] of Object.entries(added)) {
      files.set(file, text);
      await fsp.mkdir(path.dirname(path.join(root, file)), { recursive: true });
      await fsp.writeFile(path.join(root, file), text);
    }
    const { index } = await load();
    const module = (file: string): ModuleIndex => index.byFile.get(fileIdentityKey(path.join(root, file)))!;
    const exported = (file: string): string[] =>
      module(file).exports.map((entry) =>
        entry.type === "local" ? `${entry.exportedAs} is ${entry.target.localName}` : entry.type,
      );
    expect(exported("old/job.js")).toEqual(["default is Job", "run is run"]);
    // A type that is exported where it is declared needs no entry.
    expect(exported("old/types.ts")).toEqual(["Form is Shape", "Part is Part"]);
    expect(module("old/user.js").imports.map(({ kind }) => kind)).toEqual(["namespace", "named"]);
    // `{ open }` passes on the function, and `shut` is a property of its own.
    const spread = module("spread/kit.js").exports;
    expect(spread.map((entry) => entry.type === "local" && entry.target.range.start.line)).toEqual([1, 2]);

    const graph = await buildSymbolGraphDetailed(index, { logLevel: "silent" });
    const place = (id: string): string => id.slice(id.lastIndexOf("/") + 1);
    const edges = graph.edges.filter(({ from }) => from.includes("/old/"));
    expect(edges.map(({ from, label, to }) => `${place(from)} ${label} ${place(to)}`).sort()).toEqual([
      // The part of a type that writes the clause, and not the first one.
      `types.ts::Part::${added["old/types.ts"]!.lastIndexOf("Part extends")} extends types.ts::Shape::10`,
      "types.ts::Plain::36 extends types.ts::Shape::10",
      "user.js::Job::import default job.js::Job::6",
      "user.js::Job::import run job.js::run::50",
      "user.js::run::import run job.js::run::50",
    ]);
  });

  it("gives the same answers after closing and reopening", async () => {
    const before = await everything(await load());
    session.invalidate();
    vi.resetModules();
    session = openSession();
    expect(await everything(await load())).toEqual(before);
  });

  it("answers from its generation after a query that reads a changed file was refused", async () => {
    const state = await load();
    const close = declared(state, "web/client.ts", "close");
    const bare = () => findReferences(state.index, { def: close });
    const before = await bare();
    expect(before).toMatchObject({ status: "ok", referenceCoverage: { state: "complete" } });

    const file = path.join(root, "web/client.ts");
    await fsp.writeFile(file, `// changed\n${FILES["web/client.ts"]}`);
    const withContext = findReferences(state.index, { def: close }, { context: "line" });
    await expect(withContext).rejects.toThrow(StaleQuerySourceError);
    expect(await bare()).toEqual(before);
    // The same bytes again: the refusal stays with the queries that read, and no other.
    await fsp.writeFile(file, FILES["web/client.ts"]!);
    expect(await bare()).toEqual(before);
  });

  it("keeps Go and TypeScript on Rust while leaving Java on its older reader in TypeScript mode", async () => {
    vi.stubEnv("CODEGRAPH_ENGINE", "typescript");
    const java = path.join(root, "Box.java");
    await fsp.writeFile(java, "class Box {}\n");
    const index = await buildProjectIndex(root, { ...BUILD, cache: "off" });
    expect(engineFileOf(index, path.join(root, "app/main.go"))).toBeDefined();
    expect(engineFileOf(index, path.join(root, "web/page.ts"))).toBeDefined();
    expect(engineFileOf(index, java)).toBeUndefined();
    expect(index.byFile.get(fileIdentityKey(java))?.locals).toMatchObject([{ localName: "Box" }]);
    expect(index.byFile.size).toBe(files.size + 1);
  });

  it("takes no update whose lists do not have one entry for each stale file", () => {
    const file = `${normalizePath(root)}/a.ts`;
    const { engine } = selectEngine([file], undefined)!;
    const update = engine.EngineGeneration.empty(normalizePath(root), false).update([{ path: file, language: "ts" }]);
    const finish =
      (texts: string[], signed: boolean[], utf8: boolean[], scripts = texts.map(() => undefined)) =>
      () =>
        update.finish(texts, scripts, signed, utf8, [], 1);
    for (const lists of [
      finish(["x;"], [true], [true], []),
      finish(["x;", "y;"], [true], [true]),
      finish(["x;"], [true, false], [true]),
      finish(["x;"], [true], []),
    ]) {
      expect(lists).toThrow("one text for each file");
    }
    expect(finish(["x;"], [true], [true])().files()).toHaveLength(1);
  });

  it("reads no manifest outside the root, and takes a refused one for unread instead of missing", async () => {
    // A confined build of `project`. Its workspace names a module beside it and one behind a link that leads out, and
    // the manifests of both would send `example.com/util` to the decoy.
    const redirect = "replace example.com/util =>";
    const caller = `package main

import (
	"example.com/shared"
	"example.com/util"
)

func main() {
	util.F()
	shared.G()
}
`;
    const parent = await createTempProjectRoot("cg-rust-confined-", [
      { path: "project/go.work", contents: "go 1.22\n\nuse (\n\t./app\n\t../shared\n\t./linked\n\t./util\n)\n" },
      { path: "project/app/go.mod", contents: "module example.com/app\n" },
      { path: "project/app/main.go", contents: caller },
      { path: "project/util/go.mod", contents: "module example.com/util\n" },
      { path: "project/util/util.go", contents: "package util\n\nfunc F() {}\n" },
      { path: "project/decoy/util.go", contents: "package util\n\nfunc F() {}\n" },
      { path: "shared/go.mod", contents: `module example.com/shared\n\n${redirect} ../project/decoy\n` },
      { path: "linked/go.mod", contents: `module example.com/linked\n\n${redirect} ../decoy\n` },
    ]);
    const project = path.join(parent, "project");
    await fsp.symlink(path.join(parent, "linked"), path.join(project, "linked"), "junction");
    const [main, util, decoy] = ["app/main.go", "util/util.go", "decoy/util.go"].map((file) =>
      normalizePath(path.join(project, file)),
    );

    const reads = [vi.spyOn(fsp, "readFile"), vi.spyOn(fsp, "open")];
    const index = await buildProjectIndexFromFiles(project, [main!, util!, decoy!], { ...BUILD, cache: "off" });
    const opened = reads.flatMap((spy) => spy.mock.calls.map(([file]) => normalizePath(String(file))));
    for (const spy of reads) spy.mockRestore();

    expect(engineViewOf(index)).toBeDefined();
    expect(opened).toContain(normalizePath(path.join(project, "util/go.mod")));
    expect(opened.filter((file) => /\/(?:shared|linked)\/go\.mod$/.test(file))).toEqual([]);
    expect(await goToDefinition(index, { file: main!, line: 9, column: 7 })).toMatchObject({
      status: "ok",
      definition: { file: util, localName: "F" },
    });
    // The name of a package opens its import, also of one that is not there.
    expect(await goToDefinition(index, { file: main!, line: 10, column: 2 })).toMatchObject({
      definition: { file: main, kind: "module", range: { start: { line: 4, column: 2 } } },
    });
    // What a refused manifest holds is unknown, so the package may be in the project. A missing one would not be.
    expect(await goToDefinition(index, { file: main!, line: 10, column: 9 })).toEqual({
      status: "not_found",
      reason: "The type of the receiver is not known",
    });
  });

  /** A module with a value, and a reader of it that starts with a comment made of `bytes`. */
  async function writeReader(bytes: readonly number[]): Promise<{ value: string; reader: string }> {
    const value = normalizePath(path.join(root, "web/value.ts"));
    const reader = normalizePath(path.join(root, "web/reader.ts"));
    const code = '\nimport { value } from "./value";\nvalue;\n';
    await fsp.writeFile(value, "export const value = 1;\n");
    await fsp.writeFile(reader, Buffer.concat([Buffer.from("// "), Buffer.from(bytes), Buffer.from(code)]));
    return { value, reader };
  }

  async function usesOfValue(index: ProjectIndex, value: string): Promise<FindReferencesResult> {
    return await findReferences(index, { file: value, line: 1, column: 14 });
  }

  it.each([
    { holds: "a byte that UTF-8 never has", bytes: [0xff], state: "partial" },
    { holds: "a character that is cut short", bytes: [0xe2, 0x82], state: "partial" },
    { holds: "U+FFFD written in UTF-8", bytes: [0xef, 0xbf, 0xbd], state: "complete" },
  ])("calls a list $state when a file in it holds $holds", async ({ bytes, state }) => {
    const { value, reader } = await writeReader(bytes);
    const index = await buildProjectIndex(root, { ...BUILD, cache: "off" });

    const result = await usesOfValue(index, value);
    const doubted = state === "partial" ? { reasons: ["parser_degraded"], affectedFiles: [reader] } : {};
    expect(result).toMatchObject({ status: "ok", referenceCoverage: { state, ...doubted } });
    // The places are found all the same, and the file still leads to them.
    expect(result.status === "ok" && result.references.map(({ file, range }) => show(file, range))).toEqual([
      "web/reader.ts:2:10",
      "web/reader.ts:3:1",
      "web/value.ts:1:14",
    ]);
    expect(index.byFile.get(fileIdentityKey(reader))!.parserDegraded ?? false).toBe(state === "partial");
    expect(await goToDefinition(index, { file: reader, line: 3, column: 1 })).toMatchObject({ status: "ok" });
  });

  it("doubts a list where replaced bytes can have been the name, and no file that cannot see it", async () => {
    const latin = (file: string, text: string): Promise<void> =>
      fsp.writeFile(path.join(root, "web", file), Buffer.from(text, "latin1"));
    await fsp.writeFile(
      path.join(root, "web/menu.ts"),
      "export function Caf\u00e9(): void {}\nfunction own(): void {}\n",
    );
    await fsp.writeFile(path.join(root, "web/barrel2.ts"), 'export * as menu from "./menu";\n');
    await latin("alone.ts", "// Caf\u00e9\nexport {};\n");
    const coverage = async (name: string): Promise<unknown> => {
      const index = await buildProjectIndex(root, { ...BUILD, cache: "off" });
      const locals = [...index.byFile.values()].flatMap((module) => module.locals);
      const found = await findReferences(index, { def: locals.find(({ localName }) => localName === name)! });
      return found.status === "ok" ? (found.referenceCoverage.affectedFiles ?? found.referenceCoverage.state) : found;
    };
    expect(await coverage("Caf\u00e9")).toBe("complete");
    // The one sees the module itself, the other through a barrel.
    for (const [file, text] of [
      ["direct.ts", 'import * as menu from "./menu";\nmenu.Caf\u00e9();\n'],
      ["around.ts", 'import { menu } from "./barrel2";\nmenu.Caf\u00e9();\n'],
    ] as const) {
      await latin(file, text);
      expect(await coverage("Caf\u00e9")).toEqual([normalizePath(path.join(root, "web", file))]);
      expect(await coverage("own"), "a name that the module keeps to itself").toBe("complete");
      await fsp.rm(path.join(root, "web", file));
    }
  });

  it("gives a name that continues on the next line both of its ends", async () => {
    const source = 'class Job {\n  "wal\\\nk"() {}\n  run() {}\n}\nnew Job()["r\\\nun"]();\nnew Job().walk();\n';
    const file = normalizePath(path.join(root, "web/split.ts"));
    await fsp.writeFile(file, source);
    const index = await buildProjectIndex(root, { ...BUILD, cache: "off" });
    /** The range of the first place where the file spells a name like this. */
    const rangeOf = (spelled: string): Range => {
      const [start, end] = [source.indexOf(spelled), source.indexOf(spelled) + spelled.length].map((offset) => {
        const { line, column } = placeAt("web/split.ts", source, offset);
        return { line, column, index: offset };
      });
      return { start: start!, end: end! };
    };

    const walk = index.byFile.get(fileIdentityKey(file))!.locals.find(({ localName }) => localName === "walk");
    expect(walk?.range).toEqual(rangeOf("wal\\\nk"));
    const run = await findReferences(index, { file, line: 4, column: 3 });
    expect(run.status === "ok" && run.references.map(({ range }) => range)).toEqual([
      rangeOf("run"),
      rangeOf("r\\\nun"),
    ]);
    // A position on the second line of the name is a position on the name.
    expect(await goToDefinition(index, { file, line: 7, column: 1 })).toMatchObject({
      definition: { localName: "run", range: rangeOf("run") },
    });
  });

  it("takes a file in UTF-16 for one that nobody read", async () => {
    const { value, reader } = await writeReader([]);
    const code = Buffer.from('import { value } from "./value";\nvalue;\n', "utf16le");
    await fsp.writeFile(reader, Buffer.concat([Buffer.from([0xff, 0xfe]), code]));
    const index = await buildProjectIndex(root, { ...BUILD, cache: "off" });

    expect(await usesOfValue(index, value)).toMatchObject({
      status: "ok",
      referenceCoverage: { state: "partial", reasons: ["parser_degraded"], affectedFiles: [reader] },
    });
  });

  it("looks at the bytes of a file again when they change and its text does not", async () => {
    const { value } = await writeReader([0xff]);
    const coverage = async (): Promise<unknown> => {
      const result = await usesOfValue((await load()).index, value);
      return result.status === "ok" ? result.referenceCoverage : result;
    };
    expect(await coverage()).toMatchObject({ state: "partial" });
    // The character that stood for the byte, now written in the file: the same text, and this time all of it.
    await writeReader([0xef, 0xbf, 0xbd]);
    session.markChanged!();
    expect(await session.checkFreshness!()).toMatchObject({ state: "refreshed" });
    expect(await coverage()).toMatchObject({ state: "complete" });
  });
});
