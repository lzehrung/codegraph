import { mkdtemp, rename, rm, unlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  buildProjectIndex,
  buildProjectIndexIncremental,
  buildSymbolGraphDetailed,
  findReferences,
  goToDefinition,
} from "../src/index.js";
import type { ProjectIndex } from "../src/index.js";
import { clearMemoryCache } from "../src/indexer/build-cache.js";
import { defNodeId, type SymbolGraph } from "../src/graphs/symbol-graph.js";
import { writeFixtureFiles } from "./languages/callable-consumer-fixtures.js";
import { previewRenameWithSession } from "../src/agent/rename-preview.js";
import { createAgentSession, type AgentSession } from "../src/agent/session.js";
import { workspaceSymbolsWithSession } from "../src/agent/workspace-symbols.js";
import { referenceDoubtSite } from "./helpers/coverage-witness.js";
import { useTypeScriptEngine } from "./helpers/engine.js";

type Fixture = { paths: Record<string, string>; rows: Record<string, readonly string[]> };
type Site = { file: string; line: number; column: number };

/** The 1-based site of the `occurrence`-th `token` on a 1-based `line` of `file`. */
function siteOf(fixture: Fixture, file: string, line: number, token: string, occurrence = 0): Site {
  const row = fixture.rows[file]?.[line - 1];
  if (row === undefined) throw new Error(`Missing ${file}:${line}`);
  let at = -1;
  for (let count = 0; count <= occurrence; count += 1) at = row.indexOf(token, at + 1);
  if (at < 0) throw new Error(`Missing ${token} #${occurrence} on ${file}:${line}: ${row}`);
  return { file: fixture.paths[file]!, line, column: at + 1 };
}

