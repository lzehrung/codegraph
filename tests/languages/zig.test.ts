import fsp, { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { collectModuleSpecifiersFromSource } from "../../src/graphs.js";
import { buildProjectIndex, buildSymbolGraphDetailed, findReferences, goToDefinition } from "../../src/index.js";
import { parseFile } from "../../src/indexer.js";
import { supportById } from "../../src/languages.js";
import { fileIdentityKey, normalizePath } from "../../src/util/paths.js";
import { columnOf, writeFixtureFiles } from "./callable-consumer-fixtures.js";
import { isInRust } from "../helpers/engine.js";
import { exportedNameOf } from "../helpers/narrow.js";
import { runLanguageTests } from "./runner.js";
import type { LanguageTestDefinition } from "./types.js";
import { expectUnicodeSymbolRangeIdentity } from "./unicode-symbol-range.js";
import { createTestIndexFromFiles } from "../test-utils.js";
import type { SyntaxNodeLike } from "../../src/languages/types.js";
import type { DetailedSymbolGraph } from "../../src/graphs/symbol-graph-detailed.js";
import { previewRenameInSnapshot } from "../../src/agent/rename-preview.js";
import { REOPENED, snapshotOf, WARM_BUILDS } from "../helpers/warm-builds.js";

function findFirstNode(root: SyntaxNodeLike, type: string, text: string): SyntaxNodeLike | null {
  if (root.type === type && root.text === text) return root;
  for (const child of root.namedChildren) {
    const found = findFirstNode(child, type, text);
    if (found) return found;
  }
  return null;
}

const definition: LanguageTestDefinition = {
  id: "zig",
  samples: [
    {
      name: "chunks Zig functions and tests",
      sourceFile: "zig.sample.zig",
      exactChunks: [
        { type: "misc", kind: "code", startLine: 1, endLine: 2 },
        { type: "function", kind: "function", name: "run", startLine: 3, endLine: 6 },
        { type: "test", kind: "function", name: '"basic"', startLine: 7, endLine: 9 },
      ],
    },
  ],
  parity: {
    sampleDir: "zig",
    exact: {
      dependencyGraph: [
        {
          from: "main.zig",
          to: { type: "external", name: "build_options" },
        },
        {
          from: "main.zig",
          to: { type: "external", name: "std" },
        },
        {
          from: "main.zig",
          to: { type: "file", path: "helpers.zig" },
        },
        {
          from: "main.zig",
          to: { type: "file", path: "math.zig" },
        },
      ],
      symbols: [
        {
          file: "helpers.zig",
          symbols: [{ name: "helper", kind: "function" }],
        },
        {
          file: "main.zig",
          symbols: [
            { name: "helpers", kind: "variable" },
            { name: "math", kind: "variable" },
            { name: "run", kind: "function" },
            { name: "value", kind: "variable" },
            { name: "std", kind: "variable" },
            { name: "build_options", kind: "variable" },
          ],
        },
        {
          file: "math.zig",
          symbols: [{ name: "Number", kind: "type" }],
        },
      ],
      references: [
        {
          name: "find references includes Zig imported helper member usage",
          file: "helpers.zig",
          line: 1,
          column: 8,
          references: [
            { file: "helpers.zig", line: 1 },
            { file: "main.zig", line: 5 },
          ],
        },
        {
          name: "find references includes Zig imported type member usage",
          file: "math.zig",
          line: 1,
          column: 11,
          references: [
            { file: "math.zig", line: 1 },
            { file: "main.zig", line: 5 },
          ],
        },
      ],
    },
    goToDefinition: [
      {
        name: "go to definition resolves Zig imported type members",
        file: "main.zig",
        line: 5,
        column: 23,
        expectedDefinition: { file: "math.zig", line: 1 },
      },
      {
        name: "go to definition resolves Zig imported function members",
        file: "main.zig",
        line: 5,
        column: 43,
        expectedDefinition: { file: "helpers.zig", line: 1 },
      },
    ],
  },
};

runLanguageTests(definition);

describe("Zig symbol ranges after preceding multibyte text (C11)", () => {
  // Zig identifiers are ASCII-only (an arbitrary identifier needs @"..." syntax), so this
  // uses an ASCII declaration name preceded by multibyte text on an earlier line and on the
  // same line, unlike the other languages' Unicode-identifier fixtures.
  it("publishes a UTF-16 string index for an ASCII function name preceded by multibyte text", async () => {
    await expectUnicodeSymbolRangeIdentity({
      fileName: "widget.zig",
      source: '// café ☕ prüfung\nconst greeting = "über"; fn create_widget() i32 {\n    return 1;\n}\n',
      symbolName: "create_widget",
    });
  });
});

it("captures @cImport but excludes unrelated builtins", () => {
  const support = supportById("zig")!;
  const specifiers = collectModuleSpecifiersFromSource(
    support,
    'const c = @cImport({ @cInclude("header.h"); });\nconst value = @intFromFloat(1.5);\nconst kind = @TypeOf("x");\n',
  );

  expect(specifiers.map((specifier) => specifier.spec)).toEqual(["@cImport"]);
});

it("keeps Zig writes and destructuring targets on their declared names through index updates", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "cg-zig-assignment-"));
  const file = path.join(root, "main.zig");
  const source = [
    "const Row = struct { value: u32 };",
    "fn pair() struct { u32, u32 } { return .{ 1, 2 }; }",
    "fn run() u32 {",
    "    var total: u32 = 0;",
    "    total = total + 1;",
    "    total += 2;",
    "    const first, total = pair();",
    "    total, const second = pair();",
    "    const third, const fourth = pair();",
    "    var row = Row{ .value = 0 };",
    "    row.value = total;",
    "    _ = row;",
    "    return total + first + second + third + fourth;",
    "}",
  ];
  try {
    for (const [before, gone] of [
      [true, false],
      [false, false],
      [false, true],
      [false, false],
      [true, false],
    ] as const) {
      if (gone) await rm(file);
      else
        await writeFile(
          file,
          source.map((line, i) => (!before && i === 5 ? "    total += 2; total *= 3;" : line)).join("\n"),
        );
      const builds = [
        { build: () => buildProjectIndex(root, { cache: "off", logLevel: "silent" }) },
        ...WARM_BUILDS,
        REOPENED,
      ];
      for (const mode of builds) {
        const index = await mode.build(root, { timings: {} });
        const mod = index.byFile.get(fileIdentityKey(file));
        if (gone) {
          expect(mod).toBeUndefined();
          continue;
        }
        const locals = mod?.locals.map(({ localName }) => localName);
        const fields = isInRust("zig") ? ["value"] : [];
        expect(locals).toEqual(["Row", ...fields, "pair", "run", "total", "first", "second", "third", "fourth", "row"]);
        for (const [line, column] of [
          [5, 5],
          [5, 13],
          [7, 18],
          [8, 5],
          [11, 17],
        ] as const) {
          const goto = await goToDefinition(index, { file, line, column });
          expect(goto).toMatchObject({ status: "ok", definition: { range: { start: { line: 4 } } } });
        }
        const refs = await findReferences(index, { file, line: 4, column: 9 });
        const lines = [4, 5, 5, 6, ...(!before ? [6] : []), 7, 8, 11, 13];
        expect(refs).toMatchObject({ status: "ok", referenceCoverage: { state: "complete" } });
        expect(refs.status === "ok" && refs.references.map(({ range }) => range.start.line)).toEqual(lines);
        const snap = await snapshotOf(root, index);
        const rename = await previewRenameInSnapshot(snap, { root, handle: "main.zig:4:9", newName: "amount" });
        expect(rename.safe).toBe(true);
        expect(rename.edits.map(({ range }) => range.start.line)).toEqual(lines);
        expect(await goToDefinition(index, { file, line: 12, column: 5 })).toMatchObject({ status: "not_found" });
        expect(await findReferences(index, { file, line: 12, column: 5 })).toMatchObject({ status: "not_found" });
      }
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it("does not certify Zig rename edits that confuse fields, labels, or import aliases", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "cg-zig-rename-proof-"));
  const file = path.join(root, "main.zig");
  const source = [
    'const imported = @import("leaf.zig");',
    "entry: *imported.Row,",
    "const Holder = struct { value: u32 };",
    "fn go() Holder {",
    "    const value: u32 = 1;",
    "    const clean: u32 = 2;",
    "    const result = result: { break :result clean; };",
    "    return .{ .value = value + result };",
    "}",
    'const std = @import("std");',
    "const math = std.math;",
    "fn create() @This() { unreachable; }",
    "fn use() @This() { return .create(); }",
  ].join("\n");
  try {
    await writeFile(path.join(root, "leaf.zig"), "pub const Row = struct {};\n");
    await writeFile(file, source);
    const index = await buildProjectIndex(root, { cache: "off", logLevel: "silent" });
    const snapshot = await snapshotOf(root, index);
    for (const [line, column, use] of [
      [1, 7, 2],
      [7, 11, 7],
      [11, 7, 11],
    ] as const) {
      const refs = await findReferences(index, { file, line, column });
      if (!isInRust("zig")) {
        expect(refs).toMatchObject({
          status: "ok",
          referenceCoverage: { state: "partial", unaccountedOccurrence: { range: { start: { line: use } } } },
        });
      } else expect(refs).toMatchObject({ status: "ok", referenceCoverage: { state: "complete" } });
      const rename = await previewRenameInSnapshot(snapshot, {
        root,
        handle: `main.zig:${line}:${column}`,
        newName: "changed",
      });
      expect(rename.safe).toBe(isInRust("zig"));
      if (isInRust("zig")) {
        // The label and the imported selector are not uses of the local binding.
        const edits = new Map([
          [
            1,
            [
              [1, 7],
              [2, 9],
            ],
          ],
          [
            7,
            [
              [7, 11],
              [8, 32],
            ],
          ],
          [11, [[11, 7]]],
        ]);
        expect(rename.edits.map(({ range }) => [range.start.line, range.start.column])).toEqual(edits.get(line));
      }
    }
    const key = await goToDefinition(index, { file, line: 8, column: 16 });
    if (isInRust("zig"))
      expect(key).toMatchObject({ status: "ok", definition: { range: { start: { line: 3, column: 25 } } } });
    else expect(key.status).toBe("not_found");
    expect(await goToDefinition(index, { file, line: 13, column: 28 })).toMatchObject({
      status: "ok",
      definition: { range: { start: { line: 12 } } },
    });
    const value = await previewRenameInSnapshot(snapshot, { root, handle: "main.zig:5:11", newName: "count" });
    expect(value.safe).toBe(true);
    expect(value.edits.map(({ range }) => [range.start.line, range.start.column])).toEqual([
      [5, 11],
      [8, 24],
    ]);
    const clean = await previewRenameInSnapshot(snapshot, { root, handle: "main.zig:6:11", newName: "amount" });
    expect(clean.safe).toBe(true);
    expect(clean.edits.map(({ range }) => range.start.line)).toEqual([6, 7]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it("keeps repeated and commented Zig import bindings and follows unbound import reads", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "cg-zig-import-writes-"));
  const main = path.join(root, "main.zig");
  const leaf = path.join(root, "leaf.zig");
  const lines = [
    "fn one() u32 {",
    "    const // before the local",
    "        leaf: type = // before the RHS",
    '        @import("leaf.zig");',
    "    return leaf.take;",
    "}",
    'fn two() u32 { const leaf = @import("leaf.zig"); return leaf.take; }',
    'test "a" { const leaf = @import("leaf.zig"); _ = leaf.take; }',
    'test "b" { const leaf = @import("leaf.zig"); _ = leaf.take; }',
    "const picked = // before a named import",
    '    @import("leaf.zig").take;',
    'test "writes" {',
    "    var take: u32 = picked;",
    '    _ = @import("leaf.zig").take;',
    '    take = @import("leaf.zig").take;',
    "    _ = &take;",
    "}",
  ];
  try {
    await writeFile(leaf, "pub var take: u32 = 1;\npub const neighbor: u32 = 2;\n");
    await writeFile(main, 'const leaf = @import("leaf.zig");\nfn read() u32 { return leaf.take; }\n');
    const warm = WARM_BUILDS.filter(({ name }) => name.endsWith("update"));
    for (const mode of warm) await mode.build(root, { timings: {} });
    const useLines = [5, 7, 8, 9, 11, 14, 15];
    const uses = useLines.map((line) => [line, columnOf(lines, line, ".take") + 1] as const);
    await writeFile(main, lines.join("\n"));
    const moved = path.join(root, "moved.zig");
    await fsp.rename(leaf, moved);
    for (const mode of warm) {
      const index = await mode.build(root, { timings: {} });
      expect(
        await goToDefinition(index, { file: main, line: 14, column: columnOf(lines, 14, ".take") + 1 }),
      ).toMatchObject({ status: "not_found" });
    }
    await fsp.rename(moved, leaf);
    const builds = [await buildProjectIndex(root, { cache: "off", logLevel: "silent" })];
    for (const mode of [...warm, REOPENED]) builds.push(await mode.build(root, { timings: {} }));
    for (const index of builds) {
      for (const [line, column] of uses) {
        const result = await goToDefinition(index, { file: main, line, column });
        expect(result).toMatchObject({
          status: "ok",
          definition: { file: normalizePath(leaf), range: { start: { line: 1 } } },
        });
      }
      const local = await goToDefinition(index, { file: main, line: 15, column: columnOf(lines, 15, "take") });
      expect(local).toMatchObject({ status: "ok", definition: { range: { start: { line: 13 } } } });
      const refs = await findReferences(index, { file: leaf, line: 1, column: 9 });
      expect(refs, JSON.stringify(refs.status === "ok" ? refs.referenceCoverage : refs.reason)).toMatchObject({
        status: "ok",
        referenceCoverage: { state: "complete" },
      });
      expect(
        refs.status === "ok" &&
          refs.references
            .filter((ref) => fileIdentityKey(ref.file) === fileIdentityKey(main))
            .map(({ range }) => [range.start.line, range.start.column]),
      ).toEqual(isInRust("zig") ? uses : [...uses.slice(0, 4), [10, 7], uses[4], [13, 21], ...uses.slice(5)]);
      const snapshot = await snapshotOf(root, index);
      const graph = snapshot.symbolGraph;
      expect(
        graph.edges
          .filter(
            (edge) =>
              edge.label === "uses" &&
              graph.nodes.get(edge.to)?.name === "take" &&
              fileIdentityKey(graph.nodes.get(edge.to)!.file) === fileIdentityKey(leaf),
          )
          .map((edge) => graph.nodes.get(edge.from)?.name),
      ).toEqual(expect.arrayContaining(["one", "two"]));
      const rename = await previewRenameInSnapshot(snapshot, { root, handle: "leaf.zig:1:9", newName: "value" });
      expect(rename.safe).toBe(true);
      expect(
        rename.edits
          .filter((edit) => edit.file === "main.zig")
          .map(({ range }) => [range.start.line, range.start.column]),
      ).toEqual(uses);
      const neighbor = await previewRenameInSnapshot(snapshot, { root, handle: "leaf.zig:2:11", newName: "other" });
      expect(neighbor.safe).toBe(true);
      expect(neighbor.edits.map((edit) => edit.file)).toEqual(["leaf.zig"]);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it("distinguishes Zig file names from selectors and refuses competing container members", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "cg-zig-selector-proof-"));
  const file = path.join(root, "main.zig");
  const lines = [
    "var level: u32 = 1;",
    "const Packet = struct { level: u32 };",
    "fn read(result: Packet) u32 {",
    "    const item = result;",
    "    if (@as(?Packet, result)) |captured| return captured.level;",
    "    return result.level + item.level + level;",
    "}",
    "const First = struct { const shared = 1; };",
    "const Second = struct { const shared = 2; };",
    "const Limits = struct { const len: usize = 3; const spare: usize = 4; };",
    "const Bounds = Limits;",
    "fn length(text: []const u8) usize { return text.len + Limits.len + Bounds.spare; }",
    "const shared = 3;",
    "var clean: u32 = 0;",
    "fn readClean() u32 { return clean; }",
    "const Form = enum { brief };",
    "const Tuple = struct { Form };",
    'var @"budget": u32 = 0;',
    "var balance: u32 = 0;",
    'fn adjust() void { budget += 1; @"balance" += 1; }',
  ];
  try {
    await writeFile(file, lines.join("\n"));
    await buildProjectIndex(root, { cache: "disk", logLevel: "silent" });
    for (const index of [
      await buildProjectIndex(root, { cache: "off", logLevel: "silent" }),
      await REOPENED.build(root, { timings: {} }),
    ]) {
      for (const [line, selector] of [
        [5, "captured."],
        [6, "result."],
        [6, "item."],
      ] as const) {
        const field = await goToDefinition(index, {
          file,
          line,
          column: columnOf(lines, line, selector) + selector.length,
        });
        if (isInRust("zig"))
          expect(field).toMatchObject({ status: "ok", definition: { range: { start: { line: 2, column: 25 } } } });
        else expect(field.status).toBe("not_found");
      }
      expect(await goToDefinition(index, { file, line: 6, column: lines[5]!.lastIndexOf("level") + 1 })).toMatchObject({
        status: "ok",
        definition: { range: { start: { line: 1 } } },
      });
      const tupleType = await goToDefinition(index, { file, line: 17, column: columnOf(lines, 17, "Form") });
      expect(tupleType).toMatchObject({ status: "ok", definition: { range: { start: { line: 16, column: 7 } } } });
      const tupleRefs = await findReferences(index, { file, line: 16, column: 7 });
      expect(tupleRefs.status === "ok" && tupleRefs.references.map(({ range }) => range.start.line)).toEqual([16, 17]);

      const snapshot = await snapshotOf(root, index);
      for (const [line, name, olderState] of [
        [1, "level", "partial"],
        [8, "shared", "partial"],
        [9, "shared", "partial"],
        [10, "len", "partial"],
        [13, "shared", "partial"],
        [14, "clean", "complete"],
        [16, "Form", "partial"],
        [18, '@"budget"', "partial"],
        [19, "balance", "partial"],
      ] as const) {
        const state = isInRust("zig") ? "complete" : olderState;
        const column = columnOf(lines, line, name);
        const refs = await findReferences(index, { file, line, column });
        expect(
          refs,
          `${name}: ${JSON.stringify(refs.status === "ok" ? refs.referenceCoverage : refs.reason)}`,
        ).toMatchObject({
          status: "ok",
          referenceCoverage: { state },
        });
        const rename = await previewRenameInSnapshot(snapshot, {
          root,
          handle: `main.zig:${line}:${column}`,
          newName: "freshName",
        });
        expect(rename.safe).toBe(state === "complete");
        if (line === 1) {
          expect(rename.edits.map(({ range }) => range.start.column)).toEqual([5, lines[5]!.lastIndexOf("level") + 1]);
        }
      }
      const spare = columnOf(lines, 10, "spare");
      const owned = await goToDefinition(index, { file, line: 12, column: columnOf(lines, 12, ".spare") + 1 });
      expect(owned).toMatchObject({ status: "ok", definition: { range: { start: { line: 10, column: spare } } } });
      const rename = await previewRenameInSnapshot(snapshot, {
        root,
        handle: `main.zig:10:${spare}`,
        newName: "extra",
      });
      expect(rename.safe).toBe(true);
      expect(rename.edits.map(({ range }) => range.start.line)).toEqual([10, 12]);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

describe("Zig declaration classification and exports", () => {
  it("keeps typed values variable-classified and function locals private", async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-zig-declarations-"));
    const file = path.join(root, "scope.zig");
    await fsp.writeFile(
      file,
      [
        "const Shape = struct {};",
        "pub const shaped: Shape = .{};",
        "extern const external: u8;",
        "const Alias = error{}!u8;",
        "pub const flag: bool = true;",
        "var counter: i32 = 0;",
        "fn outer() void {",
        "  const inner = 1;",
        "  var local: i32 = 0;",
        "  _ = .{ inner, local };",
        "}",
        "",
      ].join("\n"),
      "utf8",
    );
    try {
      const index = await buildProjectIndex(root, { cache: "off" });
      const module = index.byFile.get(fileIdentityKey(file));
      const localKinds = Object.fromEntries(module?.locals.map((symbol) => [symbol.localName, symbol.kind]) ?? []);

      expect(localKinds["Shape"]).toBe("type");
      expect(module?.locals.filter((symbol) => symbol.localName === "Shape")).toHaveLength(1);
      expect(module?.exports.map(exportedNameOf).sort()).toEqual(["flag", "shaped"]);
      expect(localKinds["Alias"]).toBe("type");
      expect(localKinds["external"]).toBe("variable");
      expect(localKinds["flag"]).toBe("variable");
      expect(localKinds["counter"]).toBe("variable");
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });
});

describe("Zig variable_declaration initializer references", () => {
  it("finds a reference to a declared symbol used as a bare initializer, keeping one declaration", async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-zig-decl-init-"));
    const file = path.join(root, "scope.zig");
    const source = ["const original = 5;", "const alias = original;", ""].join("\n");
    await fsp.writeFile(file, source, "utf8");
    try {
      const index = await buildProjectIndex(root, { cache: "off" });

      // The initializer use of `original` in `const alias = original;` must be
      // returned as a reference, not swallowed as if it were itself a declaration.
      const references = await findReferences(index, { file, line: 1, column: 7 });
      expect(references.status).toBe("ok");
      if (references.status === "ok") {
        expect(references.references.map((entry) => entry.range.start.line)).toEqual([1, 2]);
      }

      // Regression: only one declaration for `original` and one for `alias` -- the
      // initializer use must not create a phantom duplicate declaration.
      const module = index.byFile.get(fileIdentityKey(file));
      expect(module?.locals.filter((entry) => entry.localName === "original")).toHaveLength(1);
      expect(module?.locals.filter((entry) => entry.localName === "alias")).toHaveLength(1);
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });
});

describe("Zig unqualified member lookup", () => {
  it("checks an unqualified call inside the struct that declares the function", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "cg-zig-member-scope-"));
    const file = path.join(root, "self.zig");
    const source = [
      "const Self = struct {",
      "    pub fn helper() void {}",
      "    pub fn caller() void {",
      "        helper();",
      "    }",
      "};",
      "",
    ].join("\n");
    try {
      await writeFile(file, source, "utf8");
      const index = await createTestIndexFromFiles(root, [file]);
      const parsed = await parseFile(file);
      const call = findFirstNode(parsed.tree.rootNode, "call_expression", "helper()");
      expect(call).not.toBeNull();
      const { row, column } = call!.startPosition;
      const result = await goToDefinition(index, {
        file: fileIdentityKey(file),
        line: row + 1,
        column: column + 1,
      });
      expect(result.status).toBe(isInRust("zig") ? "ok" : "not_found");
      if (result.status === "ok") expect(result.definition.range.start.line).toBe(2);
      const references = await findReferences(index, {
        file,
        line: 2,
        column: source.split("\n")[1]!.indexOf("helper") + 1,
      });
      expect(references.status).toBe("ok");
      if (references.status === "ok") {
        expect(references.references.some((reference) => reference.range.start.line === 4)).toBe(isInRust("zig"));
      }
      const graph = await buildSymbolGraphDetailed(index);
      expect(
        graph.edges
          .filter(
            (edge) =>
              edge.label === "calls" &&
              edge.site &&
              fileIdentityKey(edge.site.file) === fileIdentityKey(file) &&
              edge.site.range.start.line === 4,
          )
          .map((edge) => graph.nodes.get(edge.to)?.name),
      ).toEqual(isInRust("zig") ? ["helper"] : []);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("Zig symbol import aliases", () => {
  it("follows a member imported from @import through navigation, references, and calls", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "cg-zig-import-member-"));
    const shapesLines = ["pub fn area(radius: f64) f64 { return radius * radius; }"];
    const useLines = [
      'const circleArea = @import("shapes.zig").area;',
      "pub fn computeArea() f64 { return circleArea(2.0); }",
    ];
    try {
      const paths = await writeFixtureFiles(root, {
        "shapes.zig": shapesLines.join("\n") + "\n",
        "use.zig": useLines.join("\n") + "\n",
        "decoy.zig": "pub fn area(radius: f64) f64 { return -1; }\n",
      });
      const source = paths["shapes.zig"]!;
      const use = paths["use.zig"]!;
      const decoy = paths["decoy.zig"]!;
      const index = await buildProjectIndex(root, { cache: "off" });
      const resolved = await goToDefinition(index, { file: use, line: 2, column: columnOf(useLines, 2, "circleArea") });
      expect(resolved.status).toBe("ok");
      if (resolved.status === "ok") {
        expect(normalizePath(resolved.definition.file)).toBe(isInRust("zig") ? use : source);
        expect(resolved.definition.range.start.line).toBe(1);
        expect(normalizePath(resolved.definition.file)).not.toBe(decoy);
      }
      const references = await findReferences(index, {
        file: source,
        line: 1,
        column: columnOf(shapesLines, 1, "area"),
      });
      expect(references.status).toBe("ok");
      if (references.status === "ok") {
        expect(
          references.references.some((site) => normalizePath(site.file) === use && site.range.start.line === 2),
        ).toBe(!isInRust("zig"));
        if (isInRust("zig"))
          expect(
            references.references.some((site) => normalizePath(site.file) === use && site.range.start.line === 1),
          ).toBe(true);
        expect(references.references.some((site) => normalizePath(site.file) === decoy)).toBe(false);
      }
      const graph = await buildSymbolGraphDetailed(index);
      const caller = [...graph.nodes.values()].find(
        (node) => node.name === "computeArea" && normalizePath(node.file) === use,
      );
      const targets = graph.edges
        .filter((edge) => edge.from === caller?.id && edge.label === "calls")
        .map((edge) => graph.nodes.get(edge.to));
      expect(targets.some((target) => target?.name === "area" && normalizePath(target.file) === source)).toBe(true);
      expect(targets.some((target) => target && normalizePath(target.file) === decoy)).toBe(false);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("Zig @import peer visibility", () => {
  // #378: a function reached through `@import` must resolve, be referenced, and produce a call
  // edge for both the one-argument case and the zero-argument control, while a same-named
  // function in a file that is never imported must stay out of all three results.
  const apiLines = [
    "pub fn target(value: i32) i32 {",
    "    return value;",
    "}",
    "",
    "pub fn zero_target() i32 {",
    "    return 0;",
    "}",
  ];
  const useLines = [
    'const api = @import("api.zig");',
    "",
    "pub fn caller() i32 {",
    "    return api.target(1);",
    "}",
    "",
    "pub fn zeroCaller() i32 {",
    "    return api.zero_target();",
    "}",
  ];
  const decoyLines = [
    "pub fn target(value: i32) i32 {",
    "    return value;",
    "}",
    "",
    "pub fn decoyCaller() i32 {",
    "    return target(1);",
    "}",
  ];

  it("resolves imported functions and excludes a same-named unimported file", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "cg-zig-import-peer-"));
    try {
      const paths = await writeFixtureFiles(root, {
        "api.zig": `${apiLines.join("\n")}\n`,
        "use.zig": `${useLines.join("\n")}\n`,
        "decoy.zig": `${decoyLines.join("\n")}\n`,
      });
      const index = await buildProjectIndex(root, { cache: "off" });
      const apiPath = paths["api.zig"]!;
      const usePath = paths["use.zig"]!;
      const decoyPath = paths["decoy.zig"]!;

      for (const [line, token, expectedLine] of [
        [4, "target", 1],
        [8, "zero_target", 5],
      ] as const) {
        const goto = await goToDefinition(index, {
          file: usePath,
          line,
          column: columnOf(useLines, line, token),
        });
        expect(goto.status, `use.zig:${line} must resolve`).toBe("ok");
        if (goto.status !== "ok") throw new Error("Expected the imported function declaration");
        expect(normalizePath(goto.definition.file)).toBe(apiPath);
        expect(goto.definition.range.start.line).toBe(expectedLine);
      }

      for (const [declLine, token, callLine] of [
        [1, "target", 4],
        [5, "zero_target", 8],
      ] as const) {
        const references = await findReferences(index, {
          file: apiPath,
          line: declLine,
          column: columnOf(apiLines, declLine, token),
        });
        expect(references.status).toBe("ok");
        if (references.status !== "ok") throw new Error("Expected imported function references");
        const sites = references.references.map(
          (reference) => `${normalizePath(reference.file)}:${reference.range.start.line}`,
        );
        expect(sites).toContain(`${usePath}:${callLine}`);
        expect(references.references.some((reference) => normalizePath(reference.file) === decoyPath)).toBe(false);
      }

      const graph = await buildSymbolGraphDetailed(index);
      for (const [caller, target] of [
        ["caller", "target"],
        ["zeroCaller", "zero_target"],
      ] as const) {
        const callerNode = [...graph.nodes.values()].find(
          (node) => node.name === caller && normalizePath(node.file) === usePath,
        );
        expect(callerNode, `${caller} must be indexed`).toBeDefined();
        const callTargets: string[] = [];
        for (const edge of graph.edges) {
          if (edge.label !== "calls" || edge.from !== callerNode!.id) continue;
          const node = graph.nodes.get(edge.to);
          if (node) {
            callTargets.push(`${normalizePath(node.file)}::${node.name}`);
          }
        }
        expect(callTargets).toContain(`${apiPath}::${target}`);
        expect(callTargets.some((candidate) => candidate.startsWith(`${decoyPath}::`))).toBe(false);
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("records a file-graph dependency on the imported sibling file and keeps packages external", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "cg-zig-import-edge-"));
    try {
      const paths = await writeFixtureFiles(root, {
        "api.zig": `${apiLines.join("\n")}\n`,
        "use.zig": `const std = @import("std");\n${useLines.join("\n")}\n`,
        "decoy.zig": `${decoyLines.join("\n")}\n`,
      });
      const index = await buildProjectIndex(root, { cache: "off" });
      const targets = index.graph.edges
        .filter((edge) => fileIdentityKey(edge.from) === fileIdentityKey(paths["use.zig"]!))
        .map((edge) => (edge.to.type === "file" ? `file:${normalizePath(edge.to.path)}` : `external:${edge.to.name}`))
        .sort();
      expect(targets).toEqual(["external:std", `file:${normalizePath(paths["api.zig"]!)}`]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("Zig qualified cross-file receiver and construction calls", () => {
  // Call-form matrix gaps (docs/plans/2026-09-28-unified-name-resolution.md): a receiver or
  // constructed type reached through a qualified cross-file namespace (`module.Type`,
  // `module.Type.member`) already resolves via goToDefinition; the detailed graph must record
  // the matching `calls`/`instantiates` edge too, and never to a same-named decoy elsewhere.
  function edgeTargetsFrom(
    graph: DetailedSymbolGraph,
    label: string,
    callerName: string,
    callerFile: string,
  ): string[] {
    const callerNode = [...graph.nodes.values()].find(
      (node) => node.name === callerName && normalizePath(node.file) === callerFile,
    );
    expect(callerNode, `${callerName} must be indexed`).toBeDefined();
    const targets: string[] = [];
    for (const edge of graph.edges) {
      if (edge.label !== label || edge.from !== callerNode!.id) continue;
      const node = graph.nodes.get(edge.to);
      if (node) targets.push(`${normalizePath(node.file)}::${node.name}`);
    }
    return targets;
  }

  it("records a calls edge for a typed-local receiver declared with a qualified cross-file type", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "cg-zig-typed-local-"));
    const boxLines = [
      "pub const Box = struct {",
      "    pub fn run(self: Box) i32 {",
      "        return 1;",
      "    }",
      "};",
      "",
    ];
    const decoyLines = [
      "pub const Widget2 = struct {",
      "    pub fn run(self: Widget2) i32 {",
      "        return -1;",
      "    }",
      "};",
      "",
    ];
    const useLines = [
      'const box = @import("box.zig");',
      "",
      "pub fn callWithLocal() i32 {",
      "    const b: box.Box = box.Box{};",
      "    return b.run();",
      "}",
      "",
    ];
    try {
      const paths = await writeFixtureFiles(root, {
        "box.zig": `${boxLines.join("\n")}\n`,
        "widget2.zig": `${decoyLines.join("\n")}\n`,
        "use.zig": `${useLines.join("\n")}\n`,
      });
      const index = await buildProjectIndex(root, { cache: "off" });
      const boxPath = paths["box.zig"]!;
      const decoyPath = paths["widget2.zig"]!;
      const usePath = paths["use.zig"]!;

      const goto = await goToDefinition(index, { file: usePath, line: 5, column: columnOf(useLines, 5, "run") });
      expect(goto.status).toBe("ok");
      if (goto.status === "ok") expect(normalizePath(goto.definition.file)).toBe(boxPath);

      const graph = await buildSymbolGraphDetailed(index);
      const callTargets = edgeTargetsFrom(graph, "calls", "callWithLocal", usePath);
      expect(callTargets).toContain(`${boxPath}::run`);
      expect(callTargets.some((candidate) => candidate.startsWith(`${decoyPath}::`))).toBe(false);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("records a calls edge for a static-style call through a type reached via another file", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "cg-zig-static-receiver-"));
    const counterLines = [
      "pub const Counter = struct {",
      "    pub fn zero() i32 {",
      "        return 0;",
      "    }",
      "};",
      "",
    ];
    const decoyLines = [
      "pub const Gauge = struct {",
      "    pub fn zero() i32 {",
      "        return -1;",
      "    }",
      "};",
      "",
    ];
    const useLines = [
      'const counter = @import("counter.zig");',
      "",
      "pub fn makeCounter() i32 {",
      "    return counter.Counter.zero();",
      "}",
      "",
    ];
    try {
      const paths = await writeFixtureFiles(root, {
        "counter.zig": `${counterLines.join("\n")}\n`,
        "gauge.zig": `${decoyLines.join("\n")}\n`,
        "use.zig": `${useLines.join("\n")}\n`,
      });
      const index = await buildProjectIndex(root, { cache: "off" });
      const counterPath = paths["counter.zig"]!;
      const decoyPath = paths["gauge.zig"]!;
      const usePath = paths["use.zig"]!;

      const goto = await goToDefinition(index, { file: usePath, line: 4, column: columnOf(useLines, 4, "zero") });
      expect(goto.status).toBe("ok");
      if (goto.status === "ok") expect(normalizePath(goto.definition.file)).toBe(counterPath);

      const graph = await buildSymbolGraphDetailed(index);
      const callTargets = edgeTargetsFrom(graph, "calls", "makeCounter", usePath);
      expect(callTargets).toContain(`${counterPath}::zero`);
      expect(callTargets.some((candidate) => candidate.startsWith(`${decoyPath}::`))).toBe(false);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("records an instantiates edge for construction through a qualified cross-file type", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "cg-zig-construction-"));
    const widgetLines = ["pub const Widget3 = struct {", "    value: i32 = 0,", "};", ""];
    const decoyLines = ["pub const Decoy3 = struct {", "    value: i32 = 0,", "};", ""];
    const useLines = [
      'const widget3 = @import("widget3.zig");',
      "",
      "pub fn makeWidget() widget3.Widget3 {",
      "    return widget3.Widget3{};",
      "}",
      "",
    ];
    try {
      const paths = await writeFixtureFiles(root, {
        "widget3.zig": `${widgetLines.join("\n")}\n`,
        "decoy3.zig": `${decoyLines.join("\n")}\n`,
        "use.zig": `${useLines.join("\n")}\n`,
      });
      const index = await buildProjectIndex(root, { cache: "off" });
      const widgetPath = paths["widget3.zig"]!;
      const decoyPath = paths["decoy3.zig"]!;
      const usePath = paths["use.zig"]!;

      const goto = await goToDefinition(index, { file: usePath, line: 4, column: columnOf(useLines, 4, "Widget3") });
      expect(goto.status).toBe("ok");
      if (goto.status === "ok") expect(normalizePath(goto.definition.file)).toBe(widgetPath);

      const graph = await buildSymbolGraphDetailed(index);
      const instantiateTargets = edgeTargetsFrom(graph, "instantiates", "makeWidget", usePath);
      expect(instantiateTargets).toContain(`${widgetPath}::Widget3`);
      expect(instantiateTargets.some((candidate) => candidate.startsWith(`${decoyPath}::`))).toBe(false);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
