import { rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { expect, it } from "vitest";
import { previewRenameInSnapshot } from "../src/agent/rename-preview.js";
import { defNodeId } from "../src/graphs/symbol-graph.js";
import { buildProjectIndex, buildProjectIndexIncremental, findReferences, goToDefinition } from "../src/index.js";
import { clearMemoryCache, closeDiskCacheDatabase } from "../src/indexer/build-cache.js";
import type { ProjectIndex } from "../src/indexer/types.js";
import { expectReferenceDoubt, expectRenameDoubt } from "./helpers/coverage-witness.js";
import { mkTmpDir } from "./helpers/filesystem.js";
import { requestAt, siteOf, snapshotOf, writeFiles, type Site } from "./helpers/warm-builds.js";
import { byEngine, isInRust, useTypeScriptEngine } from "./helpers/engine.js";

const FORMS = ["read", "call", "write", "chain"] as const;
const DECOYS = ["none", "local", "parameter", "function", "none"] as const;
type Decoy = (typeof DECOYS)[number];
type Position = { line: number; column: number };
type Row = {
  file: string;
  prefix?: string[];
  callable: string[];
  start: (hasParameter: boolean) => string;
  local: string;
  use: (name: string) => string;
  forms: Record<(typeof FORMS)[number], string>;
  end: string[];
  indent?: string;
  variable?: string;
};

function ecma(file: string, type = ""): Row {
  return {
    file,
    callable: ["function name() { return 1; }"],
    start: (parameter) => `function run(obj${type}${parameter ? `, name${type}` : ""}) {`,
    local: "let name = 1;",
    use: (value) => `const kept = ${value};`,
    forms: {
      read: "const read = obj.name;",
      call: "obj.name();",
      write: "obj.name = 1;",
      chain: "const chain = obj.child.name;",
    },
    end: ["}"],
  };
}

function cFamily(file: string): Row {
  return {
    file,
    callable: ["int name(void) { return 1; }"],
    start: (parameter) => `void run(Unknown obj${parameter ? ", int name" : ""}) {`,
    local: "int name = 1;",
    use: (value) => `int kept = ${value};`,
    forms: {
      read: "int read = obj.name;",
      call: "obj.name();",
      write: "obj.name = 1;",
      chain: "int chain = obj.child.name;",
    },
    end: ["}"],
  };
}

// A same-file static method is the file-level callable control for class-based Java and C#.
function staticClass(file: string): Row {
  return {
    file,
    prefix: ["class Use {"],
    callable: ["  static int name() { return 1; }"],
    start: (parameter) => `  static void run(Unknown obj${parameter ? ", int name" : ""}) {`,
    local: "int name = 1;",
    use: (value) => `var kept = ${value};`,
    forms: {
      read: "var read = obj.name;",
      call: "obj.name();",
      write: "obj.name = 1;",
      chain: "var chain = obj.child.name;",
    },
    indent: "    ",
    end: ["  }", "}"],
  };
}

const ROWS: Record<string, Row> = {
  js: ecma("use.js"),
  ts: ecma("use.ts", ": any"),
  tsx: ecma("use.tsx", ": any"),
  python: {
    file: "use.py",
    callable: ["def name():", "    return 1"],
    start: (parameter) => `def run(obj${parameter ? ", name" : ""}):`,
    local: "name = 1",
    use: (value) => `kept = ${value}`,
    forms: { read: "read = obj.name", call: "obj.name()", write: "obj.name = 1", chain: "chain = obj.child.name" },
    indent: "    ",
    end: [],
  },
  go: {
    file: "use.go",
    prefix: ["package probe"],
    callable: ["func name() int { return 1 }"],
    start: (parameter) => `func run(obj *Unknown${parameter ? ", name int" : ""}) {`,
    local: "name := 1",
    use: (value) => `_ = ${value}`,
    forms: { read: "_ = obj.name", call: "obj.name()", write: "obj.name = 1", chain: "_ = obj.child.name" },
    end: ["}"],
  },
  rust: {
    file: "use.rs",
    callable: ["fn name() -> i32 { 1 }"],
    start: (parameter) => `fn run(obj: &mut Unknown${parameter ? ", name: i32" : ""}) {`,
    local: "let name = 1;",
    use: (value) => `let kept = ${value};`,
    forms: {
      read: "let read = obj.name;",
      call: "obj.name();",
      write: "obj.name = 1;",
      chain: "let chain = obj.child.name;",
    },
    end: ["}"],
  },
  java: staticClass("Use.java"),
  kotlin: {
    file: "Use.kt",
    callable: ["fun name(): Int = 1"],
    start: (parameter) => `fun run(obj: Unknown${parameter ? ", name: Int" : ""}) {`,
    local: "val name = 1",
    use: (value) => `val kept = ${value}`,
    forms: {
      read: "val read = obj.name",
      call: "obj.name()",
      write: "obj.name = 1",
      chain: "val chain = obj.child.name",
    },
    end: ["}"],
  },
  csharp: staticClass("Use.cs"),
  c: cFamily("use.c"),
  cpp: cFamily("use.cpp"),
  php: {
    file: "use.php",
    prefix: ["<?php"],
    callable: ["function name() { return 1; }"],
    start: (parameter) => `function run($obj${parameter ? ", $name" : ""}) {`,
    local: "$name = 1;",
    use: (value) => `$kept = ${value};`,
    forms: {
      read: "$read = $obj->name;",
      call: "$obj->name();",
      write: "$obj->name = 1;",
      chain: "$chain = $obj->child->name;",
    },
    variable: "$name",
    end: ["}"],
  },
  ruby: {
    file: "use.rb",
    callable: ["def name; 1; end"],
    start: (parameter) => `def run(obj${parameter ? ", name" : ""})`,
    local: "name = 1",
    use: (value) => `kept = ${value}`,
    forms: { read: "read = obj.name", call: "obj.name()", write: "obj.name = 1", chain: "chain = obj.child.name" },
    end: ["end"],
  },
  swift: {
    file: "use.swift",
    callable: ["func name() -> Int { 1 }"],
    start: (parameter) => `func run(_ obj: inout Unknown${parameter ? ", _ name: Int" : ""}) {`,
    local: "let name = 1",
    use: (value) => `let kept = ${value}`,
    forms: {
      read: "let read = obj.name",
      call: "obj.name()",
      write: "obj.name = 1",
      chain: "let chain = obj.child.name",
    },
    end: ["}"],
  },
  zig: {
    file: "use.zig",
    callable: ["fn name() i32 { return 1; }"],
    start: (parameter) => `fn run(obj: anytype${parameter ? ", name: i32" : ""}) void {`,
    local: "const name = 1;",
    use: (value) => `_ = ${value};`,
    forms: { read: "_ = obj.name;", call: "_ = obj.name();", write: "obj.name = 1;", chain: "_ = obj.child.name;" },
    end: ["}"],
  },
};

function fixture(row: Row, decoy: Decoy) {
  const lines = [...(row.prefix ?? [])];
  const token = decoy === "function" ? "name" : (row.variable ?? "name");
  const indent = row.indent ?? "  ";
  const site = (name: string): Position => ({ line: lines.length, column: lines.at(-1)!.indexOf(name) + 1 });
  let declaration: Position | undefined;
  let bare: Position | undefined;
  if (decoy === "function") {
    const [first, ...body] = row.callable;
    lines.push(first!);
    declaration = site(token);
    lines.push(...body);
  }
  lines.push(row.start(decoy === "parameter"));
  if (decoy === "parameter") declaration = site(token);
  if (decoy === "local") {
    lines.push(indent + row.local);
    declaration = site(token);
  }
  if (declaration) {
    lines.push(indent + row.use(decoy === "function" ? `${token}()` : token));
    bare = site(token);
  }
  const selectors = FORMS.map((form) => {
    lines.push(indent + row.forms[form]);
    return { form, ...site("name") };
  });
  lines.push(...row.end, "");
  return { source: lines.join("\n"), declaration, bare, selectors };
}

const PARTIAL_FUNCTIONS = new Set(["java", "csharp", "c", "ruby", "swift"]);
const FUNCTION_SELECTOR_DOUBTS = new Set(["go", "js", "rust", "ts", "tsx", "zig"]);
const POSITION_RENAME_LIMITS: Readonly<Record<string, readonly Decoy[]>> = {
  php: ["local", "parameter"],
  ruby: ["parameter"],
};

// A call can pass the parameter by its name, also one that nothing in the project shows.
const NAMED_PARAMETERS = new Set(["python"]);

function readPosition(position: Position): Position {
  return { line: position.line, column: position.column };
}

async function checkMatrix(index: ProjectIndex, root: string, file: string, language: string, row: Row, decoy: Decoy) {
  const sites = fixture(row, decoy);
  const module = [...index.byFile.values()][0];
  expect(module?.nativeOutcome).toBe("used");
  expect(module?.parseErrorRanges ?? []).toEqual([]);
  const snapshot = await snapshotOf(root, index);
  const graph = snapshot.symbolGraph;
  const outcomes = [];
  // C++ export-macro parsing blocks the wider rule for locals and functions.
  const legacyFallback = language === "cpp" && decoy !== "parameter" && sites.declaration;
  for (const { form, line, column } of sites.selectors) {
    const result = await goToDefinition(index, { file, line, column });
    if (legacyFallback && form !== "call") {
      expect
        .soft(
          result.status === "ok" && readPosition(result.definition.range.start),
          `${language}/${decoy}/${form} known gap`,
        )
        .toEqual(legacyFallback);
    } else {
      expect.soft(result.status, `${language}/${decoy}/${form} goto`).toBe("not_found");
    }
    expect
      .soft(
        graph.edges.filter((edge) => edge.site?.range.start.line === line),
        `${form} edges`,
      )
      .toEqual([]);
    expect
      .soft(graph.callerContextCalls?.filter((edge) => edge.range.start.line === line) ?? [], `${form} context edges`)
      .toEqual([]);
    outcomes.push(result.status);
  }
  if (!sites.declaration || !sites.bare) return outcomes;
  const references = await findReferences(index, { file, ...sites.declaration });
  if (references.status !== "ok") throw new Error(`${language}/${decoy}: missing decoy definition`);
  expect(readPosition(references.definition.range.start)).toEqual(sites.declaration);
  const expectedSites = [sites.declaration, sites.bare];
  if (legacyFallback && decoy === "function") {
    expectedSites.push(...sites.selectors.filter(({ form }) => form !== "call").map(readPosition));
  }
  const kotlinDoubt =
    language === "kotlin" &&
    (decoy === "function" || byEngine("a member of a known Java or Kotlin value", true, false));
  const expectedPartial =
    kotlinDoubt ||
    (language === "php" && byEngine("a PHP method with the name of a called function", true, false)) ||
    (decoy === "function" && (PARTIAL_FUNCTIONS.has(language) || (language === "zig" && isInRust("zig"))));
  const locations = references.references.map((reference) => readPosition(reference.range.start));
  expect.soft(locations, `${language}/${decoy} references`).toEqual(expectedSites);
  const read = sites.selectors[0]!;
  const doubt =
    decoy === "function" &&
    FUNCTION_SELECTOR_DOUBTS.has(language) &&
    `${path.basename(file)}:${read.line}:${read.column}`;
  if (doubt) expectReferenceDoubt(references.referenceCoverage, root, doubt);
  else {
    expect(
      references.referenceCoverage.state,
      `${language}/${decoy}: ${JSON.stringify(references.referenceCoverage)}`,
    ).toBe(expectedPartial ? "partial" : "complete");
  }
  const bare = await goToDefinition(index, { file, ...sites.bare });
  expect(bare.status === "ok" && readPosition(bare.definition.range.start)).toEqual(sites.declaration);

  const run = module?.locals.find(({ localName }) => localName === "run");
  if (!run) throw new Error(`${language}/${decoy}: missing caller`);
  const edges = graph.edges.filter((edge) => edge.label === "calls" && edge.from === defNodeId(run));
  expect(edges.map((edge) => [edge.to, edge.site && readPosition(edge.site.range.start)])).toEqual(
    decoy === "function" ? [[defNodeId(references.definition), sites.bare]] : [],
  );

  const handle = `${path.basename(file)}:${sites.declaration.line}:${sites.declaration.column}`;
  const preview = previewRenameInSnapshot(snapshot, { root, handle, newName: "surfaceArea" });
  const isLimited = language !== "php" || byEngine("a PHP variable", true, false);
  if (isLimited && POSITION_RENAME_LIMITS[language]?.includes(decoy)) {
    await expect(preview).rejects.toThrow("was not found");
    return { outcomes, locations, coverage: references.referenceCoverage, bare: bare.status };
  }
  const rename = await preview;
  const edits = rename.edits.map(({ range }) => readPosition(range.start));
  expect.soft(edits, `${language}/${decoy} rename edits`).toEqual(expectedSites);
  if (doubt) expectRenameDoubt(rename, doubt);
  else expect(rename.safe).toBe(!expectedPartial && !(decoy === "parameter" && NAMED_PARAMETERS.has(language)));
  return { outcomes, locations, coverage: references.referenceCoverage, bare: bare.status, edits, safe: rename.safe };
}

it.each(Object.entries(ROWS))(
  "%s keeps selector slots out of bare lookup on cold and warm indexes",
  async (language, row) => {
    useTypeScriptEngine("a Ruby name that a word makes", /^ruby|ruby keeps/);
    useTypeScriptEngine("a member of a known C or C++ value", /cpp keeps se/u);
    const root = await mkTmpDir("cg-selector-resolution-");
    const file = path.join(root, row.file);
    const moved = path.join(root, `moved-${row.file}`);
    const options = { threads: 1, logLevel: "silent" } as const;
    try {
      for (const cache of ["memory", "disk"] as const) {
        const check = async (at: string, decoy: Decoy) => {
          const cold = await buildProjectIndex(root, { ...options, cache: "off" });
          const warm = await buildProjectIndexIncremental(root, { ...options, cache });
          const expected = await checkMatrix(cold, root, at, language, row, decoy);
          expect(await checkMatrix(warm, root, at, language, row, decoy)).toEqual(expected);
          if (cache === "disk") {
            clearMemoryCache();
            closeDiskCacheDatabase(root);
            const reopened = await buildProjectIndex(root, { ...options, cache });
            expect(await checkMatrix(reopened, root, at, language, row, decoy)).toEqual(expected);
          }
        };
        for (const decoy of DECOYS) {
          await writeFile(file, fixture(row, decoy).source);
          await check(file, decoy);
        }
        if (language !== "zig") continue;
        await rename(file, moved);
        await check(moved, "none");
        await rename(moved, file);
        await check(file, "none");
        await rm(file);
        expect((await buildProjectIndexIncremental(root, { ...options, cache })).byFile.size).toBe(0);
        await writeFile(file, fixture(row, "function").source);
        await check(file, "function");
      }
    } finally {
      closeDiskCacheDatabase(root);
      await rm(root, { recursive: true, force: true });
    }
  },
);

it.each([
  {
    language: "cpp",
    files: {
      "box.hpp": [
        "struct Box {",
        "  int name = 7;",
        "  int method() { return name; }",
        "  int own(int name) { return this->name + name; }",
        "};",
        "",
      ].join("\n"),
      "use.cpp": [
        '#include "box.hpp"',
        "namespace space { int name() { return 4; } }",
        "int run(Box &ref, Box *ptr, int name) {",
        "  Box local;",
        "  return local.name + ref.name + ptr->name + space::name() + name;",
        "}",
        "",
      ].join("\n"),
    },
    declarations: [
      {
        declaration: { file: "box.hpp", line: 2, token: "name" },
        references: [
          { file: "box.hpp", line: 3, token: "name" },
          { file: "box.hpp", line: 4, token: "name", occurrence: 2 },
          { file: "use.cpp", line: 5, token: "name" },
          { file: "use.cpp", line: 5, token: "name", occurrence: 2 },
          { file: "use.cpp", line: 5, token: "name", occurrence: 3 },
        ],
      },
      {
        declaration: { file: "use.cpp", line: 2, token: "name", occurrence: 2 },
        references: [{ file: "use.cpp", line: 5, token: "name", occurrence: 4 }],
      },
    ],
  },
  {
    language: "zig",
    files: {
      "dep.zig": [
        "pub fn name() i32 { return 7; }",
        "pub const Box = struct {",
        "    pub const decl = 4;",
        "};",
        "",
      ].join("\n"),
      "use.zig": [
        'const imported = @import("dep.zig");',
        "fn run() i32 {",
        "    const name = 33;",
        "    return imported.name() + imported.Box.decl + name;",
        "}",
        "",
      ].join("\n"),
    },
    declarations: [
      {
        declaration: { file: "dep.zig", line: 1, token: "name" },
        references: [{ file: "use.zig", line: 4, token: "name" }],
      },
      {
        declaration: { file: "dep.zig", line: 3, token: "decl" },
        references: [{ file: "use.zig", line: 4, token: "decl" }],
      },
      {
        declaration: { file: "use.zig", line: 3, token: "name" },
        references: [{ file: "use.zig", line: 4, token: "name", occurrence: 2 }],
      },
    ],
  },
] satisfies {
  language: string;
  files: Record<string, string>;
  declarations: { declaration: Site; references: Site[] }[];
}[])("$language keeps proven qualified and bare neighbors", async ({ files, declarations }) => {
  const root = await mkTmpDir("cg-proven-member-selector-");
  try {
    await writeFiles(root, files);
    const index = await buildProjectIndex(root, { cache: "off", threads: 1 });
    const snapshot = await snapshotOf(root, index);
    for (const { declaration, references } of declarations) {
      const target = await requestAt(root, declaration);
      const uses = await Promise.all(references.map((reference) => requestAt(root, reference)));
      const sites = [target, ...uses]
        .map(({ file, line, column }) => `${path.basename(file)}:${line}:${column}`)
        .sort();
      const refs = await findReferences(index, target);
      if (refs.status !== "ok") throw new Error(`Missing references for ${declaration.token}`);
      const label = siteOf(root, refs.definition.file, refs.definition.range);
      for (const request of uses) {
        const result = await goToDefinition(index, request);
        expect(result.status === "ok" && siteOf(root, result.definition.file, result.definition.range)).toBe(label);
      }
      expect(refs.references.map(({ file, range }) => siteOf(root, file, range)).sort()).toEqual(sites);
      const preview = await previewRenameInSnapshot(snapshot, {
        root,
        handle: `${declaration.file}:${target.line}:${target.column}`,
        newName: "surfaceArea",
      });
      expect(preview.safe).toBe(true);
      expect(preview.edits.map(({ file, range }) => siteOf(root, path.join(root, file), range)).sort()).toEqual(sites);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it("keeps Zig method references complete for written receivers and single captures", async () => {
  const root = await mkTmpDir("cg-zig-written-receiver-proof-");
  const file = path.join(root, "rows.zig");
  const lines = [
    "const Row = struct {",
    "    const Self = @This();",
    "    fn area(self: *const Self) u32 { _ = self; return 1; }",
    "    fn nested(self: *const Self) u32 { return self.area(); }",
    "    fn direct(self: @This()) u32 { return self.area(); }",
    "    fn init() Self { return .{}; }",
    "};",
    "fn typed(row: *const Row) u32 { return row.area(); }",
    "fn constructed() u32 { const row = Row{}; return row.area(); }",
    "fn initialized() u32 { const row = Row.init(); return row.area(); }",
    "fn cast() u32 { const row = @as(Row, .{}); return row.area(); }",
    "fn captured(rows: []const Row) u32 { for (rows) |row| { return row.area(); } return 0; }",
    "fn optional(row: ?Row) u32 { if (row) |found| { return found.area(); } return 0; }",
    "const Limits = struct { const len = 3; };",
    "fn size(text: []const u8) usize { return text.len + Limits.len; }",
  ];
  try {
    await writeFile(file, lines.join("\n"));
    const index = await buildProjectIndex(root, { cache: "off", threads: 1, logLevel: "silent" });
    const snapshot = await snapshotOf(root, index);
    const requests = await Promise.all(
      [3, 4, 5, 8, 9, 10, 11, 12, 13].map((line) => requestAt(root, { file: "rows.zig", line, token: "area" })),
    );
    const target = requests[0]!;
    for (const use of requests.slice(1)) {
      const result = await goToDefinition(index, use);
      expect(result.status === "ok" && readPosition(result.definition.range.start), `line ${use.line}`).toEqual(
        readPosition(target),
      );
    }
    const references = await findReferences(index, target);
    if (references.status !== "ok") throw new Error("Missing area references");
    expect(references.referenceCoverage.state).toBe("complete");
    const positions = requests.map(readPosition);
    expect(references.references.map(({ range }) => readPosition(range.start))).toEqual(positions);
    const rename = await previewRenameInSnapshot(snapshot, {
      root,
      handle: `rows.zig:${target.line}:${target.column}`,
      newName: "measure",
    });
    expect(rename.safe).toBe(true);
    expect(rename.edits.map(({ range }) => readPosition(range.start))).toEqual(positions);
    expect(
      snapshot.symbolGraph.edges
        .filter((edge) => edge.label === "calls" && edge.to === defNodeId(references.definition))
        .map((edge) => edge.site?.range.start.line)
        .sort((left, right) => (left ?? 0) - (right ?? 0)),
    ).toEqual([4, 5, 8, 9, 10, 11, 12, 13]);
    const length = await requestAt(root, { file: "rows.zig", line: 14, token: "len" });
    const unknown = await requestAt(root, { file: "rows.zig", line: 15, token: "len" });
    const lenRefs = await findReferences(index, length);
    if (lenRefs.status !== "ok") throw new Error("Missing len references");
    if (isInRust("zig")) {
      // text.len belongs to the slice, never the constant in Limits.
      expect(lenRefs.referenceCoverage.state).toBe("complete");
      expect(lenRefs.references.map(({ range }) => readPosition(range.start))).toEqual([
        readPosition(length),
        readPosition(await requestAt(root, { file: "rows.zig", line: 15, token: "len", occurrence: 2 })),
      ]);
    } else expectReferenceDoubt(lenRefs.referenceCoverage, root, `rows.zig:${unknown.line}:${unknown.column}`);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it("keeps Zig file-container methods and leading-dot syntax on their existing paths", async () => {
  const root = await mkTmpDir("cg-zig-file-container-selector-");
  const file = path.join(root, "host.zig");
  try {
    await writeFile(
      file,
      [
        "value: i32 = 0,",
        "const Host = @This();",
        "const Shade = enum { medium };",
        "pub fn magnitude(self: *Host) i32 { return self.value; }",
        "fn run() i32 {",
        "    const initial = 2;",
        "    var receiver: Host = .{ .value = initial };",
        "    const shade: Shade = .medium;",
        "    return receiver.magnitude() + @intFromEnum(shade);",
        "}",
        "",
      ].join("\n"),
    );
    const index = await buildProjectIndex(root, { cache: "off", threads: 1 });
    const [module] = index.byFile.values();
    expect(module?.nativeOutcome).toBe("used");
    expect(module?.parseErrorRanges ?? []).toEqual([]);
    const magnitude = await requestAt(root, { file: "host.zig", line: 4, token: "magnitude" });
    const invoked = await requestAt(root, { file: "host.zig", line: 9, token: "magnitude" });
    const references = await findReferences(index, magnitude);
    if (references.status !== "ok") throw new Error("Missing file-container method");
    expect(references.referenceCoverage.state, JSON.stringify(references.referenceCoverage)).toBe("complete");
    expect(references.references.map(({ range }) => readPosition(range.start))).toEqual([
      readPosition(magnitude),
      readPosition(invoked),
    ]);
    const preview = await previewRenameInSnapshot(await snapshotOf(root, index), {
      root,
      handle: `host.zig:${magnitude.line}:${magnitude.column}`,
      newName: "measure",
    });
    expect(preview.safe).toBe(true);
    expect(preview.edits.map(({ range }) => readPosition(range.start))).toEqual([
      readPosition(magnitude),
      readPosition(invoked),
    ]);

    // The initializer expression remains a lexical read, not part of the field designator.
    const initial = await requestAt(root, { file: "host.zig", line: 6, token: "initial" });
    const used = await requestAt(root, { file: "host.zig", line: 7, token: "initial" });
    const initialRefs = await findReferences(index, initial);
    expect(initialRefs.status === "ok" && initialRefs.references.map(({ range }) => readPosition(range.start))).toEqual(
      [readPosition(initial), readPosition(used)],
    );
    for (const [line, token] of [
      [4, "value"],
      [7, "value"],
      [8, "medium"],
    ] as const) {
      const request = await requestAt(root, { file: "host.zig", line, token });
      const answer = await goToDefinition(index, request);
      if (isInRust("zig"))
        expect(answer.status === "ok" && answer.definition.range.start.line).toBe(token === "value" ? 1 : 3);
      else expect(answer.status).toBe("not_found");
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it.each([
  {
    name: "member of a generic type function's returned struct",
    lines: [
      "pub fn List(comptime T: type) type {",
      "    return struct {",
      "        const Self = @This();",
      "        pub const capacity = 4;",
      "        items: [4]T = undefined,",
      "        pub fn cap() usize { return Self.capacity; }",
      "    };",
      "}",
    ],
    token: "capacity",
    declaration: 4,
    selector: 6,
    uses: [6],
  },
  {
    name: "member of a test-local struct",
    lines: [
      'test "local struct" {',
      "    const S = struct {",
      "        const Self = @This();",
      "        const limit = 3;",
      "        fn get() i32 { return Self.limit; }",
      "    };",
      "    _ = S.get();",
      "}",
    ],
    token: "limit",
    declaration: 4,
    selector: 5,
    uses: [5],
  },
  {
    name: "mutable local decoy",
    lines: [
      "fn run(obj: anytype) void {",
      "    var name: i32 = 1;",
      "    const ptr = &name;",
      "    ptr.* += 1;",
      "    _ = obj.name;",
      "}",
    ],
    token: "name",
    declaration: 2,
    selector: 5,
    uses: [3],
  },
  {
    name: "nested-block decoy",
    lines: [
      "fn run(obj: anytype) void {",
      "    {",
      "        const name = 1;",
      "        _ = name;",
      "        _ = obj.name;",
      "    }",
      "}",
    ],
    token: "name",
    declaration: 3,
    selector: 5,
    uses: [4],
  },
  {
    name: "test-block decoy",
    lines: [
      "const obj = .{ .name = 1 };",
      'test "local decoy" {',
      "    const name = 1;",
      "    _ = name;",
      "    _ = obj.name;",
      "}",
    ],
    token: "name",
    declaration: 3,
    selector: 5,
    uses: [4],
    // The anonymous literal's label is not a lexical use, but the proof cannot account for its role.
    doubt: isInRust("zig") ? undefined : "use.zig:1:17",
  },
  {
    name: "block-local type decoy",
    lines: [
      "fn run(obj: anytype) void {",
      "    const Local = struct { value: i32 = 0 };",
      "    _ = Local;",
      "    _ = obj.Local;",
      "}",
    ],
    token: "Local",
    declaration: 2,
    selector: 4,
    uses: [3],
  },
  {
    name: "method-local decoy for a self field",
    lines: [
      "const Box = struct {",
      "    name: i32 = 0,",
      "    fn get(self: Box) i32 {",
      "        const name = 2;",
      "        _ = name;",
      "        return self.name;",
      "    }",
      "};",
    ],
    token: "name",
    declaration: 4,
    selector: 6,
    uses: [5],
    field: 2,
  },
])("Zig selector scope boundary: $name", async ({ lines, token, declaration, selector, uses, doubt, field }) => {
  const root = await mkTmpDir("cg-zig-selector-scope-");
  const file = "use.zig";
  try {
    await writeFile(path.join(root, file), `${lines.join("\n")}\n`);
    const index = await buildProjectIndex(root, { cache: "off", threads: 1, logLevel: "silent" });
    const [module] = index.byFile.values();
    expect(module?.nativeOutcome).toBe("used");
    expect(module?.parseErrorRanges ?? []).toEqual([]);

    const target = await requestAt(root, { file, line: declaration, token });
    const selected = await requestAt(root, { file, line: selector, token });
    const expectedSites = await Promise.all(
      [declaration, ...uses].map((line) => requestAt(root, { file, line, token })),
    );
    const expected = expectedSites.map(readPosition);
    const result = await goToDefinition(index, selected);
    if (uses.includes(selector)) {
      expect.soft(result.status === "ok" && readPosition(result.definition.range.start)).toEqual(readPosition(target));
    } else if (isInRust("zig") && field) {
      expect(result.status === "ok" && result.definition.range.start.line).toBe(field);
    } else {
      expect.soft(result.status).toBe("not_found");
    }

    const refs = await findReferences(index, target);
    if (refs.status !== "ok") throw new Error(`Missing references for ${token}`);
    if (doubt) expectReferenceDoubt(refs.referenceCoverage, root, doubt);
    else expect.soft(refs.referenceCoverage.state).toBe("complete");
    expect.soft(refs.references.map(({ range }) => readPosition(range.start))).toEqual(expected);
    const preview = await previewRenameInSnapshot(await snapshotOf(root, index), {
      root,
      handle: `${file}:${target.line}:${target.column}`,
      newName: "renamed",
    });
    if (doubt) expectRenameDoubt(preview, doubt);
    else expect.soft(preview.safe).toBe(true);
    expect.soft(preview.edits.map(({ range }) => readPosition(range.start))).toEqual(expected);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