async function withFixture(
  prefix: string,
  rows: Record<string, readonly string[]>,
  run: (fixture: Fixture, root: string) => Promise<void>,
): Promise<void> {
  const root = await mkdtemp(path.join(os.tmpdir(), prefix));
  try {
    const paths = await writeFixtureFiles(
      root,
      Object.fromEntries(Object.entries(rows).map(([file, lines]) => [file, `${lines.join("\n")}\n`])),
    );
    await run({ paths, rows }, root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

/** Index the project twice, the second time from the reopened disk cache. */
async function eachIndexPass(root: string, run: (index: ProjectIndex) => Promise<void>): Promise<void> {
  for (let pass = 0; pass < 2; pass += 1) {
    clearMemoryCache();
    await run(await buildProjectIndex(root, { cache: "disk", threads: 1 }));
  }
}

async function expectGoto(index: ProjectIndex, use: Site, declaration: Site): Promise<void> {
  const result = await goToDefinition(index, use);
  expect(result.status, `${use.file}:${use.line}:${use.column}`).toBe("ok");
  if (result.status !== "ok") return;
  expect([result.definition.file, result.definition.range.start.line, result.definition.range.start.column]).toEqual([
    declaration.file,
    declaration.line,
    declaration.column,
  ]);
}

async function expectUnresolved(index: ProjectIndex, use: Site): Promise<void> {
  const result = await goToDefinition(index, use);
  expect(result.status, `${use.file}:${use.line}:${use.column}`).toBe("not_found");
}

type ReferenceAnswer = { sites: string[]; state: string; reasons: readonly string[]; doubt?: string };

function partialAt(doubt: string, ...sites: string[]): ReferenceAnswer {
  return { sites, state: "partial", reasons: ["unaccounted_occurrence"], doubt };
}

/** Every reference of the declaration at `declaration` as `file:line` strings, with the coverage the answer claims. */
async function referenceAnswer(index: ProjectIndex, declaration: Site): Promise<ReferenceAnswer> {
  const refs = await findReferences(index, declaration);
  expect(refs.status).toBe("ok");
  if (refs.status !== "ok") return { sites: [], state: refs.status, reasons: [] };
  const sites = refs.references
    .map((ref) => ({ name: path.basename(ref.file), line: ref.range.start.line }))
    .sort((a, b) => a.name.localeCompare(b.name) || a.line - b.line)
    .map((ref) => `${ref.name}:${ref.line}`);
  const doubt = referenceDoubtSite(refs.referenceCoverage, index.projectRoot ?? path.dirname(declaration.file));
  return {
    sites,
    state: refs.referenceCoverage.state,
    reasons: refs.referenceCoverage.reasons ?? [],
    ...(doubt && { doubt }),
  };
}

/** Every reference of the declaration at `declaration`, as `file:line` strings in file and line order. */
async function referenceSites(index: ProjectIndex, declaration: Site): Promise<string[]> {
  return (await referenceAnswer(index, declaration)).sites;
}

/** Every reference of the declaration at `declaration`, as `file:line:column` strings in file, line, column order. */
async function referenceSpots(index: ProjectIndex, declaration: Site): Promise<string[]> {
  const refs = await findReferences(index, declaration);
  expect(refs.status).toBe("ok");
  if (refs.status !== "ok") return [];
  return refs.references
    .map((ref) => ({ name: path.basename(ref.file), line: ref.range.start.line, column: ref.range.start.column }))
    .sort((a, b) => a.name.localeCompare(b.name) || a.line - b.line || a.column - b.column)
    .map((ref) => `${ref.name}:${ref.line}:${ref.column}`);
}

/** The `label` targets of `source` must be exactly the declarations at `declarations`. */
async function expectEdges(
  index: ProjectIndex,
  graph: SymbolGraph,
  file: string,
  source: string,
  label: string,
  declarations: readonly Site[],
): Promise<void> {
  const from = [...graph.nodes.values()].find((node) => node.file === file && node.name === source);
  expect(from, source).toBeDefined();
  const expected = new Set<string>();
  for (const declaration of declarations) {
    const result = await goToDefinition(index, declaration);
    expect(result.status, `${declaration.file}:${declaration.line}`).toBe("ok");
    if (result.status === "ok") expected.add(defNodeId(result.definition));
  }
  const actual = new Set(graph.edges.filter((edge) => edge.from === from!.id && edge.label === label).map((e) => e.to));
  expect([...actual].sort(), `${source} ${label}`).toEqual([...expected].sort());
}

/** The `calls` targets of `caller` must be exactly the declarations at `declarations`. */
async function expectCalls(
  index: ProjectIndex,
  graph: SymbolGraph,
  file: string,
  caller: string,
  declarations: readonly Site[],
): Promise<void> {
  await expectEdges(index, graph, file, caller, "calls", declarations);
}

type RenameAnswer = { safe: boolean; edits: string[]; spots: string[]; unsafe: string[]; why: string; doubt?: string };

/** Preview renaming the `name` declared on `line` of `file`: its edits as `file:line` and `file:line:column`. */
async function renamePreview(
  session: AgentSession,
  root: string,
  name: string,
  file: string,
  line: number,
): Promise<RenameAnswer> {
  const found = await workspaceSymbolsWithSession(session, { root, query: name });
  const symbol = found.symbols.find(
    (candidate) => path.basename(candidate.location.file) === file && candidate.location.range.start.line === line,
  );
  if (!symbol) throw new Error(`Missing ${name} at ${file}:${line}`);
  const preview = await previewRenameWithSession(session, { root, handle: symbol.handle, newName: "renamed" });
  const ordered = [...preview.edits].sort(
    (a, b) =>
      path.basename(a.file).localeCompare(path.basename(b.file)) ||
      a.range.start.line - b.range.start.line ||
      a.range.start.column - b.range.start.column,
  );
  const site = preview.unsafeSites.find(({ reason }) => reason === "unaccounted_occurrence")?.location;
  const doubt = site && `${site.file}:${site.range.start.line}:${site.range.start.column}`;
  return {
    safe: preview.safe,
    edits: ordered.map((edit) => `${path.basename(edit.file)}:${edit.range.start.line}`),
    spots: ordered.map((edit) => `${path.basename(edit.file)}:${edit.range.start.line}:${edit.range.start.column}`),
    unsafe: preview.unsafeSites.map((site) => site.reason),
    why: preview.unsafeSites.map((site) => site.provenance.reason ?? "").join("|"),
    ...(doubt && { doubt }),
  };
}

/** Run `run` with an agent session over `root`, first from a cold build and then from the reopened disk cache. */
async function eachRenameSession(root: string, run: (session: AgentSession) => Promise<void>): Promise<void> {
  for (let pass = 0; pass < 2; pass += 1) {
    clearMemoryCache();
    const session = createAgentSession({ root, buildOptions: { cache: "disk", threads: 1 } });
    try {
      await run(session);
    } finally {
      session.invalidate();
    }
  }
}

/** The 1-based column of the `occurrence`-th `token` on the 1-based `line` of `lines`. */
function columnOf(lines: readonly string[], line: number, token: string, occurrence = 0): number {
  const row = lines[line - 1];
  if (row === undefined) throw new Error(`Missing line ${line}`);
  let at = -1;
  for (let count = 0; count <= occurrence; count += 1) at = row.indexOf(token, at + 1);
  if (at < 0) throw new Error(`Missing ${token} #${occurrence} on line ${line}: ${row}`);
  return at + 1;
}

type WarmColdProject = {
  root: string;
  /** Project-relative path to its current lines. A deleted file leaves this map and keeps its path below. */
  state: Map<string, readonly string[]>;
  /** Project-relative path to its absolute path. */
  paths: Map<string, string>;
};

/** Goto at every occurrence of `tokens`, references of each declaration, and the call edges, in a stable order. */
async function warmColdAnswers(
  index: ProjectIndex,
  project: WarmColdProject,
  tokens: readonly string[],
): Promise<string[]> {
  const { root, state, paths } = project;
  const rel = (file: string) => path.relative(root, file).replace(/\\/g, "/");
  const out: string[] = [];
  for (const [file, lines] of [...state].sort(([a], [b]) => a.localeCompare(b))) {
    for (const [row, text] of lines.entries()) {
      for (const token of tokens) {
        for (let at = text.indexOf(token); at >= 0; at = text.indexOf(token, at + 1)) {
          const site = { file: paths.get(file)!, line: row + 1, column: at + 1 };
          const target = await goToDefinition(index, site);
          const where =
            target.status === "ok" ? `${rel(target.definition.file)}:${target.definition.range.start.line}` : "none";
          out.push(`goto ${file}:${row + 1}:${at + 1} ${where}`);
          const before = text.slice(0, at);
          if (!before.endsWith("func ") && !before.endsWith("var ")) continue;
          const refs = await findReferences(index, site);
          if (refs.status !== "ok") throw new Error(`${file}:${row + 1} ${refs.status}`);
          const found = refs.references.map((ref) => `${rel(ref.file)}:${ref.range.start.line}`).sort();
          out.push(`refs ${file}:${row + 1} ${found.join(",")} ${refs.referenceCoverage.state}`);
        }
      }
    }
  }
  const graph = await buildSymbolGraphDetailed(index);
  for (const edge of graph.edges) {
    if (edge.label === "calls" && edge.site) {
      out.push(
        `edge ${rel(edge.site.file)}:${edge.site.range.start.line} ${edge.to.replace(/\\/g, "/").replace(root.replace(/\\/g, "/"), "")}`,
      );
    }
  }
  return out.sort();
}

/** A warm memory build, a reopened disk build, and an incremental build must answer as a cold build does. */
async function compareBuilds(project: WarmColdProject, tokens: readonly string[], step: string): Promise<string[]> {
  const { root } = project;
  const cold = await warmColdAnswers(await buildProjectIndex(root, { cache: "off", threads: 1 }), project, tokens);
  expect(
    await warmColdAnswers(await buildProjectIndex(root, { cache: "memory", threads: 1 }), project, tokens),
    `memory after ${step}`,
  ).toEqual(cold);
  clearMemoryCache();
  expect(
    await warmColdAnswers(await buildProjectIndex(root, { cache: "disk", threads: 1 }), project, tokens),
    `disk after ${step}`,
  ).toEqual(cold);
  expect(
    await warmColdAnswers(await buildProjectIndexIncremental(root, { cache: "disk", threads: 1 }), project, tokens),
    `incremental after ${step}`,
  ).toEqual(cold);
  return cold;
}

async function writeProjectFile(project: WarmColdProject, file: string, lines: readonly string[]): Promise<void> {
  project.state.set(file, lines);
  await writeFile(project.paths.get(file)!, `${lines.join("\n")}\n`);
}

async function deleteProjectFile(project: WarmColdProject, file: string): Promise<void> {
  await unlink(project.paths.get(file)!);
  project.state.delete(file);
}

async function moveProjectFile(project: WarmColdProject, from: string, to: string): Promise<void> {
  const source = project.paths.get(from)!;
  const target = path.join(path.dirname(source), path.basename(to));
  await rename(source, target);
  project.state.set(to, project.state.get(from)!);
  project.state.delete(from);
  project.paths.set(to, target);
}

const SHAPES = [
  "struct Renderer {",
  "  func draw(to size: Int, inverting: Bool, scale: Int? = nil, refImage: String? = nil, draw: (Int) -> Bool) -> Int { 0 }",
  '  func render() -> Int { return draw(to: 1, inverting: true, refImage: "x") { _ in true } }',
  "}",
  "struct DecoyRenderer { func draw(to size: Int) -> Int { 1 } }",
  "func measure(_ name: String, path: String, insensitive: Bool = false, captures: Bool = false, routes: [String]) {}",
  'func measureAll() { measure("a", path: "b", routes: []) }',
  'func log(_ items: Int..., separator: String = " ") {}',
  "func log(prefix: String) {}",
  'func logAll() { log(); log(1); log(1, 2, 3, separator: "-") }',
  "func nested(_ run: () -> Void) {}",
  "func nestedUse() { nested { print(max(1, 2, 3)) } }",
  "struct Runner {",
  "  func run(_ block: () -> Void) {}",
  "  func helper(_ a: Int, _ b: Int, _ c: Int) {}",
  "  func execute() { run { helper(1, 2, 3) } }",
  "}",
  "func viaReceiver(_ runner: Runner) { runner.run { runner.helper(1, 2, 3) } }",
];

describe("Swift call shapes use the shared argument-count rules", () => {
  it("accepts defaults before required parameters, variadics, and trailing closures without counting closure bodies", async () => {
    await withFixture("cg-swift-call-shapes-", { "Shapes.swift": SHAPES }, async (fixture, root) => {
      const at = (line: number, token: string, occurrence = 0) =>
        siteOf(fixture, "Shapes.swift", line, token, occurrence);
      const cases = [
        // Labels and a trailing closure skip the defaulted `scale` before the required `draw`.
        [at(3, "draw"), at(2, "draw")],
        [at(7, "measure("), at(6, "measure")],
        // `...` accepts none, one, or many arguments; the other overload needs `prefix:`.
        [at(10, "log("), at(8, "log")],
        [at(10, "log(", 1), at(8, "log")],
        [at(10, "log(", 2), at(8, "log")],
        // The three arguments of `max` and `helper` belong to the closure body, not to `nested` or `run`.
        [at(12, "nested {"), at(11, "nested")],
        [at(16, "run"), at(14, "run")],
        [at(16, "helper"), at(15, "helper")],
        [at(18, "run {"), at(14, "run")],
        [at(18, "helper"), at(15, "helper")],
      ] as const;
      await eachIndexPass(root, async (index) => {
        for (const [use, declaration] of cases) await expectGoto(index, use, declaration);
        const refs = (line: number, token: string) => referenceSites(index, at(line, token));
        expect(await refs(2, "draw")).toEqual(["Shapes.swift:2", "Shapes.swift:3"]);
        expect(await refs(5, "draw")).toEqual(["Shapes.swift:5"]);
        expect(await refs(6, "measure")).toEqual(["Shapes.swift:6", "Shapes.swift:7"]);
        expect(await refs(8, "log")).toEqual([
          "Shapes.swift:8",
          "Shapes.swift:10",
          "Shapes.swift:10",
          "Shapes.swift:10",
        ]);
        expect(await refs(9, "log")).toEqual(["Shapes.swift:9"]);
        expect(await refs(11, "nested")).toEqual(["Shapes.swift:11", "Shapes.swift:12"]);
        expect(await refs(14, "run")).toEqual(["Shapes.swift:14", "Shapes.swift:16", "Shapes.swift:18"]);
        expect(await refs(15, "helper")).toEqual(["Shapes.swift:15", "Shapes.swift:16", "Shapes.swift:18"]);
        const graph = await buildSymbolGraphDetailed(index);
        const file = fixture.paths["Shapes.swift"]!;
        await expectCalls(index, graph, file, "render", [at(2, "draw")]);
        await expectCalls(index, graph, file, "measureAll", [at(6, "measure")]);
        await expectCalls(index, graph, file, "logAll", [at(8, "log")]);
        await expectCalls(index, graph, file, "nestedUse", [at(11, "nested")]);
        await expectCalls(index, graph, file, "execute", [at(14, "run"), at(15, "helper")]);
        await expectCalls(index, graph, file, "viaReceiver", [at(14, "run"), at(15, "helper")]);
      });
    });
  });

  it("rejects a mislabeled call only when overloads compete for it", async () => {
    useTypeScriptEngine("a rejected Swift call");
    const rows = [
      "func place(_ name: String, at point: Int = 0, scale: Int = 1) {}",
      'func placeAll() { place("a", at: 1); place("a", scale: 2); place("a", 3); place() }',
      "func tally(_ items: Int...) {}",
      "func tallyAll() { tally(1, 2, 3); tally(label: 1) }",
      "func pick(_ item: Int, at point: Int = 0) {}",
      "func pick(_ item: Int, scale: Int) {}",
      "func pickAll() { pick(1, at: 2); pick(1, 3); pick(1, other: 2) }",
    ];
    await withFixture("cg-swift-call-reject-", { "Reject.swift": rows }, async (fixture, root) => {
      const at = (line: number, token: string, occurrence = 0) =>
        siteOf(fixture, "Reject.swift", line, token, occurrence);
      await eachIndexPass(root, async (index) => {
        await expectGoto(index, at(2, "place("), at(1, "place"));
        await expectGoto(index, at(2, "place(", 1), at(1, "place"));
        // A lone function stays the target of a call whose labels or argument count do not fit it.
        await expectGoto(index, at(2, "place(", 2), at(1, "place"));
        await expectGoto(index, at(2, "place(", 3), at(1, "place"));
        await expectGoto(index, at(4, "tally("), at(3, "tally"));
        await expectGoto(index, at(4, "tally(", 1), at(3, "tally"));
        // Two overloads compete: the labels pick the one `at:` call and reject the calls that neither accepts.
        await expectGoto(index, at(7, "pick("), at(5, "pick"));
        await expectUnresolved(index, at(7, "pick(", 1));
        await expectUnresolved(index, at(7, "pick(", 2));
      });
    });
  });
});

describe("Swift calls that miscount their only candidate", () => {
  it("keeps a lone same-name function as the target, whatever its labels, and rejects competing overloads", async () => {
    useTypeScriptEngine("a rejected Swift call");
    const rows = [
      "func helper(_ a: String, b: Int) {}",
      'func run() { helper("x") }',
      "func two(_ a: Int) {}",
      "func twoAll() { two(1, 2) }",
      "func pair(_ a: Int) {}",
      "func pair(_ a: Int, _ b: Int, _ c: Int) {}",
      "func pairAll() { pair(1, 2) }",
      "func named(to value: Int) {}",
      'func namedAll() { named("x") }',
      "func tag(to value: Int) {}",
      "func tag(from value: Int) {}",
      'func tagAll() { tag("x") }',
    ];
    await withFixture("cg-swift-lone-miscount-", { "Lone.swift": rows }, async (fixture, root) => {
      const at = (line: number, token: string) => siteOf(fixture, "Lone.swift", line, token);
      await eachIndexPass(root, async (index) => {
        // Too few and too many arguments: the one `helper` and the one `two` remain the targets.
        await expectGoto(index, at(2, "helper"), at(1, "helper"));
        await expectGoto(index, at(4, "two("), at(3, "two"));
        // Neither `pair` accepts two arguments and both fit, so the call picks none.
        await expectUnresolved(index, at(7, "pair("));
        // An unlabeled argument where `to:` is required is a wrong label, yet the one `named` stays the target.
        await expectGoto(index, at(9, "named("), at(8, "named"));
        // Two overloads compete and neither takes an unlabeled argument, so the call picks none.
        await expectUnresolved(index, at(12, "tag("));
        const graph = await buildSymbolGraphDetailed(index);
        const file = fixture.paths["Lone.swift"]!;
        await expectCalls(index, graph, file, "run", [at(1, "helper")]);
        await expectCalls(index, graph, file, "twoAll", [at(3, "two")]);
        await expectCalls(index, graph, file, "pairAll", []);
        await expectCalls(index, graph, file, "namedAll", [at(8, "named")]);
        await expectCalls(index, graph, file, "tagAll", []);
      });
    });
  });
});

describe("Swift parameter lists the grammar could not parse", () => {
  const rows = [
    "func expect(_ value: Int, _ message: String, location: SourceLocation = #_sourceLocation) {}",
    'func useExpect() { expect(1, "m"); expect(1, "m", location: nil) }',
    "func twin(_ value: Int, loc: SourceLocation = #_sourceLocation) {}",
    "func twin(_ value: Int, extra: Int, loc: SourceLocation = #_sourceLocation) {}",
    "func useTwin() { twin(1); twin(1, extra: 2) }",
  ];

  it("gives such a callable no arity, so it is never rejected, and leaves overloads of it open", async () => {
    useTypeScriptEngine("a rejected Swift call");
    await withFixture("cg-swift-recovered-params-", { "Recovered.swift": rows }, async (fixture, root) => {
      const at = (line: number, token: string, occurrence = 0) =>
        siteOf(fixture, "Recovered.swift", line, token, occurrence);
      await eachIndexPass(root, async (index) => {
        const declared = [...index.byFile.values()]
          .flatMap((module) => module.locals)
          .filter((local) => local.kind === "function" && ["expect", "twin"].includes(local.localName));
        expect(declared).toHaveLength(3);
        for (const local of declared) {
          expect(local.callable?.arity, local.localName).toBeNull();
          expect(local.callable?.swiftParameters, local.localName).toBeUndefined();
        }
        // The one `expect` accepts both calls although its arity is unknown.
        await expectGoto(index, at(2, "expect("), at(1, "expect"));
        await expectGoto(index, at(2, "expect(", 1), at(1, "expect"));
        // Neither `twin` can be proven for a call, so no call picks one and the graph records no edge.
        await expectUnresolved(index, at(5, "twin("));
        await expectUnresolved(index, at(5, "twin(", 1));
        const graph = await buildSymbolGraphDetailed(index);
        await expectCalls(index, graph, fixture.paths["Recovered.swift"]!, "useTwin", []);
        await expectCalls(index, graph, fixture.paths["Recovered.swift"]!, "useExpect", [at(1, "expect")]);
      });
    });
  });
});

const SUBSCRIPTS = [
  "struct Store {",
  "  var items: [Int] = []",
  "  func items(at index: Int) -> Int { index }",
  "  func read() -> Int {",
  "    let first = self.items[0]",
  "    let second = items(at: 1)",
  "    let third = items[2]",
  "    return first + second + third",
  "  }",
  "}",
  "func outside(_ store: Store) -> Int {",
  "  let first = store.items[0]",
  "  let second = store.items(at: 1)",
  "  return first + second",
  "}",
];

describe("Swift subscripts and properties are not calls", () => {
  it("reads a subscripted property as a value and calls only the same-named method", async () => {
    await withFixture("cg-swift-subscript-", { "Store.swift": SUBSCRIPTS }, async (fixture, root) => {
      const at = (line: number, token: string) => siteOf(fixture, "Store.swift", line, token);
      const property = at(2, "items");
      const method = at(3, "items");
      await eachIndexPass(root, async (index) => {
        await expectGoto(index, at(5, "items"), property);
        await expectGoto(index, at(6, "items"), method);
        await expectGoto(index, at(7, "items"), property);
        await expectGoto(index, at(12, "items"), property);
        await expectGoto(index, at(13, "items"), method);
        expect(await referenceSites(index, property)).toEqual([
          "Store.swift:2",
          "Store.swift:5",
          "Store.swift:7",
          "Store.swift:12",
        ]);
        expect(await referenceSites(index, method)).toEqual(["Store.swift:3", "Store.swift:6", "Store.swift:13"]);
        // A subscript reads `items`; it never calls it, so only the method has call edges.
        const graph = await buildSymbolGraphDetailed(index);
        const file = fixture.paths["Store.swift"]!;
        await expectCalls(index, graph, file, "read", [method]);
        await expectCalls(index, graph, file, "outside", [method]);
      });
    });
  });
});

const MODE = [
  "enum Mode {",
  "  case fast",
  "  case slow",
  '  var label: String { switch self { case .fast: return "f"; case .slow: return "s" } }',
  "  init(flag: Bool) { self = flag ? .fast : .slow }",
  "  static func make() -> Self { .fast }",
  "  func maybe() -> Mode? { return .slow }",
  "  func other() -> Other { return .fast }",
  "}",
  "enum Other { case fast }",
];
const MODE_EXTRA = [
  "extension Mode {",
  "  func isFast() -> Bool { switch self { case .fast: return true; default: return false } }",
  "  func both(_ a: Mode, _ b: Mode) -> Bool { switch (a, b) { case (.fast, .slow): return true; default: return false } }",
  "}",
  "enum Answer { case value(Int); case failure }",
  "func handle(_ answer: Answer) -> Int { switch answer { case let .value(number): return number; case .failure: return 0 } }",
];

describe("Swift contextual enum cases keep the answers that Self, returns, and patterns prove", () => {
  it("resolves self switches, assignments, returns, optional returns, and tuple and binding patterns", async () => {
    await withFixture(
      "cg-swift-enum-forms-",
      { "Mode.swift": MODE, "ModeExtra.swift": MODE_EXTRA },
      async (fixture, root) => {
        const mode = (line: number, token: string) => siteOf(fixture, "Mode.swift", line, token);
        const extra = (line: number, token: string) => siteOf(fixture, "ModeExtra.swift", line, token);
        const fast = mode(2, "fast");
        const slow = mode(3, "slow");
        const otherFast = mode(10, "fast");
        await eachIndexPass(root, async (index) => {
          for (const use of [
            mode(4, "fast"), // `switch self` in the enum
            mode(5, "fast"), // `self = flag ? .fast : .slow`
            mode(6, "fast"), // single-expression `-> Self`
            extra(2, "fast"), // `switch self` in an extension in another file
            extra(3, "fast"), // `switch (a, b)` over parameters of type Mode
          ]) {
            await expectGoto(index, use, fast);
          }
          for (const use of [mode(4, "slow"), mode(5, "slow"), mode(7, "slow"), extra(3, "slow")]) {
            await expectGoto(index, use, slow);
          }
          await expectGoto(index, extra(6, "value"), extra(5, "value"));
          // `-> Other` selects the same-named case of the other enum, not `Mode.fast`.
          await expectGoto(index, mode(8, "fast"), otherFast);
          expect(await referenceSites(index, fast)).toEqual([
            "Mode.swift:2",
            "Mode.swift:4",
            "Mode.swift:5",
            "Mode.swift:6",
            "ModeExtra.swift:2",
            "ModeExtra.swift:3",
          ]);
          expect(await referenceSites(index, slow)).toEqual([
            "Mode.swift:3",
            "Mode.swift:4",
            "Mode.swift:5",
            "Mode.swift:7",
            "ModeExtra.swift:3",
          ]);
          expect(await referenceSites(index, otherFast)).toEqual(["Mode.swift:8", "Mode.swift:10"]);
        });
      },
    );
  });

  it("leaves a case unresolved when its context is not a project type or is Optional's own", async () => {
    const rows = [
      "enum Mode { case fast; case slow }",
      "struct Holder {",
      "  var outside: External { return .fast }",
      "  func nothing() -> Mode? { return .none }",
      "  func some() -> Mode? { return .some(.slow) }",
      "}",
    ];
    await withFixture("cg-swift-enum-unproven-", { "Unproven.swift": rows }, async (fixture, root) => {
      const at = (line: number, token: string, occurrence = 0) =>
        siteOf(fixture, "Unproven.swift", line, token, occurrence);
      await eachIndexPass(root, async (index) => {
        // `External` is not declared in the project, so `.fast` is one of its members.
        await expectUnresolved(index, at(3, "fast"));
        // `.none` and `.some` in a `Mode?` context are Optional's cases.
        await expectUnresolved(index, at(4, "none"));
        await expectUnresolved(index, at(5, "some", 1));
        expect(await referenceSites(index, at(1, "fast"))).toEqual(["Unproven.swift:1"]);
      });
    });
  });
});

describe("Swift member forms that main resolved", () => {
  it("lets a typealias hide an associatedtype and a property or static member answer its own use", async () => {
    const rows = [
      "protocol Container { associatedtype Item; func first() -> Item? }",
      "struct Box<T>: Container {",
      "  typealias Item = T",
      "  func first() -> Item? { nil }",
      "}",
      "extension Box where Item: Equatable { func same(_ other: Item) -> Bool { true } }",
      "protocol RoutesLike {}",
      "extension RoutesLike { func all(_ path: String) -> [Int] { [] } }",
      "struct Routes: RoutesLike {",
      "  var all: [Int] { [] }",
      "  var count: Int { self.all.count }",
      '  func run(_ routes: Routes) -> [Int] { routes.all("x") }',
      "}",
      "struct FileMeta {",
      "  let date: Int",
      "  let lastAccess: Int",
      "  static func lastAccess(lhs: FileMeta, rhs: FileMeta) -> Bool { true }",
      "}",
      "func ordered(_ metas: [FileMeta]) -> [FileMeta] { metas.sorted(by: FileMeta.lastAccess) }",
    ];
    await withFixture("cg-swift-member-forms-", { "Forms.swift": rows }, async (fixture, root) => {
      const at = (line: number, token: string, occurrence = 0) =>
        siteOf(fixture, "Forms.swift", line, token, occurrence);
      await eachIndexPass(root, async (index) => {
        // The concrete typealias, not the protocol's associatedtype, is the `Item` of `Box`.
        await expectGoto(index, at(6, "Item"), at(3, "Item"));
        // A plain read names the property; a call names the protocol extension's method.
        await expectGoto(index, at(11, "all"), at(10, "all"));
        await expectGoto(index, at(12, "all"), at(8, "all"));
        // An unapplied `Type.member` is the static function, never the instance property of that name.
        await expectGoto(index, at(19, "lastAccess"), at(17, "lastAccess"));
      });
    });
  });

  it("shows private members to extensions of nested types in the same file only", async () => {
    // The compiler rejects the private access from the nested type's extension.
    useTypeScriptEngine("a rejected Swift call");
    const rows = [
      "final class Retrier {",
      "  private static let queue = 1",
      "  struct State { var count = 0 }",
      "}",
      "extension Retrier.State { func peek() -> Int { Retrier.queue } }",
      "struct Stranger { func peek() -> Int { Retrier.queue } }",
    ];
    await withFixture("cg-swift-private-nested-", { "Retrier.swift": rows }, async (fixture, root) => {
      const at = (line: number, token: string) => siteOf(fixture, "Retrier.swift", line, token);
      await eachIndexPass(root, async (index) => {
        await expectGoto(index, at(5, "queue"), at(2, "queue"));
        await expectUnresolved(index, at(6, "queue"));
      });
    });
  });
});

describe("Swift receivers spelled like their member", () => {
  it("adds no call edge to the receiver variable but keeps proven function-valued properties", async () => {
    useTypeScriptEngine("the place of a doubt");
    const rows = [
      "import Foundation",
      "final class Cache {",
      "  private let lock = NSLock()",
      "  var handler: (Int) -> Int = { $0 }",
      "  func removeExpired() {",
      "    lock.lock()",
      "    lock.unlock()",
      "  }",
      "  func run() -> Int { self.handler(1) }",
      "}",
      "struct Holder { var handler: (Int) -> Int }",
      "func viaHolder(_ holder: Holder) -> Int { holder.handler(2) }",
      "final class Session {",
      "  var retry: Int = 0",
      "  var delegate: AnyObject?",
      "  func go() {",
      "    retry.retry(1)",
      "    delegate?.delegate(on: 1)",
      "  }",
      "}",
    ];
    await withFixture("cg-swift-receiver-member-", { "Cache.swift": rows }, async (fixture, root) => {
      const at = (line: number, token: string, occurrence = 0) =>
        siteOf(fixture, "Cache.swift", line, token, occurrence);
      await eachIndexPass(root, async (index) => {
        // After the dot, `lock` and `unlock` are members of NSLock, which the project does not declare.
        await expectUnresolved(index, at(6, "lock", 1));
        await expectUnresolved(index, at(7, "unlock"));
        await expectUnresolved(index, at(17, "retry", 1));
        await expectUnresolved(index, at(18, "delegate", 1));
        await expectGoto(index, at(6, "lock"), at(3, "lock"));
        // The variable's own uses are exact, but the unproven member after the dot keeps the claim partial.
        const partial = ["strategy_unavailable"];
        expect(await referenceAnswer(index, at(3, "lock"))).toEqual({
          sites: ["Cache.swift:3", "Cache.swift:6", "Cache.swift:7"],
          state: "partial",
          reasons: partial,
        });
        expect(await referenceAnswer(index, at(14, "retry"))).toEqual({
          sites: ["Cache.swift:14", "Cache.swift:17"],
          state: "partial",
          reasons: partial,
        });
        expect(await referenceAnswer(index, at(15, "delegate"))).toEqual({
          sites: ["Cache.swift:15", "Cache.swift:18"],
          state: "partial",
          reasons: partial,
        });
        // A function-valued property is called through its receiver, so every use of it is proven.
        expect(await referenceAnswer(index, at(4, "handler"))).toEqual({
          sites: ["Cache.swift:4", "Cache.swift:9"],
          state: "complete",
          reasons: [],
        });
        expect(await referenceAnswer(index, at(11, "handler"))).toEqual({
          sites: ["Cache.swift:11", "Cache.swift:12"],
          state: "complete",
          reasons: [],
        });
        const graph = await buildSymbolGraphDetailed(index);
        const file = fixture.paths["Cache.swift"]!;
        await expectCalls(index, graph, file, "removeExpired", []);
        await expectCalls(index, graph, file, "run", [at(4, "handler")]);
        await expectCalls(index, graph, file, "viaHolder", [at(11, "handler")]);
        await expectCalls(index, graph, file, "go", []);
      });
    });
  });
});

describe("Swift trailing closures nested in a declaration initializer", () => {
  it("counts and labels the whole call when `let x = f(a: 1) { }` nests the call", async () => {
    const rows = [
      "struct Monitor { func observe(a: Int, cb: () -> Void) -> Int { 0 } }",
      "func use(_ monitor: Monitor) -> Int {",
      "  let token = monitor.observe(a: 1) { }",
      "  return token",
      "}",
      "func render(a: Int, cb: () -> Void) -> Int { 0 }",
      "struct Runner {",
      "  func run(a: Int, cb: () -> Void) -> Int { 0 }",
      "  func go() -> Int {",
      "    let result = run(a: 1) { }",
      "    let drawn = render(a: 2) { }",
      "    return result + drawn",
      "  }",
      "}",
      "func fetch(a: Int, cb: () -> Void) async -> Int { 0 }",
      "func load(a: Int, cb: () -> Void) async throws -> Int { 0 }",
      "struct Loader {",
      "  func refresh(a: Int, cb: () -> Void) async -> Int { 0 }",
      "  func reload() async throws -> Int {",
      "    let awaited = await fetch(a: 1) { }",
      "    let tried = try await load(a: 2) { }",
      "    let member = await refresh(a: 3) { }",
      "    return awaited + tried + member",
      "  }",
      "}",
    ];
    await withFixture("cg-swift-nested-trailing-", { "Nested.swift": rows }, async (fixture, root) => {
      const at = (line: number, token: string) => siteOf(fixture, "Nested.swift", line, token);
      await eachIndexPass(root, async (index) => {
        await expectGoto(index, at(3, "observe"), at(1, "observe"));
        await expectGoto(index, at(10, "run"), at(8, "run"));
        await expectGoto(index, at(11, "render"), at(6, "render"));
        // `await` wraps the inner call in the call that holds the trailing closure; `try await` keeps one call.
        await expectGoto(index, at(20, "fetch"), at(15, "fetch"));
        await expectGoto(index, at(21, "load"), at(16, "load"));
        await expectGoto(index, at(22, "refresh"), at(18, "refresh"));
        // Each call is proven, so the references of its declaration are complete, not merely the sites found.
        const complete = (...sites: string[]): ReferenceAnswer => ({ sites, state: "complete", reasons: [] });
        expect(await referenceAnswer(index, at(15, "fetch"))).toEqual(complete("Nested.swift:15", "Nested.swift:20"));
        expect(await referenceAnswer(index, at(16, "load"))).toEqual(complete("Nested.swift:16", "Nested.swift:21"));
        expect(await referenceAnswer(index, at(18, "refresh"))).toEqual(complete("Nested.swift:18", "Nested.swift:22"));
        expect(await referenceAnswer(index, at(1, "observe"))).toEqual(complete("Nested.swift:1", "Nested.swift:3"));
        expect(await referenceAnswer(index, at(8, "run"))).toEqual(complete("Nested.swift:8", "Nested.swift:10"));
        expect(await referenceAnswer(index, at(6, "render"))).toEqual(complete("Nested.swift:6", "Nested.swift:11"));
        const graph = await buildSymbolGraphDetailed(index);
        const file = fixture.paths["Nested.swift"]!;
        await expectCalls(index, graph, file, "use", [at(1, "observe")]);
        await expectCalls(index, graph, file, "go", [at(8, "run"), at(6, "render")]);
        await expectCalls(index, graph, file, "reload", [at(15, "fetch"), at(16, "load"), at(18, "refresh")]);
      });
    });
  });
});

describe("Swift leading-dot static members", () => {
  it("resolves OptionSet constants and static functions from the context a literal, return, or argument proves", async () => {
    useTypeScriptEngine("a likely definition");
    const rows = [
      "struct RectCorner: OptionSet {",
      "  let rawValue: Int",
      "  static let topLeft = RectCorner(rawValue: 1)",
      "  static let topRight = RectCorner(rawValue: 2)",
      "  static let all: RectCorner = [.topLeft, .topRight]",
      "  static let both = [RectCorner.topLeft, .topRight]",
      "  static func range(_ max: Int) -> RectCorner { RectCorner(rawValue: max) }",
      "  static func make() -> RectCorner { .range(3) }",
      "}",
      "enum Other { case topLeft }",
      "func render(corners: RectCorner) {}",
      "func build() { render(corners: [.topLeft]) }",
      "func foreign() -> Foreign { .topLeft }",
      "extension RectCorner { static func range(min: Int, max: Int) -> RectCorner { RectCorner(rawValue: max - min) } }",
      "func spans() -> RectCorner { .range(min: 1, max: 2) }",
      "struct Box<T> { static let empty = Box<T>(); static func filled(_ value: Int) -> Box<T> { Box<T>() } }",
      "func empty() {}",
      "func absent() {}",
      "func make() -> Box<Int> { .empty }",
      "func pour() -> Box<Int> { .filled(1) }",
      "func miss() -> Box<Int> { .absent }",
    ];
    await withFixture("cg-swift-static-members-", { "Corner.swift": rows }, async (fixture, root) => {
      const at = (line: number, token: string) => siteOf(fixture, "Corner.swift", line, token);
      await eachIndexPass(root, async (index) => {
        // A typed OptionSet literal, a return type, and a parameter type prove the contextual type.
        await expectGoto(index, at(5, "topLeft"), at(3, "topLeft"));
        await expectGoto(index, at(5, "topRight"), at(4, "topRight"));
        await expectGoto(index, at(8, "range"), at(7, "range"));
        await expectGoto(index, at(12, "topLeft"), at(3, "topLeft"));
        // Argument labels pick among same-named static functions, including one declared in an extension.
        await expectGoto(index, at(15, "range"), at(14, "range"));
        // A generic written type names its nominal type; a same-named function elsewhere is not its member.
        await expectGoto(index, at(19, "empty"), at(16, "empty"));
        await expectGoto(index, at(20, "filled"), at(16, "filled"));
        await expectUnresolved(index, at(21, "absent"));
        // No context is proven for an untyped literal, so the bare lookup inside the type keeps its static member.
        await expectGoto(index, at(6, "topRight"), at(4, "topRight"));
        // An external contextual type owns its members, and `Other.topLeft` is a different declaration.
        await expectUnresolved(index, at(13, "topLeft"));
        // `foreign() -> Foreign { .topLeft }` names a member of an external type, so no site is provably another
        // declaration's: both `topLeft` declarations list their proven sites and claim partial coverage.
        const partial = ["strategy_unavailable"];
        expect(await referenceAnswer(index, at(3, "topLeft"))).toEqual({
          sites: ["Corner.swift:3", "Corner.swift:5", "Corner.swift:6", "Corner.swift:12"],
          state: "partial",
          reasons: partial,
        });
        expect(await referenceAnswer(index, at(10, "topLeft"))).toEqual({
          sites: ["Corner.swift:10"],
          state: "partial",
          reasons: partial,
        });
        // Every use of the other members is proven.
        const complete = (...sites: string[]): ReferenceAnswer => ({ sites, state: "complete", reasons: [] });
        expect(await referenceAnswer(index, at(4, "topRight"))).toEqual(
          complete("Corner.swift:4", "Corner.swift:5", "Corner.swift:6"),
        );
        expect(await referenceAnswer(index, at(7, "range"))).toEqual(complete("Corner.swift:7", "Corner.swift:8"));
        expect(await referenceAnswer(index, at(14, "range"))).toEqual(complete("Corner.swift:14", "Corner.swift:15"));
        expect(await referenceAnswer(index, at(16, "empty"))).toEqual(complete("Corner.swift:16", "Corner.swift:19"));
        expect(await referenceAnswer(index, at(16, "filled"))).toEqual(complete("Corner.swift:16", "Corner.swift:20"));
      });
    });
  });
});

describe("Swift references and renames of a miscounted lone call", () => {
  it("lists the call as a reference and renames it with its declaration from a cold and a reopened cache", async () => {
    useTypeScriptEngine("a rejected Swift call");
    const rows = ["func helper(_ a: String, b: Int) {}", 'func run() { helper("x") }'];
    await withFixture("cg-swift-lone-rename-", { "Lone.swift": rows }, async (fixture, root) => {
      const at = (line: number, token: string) => siteOf(fixture, "Lone.swift", line, token);
      await eachIndexPass(root, async (index) => {
        expect(await referenceSites(index, at(1, "helper"))).toEqual(["Lone.swift:1", "Lone.swift:2"]);
      });
      for (let pass = 0; pass < 2; pass += 1) {
        clearMemoryCache();
        const session = createAgentSession({ root, buildOptions: { cache: "disk" } });
        try {
          const preview = await previewRenameWithSession(session, {
            root,
            handle: "Lone.swift::helper",
            newName: "assist",
          });
          expect(preview.safe).toBe(true);
          expect(preview.unsafeSites).toEqual([]);
          expect(preview.edits.map((edit) => [edit.file, edit.oldText, edit.kind]).sort()).toEqual([
            ["Lone.swift", "helper", "definition"],
            ["Lone.swift", "helper", "reference"],
          ]);
        } finally {
          session.invalidate();
        }
      }
    });
  });
});

describe("Swift member calls that miscount their only candidate", () => {
  it("keeps a lone same-name member as the target, whatever its labels, and rejects competing overloads", async () => {
    useTypeScriptEngine("a rejected Swift call");
    const rows = [
      "class Box {",
      "  func target(_ x: Int) -> Int { x }",
      "  static func make(_ x: Int) -> Int { x }",
      "  func selfMiss() -> Int { self.target(1, 2) }",
      "  func implicitMiss() -> Int { target(1, 2) }",
      "  func labelMiss() -> Int { self.target(a: 1) }",
      "  func staticMiss() -> Int { Box.make(1, 2) }",
      "}",
      "func typedMiss(_ box: Box) -> Int { box.target(1, 2) }",
      "func localMiss() -> Int { let box = Box(); return box.target(1, 2) }",
      "func labelledMiss(_ box: Box) -> Int { box.target(a: 1) }",
      "class Pair {",
      "  func pick(_ x: Int) -> Int { x }",
      "  func pick(_ x: Int, _ y: Int, _ z: Int) -> Int { x }",
      "  func pickMiss() -> Int { self.pick(1, 2) }",
      "}",
      "struct Decoy { func target(_ x: Int, _ y: Int) -> Int { x } }",
    ];
    await withFixture("cg-swift-lone-member-", { "Box.swift": rows }, async (fixture, root) => {
      const at = (line: number, token: string, occurrence = 0) => siteOf(fixture, "Box.swift", line, token, occurrence);
      await eachIndexPass(root, async (index) => {
        // A wrong count keeps the lone member through `self`, an implicit receiver, a type, a parameter, and a local.
        for (const line of [4, 5, 9, 10]) await expectGoto(index, at(line, "target"), at(2, "target"));
        // A label no parameter has does not reject the lone member either, as before label matching.
        for (const line of [6, 11]) await expectGoto(index, at(line, "target"), at(2, "target"));
        await expectGoto(index, at(7, "make"), at(3, "make"));
        // Two overloads that both miscount compete for the call, so it picks none.
        await expectUnresolved(index, at(15, "pick", 1));
        expect(await referenceAnswer(index, at(2, "target"))).toEqual({
          sites: [
            "Box.swift:2",
            "Box.swift:4",
            "Box.swift:5",
            "Box.swift:6",
            "Box.swift:9",
            "Box.swift:10",
            "Box.swift:11",
          ],
          state: "complete",
          reasons: [],
        });
        expect(await referenceAnswer(index, at(3, "make"))).toEqual({
          sites: ["Box.swift:3", "Box.swift:7"],
          state: "complete",
          reasons: [],
        });
        // The graph records no edge for a call its target cannot accept.
        const graph = await buildSymbolGraphDetailed(index);
        const file = fixture.paths["Box.swift"]!;
        for (const caller of ["selfMiss", "implicitMiss", "staticMiss", "typedMiss", "localMiss"]) {
          await expectCalls(index, graph, file, caller, []);
        }
        // A wrong label alone leaves the call acceptable to its target, so the edge stays.
        await expectCalls(index, graph, file, "labelMiss", [at(2, "target")]);
        await expectCalls(index, graph, file, "labelledMiss", [at(2, "target")]);
        await expectCalls(index, graph, file, "pickMiss", []);
      });
    });
  });
});

describe("Swift leading-dot calls and static variables", () => {
  it("resolves a call to a static function or a function-valued variable, never to a variable holding a value", async () => {
    useTypeScriptEngine("a rejected Swift call");
    const rows = [
      "struct Cfg {",
      "  enum Storage { case disabled(cap: Int) }",
      "  var s: Storage",
      "  static var disabled: Cfg { .disabled(cap: 1) }",
      "  static func disabled(cap: Int) -> Cfg { Cfg(s: .disabled(cap: cap)) }",
      "  static let handler: @Sendable (Int) -> Cfg = { _ in Cfg(s: .disabled(cap: 0)) }",
      "  static var viaHandler: Cfg { .handler(2) }",
      "  static let value = Cfg(s: .disabled(cap: 9))",
      "  static var viaValue: Cfg { .value(3) }",
      "}",
    ];
    await withFixture("cg-swift-leading-dot-call-", { "Cfg.swift": rows }, async (fixture, root) => {
      const at = (line: number, token: string, occurrence = 0) => siteOf(fixture, "Cfg.swift", line, token, occurrence);
      await eachIndexPass(root, async (index) => {
        // The return type proves `Cfg`, whose call names the function, not the variable of the same name.
        await expectGoto(index, at(4, "disabled", 1), at(5, "disabled"));
        await expectGoto(index, at(7, "handler"), at(6, "handler"));
        // A variable that holds a value is not a callee, and an argument's contextual type is unproven.
        await expectUnresolved(index, at(9, "value"));
        await expectUnresolved(index, at(5, "disabled", 1));
        expect((await referenceAnswer(index, at(4, "disabled"))).sites).toEqual(["Cfg.swift:4"]);
        expect((await referenceAnswer(index, at(5, "disabled"))).sites).toEqual(["Cfg.swift:4", "Cfg.swift:5"]);
        expect((await referenceAnswer(index, at(8, "value"))).sites).toEqual(["Cfg.swift:8"]);
      });
    });
  });
});

describe("Swift calls of a variable member", () => {
  it("records a call edge only to enum cases and variables whose declaration is a function", async () => {
    const rows = [
      "struct Failure: Error {",
      '  static let message = "text"',
      "  static let render: @Sendable (Int) -> String = { String($0) }",
      "  static var handler = { (x: Int) in x }",
      "}",
      "enum Outcome { case payload(Int) }",
      "func run() { _ = Failure.message(for: 1) }",
      "func invoke() { _ = Failure.render(1) }",
      "func close() { _ = Failure.handler(1) }",
      "func build() { _ = Outcome.payload(1) }",
    ];
    await withFixture("cg-swift-variable-call-", { "Failure.swift": rows }, async (fixture, root) => {
      const at = (line: number, token: string) => siteOf(fixture, "Failure.swift", line, token);
      await eachIndexPass(root, async (index) => {
        const graph = await buildSymbolGraphDetailed(index);
        const file = fixture.paths["Failure.swift"]!;
        // `Failure.message(for:)` is an inherited or extension function, not the string the property holds.
        await expectCalls(index, graph, file, "run", []);
        await expectCalls(index, graph, file, "invoke", [at(3, "render")]);
        await expectCalls(index, graph, file, "close", [at(4, "handler")]);
        await expectCalls(index, graph, file, "build", [at(6, "payload")]);
      });
    });
  });
});

describe("Swift pattern bindings that shadow members", () => {
  it("never reads a pattern-bound local as the property or the method that shares its name", async () => {
    const rows = [
      "enum Parsed { case dup(String, originalInput: [Int]) }",
      "struct Gen {",
      "  var arguments: [String]",
      "  func arguments(for key: Int) -> [String] { [] }",
      "  func use(previous: String, arguments: [Int]) -> Int { 0 }",
      "  func shadowed(_ e: Parsed) -> Int {",
      "    switch e {",
      "    case .dup(let previous, originalInput: let arguments):",
      "      return use(previous: previous, arguments: arguments)",
      "    }",
      "  }",
      "  func read() -> Int { arguments.count }",
      "  func viaSelf() -> Int { self.arguments.count }",
      '  func param(_ arguments: [Int]) -> Int { use(previous: "", arguments: arguments) }',
      '  func local() -> Int { let arguments = [1]; return use(previous: "", arguments: arguments) }',
      "}",
    ];
    await withFixture("cg-swift-pattern-shadow-", { "Gen.swift": rows }, async (fixture, root) => {
      const at = (line: number, token: string, occurrence = 0) => siteOf(fixture, "Gen.swift", line, token, occurrence);
      await eachIndexPass(root, async (index) => {
        const binder = at(8, "arguments");
        await expectGoto(index, binder, binder);
        await expectGoto(index, at(9, "arguments", 1), binder);
        // Outside the case, bare and self-qualified reads still name the property; other locals bind their own reads.
        await expectGoto(index, at(12, "arguments"), at(3, "arguments"));
        await expectGoto(index, at(13, "arguments"), at(3, "arguments"));
        await expectGoto(index, at(14, "arguments", 2), at(14, "arguments"));
        await expectGoto(index, at(15, "arguments", 2), at(15, "arguments"));
        const refs = await referenceAnswer(index, at(3, "arguments"));
        expect(refs.sites).toEqual(["Gen.swift:3", "Gen.swift:12", "Gen.swift:13"]);
        const method = at(4, "arguments");
        expect(await referenceSpots(index, method)).toEqual([`Gen.swift:4:${method.column}`]);
      });
    });
  });
});

describe("Swift rename previews of receiver-spelled and leading-dot members", () => {
  const rows = [
    "import Foundation",
    "final class Cache {",
    "  private let lock = NSLock()",
    "  func removeExpired() {",
    "    lock.lock()",
    "  }",
    "}",
    "struct RectCorner {",
    "  static func range(_ max: Int) -> RectCorner { RectCorner() }",
    "  static func make() -> RectCorner { .range(3) }",
    "  static let topLeft = RectCorner()",
    "}",
    "func external(_ corner: Foreign) {}",
    "func use() { external(.topLeft) }",
  ];

  it("edits only proven sites, from a cold and a reopened cache", async () => {
    await withFixture("cg-swift-rename-members-", { "Cache.swift": rows }, async (_fixture, root) => {
      for (let pass = 0; pass < 2; pass += 1) {
        clearMemoryCache();
        const session = createAgentSession({ root, buildOptions: { cache: "disk" } });
        try {
          const sites = async (handle: string, newName: string) => {
            const preview = await previewRenameWithSession(session, { root, handle, newName });
            return {
              safe: preview.safe,
              edits: preview.edits.map((edit) => `${edit.range.start.line}:${edit.range.start.column}`).sort(),
            };
          };
          // The member after the dot belongs to NSLock, so it is never renamed with the variable.
          expect(await sites("Cache.swift::lock", "mutex")).toEqual({ safe: false, edits: ["3:15", "5:5"] });
          // The leading-dot call is a proven use of the static function in its return context.
          expect(await sites("Cache.swift::range", "span")).toEqual({ safe: true, edits: ["10:39", "9:15"].sort() });
          // `.topLeft` names a member of an external type here, so the use is unproven and the rename is unsafe.
          expect((await sites("Cache.swift::topLeft", "corner")).safe).toBe(false);
        } finally {
          session.invalidate();
        }
      }
    });
  });
});

describe("Swift callable facts after edits, deletes, renames, and restores", () => {
  it("answers from memory, reopened disk, and incremental builds as a cold build does", async () => {
    useTypeScriptEngine("a rejected Swift call");
    const send = [
      "extension Box {",
      '  func send(to value: String, retries: Int = 0) -> String { "to" }',
      '  func send(_ value: String) -> String { "plain" }',
      "}",
    ];
    const caller = [
      'func callTo(_ box: Box) -> String { box.send(to: "x") }',
      'func callPlain(_ box: Box) -> String { box.send("x") }',
      'func callRetries(_ box: Box) -> String { box.send(to: "x", retries: 2) }',
    ];
    const initial: Record<string, readonly string[]> = {
      "Lib/Box.swift": ["struct Box {}"],
      "Lib/Box+Send.swift": send,
      "Lib/Caller.swift": caller,
      "Lib/Miss.swift": ['func callMiss(_ box: Box) -> String { box.send("x", 1, 2) }'],
      // Another directory is another unit: its own `Box` neither sees nor shares the extension.
      "Elsewhere/Box.swift": [
        'struct Box { func send(_ value: String) -> String { "decoy" } }',
        'func elsewhere(_ box: Box) -> String { box.send("x") }',
      ],
    };
    const root = await mkdtemp(path.join(os.tmpdir(), "cg-swift-warm-cold-"));
    try {
      const written = await writeFixtureFiles(
        root,
        Object.fromEntries(Object.entries(initial).map(([file, lines]) => [file, `${lines.join("\n")}\n`])),
      );
      const state = new Map<string, readonly string[]>(Object.entries(initial));
      const paths = new Map<string, string>(Object.entries(written));
      const project: WarmColdProject = { root, state, paths };
      const compare = (step: string) => compareBuilds(project, ["send"], step);
      const write = async (file: string, lines: readonly string[]) => {
        state.set(file, lines);
        await writeFile(paths.get(file)!, `${lines.join("\n")}\n`);
      };
      const first = await compare("the initial build");

      // Edit an extension in another directory: `to:` becomes `into:`, so the calls spelling `to:` lose their callee.
      await write(
        "Lib/Box+Send.swift",
        send.map((line) => line.replace("send(to ", "send(into ")),
      );
      const edited = await compare("editing the extension");
      expect(edited).not.toEqual(first);

      // Delete a caller.
      await unlink(paths.get("Lib/Caller.swift")!);
      state.delete("Lib/Caller.swift");
      await compare("deleting the caller");

      // Rename the extension away and back.
      const away = paths.get("Lib/Box+Send.swift")!.replace("Box+Send.swift", "Box+Send2.swift");
      await rename(paths.get("Lib/Box+Send.swift")!, away);
      state.set("Lib/Box+Send2.swift", state.get("Lib/Box+Send.swift")!);
      state.delete("Lib/Box+Send.swift");
      paths.set("Lib/Box+Send2.swift", away);
      await compare("renaming the extension");
      await rename(away, paths.get("Lib/Box+Send.swift")!);
      state.set("Lib/Box+Send.swift", state.get("Lib/Box+Send2.swift")!);
      state.delete("Lib/Box+Send2.swift");
      await compare("renaming the extension back");

      // Restore the edited and the deleted files: the answers return to the first build's.
      await write("Lib/Box+Send.swift", send);
      await write("Lib/Caller.swift", caller);
      expect(await compare("restoring both files")).toEqual(first);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("Swift binders that shadow a property and a method", () => {
  const rows = [
    "enum Parsed { case dup(String, originalInput: [Int]) }",
    "struct Failure: Error { var code = 0 }",
    "enum Bad: Error { case bad([Int]) }",
    "struct Gen {",
    "  var arguments: [String] = []",
    "  func arguments(for key: Int) -> Int { key }",
    "  func take(_ value: Any) {}",
    "  func fail() throws {}",
    "  func tuple(_ o: ([Int], Int)) { let (arguments, _) = o; take(arguments.reduce(0, +)) }",
    "  func forTuple(_ o: [([Int], Int)]) { for (arguments, _) in o { take(arguments.reduce(0, +)) } }",
    "  func ifVar(_ o: [Int]?) { if var arguments = o { arguments.append(1) } }",
    "  func varTuple(_ o: ([Int], Int)) { var (arguments, _) = o; arguments.append(1) }",
    "  func whileVar(_ o: [Int]?) { while var arguments = o { arguments.append(1); break } }",
    "  func ifLet(_ o: [Int]?) { if let arguments = o { take(arguments.reduce(0, +)) } }",
    "  func guardLet(_ o: [Int]?) { guard let arguments = o else { return }; take(arguments.reduce(0, +)) }",
    "  func forIn(_ o: [[Int]]) { for arguments in o { take(arguments.reduce(0, +)) } }",
    "  func closure() { let g = { (arguments: [Int]) in take(arguments.reduce(0, +)) }; g([1]) }",
    "  func switchCase(_ p: Parsed) { switch p { case .dup(_, originalInput: let arguments): take(arguments.reduce(0, +)) } }",
    "  func ifCase(_ p: Parsed) { if case .dup(_, originalInput: let arguments) = p { take(arguments.reduce(0, +)) } }",
    "  func guardCase(_ p: Parsed) { guard case .dup(_, originalInput: let arguments) = p else { return }; take(arguments.reduce(0, +)) }",
    "  func whileCase(_ p: Parsed) { while case .dup(_, originalInput: let arguments) = p { take(arguments.reduce(0, +)); break } }",
    "  func catchLet() throws { do { try fail() } catch let arguments { throw arguments } }",
    "  func catchCast() { do { try fail() } catch let arguments as Failure { take(arguments.code) } catch {} }",
    "  func catchCase() { do { try fail() } catch Bad.bad(let arguments) { take(arguments.reduce(0, +)) } catch {} }",
    "  func property() -> Int { arguments.count }",
    "}",
    "struct Solo {",
    "  var arguments: [String] = []",
    "  func take(_ value: Any) {}",
    "  func read() { take(arguments) }",
    "  func viaSelf() { take(self.arguments) }",
    "}",
  ];
  // The 1-based line of the first row that declares `needle`, so rows can be added without renumbering the test.
  const lineOf = (needle: string): number => rows.findIndex((row) => row.includes(needle)) + 1;

  it("resolves statement binders and closure parameters without taking references from their member decoys", async () => {
    await withFixture("cg-swift-binder-forms-", { "Gen.swift": rows }, async (fixture, root) => {
      const at = (line: number, token: string, occurrence = 0) => siteOf(fixture, "Gen.swift", line, token, occurrence);
      const propertyLine = lineOf("var arguments: [String] = []");
      const methodLine = lineOf("func arguments(for");
      const takeLine = lineOf("func take");
      const failLine = lineOf("func fail");
      const closureLine = lineOf("func closure(");
      const readLine = lineOf("func property()");
      const soloLine = lineOf("struct Solo") + 1;
      const binderCallers = {
        value: ["tuple", "forTuple", "ifLet", "guardLet", "forIn", "switchCase", "ifCase", "guardCase", "whileCase"],
        thrown: ["catchCast", "catchCase"],
        mutated: ["ifVar", "varTuple", "whileVar"],
      };
      await eachIndexPass(root, async (index) => {
        const binderNames = [...Object.values(binderCallers).flat(), "catchLet"];
        for (const caller of binderNames) {
          const line = lineOf(`func ${caller}(`);
          const declaration = at(line, "arguments");
          const read = at(line, "arguments", 1);
          await expectGoto(index, declaration, declaration);
          await expectGoto(index, read, declaration);
          expect(await referenceSpots(index, declaration)).toEqual(
            [declaration, read].map(({ line, column }) => `Gen.swift:${line}:${column}`),
          );
        }
        // A typed closure parameter has its own binding, not the same-named property or method.
        const parameter = at(closureLine, "arguments");
        const read = at(closureLine, "arguments", 1);
        await expectGoto(index, parameter, parameter);
        await expectGoto(index, read, parameter);
        expect(await referenceSpots(index, parameter)).toEqual(
          [parameter, read].map(({ line, column }) => `Gen.swift:${line}:${column}`),
        );
        await expectGoto(index, at(readLine, "arguments"), at(propertyLine, "arguments"));
        // All binders name local values, so neither the property's nor the method's references contain these reads.
        expect(await referenceAnswer(index, at(propertyLine, "arguments"))).toEqual({
          sites: [`Gen.swift:${propertyLine}`, `Gen.swift:${readLine}`],
          state: "complete",
          reasons: [],
        });
        expect((await referenceAnswer(index, at(methodLine, "arguments"))).sites).toEqual([`Gen.swift:${methodLine}`]);
        // Without the same-named method nothing is ambiguous, so a plain read keeps naming the property.
        await expectGoto(index, at(soloLine + 2, "arguments"), at(soloLine, "arguments"));
        await expectGoto(index, at(soloLine + 3, "arguments"), at(soloLine, "arguments"));
        const graph = await buildSymbolGraphDetailed(index);
        const file = fixture.paths["Gen.swift"]!;
        for (const caller of binderCallers.value) await expectCalls(index, graph, file, caller, [at(takeLine, "take")]);
        await expectCalls(index, graph, file, "catchLet", [at(failLine, "fail")]);
        for (const caller of binderCallers.thrown) {
          await expectCalls(index, graph, file, caller, [at(failLine, "fail"), at(takeLine, "take")]);
        }
        // The closure calls `take` and its own local `g`, never the property or the method named by its binder.
        await expectCalls(index, graph, file, "closure", [at(takeLine, "take"), at(closureLine, "g")]);
        for (const caller of [...binderCallers.mutated, "property"]) await expectCalls(index, graph, file, caller, []);
      });
    });
  });
});

describe("Swift inherited members that miscount or mislabel their only candidate", () => {
  const rows = [
    "class Base {",
    "  func solo(x: Int) -> Int { x }",
    "  func twice(_ a: Int) -> Int { a }",
    "  static func make(x: Int) -> Int { x }",
    "  func pick(_ a: Int) -> Int { a }",
    "  func pick(_ a: Int, _ b: Int, _ c: Int) -> Int { a }",
    "}",
    "class Derived: Base {",
    "  func viaImplicit() -> Int { solo(a: 1) }",
    "  func viaSelf() -> Int { self.solo(a: 1) }",
    "  func viaSuper() -> Int { super.solo(a: 1) }",
    "  func countImplicit() -> Int { twice(1, 2) }",
    "  func countSelf() -> Int { self.twice(1, 2) }",
    "  func countSuper() -> Int { super.twice(1, 2) }",
    "  func viaStatic() -> Int { Derived.make(a: 1) }",
    "  func competing() -> Int { pick(1, 2) }",
    "}",
    "class Leaf: Derived {}",
    "func viaTyped(_ derived: Derived) -> Int { derived.solo(a: 1) }",
    "func viaSubclass() -> Int { let leaf = Leaf(); return leaf.solo(a: 1) }",
    "func countTyped(_ derived: Derived) -> Int { derived.twice(1, 2) }",
    "func viaBase(_ base: Base) -> Int { base.solo(a: 1) }",
    "class Top { func level(x: Int) -> Int { x } }",
    "class Mid: Top { func level(y: Int) -> Int { y } }",
    "class Low: Mid { func lowCall() -> Int { level(w: 1) } }",
    "class Twin { func both(x: Int) -> Int { x }; func both(y: Int) -> Int { y } }",
    "class TwinUser: Twin { func twinCall() -> Int { both(a: 1) } }",
  ];
  // The 1-based line of the first row that contains `needle`, so rows can be added without renumbering the test.
  const lineOf = (needle: string): number => rows.findIndex((row) => row.includes(needle)) + 1;
  const labelCallers = ["viaImplicit", "viaSelf", "viaSuper", "viaTyped", "viaSubclass", "viaBase"];
  const countCallers = ["countImplicit", "countSelf", "countTyped"];
  const sitesOf = (declaration: number, callers: readonly string[]): string[] =>
    [declaration, ...callers.map((caller) => lineOf(`func ${caller}(`))]
      .sort((a, b) => a - b)
      .map((line) => `Inherit.swift:${line}`);

  it("keeps the only same-name member of a base class as the target of a mislabeled or miscounted call", async () => {
    useTypeScriptEngine("a rejected Swift call");
    await withFixture("cg-swift-inherited-lone-", { "Inherit.swift": rows }, async (fixture, root) => {
      const at = (line: number, token: string) => siteOf(fixture, "Inherit.swift", line, token);
      const solo = lineOf("func solo(");
      const twice = lineOf("func twice(");
      const make = lineOf("static func make(");
      const mid = lineOf("class Mid");
      await eachIndexPass(root, async (index) => {
        // A wrong label keeps the inherited member through every receiver, `super` included.
        for (const caller of labelCallers) {
          await expectGoto(index, at(lineOf(`func ${caller}(`), "solo"), at(solo, "solo"));
        }
        // So does a wrong argument count, except through `super`, which never stands in for a miscounted call.
        for (const caller of countCallers) {
          await expectGoto(index, at(lineOf(`func ${caller}(`), "twice"), at(twice, "twice"));
        }
        await expectUnresolved(index, at(lineOf("func countSuper("), "twice"));
        await expectGoto(index, at(lineOf("func viaStatic("), "make"), at(make, "make"));
        // Two overloads of the base class compete for a call that neither accepts.
        await expectUnresolved(index, at(lineOf("func competing("), "pick"));
        // The nearest declaring level decides: a declaration further up does not compete with a lone one.
        await expectGoto(index, at(lineOf("func lowCall("), "level"), at(mid, "level"));
        // Two declarations at one level compete, so a label that fits neither picks none.
        await expectUnresolved(index, at(lineOf("func twinCall("), "both"));
        expect(await referenceAnswer(index, at(solo, "solo"))).toEqual({
          sites: sitesOf(solo, labelCallers),
          state: "complete",
          reasons: [],
        });
        // The miscounted `super` call names the member without proof, so coverage stays partial.
        expect(await referenceAnswer(index, at(twice, "twice"))).toEqual({
          sites: sitesOf(twice, countCallers),
          state: "partial",
          reasons: ["strategy_unavailable"],
        });
        expect(await referenceAnswer(index, at(make, "make"))).toEqual({
          sites: sitesOf(make, ["viaStatic"]),
          state: "complete",
          reasons: [],
        });
        const graph = await buildSymbolGraphDetailed(index);
        const file = fixture.paths["Inherit.swift"]!;
        for (const caller of labelCallers) await expectCalls(index, graph, file, caller, [at(solo, "solo")]);
        await expectCalls(index, graph, file, "viaStatic", [at(make, "make")]);
        await expectCalls(index, graph, file, "lowCall", [at(mid, "level")]);
        // The graph records no edge for a call its target cannot accept, or for one that overloads contest.
        for (const caller of [...countCallers, "countSuper", "competing", "twinCall"]) {
          await expectCalls(index, graph, file, caller, []);
        }
      });
    });
  });
});

describe("Swift calls whose labels fit none of the overloads", () => {
  const rows = [
    "func one(x: Int) -> Int { x }",
    "func one(y: Int, z: Int) -> Int { y }",
    "func twin(x: Int) -> Int { x }",
    "func twin(y: Int) -> Int { y }",
    "func draw(at: Int, scale: Int) -> Int { at }",
    "func draw(at: Int, opacity: Int) -> Int { at }",
    "func draw(_ raw: Int) -> Int { raw }",
    "func log(_ msg: String, tag: String) {}",
    "func log(_ msg: String, tag: String, level: Int) {}",
    "func log(count: Int) {}",
    "func freeOne() -> Int { one(a: 1) }",
    "func freeTwo() -> Int { one(a: 1, 2) }",
    "func freeTwin() -> Int { twin(a: 1) }",
    "func freeDraw() -> Int { draw(at: 1) }",
    'func freeLog() { log("hi") }',
    "func place(_ name: String, at point: Int = 0, cb: () -> Void) {}",
    "func place(_ name: String, scale: Int, cb: () -> Void) {}",
    'func freePlace() { place("a", at: 1) {} }',
    'func boundPlace() { let x = place("a", at: 1) {}; _ = x }',
    "class Base {",
    "  func solo(x: Int) -> Int { x }",
    "  func solo(y: Int, z: Int) -> Int { y }",
    "  func pair(x: Int) -> Int { x }",
    "  func pair(y: Int) -> Int { y }",
    "  func draw(at: Int, scale: Int) -> Int { at }",
    "  func draw(at: Int, opacity: Int) -> Int { at }",
    "  func draw(_ raw: Int) -> Int { raw }",
    "  func viaImplicit() -> Int { solo(a: 1) }",
    "  func viaSelf() -> Int { self.solo(a: 1) }",
    "  func viaPair() -> Int { self.pair(a: 1) }",
    "  func implicitDraw() -> Int { draw(at: 1) }",
    "  func selfDraw() -> Int { self.draw(at: 1) }",
    "  func place(_ name: String, at point: Int = 0, cb: () -> Void) {}",
    "  func place(_ name: String, scale: Int, cb: () -> Void) {}",
    '  func memberPlace() { self.place("a", at: 1) {} }',
    "}",
    "class Derived: Base {",
    "  func inheritedImplicit() -> Int { solo(a: 1) }",
    "  func inheritedSelf() -> Int { self.solo(a: 1) }",
    "  func inheritedSuper() -> Int { super.solo(a: 1) }",
    "  func inheritedPair() -> Int { pair(a: 1) }",
    "}",
    "class Leaf: Derived {}",
    "func viaTyped(_ derived: Derived) -> Int { derived.solo(a: 1) }",
    "func viaSubclass() -> Int { let leaf = Leaf(); return leaf.solo(a: 1) }",
    "func typedPair(_ derived: Derived) -> Int { derived.pair(a: 1) }",
    "func viaDraw(_ base: Base) -> Int { base.draw(at: 1) }",
  ];
  // The 1-based line of the first row that contains `needle`, so rows can be added without renumbering the test.
  const lineOf = (needle: string): number => rows.findIndex((row) => row.includes(needle)) + 1;
  const soloCallers = [
    "viaImplicit",
    "viaSelf",
    "inheritedImplicit",
    "inheritedSelf",
    "inheritedSuper",
    "viaTyped",
    "viaSubclass",
  ];
  const sitesOf = (declaration: number, callers: readonly string[]): string[] =>
    [declaration, ...callers.map((caller) => lineOf(`func ${caller}(`))]
      .sort((a, b) => a - b)
      .map((line) => `Overloads.swift:${line}`);

  it("chooses the one overload whose argument count fits and leaves the call open otherwise", async () => {
    useTypeScriptEngine("a rejected Swift call");
    await withFixture("cg-swift-label-overloads-", { "Overloads.swift": rows }, async (fixture, root) => {
      const at = (line: number, token: string) => siteOf(fixture, "Overloads.swift", line, token);
      const oneX = lineOf("func one(x:");
      const oneYZ = lineOf("func one(y:");
      const solo = lineOf("func solo(x:");
      const freePlaceAt = at(lineOf("func place(_ name: String, at"), "place");
      const memberPlaceAt = at(lineOf("  func place(_ name: String, at"), "place");
      await eachIndexPass(root, async (index) => {
        await expectGoto(index, at(lineOf("func freePlace("), "place"), freePlaceAt);
        await expectGoto(index, at(lineOf("func boundPlace("), "place"), freePlaceAt);
        await expectGoto(index, at(lineOf("func memberPlace("), "place"), memberPlaceAt);
        // The labels fit neither \`one\`, so the argument count picks the overload it fits.
        await expectGoto(index, at(lineOf("func freeOne("), "one"), at(oneX, "one"));
        await expectGoto(index, at(lineOf("func freeTwo("), "one"), at(oneYZ, "one"));
        // Two overloads take one argument, so the count does not pick either.
        await expectUnresolved(index, at(lineOf("func freeTwin("), "twin"));
        // The same holds for members, whether declared on the receiver's type or inherited.
        for (const caller of soloCallers)
          await expectGoto(index, at(lineOf(`func ${caller}(`), "solo"), at(solo, "solo"));
        for (const caller of [
          "viaPair",
          "inheritedPair",
          "typedPair",
          "freeDraw",
          "freeLog",
          "implicitDraw",
          "selfDraw",
          "viaDraw",
        ]) {
          let token = "pair";
          if (caller.endsWith("Log")) token = "log";
          else if (caller.endsWith("Draw")) token = "draw";
          await expectUnresolved(index, at(lineOf(`func ${caller}(`), token));
        }
        const freeDrawRaw = at(lineOf("func draw(_ raw: Int)"), "draw");
        const memberDrawRaw = at(lineOf("  func draw(_ raw: Int)"), "draw");
        const freeLogCount = at(lineOf("func log(count: Int)"), "log");
        expect((await referenceAnswer(index, freeDrawRaw)).sites).toEqual(sitesOf(lineOf("func draw(_ raw: Int)"), []));
        expect((await referenceAnswer(index, memberDrawRaw)).sites).toEqual(
          sitesOf(lineOf("  func draw(_ raw: Int)"), []),
        );
        expect((await referenceAnswer(index, freeLogCount)).sites).toEqual(sitesOf(lineOf("func log(count: Int)"), []));
        expect(await referenceAnswer(index, at(oneX, "one"))).toEqual({
          sites: sitesOf(oneX, ["freeOne"]),
          state: "complete",
          reasons: [],
        });
        expect(await referenceAnswer(index, at(oneYZ, "one"))).toEqual({
          sites: sitesOf(oneYZ, ["freeTwo"]),
          state: "complete",
          reasons: [],
        });
        expect(await referenceAnswer(index, at(solo, "solo"))).toEqual({
          sites: sitesOf(solo, soloCallers),
          state: "complete",
          reasons: [],
        });
        const graph = await buildSymbolGraphDetailed(index);
        const file = fixture.paths["Overloads.swift"]!;
        await expectCalls(index, graph, file, "freeOne", [at(oneX, "one")]);
        await expectCalls(index, graph, file, "freeTwo", [at(oneYZ, "one")]);
        for (const caller of soloCallers) await expectCalls(index, graph, file, caller, [at(solo, "solo")]);
        for (const caller of [
          "freeTwin",
          "viaPair",
          "inheritedPair",
          "typedPair",
          "freeDraw",
          "freeLog",
          "implicitDraw",
          "selfDraw",
          "viaDraw",
        ]) {
          await expectCalls(index, graph, file, caller, []);
        }
        await expectCalls(index, graph, file, "freePlace", [freePlaceAt]);
        await expectCalls(index, graph, file, "boundPlace", [freePlaceAt]);
        await expectCalls(index, graph, file, "memberPlace", [memberPlaceAt]);
      });
    });
  });
});

describe("Swift private and fileprivate types with extensions", () => {
  const types = [
    "private protocol Hidden { func hide() }",
    "extension Hidden { func hide() {} }",
    "fileprivate protocol Shown { func show() }",
    "extension Shown { func show() {} }",
    "private class Base { func work() {} }",
    "extension Base { func more() {} }",
    "fileprivate class Core { func run() {} }",
    "extension Core { func extra() {} }",
    "fileprivate struct Item { var value = 1 }",
    "extension Item { func twice() -> Int { value * 2 } }",
    "private struct Cache { var count = 0 }",
    "extension Cache { func total() -> Int { count } }",
    "protocol Open { func open() }",
    "extension Open { func open() {} }",
    "private struct Conformer: Hidden, Shown, Open {}",
    "private final class Derived: Base {}",
    "fileprivate final class Leaf: Core {}",
    "private struct Holder { var hidden: Hidden?; var shown: Shown?; var cache = Cache() }",
    "fileprivate func annotate(_ hidden: Hidden, _ item: Item) -> Item { item }",
    "fileprivate func tally(_ cache: Cache) -> Cache { cache }",
    "func construct() { _ = Item(); _ = Derived(); _ = Leaf(); _ = Cache() }",
    "fileprivate func generic<T: Shown>(_ value: T) {}",
    "fileprivate func measure(_ cache: Cache) -> Int { cache.total() }",
    "fileprivate func scale(_ item: Item) -> Int { item.twice() }",
  ];
  // Another file of the module sees only what is not private or fileprivate.
  const other = [
    "struct OutsiderOne: Hidden {}",
    "struct OutsiderTwo: Shown {}",
    "class OutsiderThree: Base {}",
    "func outsiderFour(_ item: Item) {}",
    "struct OutsiderFive: Open {}",
    "func outsiderSix(_ open: Open) {}",
    "class OutsiderSeven: Core {}",
    "func outsiderEight(_ cache: Cache) {}",
  ];
  const lineOf = (needle: string): number => types.findIndex((row) => row.includes(needle)) + 1;
  const sitesAt = (...lines: number[]): string[] => lines.map((line) => `Types.swift:${line}`);

  it("resolves a file-private type, never its extension header, and leaves other files without it", async () => {
    useTypeScriptEngine("a Swift construction");
    await withFixture(
      "cg-swift-private-ext-",
      { "Types.swift": types, "Other.swift": other },
      async (fixture, root) => {
        const here = (line: number, token: string, occurrence = 0) =>
          siteOf(fixture, "Types.swift", line, token, occurrence);
        const there = (line: number, token: string, occurrence = 0) =>
          siteOf(fixture, "Other.swift", line, token, occurrence);
        const hidden = here(lineOf("private protocol Hidden"), "Hidden");
        const shown = here(lineOf("fileprivate protocol Shown"), "Shown");
        const base = here(lineOf("private class Base"), "Base");
        const core = here(lineOf("fileprivate class Core"), "Core");
        const item = here(lineOf("fileprivate struct Item"), "Item");
        const cache = here(lineOf("private struct Cache"), "Cache");
        const open = here(lineOf("protocol Open"), "Open");
        const derived = here(lineOf("private final class Derived"), "Derived");
        const leaf = here(lineOf("fileprivate final class Leaf"), "Leaf");
        await eachIndexPass(root, async (index) => {
          // An extension header names the type it extends.
          await expectGoto(index, here(lineOf("extension Hidden"), "Hidden"), hidden);
          await expectGoto(index, here(lineOf("extension Shown"), "Shown"), shown);
          await expectGoto(index, here(lineOf("extension Base"), "Base"), base);
          await expectGoto(index, here(lineOf("extension Core"), "Core"), core);
          await expectGoto(index, here(lineOf("extension Item"), "Item"), item);
          await expectGoto(index, here(lineOf("extension Cache"), "Cache"), cache);
          // A conformance, an inheritance clause, an annotation, a constraint, and a construction name the type itself.
          const conformance = lineOf("private struct Conformer");
          await expectGoto(index, here(conformance, "Hidden"), hidden);
          await expectGoto(index, here(conformance, "Shown"), shown);
          await expectGoto(index, here(conformance, "Open"), open);
          await expectGoto(index, here(lineOf("private final class Derived"), "Base"), base);
          await expectGoto(index, here(lineOf("fileprivate final class Leaf"), "Core"), core);
          const holder = lineOf("private struct Holder");
          await expectGoto(index, here(holder, "Hidden"), hidden);
          await expectGoto(index, here(holder, "Shown"), shown);
          await expectGoto(index, here(holder, "Cache"), cache);
          const annotate = lineOf("fileprivate func annotate");
          await expectGoto(index, here(annotate, "Hidden"), hidden);
          await expectGoto(index, here(annotate, "Item"), item);
          await expectGoto(index, here(annotate, "Item", 1), item);
          const tally = lineOf("fileprivate func tally");
          await expectGoto(index, here(tally, "Cache"), cache);
          await expectGoto(index, here(tally, "Cache", 1), cache);
          const construct = lineOf("func construct");
          await expectGoto(index, here(construct, "Item"), item);
          await expectGoto(index, here(construct, "Derived"), derived);
          await expectGoto(index, here(construct, "Leaf"), leaf);
          await expectGoto(index, here(construct, "Cache"), cache);
          await expectGoto(index, here(lineOf("fileprivate func generic"), "Shown"), shown);
          // A call through a value of such a type reaches the method its extension declares.
          const measureRow = lineOf("fileprivate func measure");
          const scaleRow = lineOf("fileprivate func scale");
          await expectGoto(index, here(measureRow, "Cache"), cache);
          await expectGoto(index, here(scaleRow, "Item"), item);
          await expectGoto(index, here(measureRow, "total"), here(lineOf("func total"), "total"));
          await expectGoto(index, here(scaleRow, "twice"), here(lineOf("func twice"), "twice"));
          // Another file cannot name a private or fileprivate type, nor the extension header that spells it.
          await expectUnresolved(index, there(1, "Hidden"));
          await expectUnresolved(index, there(2, "Shown"));
          await expectUnresolved(index, there(3, "Base"));
          await expectUnresolved(index, there(4, "Item"));
          await expectUnresolved(index, there(7, "Core"));
          await expectUnresolved(index, there(8, "Cache"));
          await expectGoto(index, there(5, "Open"), open);
          await expectGoto(index, there(6, "Open"), open);
          expect(await referenceAnswer(index, hidden)).toEqual(
            partialAt("Other.swift:1:21", ...sitesAt(1, 2, 15, 18, 19)),
          );
          expect(await referenceAnswer(index, shown)).toEqual(
            partialAt("Other.swift:2:21", ...sitesAt(3, 4, 15, 18, 22)),
          );
          expect(await referenceAnswer(index, base)).toEqual(partialAt("Other.swift:3:22", ...sitesAt(5, 6, 16)));
          expect(await referenceAnswer(index, core)).toEqual(partialAt("Other.swift:7:22", ...sitesAt(7, 8, 17)));
          expect(await referenceAnswer(index, item)).toEqual(
            partialAt("Other.swift:4:27", ...sitesAt(9, 10, 19, 19, 21, 24)),
          );
          expect(await referenceAnswer(index, cache)).toEqual(
            partialAt("Other.swift:8:29", ...sitesAt(11, 12, 18, 20, 20, 21, 23)),
          );
          expect(await referenceAnswer(index, open)).toEqual({
            sites: ["Other.swift:5", "Other.swift:6", ...sitesAt(13, 14, 15)],
            state: "complete",
            reasons: [],
          });
          // The graph names the same declarations: a conformance, an inheritance clause, and a construction.
          const graph = await buildSymbolGraphDetailed(index);
          const file = fixture.paths["Types.swift"]!;
          await expectEdges(index, graph, file, "Conformer", "implements", [hidden, shown, open]);
          await expectEdges(index, graph, file, "Derived", "extends", [base]);
          await expectEdges(index, graph, file, "Leaf", "extends", [core]);
          await expectEdges(index, graph, file, "construct", "instantiates", [item, derived, leaf, cache]);
          await expectEdges(index, graph, file, "measure", "calls", [here(lineOf("func total"), "total")]);
          await expectEdges(index, graph, file, "scale", "calls", [here(lineOf("func twice"), "twice")]);
          const otherFile = fixture.paths["Other.swift"]!;
          await expectEdges(index, graph, otherFile, "OutsiderOne", "implements", []);
          await expectEdges(index, graph, otherFile, "OutsiderThree", "extends", []);
          await expectEdges(index, graph, otherFile, "OutsiderSeven", "extends", []);
          await expectEdges(index, graph, otherFile, "OutsiderFive", "implements", [open]);
        });
      },
    );
  });

  it("names the type an extension spells only when the project declares it", async () => {
    useTypeScriptEngine("a Swift construction");
    const rows = [
      "extension String { func escape() -> String { String(self) } }",
      "struct Mine { var value = 1 }",
      "extension Mine { func again() -> Mine { Mine() } }",
    ];
    await withFixture("cg-swift-extension-names-", { "Names.swift": rows }, async (fixture, root) => {
      const at = (line: number, token: string, occurrence = 0) =>
        siteOf(fixture, "Names.swift", line, token, occurrence);
      await eachIndexPass(root, async (index) => {
        // A type outside the project stays unresolved at the header and inside the extension, never the header.
        for (const occurrence of [0, 1, 2]) await expectUnresolved(index, at(1, "String", occurrence));
        // A declared type resolves to its declaration at the header and inside the extension.
        const mine = at(2, "Mine");
        for (const occurrence of [0, 1, 2]) await expectGoto(index, at(3, "Mine", occurrence), mine);
        const graph = await buildSymbolGraphDetailed(index);
        const file = fixture.paths["Names.swift"]!;
        await expectEdges(index, graph, file, "escape", "instantiates", []);
        await expectEdges(index, graph, file, "again", "instantiates", [mine]);
      });
    });
  });
});

describe("Swift unapplied member references", () => {
  const rows = [
    "struct Shape {",
    "  var side = 1",
    "  static var unit = 2",
    "  func area() -> Int { side }",
    "  static func square() -> Shape { Shape() }",
    "  var same = 1",
    "  func same(_ factor: Int) {}",
    "  static func twin() {}",
    "  var twin = 5",
    "}",
    "class Parent { var inherited = 1; func work() {}; class func build() {}; static var shared = 2 }",
    "class Child: Parent { var own = 1 }",
    "func references() {",
    "  _ = Shape.side",
    "  _ = Shape.unit",
    "  _ = Shape.area",
    "  _ = Shape.square",
    "  _ = Shape.same",
    "  _ = Shape.twin",
    "  _ = Parent.inherited",
    "  _ = Parent.work",
    "  _ = Parent.build",
    "  _ = Parent.shared",
    "  _ = Child.inherited",
    "  _ = Child.work",
    "  _ = Child.own",
    "}",
  ];
  // The 1-based line of the first row that contains `needle`, so rows can be added without renumbering the test.
  const lineOf = (needle: string): number => rows.findIndex((row) => row.includes(needle)) + 1;

  it("names a method or static member through its type, never an instance property", async () => {
    await withFixture("cg-swift-unapplied-", { "Unapplied.swift": rows }, async (fixture, root) => {
      const at = (line: number, token: string, occurrence = 0) =>
        siteOf(fixture, "Unapplied.swift", line, token, occurrence);
      const use = (member: string, type: string) => at(lineOf(`_ = ${type}.${member}`), member);
      await eachIndexPass(root, async (index) => {
        // A static member, a method, and an inherited method are nameable through the type.
        await expectGoto(index, use("unit", "Shape"), at(lineOf("static var unit"), "unit"));
        await expectGoto(index, use("area", "Shape"), at(lineOf("func area"), "area"));
        await expectGoto(index, use("square", "Shape"), at(lineOf("static func square"), "square"));
        await expectGoto(index, use("work", "Parent"), at(lineOf("func work"), "work"));
        await expectGoto(index, use("build", "Parent"), at(lineOf("class func build"), "build"));
        await expectGoto(index, use("shared", "Parent"), at(lineOf("static var shared"), "shared"));
        await expectGoto(index, use("work", "Child"), at(lineOf("func work"), "work"));
        // A method or static function wins over an instance property of the same spelling.
        await expectGoto(index, use("same", "Shape"), at(lineOf("func same"), "same"));
        await expectGoto(index, use("twin", "Shape"), at(lineOf("static func twin"), "twin"));
        // An instance property, declared or inherited, is not nameable through its type.
        await expectUnresolved(index, use("side", "Shape"));
        await expectUnresolved(index, use("inherited", "Parent"));
        await expectUnresolved(index, use("inherited", "Child"));
        await expectUnresolved(index, use("own", "Child"));
        expect((await referenceAnswer(index, at(lineOf("var side"), "side"))).sites).toEqual([
          `Unapplied.swift:${lineOf("var side")}`,
          `Unapplied.swift:${lineOf("func area")}`,
        ]);
      });
    });
  });
});

describe("Swift witnesses spelled differently from their requirements", () => {
  const rows = [
    "protocol Store {",
    "  associatedtype Item",
    "  func put(_ i: Item)",
    "}",
    "extension Store { func put(_ i: Item) {} }",
    "struct Mem: Store {",
    "  typealias Item = Int",
    "  func put(_ i: Int) {}",
    "  func put(name: String) {}",
    "}",
    "extension Mem {",
    "  func again() { self.put(1) }",
    "  func bare() { put(1) }",
    "}",
    "protocol Same { func same(as other: Self) }",
    "struct V: Same { func same(as other: V) {} }",
    "class Base<T> { func add(_ x: T) {} }",
    "class IntBase: Base<Int> { override func add(_ x: Int) {} }",
    "class More: IntBase { override func add(_ x: Int) {} }",
    "class Plain { func run(_ x: Int) {} }",
    "class Child: Plain { override func run(_ x: Int) {} }",
    "class MixBase<T> {",
    "  func mix(_ x: T) {}",
    "  func mix(_ x: String) {}",
    "}",
    "class IntMix: MixBase<Int> { override func mix(_ x: Int) {} }",
    "struct Box<T> {}",
    "protocol TupleStore {",
    "  associatedtype Item",
    "  func pack(_ value: (Item, Int))",
    "  func wrap(_ value: Box<(Item, Int)>)",
    "}",
    "struct GoodTupleMem: TupleStore {",
    "  typealias Item = String",
    "  func pack(_ value: (String, Int)) {}",
    "  func wrap(_ value: Box<(String, Int)>) {}",
    "}",
    "struct BadTupleMem: TupleStore {",
    "  typealias Item = String",
    "  func pack(_ value: (Int, Bool, Int)) {}",
    "  func wrap(_ value: Box<(Int, Bool, Int)>) {}",
    "}",
    "class Counter {",
    "  var count = 0",
    "  func count(of x: Int) -> Int { x }",
    "  func other() -> Int { 0 }",
    "  func read() -> Int { count(of: 1) + count + other() }",
    "}",
    'func useStore(_ m: Mem) { m.put(1); m.put(name: "a") }',
    "func useProtocol(_ s: Store) { s.put(1) }",
    "func useSame(_ v: V) { v.same(as: v) }",
    "func useAdd(_ i: IntBase) { i.add(1) }",
    "func useMore(_ m: More) { m.add(1) }",
    "func useChild(_ c: Child) { c.run(1) }",
    "func compete(_ m: IntMix) { m.mix(1) }",
    'func useGoodTuple(_ g: GoodTupleMem) { g.pack(("a", 2)); g.wrap(Box()) }',
    "func useBadTuple(_ b: BadTupleMem) { b.pack((1, 2)); b.wrap(Box()) }",
  ];
  const lineOf = (needle: string): number => {
    const line = rows.findIndex((row) => row.includes(needle));
    if (line < 0) throw new Error(`Missing row ${needle}`);
    return line + 1;
  };

  it("resolves the concrete member and keeps a different concrete overload unresolved", async () => {
    useTypeScriptEngine("a Swift protocol witness");
    await withFixture("cg-swift-witness-", { "Witness.swift": rows }, async (fixture, root) => {
      const at = (line: number, token: string, occurrence = 0) =>
        siteOf(fixture, "Witness.swift", line, token, occurrence);
      const sites = (lines: readonly number[]): string[] =>
        [...lines].sort((left, right) => left - right).map((line) => `Witness.swift:${line}`);
      await eachIndexPass(root, async (index) => {
        const put = at(lineOf("func put(_ i: Int)"), "put");
        const named = at(lineOf("func put(name:"), "put");
        const requirement = at(lineOf("func put(_ i: Item)"), "put");
        const same = at(lineOf("func same(as other: V)"), "same");
        const intAdd = at(lineOf("class IntBase"), "add");
        const moreAdd = at(lineOf("class More"), "add");
        const childRun = at(lineOf("class Child"), "run");
        const countLine = lineOf("func count(of");
        const otherLine = lineOf("func other()");
        const readLine = lineOf("func read()");

        await expectGoto(index, at(lineOf("m.put(1)"), "put"), put);
        await expectGoto(index, at(lineOf("m.put(1)"), "put", 1), named);
        await expectGoto(index, at(lineOf("s.put(1)"), "put"), requirement);
        await expectGoto(index, at(lineOf("self.put(1)"), "put"), put);
        await expectGoto(index, at(lineOf("func bare()"), "put"), put);
        await expectGoto(index, at(lineOf("v.same"), "same"), same);
        await expectGoto(index, at(lineOf("i.add(1)"), "add"), intAdd);
        await expectGoto(index, at(lineOf("m.add(1)"), "add"), moreAdd);
        await expectGoto(index, at(lineOf("c.run(1)"), "run"), childRun);
        // `mix(_: T)` and `mix(_: String)` both accept the call by count and labels.
        await expectUnresolved(index, at(lineOf("m.mix(1)"), "mix"));
        await expectGoto(index, at(lineOf("g.pack("), "pack"), at(lineOf("func pack(_ value: (String, Int))"), "pack"));
        await expectGoto(
          index,
          at(lineOf("g.wrap("), "wrap"),
          at(lineOf("func wrap(_ value: Box<(String, Int)>)"), "wrap"),
        );
        await expectUnresolved(index, at(lineOf("b.pack("), "pack"));
        await expectUnresolved(index, at(lineOf("b.wrap("), "wrap"));
        // The `func` keyword is the method's header, not a use of the same-named property.
        await expectGoto(index, at(countLine, "func"), at(countLine, "count"));
        await expectGoto(index, at(otherLine, "func"), at(otherLine, "other"));
        await expectGoto(index, at(readLine, "count"), at(countLine, "count"));
        await expectGoto(index, at(readLine, "count", 1), at(lineOf("var count"), "count"));
        await expectGoto(index, at(readLine, "other"), at(otherLine, "other"));

        expect(await referenceAnswer(index, put)).toEqual({
          sites: sites([
            lineOf("func put(_ i: Int)"),
            lineOf("self.put(1)"),
            lineOf("func bare()"),
            lineOf("m.put(1)"),
          ]),
          state: "complete",
          reasons: [],
        });
        expect(await referenceAnswer(index, named)).toEqual({
          sites: sites([lineOf("func put(name:"), lineOf("m.put(1)")]),
          state: "complete",
          reasons: [],
        });
        const competeLine = `Witness.swift:${lineOf("m.mix(1)")}`;
        expect((await referenceAnswer(index, at(lineOf("override func mix"), "mix"))).sites).not.toContain(competeLine);
        expect((await referenceAnswer(index, at(lineOf("func mix(_ x: String)"), "mix"))).sites).not.toContain(
          competeLine,
        );

        const graph = await buildSymbolGraphDetailed(index);
        const file = fixture.paths["Witness.swift"]!;
        await expectCalls(index, graph, file, "useStore", [put, named]);
        await expectCalls(index, graph, file, "useProtocol", [requirement]);
        await expectCalls(index, graph, file, "useSame", [same]);
        await expectCalls(index, graph, file, "useAdd", [intAdd]);
        await expectCalls(index, graph, file, "useMore", [moreAdd]);
        await expectCalls(index, graph, file, "useChild", [childRun]);
        await expectCalls(index, graph, file, "again", [put]);
        await expectCalls(index, graph, file, "bare", [put]);
        await expectCalls(index, graph, file, "compete", []);
        await expectCalls(index, graph, file, "useGoodTuple", [
          at(lineOf("func pack(_ value: (String, Int))"), "pack"),
          at(lineOf("func wrap(_ value: Box<(String, Int)>)"), "wrap"),
        ]);
        await expectCalls(index, graph, file, "useBadTuple", []);
      });
    });
  });
});

describe("Swift trailing closures against labeled overloads", () => {
  it("resolves a free function and a method whose same-named overloads carry other labels", async () => {
    const rows = [
      "func perform(to target: Int, action: () -> Void) {}",
      "func perform(at target: Int, action: () -> Void) {}",
      "struct Box {",
      "  func send(to target: Int, action: () -> Void) {}",
      "  func send(at target: Int, action: () -> Void) {}",
      "}",
      "struct Decoy { func send(to target: Int, action: () -> Void) {} }",
      "func use(box: Box) {",
      "  perform(to: 1) {}",
      "  box.send(to: 1) {}",
      "  perform(at: 2) {}",
      "  box.send(at: 2) {}",
      "}",
    ];
    await withFixture("cg-swift-trailing-labels-", { "Labels.swift": rows }, async (fixture, root) => {
      const at = (line: number, token: string) => siteOf(fixture, "Labels.swift", line, token);
      await eachIndexPass(root, async (index) => {
        await expectGoto(index, at(9, "perform"), at(1, "perform"));
        await expectGoto(index, at(10, "send"), at(4, "send"));
        await expectGoto(index, at(11, "perform"), at(2, "perform"));
        await expectGoto(index, at(12, "send"), at(5, "send"));
        const complete = (...sites: string[]): ReferenceAnswer => ({ sites, state: "complete", reasons: [] });
        expect(await referenceAnswer(index, at(1, "perform"))).toEqual(complete("Labels.swift:1", "Labels.swift:9"));
        expect(await referenceAnswer(index, at(2, "perform"))).toEqual(complete("Labels.swift:2", "Labels.swift:11"));
        expect(await referenceAnswer(index, at(4, "send"))).toEqual(complete("Labels.swift:4", "Labels.swift:10"));
        expect(await referenceAnswer(index, at(5, "send"))).toEqual(complete("Labels.swift:5", "Labels.swift:12"));
        expect(await referenceAnswer(index, at(7, "send"))).toEqual(complete("Labels.swift:7"));
        const graph = await buildSymbolGraphDetailed(index);
        const file = fixture.paths["Labels.swift"]!;
        await expectCalls(index, graph, file, "use", [
          at(1, "perform"),
          at(4, "send"),
          at(2, "perform"),
          at(5, "send"),
        ]);
      });
    });
  });
});

describe("Swift enum shorthand with an associated value", () => {
  it("resolves the payload case from its written type, excludes another enum's case, and renames it safely", async () => {
    const rows = [
      "enum Event { case empty; case value(Int) }",
      "enum Decoy { case value(Int) }",
      "func accept(_ event: Event) {}",
      "let first: Event = .value(1)",
      "accept(.value(2))",
      "func check(_ event: Event) {",
      "  switch event {",
      "  case .value(let number): print(number)",
      "  case .empty: break",
      "  }",
      "}",
    ];
    await withFixture("cg-swift-payload-case-", { "Event.swift": rows }, async (fixture, root) => {
      const at = (line: number, token: string) => siteOf(fixture, "Event.swift", line, token);
      await eachIndexPass(root, async (index) => {
        for (const line of [4, 5, 8]) await expectGoto(index, at(line, "value"), at(1, "value"));
        const complete = (...sites: string[]): ReferenceAnswer => ({ sites, state: "complete", reasons: [] });
        expect(await referenceAnswer(index, at(1, "value"))).toEqual(
          complete("Event.swift:1", "Event.swift:4", "Event.swift:5", "Event.swift:8"),
        );
        expect(await referenceAnswer(index, at(2, "value"))).toEqual(complete("Event.swift:2"));
      });
      for (let pass = 0; pass < 2; pass += 1) {
        clearMemoryCache();
        const session = createAgentSession({ root, buildOptions: { cache: "disk", threads: 1 } });
        try {
          const found = await workspaceSymbolsWithSession(session, { root, query: "value" });
          const preview = async (line: number) => {
            const symbol = found.symbols.find((candidate) => candidate.location.range.start.line === line);
            if (!symbol) throw new Error(`Missing value at ${line}`);
            const result = await previewRenameWithSession(session, { root, handle: symbol.handle, newName: "renamed" });
            return { safe: result.safe, lines: result.edits.map((edit) => edit.range.start.line).sort() };
          };
          expect(await preview(1)).toEqual({ safe: true, lines: [1, 4, 5, 8] });
          expect(await preview(2)).toEqual({ safe: true, lines: [2] });
        } finally {
          session.invalidate();
        }
      }
    });
  });
});

describe("Swift protocol property requirements", () => {
  const rows = {
    "Protocol.swift": [
      "protocol Named { var title: String { get set } }",
      "protocol Refined: Named { var subtitle: String { get } }",
    ],
    "Models.swift": [
      "struct Item: Named { var title: String }",
      "struct Deep: Refined { var title: String; var subtitle: String }",
      "struct Other { var title: String }",
      "struct Late {}",
      "struct Split { var title: String }",
    ],
    "Ext.swift": [
      'extension Late: Named { var title: String { get { "late" } set { } } }',
      "extension Split: Named {}",
    ],
    "Use.swift": [
      "func read(_ n: Named, _ i: Item, _ d: Deep, _ o: Other, _ l: Late, _ s: Split) {",
      "  _ = n.title",
      "  _ = i.title",
      "  _ = d.title",
      "  _ = o.title",
      "  _ = l.title",
      "  _ = s.title",
      "}",
    ],
  };

  it("lists protocol-typed uses with the requirement and concrete uses with the witness", async () => {
    await withFixture("cg-swift-property-requirement-", rows, async (fixture, root) => {
      const at = (file: string, line: number, token: string) => siteOf(fixture, file, line, token);
      await eachIndexPass(root, async (index) => {
        await expectGoto(index, at("Use.swift", 2, "title"), at("Protocol.swift", 1, "title"));
        await expectGoto(index, at("Use.swift", 3, "title"), at("Models.swift", 1, "title"));
        await expectGoto(index, at("Use.swift", 5, "title"), at("Models.swift", 3, "title"));
        await expectGoto(index, at("Use.swift", 6, "title"), at("Ext.swift", 1, "title"));
        const complete = (...sites: string[]): ReferenceAnswer => ({ sites, state: "complete", reasons: [] });
        expect(await referenceAnswer(index, at("Protocol.swift", 1, "title"))).toEqual(
          complete("Protocol.swift:1", "Use.swift:2"),
        );
        expect(await referenceAnswer(index, at("Models.swift", 1, "title"))).toEqual(
          complete("Models.swift:1", "Use.swift:3"),
        );
        expect(await referenceAnswer(index, at("Models.swift", 3, "title"))).toEqual(
          complete("Models.swift:3", "Use.swift:5"),
        );
      });
    });
  });

  it("never resolves a bare name, an argument label, or a binding in another file to a requirement", async () => {
    useTypeScriptEngine("a Swift call with a shared argument label");
    const files = {
      "Proto.swift": [
        "protocol Relay { var title: String { get }; var count: Int { get }; associatedtype Element; func send(to value: Int) }",
      ],
      "Use.swift": [
        "struct Maker { var title: String }",
        'func make() -> Maker { Maker(title: "x") }',
        "func use() { send(to: 1) }",
        "func show() { print(title) }",
        "func ifLet(_ x: String?) { if let title = x { print(title) } }",
        'func closure() { let f = { (title: String) in print(title) }; f("y") }',
        "func each(_ xs: [Int]) { xs.forEach { count in print(count) } }",
        "func pattern(_ o: Int?) { if case .some(let count) = o { print(count) } }",
        "func loop(_ ts: [String]) { for title in ts { print(title) } }",
        "struct Box<Element> { var item: Element }",
        "func param(title: String) { print(title) }",
      ],
    };
    await withFixture("cg-swift-requirement-leak-", files, async (fixture, root) => {
      const at = (line: number, token: string, occurrence = 0) => siteOf(fixture, "Use.swift", line, token, occurrence);
      await eachIndexPass(root, async (index) => {
        await expectUnresolved(index, at(2, "title"));
        await expectUnresolved(index, at(3, "send"));
        await expectUnresolved(index, at(4, "title"));
        // Condition, pattern, and loop reads bind their locals, never a protocol requirement.
        await expectGoto(index, at(5, "title", 1), at(5, "title"));
        await expectGoto(index, at(8, "count", 1), at(8, "count"));
        await expectGoto(index, at(9, "title", 1), at(9, "title"));
        await expectUnresolved(index, at(10, "Element", 1));
        // Typed and inferred closure parameters, like function parameters, bind their own reads.
        await expectGoto(index, at(6, "title", 1), at(6, "title"));
        await expectGoto(index, at(7, "count", 1), at(7, "count"));
        await expectGoto(index, at(11, "title", 1), at(11, "title"));
        for (const name of ["title", "count"]) {
          const requirement = siteOf(fixture, "Proto.swift", 1, name);
          expect(await referenceSpots(index, requirement)).toEqual([`Proto.swift:1:${requirement.column}`]);
        }
      });
    });
  });

  it("names the requirement through written protocol types but not through a generic constraint", async () => {
    useTypeScriptEngine("a Swift generic bound");
    const rows = [
      "protocol Named { var title: String { get } }",
      "func plain(_ n: Named) { _ = n.title }",
      "func existential(_ n: any Named) { _ = n.title }",
      "func opaque(_ n: some Named) { _ = n.title }",
      "func optional(_ n: Named?) { _ = n?.title }",
      "func generic<T: Named>(_ n: T) { _ = n.title }",
    ];
    await withFixture("cg-swift-requirement-receivers-", { "Receivers.swift": rows }, async (fixture, root) => {
      const at = (line: number, token: string) => siteOf(fixture, "Receivers.swift", line, token);
      await eachIndexPass(root, async (index) => {
        for (const line of [2, 3, 4, 5]) await expectGoto(index, at(line, "title"), at(1, "title"));
        await expectUnresolved(index, at(6, "title"));
        const references = await referenceAnswer(index, at(1, "title"));
        expect(references.sites).toEqual([1, 2, 3, 4, 5].map((line) => `Receivers.swift:${line}`));
        expect(references.state).toBe("partial");
      });
    });
  });

  it("renames a requirement with its proven witnesses and uses, and leaves a nonconformer alone", async () => {
    useTypeScriptEngine("a Swift protocol witness");
    await withFixture("cg-swift-property-rename-", rows, async (_fixture, root) => {
      for (let pass = 0; pass < 2; pass += 1) {
        clearMemoryCache();
        const session = createAgentSession({ root, buildOptions: { cache: "disk", threads: 1 } });
        try {
          const rename = async (name: string, file: string, line: number) => {
            const found = await workspaceSymbolsWithSession(session, { root, query: name });
            const symbol = found.symbols.find(
              (candidate) =>
                path.basename(candidate.location.file) === file && candidate.location.range.start.line === line,
            );
            if (!symbol) throw new Error(`Missing ${name} at ${file}:${line}`);
            const preview = await previewRenameWithSession(session, {
              root,
              handle: symbol.handle,
              newName: "renamed",
            });
            return {
              safe: preview.safe,
              edits: preview.edits.map((edit) => `${path.basename(edit.file)}:${edit.range.start.line}`).sort(),
              unsafe: preview.unsafeSites.map((site) => site.reason),
              why: preview.unsafeSites.map((site) => site.provenance.reason ?? "").join("|"),
            };
          };
          // The requirement, the witness of a type, of an extension, of a split extension, and of a refining protocol.
          expect(await rename("title", "Protocol.swift", 1)).toMatchObject({
            safe: true,
            edits: [
              "Ext.swift:1",
              "Models.swift:1",
              "Models.swift:2",
              "Models.swift:5",
              "Protocol.swift:1",
              "Use.swift:2",
              "Use.swift:3",
              "Use.swift:4",
              "Use.swift:6",
              "Use.swift:7",
            ],
          });
          // `Other` does not conform, so its property and its use stay out of the requirement's rename and rename alone.
          expect(await rename("title", "Models.swift", 3)).toMatchObject({
            safe: true,
            edits: ["Models.swift:3", "Use.swift:5"],
          });
          // A witness renamed alone would leave its type without the requirement.
          for (const [file, line] of [
            ["Models.swift", 1],
            ["Ext.swift", 1],
          ] as const) {
            const witness = await rename("title", file, line);
            expect(witness.safe).toBe(false);
            expect(witness.unsafe).toEqual(["ambiguous_target"]);
            expect(witness.why).toContain("protocol requirement");
          }
        } finally {
          session.invalidate();
        }
      }
    });
  });

  it("reports unsafe when a witness cannot be proven from the conformance clauses", async () => {
    useTypeScriptEngine("a Swift protocol witness");
    const unproven = [
      "protocol Parented { var inherited: String { get } }",
      'class Parent { var inherited: String { "p" } }',
      "class Child: Parent, Parented {}",
      "protocol Conditional { var cond: Int { get } }",
      "struct Box<T> {}",
      "extension Box: Conditional where T == Int { var cond: Int { 1 } }",
      "protocol Aliased { var aka: Int { get } }",
      "typealias AliasedAgain = Aliased",
      "struct ViaAlias: AliasedAgain { var aka: Int }",
      "protocol First { var shared: Int { get } }",
      "protocol Second { var shared: Int { get } }",
      "struct Both: First, Second { var shared: Int }",
      "protocol Overridden { var over: Int { get } }",
      "class Base: Overridden { var over: Int { 1 } }",
      "class Sub: Base { override var over: Int { 2 } }",
    ];
    await withFixture("cg-swift-property-unproven-", { "Unproven.swift": unproven }, async (_fixture, root) => {
      const session = createAgentSession({ root, buildOptions: { cache: "off", threads: 1 } });
      try {
        for (const [name, line] of [
          ["inherited", 1],
          ["cond", 4],
          ["aka", 7],
          ["shared", 10],
          ["over", 13],
        ] as const) {
          const found = await workspaceSymbolsWithSession(session, { root, query: name });
          const symbol = found.symbols.find((candidate) => candidate.location.range.start.line === line);
          if (!symbol) throw new Error(`Missing ${name} at ${line}`);
          const preview = await previewRenameWithSession(session, { root, handle: symbol.handle, newName: "renamed" });
          expect(preview.safe, name).toBe(false);
          expect(
            preview.unsafeSites.map((site) => site.reason),
            name,
          ).toContain("ambiguous_target");
        }
      } finally {
        session.invalidate();
      }
    });
  });

  it("reports unsafe, with its reason, for each form the witness walk cannot prove", async () => {
    useTypeScriptEngine("a Swift protocol witness");
    const named = "protocol Named { var title: String { get } }";
    type Case = { name: string; rows: string[]; token: string; line: number; why: string; edits?: string[] };
    const cases: Case[] = [
      {
        name: "a refining protocol that repeats the requirement",
        rows: [
          "protocol A { var x: Int { get } }",
          "protocol B: A { var x: Int { get } }",
          "struct S: B { var x: Int }",
        ],
        token: "x",
        line: 2,
        why: "a refined protocol declares the same requirement",
      },
      {
        name: "an enum case",
        rows: ["protocol Named { static var none: Self { get } }", "enum Kind: Named { case none }"],
        token: "none",
        line: 1,
        why: "an enum case may witness the requirement",
      },
      {
        name: "a nested conforming type",
        rows: [named, "struct Outer { struct Item: Named { var title: String } }"],
        token: "title",
        line: 1,
        why: "a nested conforming type may have uses that are not resolved",
      },
      {
        name: "a constrained extension that supplies a default",
        rows: [named, "protocol Other {}", 'extension Other where Self: Named { var title: String { "d" } }'],
        token: "title",
        line: 1,
        why: "a constrained protocol extension may supply a default",
      },
      {
        name: "more conforming types than the walk lists",
        rows: [named, ...Array.from({ length: 130 }, (_, count) => `struct Many${count}: Named { var title: String }`)],
        token: "title",
        line: 1,
        why: "the conforming types are too many to list",
        // The walk stops at the bound, so no witness is listed and none of its uses is searched.
        edits: ["Case.swift:1"],
      },
      {
        name: "more refining protocols than the walk lists",
        rows: [
          named.replace("Named", "P0"),
          ...Array.from({ length: 40 }, (_, count) => `protocol P${count + 1}: P${count} {}`),
        ],
        token: "title",
        line: 1,
        why: "the protocols that refine it are too many to list",
        edits: ["Case.swift:1"],
      },
    ];
    for (const { name, rows, token, line, why, edits } of cases) {
      await withFixture("cg-swift-property-reason-", { "Case.swift": rows }, async (_fixture, root) => {
        await eachRenameSession(root, async (session) => {
          const answer = await renamePreview(session, root, token, "Case.swift", line);
          expect(answer.safe, name).toBe(false);
          expect(answer.unsafe, name).toContain("ambiguous_target");
          expect(answer.why, name).toContain(why);
          if (edits) expect(answer.edits, name).toEqual(edits);
        });
      });
    }
  });

  it("keeps the parameters of protocol functions, initializers, and subscripts out of the requirement family", async () => {
    const files = {
      "Protocol.swift": [
        "protocol Store {",
        "  func put(_ key: Int)",
        "  func drop(_ key: Int)",
        "  init(_ path: String)",
        "  subscript(index: Int) -> Int { get }",
        "}",
      ],
      "Impl.swift": [
        "struct Impl: Store {",
        "  func put(_ key: Int) { _ = key }",
        "  func drop(_ key: Int) { _ = key }",
        "  init(_ path: String) { _ = path }",
        "  subscript(index: Int) -> Int { index }",
        "}",
      ],
    };
    await withFixture("cg-swift-requirement-parameters-", files, async (_fixture, root) => {
      await eachRenameSession(root, async (session) => {
        // Each parameter renames alone: a conformer's parameter and another requirement's parameter of the same
        // spelling are other declarations.
        for (const [name, file, line, edits] of [
          ["key", "Protocol.swift", 2, ["Protocol.swift:2"]],
          ["key", "Protocol.swift", 3, ["Protocol.swift:3"]],
          ["path", "Protocol.swift", 4, ["Protocol.swift:4"]],
          ["index", "Protocol.swift", 5, ["Protocol.swift:5"]],
          ["key", "Impl.swift", 2, ["Impl.swift:2", "Impl.swift:2"]],
          ["path", "Impl.swift", 4, ["Impl.swift:4", "Impl.swift:4"]],
          ["index", "Impl.swift", 5, ["Impl.swift:5", "Impl.swift:5"]],
        ] as const) {
          expect(await renamePreview(session, root, name, file, line), `${name} at ${file}:${line}`).toMatchObject({
            safe: true,
            edits,
            unsafe: [],
          });
        }
      });
    });
  });

  it("keeps an initializer parameter and label out of a requirement rename", async () => {
    useTypeScriptEngine("a Swift protocol witness");
    const rows = [
      "protocol Named { var title: String { get } }",
      "struct Item: Named {",
      "  var title: String",
      "  init(title: String) { self.title = title }",
      "}",
      "final class Box: Named {",
      "  let title: String",
      "  init(_ title: String, other: Int = 0) { self.title = title }",
      "}",
      "func read(_ n: Named, _ i: Item, _ b: Box) { _ = n.title; _ = i.title; _ = b.title }",
      'func build() { _ = Item(title: "x"); _ = Box("y") }',
    ];
    await withFixture("cg-swift-requirement-init-", { "Init.swift": rows }, async (_fixture, root) => {
      await eachRenameSession(root, async (session) => {
        const answer = await renamePreview(session, root, "title", "Init.swift", 1);
        const declaration = (line: number) => `Init.swift:${line}:${columnOf(rows, line, "title")}`;
        const member = (line: number, receiver: string) =>
          `Init.swift:${line}:${columnOf(rows, line, `${receiver}.title`) + receiver.length + 1}`;
        // The requirement, both witnesses, their `self.title` stores, and the three reads. The initializers keep
        // their parameter and label, and `Item(title:)` keeps its call.
        expect({ safe: answer.safe, unsafe: answer.unsafe, doubt: answer.doubt }).toEqual({
          safe: false,
          unsafe: ["unaccounted_occurrence"],
          doubt: "Init.swift:11:25",
        });
        expect(answer.spots).toEqual([
          declaration(1),
          declaration(3),
          member(4, "self"),
          declaration(7),
          member(8, "self"),
          member(10, "n"),
          member(10, "i"),
          member(10, "b"),
        ]);
      });
    });
  });

  it("lists a protocol default, a second protocol, and a static requirement apart, and renames each with its conformers", async () => {
    useTypeScriptEngine("a Swift protocol witness");
    const files = {
      "P.swift": [
        "protocol Named { var title: String { get } }",
        'extension Named { var title: String { "default" } }',
        "protocol Titled { var title: String { get } }",
        "struct Plain: Named {}",
        "struct Own: Named { var title: String }",
        "struct Tx: Titled { var title: String }",
        "protocol WithS { static var name: String { get } }",
        "protocol WithS2 { static var name: String { get } }",
        'struct A: WithS { static var name: String { "a" } }',
        'struct B: WithS2 { static var name: String { "b" } }',
      ],
      "U.swift": [
        "func use(_ p: Plain, _ n: Named, _ o: Own, _ t: Tx, _ tt: Titled) {",
        "  _ = p.title",
        "  _ = n.title",
        "  _ = o.title",
        "  _ = t.title",
        "  _ = tt.title",
        "  _ = A.name",
        "  _ = B.name",
        "}",
      ],
    };
    await withFixture("cg-swift-requirement-default-", files, async (fixture, root) => {
      const at = (file: string, line: number, token: string) => siteOf(fixture, file, line, token);
      await eachIndexPass(root, async (index) => {
        // A type that only conforms reads the default, a protocol-typed value the requirement, and a type with its own
        // property that property.
        await expectGoto(index, at("U.swift", 2, "title"), at("P.swift", 2, "title"));
        await expectGoto(index, at("U.swift", 3, "title"), at("P.swift", 1, "title"));
        await expectGoto(index, at("U.swift", 4, "title"), at("P.swift", 5, "title"));
        await expectGoto(index, at("U.swift", 5, "title"), at("P.swift", 6, "title"));
        await expectGoto(index, at("U.swift", 6, "title"), at("P.swift", 3, "title"));
        await expectGoto(index, at("U.swift", 7, "name"), at("P.swift", 9, "name"));
        await expectGoto(index, at("U.swift", 8, "name"), at("P.swift", 10, "name"));
        const complete = (...sites: string[]): ReferenceAnswer => ({ sites, state: "complete", reasons: [] });
        expect(await referenceAnswer(index, at("P.swift", 1, "title"))).toEqual(complete("P.swift:1", "U.swift:3"));
        expect(await referenceAnswer(index, at("P.swift", 2, "title"))).toEqual(complete("P.swift:2", "U.swift:2"));
        expect(await referenceAnswer(index, at("P.swift", 3, "title"))).toEqual(complete("P.swift:3", "U.swift:6"));
        expect(await referenceAnswer(index, at("P.swift", 7, "name"))).toEqual(complete("P.swift:7"));
        expect(await referenceAnswer(index, at("P.swift", 9, "name"))).toEqual(complete("P.swift:9", "U.swift:7"));
      });
      await eachRenameSession(root, async (session) => {
        // The requirement brings its default, its conformer's property, and their uses, but not the other protocol's.
        expect(await renamePreview(session, root, "title", "P.swift", 1)).toMatchObject({
          safe: true,
          edits: ["P.swift:1", "P.swift:2", "P.swift:5", "U.swift:2", "U.swift:3", "U.swift:4"],
        });
        expect(await renamePreview(session, root, "title", "P.swift", 3)).toMatchObject({
          safe: true,
          edits: ["P.swift:3", "P.swift:6", "U.swift:5", "U.swift:6"],
        });
        // A default or a witness renamed alone would break its conformance.
        for (const line of [2, 5]) {
          const alone = await renamePreview(session, root, "title", "P.swift", line);
          expect(alone.safe, `title at P.swift:${line}`).toBe(false);
          expect(alone.unsafe).toEqual(["ambiguous_target"]);
          expect(alone.why).toContain("protocol requirement");
        }
        // A static requirement renames with its own conformer's static property only.
        expect(await renamePreview(session, root, "name", "P.swift", 7)).toMatchObject({
          safe: true,
          edits: ["P.swift:7", "P.swift:9", "U.swift:7"],
        });
      });
    });
  });

  it("gives an extension constrained to `Self: Q` the members of a protocol, a refined protocol, a class, and each part of a composition", async () => {
    const files = {
      "Proto.swift": [
        "protocol Base {}",
        "protocol Q { var wrapped: Int { get }; func needed() }",
        "protocol R { func other() }",
        "protocol Q0 { func deep() }",
        "protocol QP: Q0 {}",
        "class QC { func owned() {} }",
        "protocol Decoy { var wrapped: Int { get }; func needed() }",
      ],
      "Use.swift": [
        "extension Base where Self: Q { var value: Int { wrapped }; func f() { needed() } }",
        "extension Base where Self: QP { func g() { deep() } }",
        "extension Base where Self: QC { func h() { owned() } }",
        "extension Base where Self: Q & R { func k() { needed(); other() } }",
      ],
    };
    await withFixture("cg-swift-self-constraint-", files, async (fixture, root) => {
      const at = (file: string, line: number, token: string) => siteOf(fixture, file, line, token);
      await eachIndexPass(root, async (index) => {
        await expectGoto(index, at("Use.swift", 1, "wrapped"), at("Proto.swift", 2, "wrapped"));
        await expectGoto(index, at("Use.swift", 1, "needed"), at("Proto.swift", 2, "needed"));
        await expectGoto(index, at("Use.swift", 2, "deep"), at("Proto.swift", 4, "deep"));
        await expectGoto(index, at("Use.swift", 3, "owned"), at("Proto.swift", 6, "owned"));
        await expectGoto(index, at("Use.swift", 4, "needed"), at("Proto.swift", 2, "needed"));
        await expectGoto(index, at("Use.swift", 4, "other"), at("Proto.swift", 3, "other"));
        const complete = (...sites: string[]): ReferenceAnswer => ({ sites, state: "complete", reasons: [] });
        expect(await referenceAnswer(index, at("Proto.swift", 2, "needed"))).toEqual(
          complete("Proto.swift:2", "Use.swift:1", "Use.swift:4"),
        );
        expect(await referenceAnswer(index, at("Proto.swift", 7, "needed"))).toEqual(complete("Proto.swift:7"));
        expect(await referenceAnswer(index, at("Proto.swift", 4, "deep"))).toEqual(
          complete("Proto.swift:4", "Use.swift:2"),
        );
        expect(await referenceAnswer(index, at("Proto.swift", 6, "owned"))).toEqual(
          complete("Proto.swift:6", "Use.swift:3"),
        );
        const graph = await buildSymbolGraphDetailed(index);
        const use = fixture.paths["Use.swift"]!;
        await expectCalls(index, graph, use, "f", [at("Proto.swift", 2, "needed")]);
        await expectCalls(index, graph, use, "g", [at("Proto.swift", 4, "deep")]);
        await expectCalls(index, graph, use, "h", [at("Proto.swift", 6, "owned")]);
        await expectCalls(index, graph, use, "k", [at("Proto.swift", 2, "needed"), at("Proto.swift", 3, "other")]);
      });
    });
  });

  it("keeps the members of Q out of a plain extension, an unrelated type, and a constraint to another protocol", async () => {
    const files = {
      "Proto.swift": ["protocol Base {}", "protocol Q { func needed() }", "protocol R { func unrelated() }"],
      "Use.swift": [
        "extension Base where Self: Q { func f() { unrelated() } }",
        "extension Base { func g() { unrelated() }; func h() { needed() } }",
        "struct Plain { func p() { needed() } }",
      ],
    };
    await withFixture("cg-swift-self-constraint-peers-", files, async (fixture, root) => {
      const at = (line: number, token: string) => siteOf(fixture, "Use.swift", line, token);
      await eachIndexPass(root, async (index) => {
        await expectUnresolved(index, at(1, "unrelated"));
        await expectUnresolved(index, at(2, "unrelated"));
        await expectUnresolved(index, at(2, "needed"));
        await expectUnresolved(index, at(3, "needed"));
      });
    });
  });
});

describe("Swift extensions share the bases and conformances of their type", () => {
  it("resolves an inherited member and a protocol default from an extension and from a conformance an extension adds", async () => {
    const rows = {
      "Base.swift": [
        "class Base { func hello() -> Int { 1 }; var prop = 2 }",
        "class Decoy { func hello() -> Int { -1 }; var prop = -2 }",
      ],
      "Child.swift": ["class Child: Base {}"],
      "Ext.swift": ["extension Child { func go() -> Int { _ = prop; return hello() } }"],
      "P.swift": [
        "protocol P {}",
        "extension P { func dflt() -> Int { 3 } }",
        "struct S { func runS() -> Int { dflt() } }",
        "extension S: P {}",
        "struct T { func runT() -> Int { dflt() } }",
        "struct Stranger { func dflt() -> Int { -3 } }",
      ],
    };
    await withFixture("cg-swift-extension-bases-", rows, async (fixture, root) => {
      const at = (file: string, line: number, token: string) => siteOf(fixture, file, line, token);
      await eachIndexPass(root, async (index) => {
        // An extension of `Child` sees what `Child` inherits from `Base`, declared in other files.
        await expectGoto(index, at("Ext.swift", 1, "hello"), at("Base.swift", 1, "hello"));
        await expectGoto(index, at("Ext.swift", 1, "prop"), at("Base.swift", 1, "prop"));
        // `S` gets its default from the conformance an extension adds, and `T`, which conforms to nothing, gets none.
        await expectGoto(index, at("P.swift", 3, "dflt"), at("P.swift", 2, "dflt"));
        await expectUnresolved(index, at("P.swift", 5, "dflt"));
        const complete = (...sites: string[]): ReferenceAnswer => ({ sites, state: "complete", reasons: [] });
        expect(await referenceAnswer(index, at("Base.swift", 1, "hello"))).toEqual(
          complete("Base.swift:1", "Ext.swift:1"),
        );
        expect(await referenceAnswer(index, at("Base.swift", 1, "prop"))).toEqual(
          complete("Base.swift:1", "Ext.swift:1"),
        );
        expect(await referenceAnswer(index, at("Base.swift", 2, "hello"))).toEqual(complete("Base.swift:2"));
        expect(await referenceAnswer(index, at("Base.swift", 2, "prop"))).toEqual(complete("Base.swift:2"));
        expect(await referenceAnswer(index, at("P.swift", 2, "dflt"))).toEqual(
          partialAt("P.swift:5:33", "P.swift:2", "P.swift:3"),
        );
        expect(await referenceAnswer(index, at("P.swift", 6, "dflt"))).toEqual(partialAt("P.swift:5:33", "P.swift:6"));
        const graph = await buildSymbolGraphDetailed(index);
        await expectCalls(index, graph, fixture.paths["Ext.swift"]!, "go", [at("Base.swift", 1, "hello")]);
        await expectCalls(index, graph, fixture.paths["P.swift"]!, "runS", [at("P.swift", 2, "dflt")]);
        await expectCalls(index, graph, fixture.paths["P.swift"]!, "runT", []);
      });
    });
  });
});

describe("Swift variadic parameters", () => {
  it("hold an array, so the members of their element type are not theirs, while a plain parameter still reaches them", async () => {
    const rows = [
      "struct Item { var count: Int { 1 }; func reversed() -> Int { 1 } }",
      "struct Decoy { var count: Int { 2 }; func reversed() -> Int { 2 } }",
      "func many(_ xs: Item...) -> Int { _ = xs.reversed(); return xs.count }",
      "func one(_ x: Item) -> Int { _ = x.reversed(); return x.count }",
    ];
    await withFixture("cg-swift-variadic-", { "Variadic.swift": rows }, async (fixture, root) => {
      const at = (line: number, token: string) => siteOf(fixture, "Variadic.swift", line, token);
      await eachIndexPass(root, async (index) => {
        await expectUnresolved(index, at(3, "reversed"));
        await expectUnresolved(index, at(3, "count"));
        await expectGoto(index, at(4, "reversed"), at(1, "reversed"));
        await expectGoto(index, at(4, "count"), at(1, "count"));
        const references = await referenceAnswer(index, at(1, "count"));
        expect(references.sites).toEqual(["Variadic.swift:1", "Variadic.swift:4"]);
        expect(references.state).toBe("partial");
        expect((await referenceAnswer(index, at(2, "count"))).sites).toEqual(["Variadic.swift:2"]);
        const graph = await buildSymbolGraphDetailed(index);
        const file = fixture.paths["Variadic.swift"]!;
        await expectCalls(index, graph, file, "many", []);
        await expectCalls(index, graph, file, "one", [at(1, "reversed")]);
      });
    });
  });
});

describe("Swift requirements and constraint extensions after edits, deletes, renames, and restores", () => {
  it("answers from memory, reopened disk, and incremental builds as a cold build does", async () => {
    const proto = ["protocol Named { var title: String { get } }", "protocol Base {}", "protocol Q { func needed() }"];
    const conform = ["struct Item: Named { var title: String }"];
    const ext = ["extension Base where Self: Q { func f() { needed() } }"];
    const use = ["func read(_ n: Named, _ i: Item) { _ = n.title; _ = i.title }"];
    const initial: Record<string, readonly string[]> = {
      "Lib/Proto.swift": proto,
      "Lib/Conform.swift": conform,
      "Lib/Ext.swift": ext,
      "Lib/Use.swift": use,
      // Another protocol with a same-named requirement and method: the requirement, the constraint, and the witness
      // never reach it.
      "Lib/Other.swift": ["protocol Other { var title: String { get }; func needed() }"],
    };
    const root = await mkdtemp(path.join(os.tmpdir(), "cg-swift-requirement-cache-"));
    try {
      const written = await writeFixtureFiles(
        root,
        Object.fromEntries(Object.entries(initial).map(([file, lines]) => [file, `${lines.join("\n")}\n`])),
      );
      const project: WarmColdProject = {
        root,
        state: new Map(Object.entries(initial)),
        paths: new Map(Object.entries(written)),
      };
      const compare = (step: string) => compareBuilds(project, ["title", "heading", "needed"], step);
      const throughProtocol = `goto Lib/Use.swift:1:${columnOf(use, 1, "title")}`;
      const throughType = `goto Lib/Use.swift:1:${columnOf(use, 1, "title", 1)}`;
      const call = `goto Lib/Ext.swift:1:${columnOf(ext, 1, "needed")}`;
      const first = await compare("the initial build");
      expect(first).toContain(`${throughProtocol} Lib/Proto.swift:1`);
      expect(first).toContain(`${throughType} Lib/Conform.swift:1`);
      expect(first).toContain(`${call} Lib/Proto.swift:3`);

      // Rename the requirement: the protocol-typed read loses it, and the concrete read keeps its witness.
      await writeProjectFile(
        project,
        "Lib/Proto.swift",
        proto.map((line) => line.replace("var title", "var heading")),
      );
      const renamed = await compare("renaming the requirement");
      expect(renamed).toContain(`${throughProtocol} none`);
      expect(renamed).toContain(`${throughType} Lib/Conform.swift:1`);

      // Delete the conformer: the concrete read loses its witness.
      await deleteProjectFile(project, "Lib/Conform.swift");
      expect(await compare("deleting the conformer")).toContain(`${throughType} none`);

      // Restore both files: the answers return to the first build's.
      await writeProjectFile(project, "Lib/Proto.swift", proto);
      await writeProjectFile(project, "Lib/Conform.swift", conform);
      expect(await compare("restoring both files")).toEqual(first);

      // Constrain the extension to the other protocol: its call now reaches that protocol's method.
      const retargeted = ext.map((line) => line.replace("Self: Q", "Self: Other"));
      await writeProjectFile(project, "Lib/Ext.swift", retargeted);
      expect(await compare("changing the constraint")).toContain(
        `goto Lib/Ext.swift:1:${columnOf(retargeted, 1, "needed")} Lib/Other.swift:1`,
      );
      await writeProjectFile(project, "Lib/Ext.swift", ext);
      expect(await compare("restoring the constraint")).toEqual(first);

      // Rename the protocol file away and back.
      await moveProjectFile(project, "Lib/Proto.swift", "Lib/Proto2.swift");
      expect(await compare("renaming the protocol file")).toContain(`${throughProtocol} Lib/Proto2.swift:1`);
      await moveProjectFile(project, "Lib/Proto2.swift", "Lib/Proto.swift");
      expect(await compare("renaming the protocol file back")).toEqual(first);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("Swift member selectors", () => {
  it("are never uses of a parameter, in a reference list or a rename", async () => {
    useTypeScriptEngine("a Swift call with a shared argument label");
    const rows = [
      "struct Item {",
      "  var title: String",
      "  init(title: String) { self.title = title }",
      "  mutating func set(title: String) { self.title = title }",
      "}",
      "func f(title: String, o: Item) -> String { return o.title + title }",
    ];
    await withFixture("cg-swift-member-selector-", { "Item.swift": rows }, async (fixture, root) => {
      const at = (line: number) => siteOf(fixture, "Item.swift", line, "title");
      // The first `title` of a line declares, the second sits after a dot and names the property, and the third
      // reads the parameter.
      const spot = (line: number, occurrence: number) =>
        `Item.swift:${line}:${columnOf(rows, line, "title", occurrence)}`;
      await eachIndexPass(root, async (index) => {
        for (const line of [3, 4, 6]) {
          const own = [spot(line, 0), spot(line, 2)];
          expect(await referenceAnswer(index, at(line)), `parameter on line ${line}`).toMatchObject({
            state: "complete",
          });
          expect(await referenceSpots(index, at(line)), `parameter on line ${line}`).toEqual(own);
        }
        expect(await referenceSpots(index, at(2))).toEqual([spot(2, 0), spot(3, 1), spot(4, 1), spot(6, 1)]);
      });
      await eachRenameSession(root, async (session) => {
        for (const line of [3, 4, 6]) {
          const answer = await renamePreview(session, root, "title", "Item.swift", line);
          expect(answer, `parameter on line ${line}`).toMatchObject({ safe: true, unsafe: [] });
          expect(answer.spots, `parameter on line ${line}`).toEqual([spot(line, 0), spot(line, 2)]);
        }
        // The property renames with the members that select it, and leaves every parameter alone.
        const property = await renamePreview(session, root, "title", "Item.swift", 2);
        expect(property).toMatchObject({ safe: true, unsafe: [] });
        expect(property.spots).toEqual([spot(2, 0), spot(3, 1), spot(4, 1), spot(6, 1)]);
      });
    });
  });
});

describe("Swift synthesized initializer labels", () => {
  it.each([
    ["struct", ["struct Point {", "  var x: Int", "  var label: String", "}"], 'Point(x: 1, label: "a")', "x", true],
    [
      "extension init",
      ["struct Point {", "  var x: Int", "}", "extension Point { init() { self = Point(x: 1) } }"],
      "Point(x: 2)",
      "x",
      true,
    ],
    ["own init", ["struct Point {", "  var x = 0", "  init(x: Int) {}", "}"], "Point(x: 1)", "x", false],
    ["class", ["class Point {", "  var x = 0", "  init(x: Int) {}", "}"], "Point(x: 1)", "x", false],
    [
      "let with default",
      ["struct Point {", "  let x = 0", "}", "extension Point { init(x: Int) { self.init() } }"],
      "Point(x: 1)",
      "x",
      false,
    ],
    [
      "static",
      ["struct Point {", "  static var x = 0", "}", "extension Point { init(x: Int) { self.init() } }"],
      "Point(x: 1)",
      "x",
      false,
    ],
    [
      "lazy",
      ["struct Point {", "  lazy var x = 0", "}", "extension Point { init(x: Int) { self.init() } }"],
      "Point(x: 1)",
      "x",
      false,
    ],
    [
      "computed",
      ["struct Point {", "  var x: Int { 0 }", "}", "extension Point { init(x: Int) { self.init() } }"],
      "Point(x: 1)",
      "x",
      false,
    ],
    ["leading-dot init", ["struct Point {", "  var x: Int", "}"], ".init(x: 1)", "x", true],
    ["qualified init", ["struct Point {", "  var x: Int", "}"], "Point.init(x: 1)", "x", true],
    ["qualified type", ["struct Outer { struct Point {", "  var x: Int", "} }"], "Outer.Point(x: 1)", "x", true],
    ["typealias", ["struct Point {", "  let x: Int", "}", "typealias Alias = Point"], "Alias(x: 1)", "x", true],
    ["Self", ["struct Point {", "  var x: Int", "}"], "Self(x: 1)", "x", true],
    [
      "other type",
      ["struct Point {", "  var label: String", "}", "struct Other { var label: String }"],
      'Other(label: "b")',
      "label",
      false,
    ],
    [
      "other typealias",
      ["struct Point {", "  var x: Int", "}", "struct Other { var x: Int }", "typealias Alias = Other"],
      "Alias(x: 1)",
      "x",
      false,
    ],
    [
      "same-named function label",
      ["struct Point {", "  var x: Int", "}", "func make(x: Int) -> Point { fatalError() }"],
      "make(x: 1)",
      "x",
      false,
    ],
  ] as const)("%s", async (kind, model, call, name, synthesized) => {
    useTypeScriptEngine("a Swift memberwise initializer");
    const read = kind === "static" ? "Point" : "point";
    const type = kind === "qualified type" ? "Outer.Point" : "Point";
    const construction =
      kind === "Self"
        ? `extension Point { static func build() -> Self { ${call} } }`
        : `let value${kind === "leading-dot init" ? ": Point" : ""} = ${call}`;
    const use = [
      construction,
      `func read(_ point: ${type}) -> ${name === "label" ? "String" : "Int"} { ${read}.${name} }`,
    ];
    await withFixture("cg-swift-memberwise-", { "Model.swift": model, "Use.swift": use }, async (fixture, root) => {
      const at = siteOf(fixture, "Model.swift", 2, name);
      const label = siteOf(fixture, "Use.swift", 1, `${name}:`);
      const doubt = synthesized ? undefined : `Use.swift:1:${label.column}`;
      const access = siteOf(fixture, "Use.swift", 2, `.${name}`);
      const readSite = { ...access, column: access.column + 1 };
      const edits = [`Model.swift:2:${at.column}`, `Use.swift:2:${readSite.column}`];
      await eachIndexPass(root, async (index) => {
        await expectUnresolved(index, label);
        await expectGoto(index, readSite, at);
        expect(await referenceAnswer(index, at)).toEqual({
          sites: ["Model.swift:2", "Use.swift:2"],
          state: "partial",
          reasons: [synthesized ? "strategy_unavailable" : "unaccounted_occurrence"],
          ...(doubt && { doubt }),
        });
        expect(await referenceSpots(index, at)).toEqual(edits);
      });
      await eachRenameSession(root, async (session) => {
        const answer = await renamePreview(session, root, name, "Model.swift", 2);
        expect(answer).toMatchObject({
          safe: false,
          spots: edits,
          unsafe: [synthesized ? "unresolved_reference" : "unaccounted_occurrence"],
        });
        expect(answer.doubt).toBe(doubt);
      });
    });
  });
});

it("calls static but not instance members through Swift Self", async () => {
  const rows = [
    "class Subject {",
    "  static func make() {}",
    "  func inst() {}",
    "  func exercise() {",
    "    Self.make()",
    "    Self.inst()",
    "  }",
    "}",
    "class Decoy { static func inst() {}; static func make() {} }",
  ];
  await withFixture("cg-swift-static-self-", { "Subject.swift": rows }, async (fixture, root) => {
    const at = (line: number, token: string) => siteOf(fixture, "Subject.swift", line, token);
    await eachIndexPass(root, async (index) => {
      const make = at(2, "make");
      await expectGoto(index, at(5, "make"), make);
      await expectUnresolved(index, at(6, "inst"));
      const graph = await buildSymbolGraphDetailed(index);
      await expectCalls(index, graph, make.file, "exercise", [make]);
    });
  });
});

it("resolves written receivers to visible extensions of unindexed Swift types", async () => {
  useTypeScriptEngine("a Swift conditional extension");
  const extensions = [
    "import Foundation",
    "extension String {",
    "  func computedKey(with id: Int) {}",
    "  static func makeKey() {}",
    "  func duplicate() {}",
    "}",
    "extension URL {",
    "  func endpoint() {}",
    "  private func hidden() {}",
    "}",
  ];
  const alternatives = ["extension String { func computedKey() {}; func duplicate() {} }"];
  const uses = [
    "import Foundation",
    "struct Decoy { func computedKey(with id: Int) {}; func endpoint() {} }",
    "struct Host {",
    '  var string: String { "" }',
    "  var url: URL! { nil }",
    "  func property() { self.string.computedKey(with: 1) }",
    "  func forced() { self.url.endpoint() }",
    "}",
    "func parameter(_ key: String) { key.computedKey(with: 1) }",
    "func optional(_ key: String?) { key?.computedKey(with: 1) }",
    "func local(_ candidate: URL) { let value: URL = candidate; value.endpoint() }",
    "func invalidStatic(_ key: String) { key.makeKey() }",
    "func staticUse() { String.makeKey() }",
    "func ambiguous(_ key: String) { key.duplicate() }",
    "func hidden(_ value: URL) { value.hidden() }",
    "class Base { struct String { func computedKey(with id: Int) {} } }",
    "class Child: Base {",
    "  func project(_ key: String) { key.computedKey(with: 1) }",
    "  func notExternal(_ key: String) { key.duplicate() }",
    "}",
  ];
  await withFixture(
    "cg-swift-external-extension-",
    {
      "Extensions.swift": extensions,
      "Alternative.swift": alternatives,
      "Use.swift": uses,
      "Other/UseOther.swift": ["func otherUnit(_ key: String) { key.computedKey(with: 1) }"],
    },
    async (fixture, root) => {
      const at = (line: number, token: string, occurrence = 0) => siteOf(fixture, "Use.swift", line, token, occurrence);
      const extension = (line: number, token: string) => siteOf(fixture, "Extensions.swift", line, token);
      await eachIndexPass(root, async (index) => {
        const key = extension(3, "computedKey");
        const endpoint = extension(8, "endpoint");
        const make = extension(4, "makeKey");
        const project = at(16, "computedKey");
        const positives = [
          [6, "computedKey", "property", key],
          [7, "endpoint", "forced", endpoint],
          [9, "computedKey", "parameter", key],
          [10, "computedKey", "optional", key],
          [11, "endpoint", "local", endpoint],
          [13, "makeKey", "staticUse", make],
          [18, "computedKey", "project", project],
        ] as const;
        const negatives = [
          [12, "makeKey", "invalidStatic", 0],
          [14, "duplicate", "ambiguous", 0],
          [15, "hidden", "hidden", 1],
          [19, "duplicate", "notExternal", 0],
        ] as const;
        const graph = await buildSymbolGraphDetailed(index);
        const file = fixture.paths["Use.swift"]!;
        for (const [line, token, caller, target] of positives) {
          await expectGoto(index, at(line, token), target);
          await expectCalls(index, graph, file, caller, [target]);
        }
        for (const [line, token, caller, occurrence] of negatives) {
          await expectUnresolved(index, at(line, token, occurrence));
          await expectCalls(index, graph, file, caller, []);
        }
        const other = siteOf(fixture, "Other/UseOther.swift", 1, "computedKey");
        await expectUnresolved(index, other);
        await expectCalls(index, graph, other.file, "otherUnit", []);
        expect(await referenceAnswer(index, key)).toMatchObject({
          sites: ["Extensions.swift:3", "Use.swift:6", "Use.swift:9", "Use.swift:10"],
          state: "partial",
        });
        expect(await referenceAnswer(index, endpoint)).toMatchObject({
          sites: ["Extensions.swift:8", "Use.swift:7", "Use.swift:11"],
          state: "partial",
        });
      });
      await eachRenameSession(root, async (session) => {
        expect(await renamePreview(session, root, "computedKey", "Extensions.swift", 3)).toMatchObject({
          safe: false,
          edits: ["Extensions.swift:3", "Use.swift:6", "Use.swift:9", "Use.swift:10"],
        });
      });
    },
  );
});
