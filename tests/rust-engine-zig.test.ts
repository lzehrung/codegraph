import fsp from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { AgentProjectSnapshot } from "../src/agent/session.js";
import { createTempProjectRoot } from "./helpers/filesystem.js";
import { markedSource } from "./helpers/marked-source.js";
import {
  coldSnapshot,
  edges,
  moveFile,
  probeAnswers,
  REOPENED,
  requestAt,
  snapshotOf,
  warmBuildsWith,
  writeFiles,
  type Site,
} from "./helpers/warm-builds.js";

beforeEach(() => {
  vi.stubEnv("CODEGRAPH_ENGINE", "rust");
});
afterEach(() => vi.unstubAllEnvs());

it("uses the written type of an undefined variable for an imported method and a labeled result", async () => {
  const gotos = await check(
    [
      'const Note = @import("note.zig").Note;',
      "fn use() void {",
      "    var note: Note = undefined;",
      "    note.show();",
      "    const chosen: Note = done: { break :done .blank; };",
      "    _ = other: { break :other .blank; };",
      "}",
    ],
    [at(4, "show"), at(5, "blank"), at(6, "blank")],
    {
      "note.zig":
        "pub const Note = union(enum) {\n    pub const blank: Note = undefined;\n    pub fn show(self: Note) void {}\n};",
    },
  );
  expect(gotos).toEqual(["note.zig:3:12", "note.zig:2:15", "not_found"]);
});

it("uses only written expected types for dot calls, tags, and fallback values", async () => {
  const gotos = await check(
    [
      "const Box = struct {",
      "    const empty: Box = .{};",
      "    fn init() !Box { return .empty; }",
      "};",
      "const Other = struct { const empty: Other = .{}; };",
      "const Wrap = struct { item: Other };",
      "fn make() !?Box {",
      "    const a: Box = try .init();",
      "    var b: ?Box = .empty;",
      "    b = .empty;",
      "    const wrap: Wrap = .{ .item = .empty };",
      "    const c = .empty;",
      "    return b orelse .empty;",
      "}",
      "fn tag() !?Box { return .empty; }",
      "fn take(x: anytype) void { _ = x.empty; }",
    ],
    [
      at(3, "empty"),
      at(8, "init"),
      at(9, "empty"),
      at(10, "empty"),
      at(11, "empty"),
      at(12, "empty"),
      at(13, "empty"),
      at(15, "empty"),
      at(16, "empty"),
    ],
  );
  const empty = "main.zig:2:11";
  expect(gotos).toEqual([empty, "main.zig:3:8", empty, empty, "main.zig:5:30", "not_found", empty, empty, "not_found"]);
});

const file = "main.zig";
const at = (line: number, token: string, occurrence = 1): Site => ({ file, line, token, occurrence });

async function check(lines: string[], uses: Site[], other: Record<string, string> = {}) {
  const files = { [file]: lines.join("\n"), ...other };
  const root = await createTempProjectRoot(
    "cg-zig-",
    Object.entries(files).map(([path, contents]) => ({ path, contents })),
  );
  const probe = { uses, declarations: [], rename: false };
  const cold = await coldSnapshot(root);
  const result = await probeAnswers(root, cold, probe);
  for (const build of [...warmBuildsWith(), REOPENED]) {
    const warm = await snapshotOf(root, await build.build(root, { timings: {} }));
    expect(await probeAnswers(root, warm, probe)).toEqual(result);
  }
  return result.gotos;
}

it.each(["struct {}", '@import("model.zig")'])(
  "connects a read through a constant to its imported type %s, not a namesake",
  async (type) => {
    const root = await createTempProjectRoot("cg-zig-", [
      { path: file, contents: 'const Repo = @import("repo.zig").Repo;\nfn read(row: Repo) void { _ = row; }' },
      { path: "repo.zig", contents: `pub const Repo = ${type};` },
      { path: "model.zig", contents: "count: u32," },
      { path: "other.zig", contents: "pub const Repo = struct {};" },
    ]);
    const answer = await probeAnswers(root, await coldSnapshot(root), {
      uses: [at(2, "Repo")],
      declarations: [],
      rename: false,
      detail: true,
    });
    expect(answer.gotos).toEqual(["main.zig:1:7"]);
    expect(answer.uses).toEqual(["main.zig:read -> repo.zig:Repo @"]);
  },
);

it("does not read a receiver in a character literal or a type in an error name", async () => {
  const main = markedSource(file, [
    "const Limit = struct { fn read(_: Limit) u8 { return 'r'; } };",
    "fn f(r: Limit) error{Limit}!u8 {",
    "    if (r.read() == 'r') return error.Limit;",
    "    return r.read();",
    "}",
  ]);
  const root = await createTempProjectRoot("cg-zig-", [{ path: file, contents: main.text }]);
  const snapshot = await coldSnapshot(root);
  await checkBinding(root, snapshot, at(2, "r"), at(3, "r"), main.site("r", "return r.read"));
  await checkBinding(root, snapshot, at(1, "Limit"), at(1, "Limit", 2), at(2, "Limit"));
  const result = await probeAnswers(root, snapshot, {
    uses: [at(3, "Limit"), at(2, "Limit", 2), main.site("r", "if (r", 2)],
    declarations: [],
    rename: false,
  });
  expect(result.gotos).toEqual(["not_found", "not_found", "not_found"]);
  expect(result.calls).toHaveLength(2);
});

it("refuses to rename a block label without taking the value of the same name", async () => {
  const root = await createTempProjectRoot("cg-zig-", [
    { path: file, contents: "fn f(x: u8) u8 { return x: { break :x x; }; }" },
  ]);
  const probe = { uses: [at(1, "x", 3), at(1, "x", 4)], declarations: [at(1, "x", 2), at(1, "x")], rename: true };
  const answer = await probeAnswers(root, await coldSnapshot(root), probe);
  expect(answer.gotos).toEqual(["main.zig:1:25", "main.zig:1:6"]);
  expect(answer.renames).toMatchObject([{ safe: false }, { safe: true, sites: ["main.zig:1:39", "main.zig:1:6"] }]);
});

it.each([
  '@fieldParentPtr("key", ptr)',
  '@offsetOf(Row, "key")',
  '@bitOffsetOf(Row, "key")',
  '@unionInit(Row, "key", 1)',
  'std.meta.fieldIndex(Row, "key")',
])("warns about just the field named by %s", async (call) => {
  const root = await createTempProjectRoot("cg-zig-", [
    {
      path: file,
      contents: ["const Row = union { key: u8, other: u8 };", `fn f(ptr: *u8) void { _ = ${call}; }`].join("\n"),
    },
  ]);
  const result = await probeAnswers(root, await coldSnapshot(root), {
    uses: [],
    declarations: [at(1, "key"), at(1, "other")],
    rename: true,
  });
  expect(result.references).toMatchObject([{ coverage: "partial" }, { coverage: "complete" }]);
  expect(result.renames).toMatchObject([{ safe: false }, { safe: true }]);
});

it.each(["std.enums.tagName(Mode, mode)", 'std.fmt.bufPrint(buf, "{d} then {t}", .{1, mode})'])(
  "protects the enum tag printed by %s",
  async (call) => {
    const root = await createTempProjectRoot("cg-zig-", [
      {
        path: file,
        contents: [
          "const Mode = enum { fast, slow };",
          "const Other = enum { left };",
          "fn show(mode: Mode) void { _ = " + call + "; }",
        ].join("\n"),
      },
    ]);
    const answer = await probeAnswers(root, await coldSnapshot(root), {
      uses: [],
      declarations: [at(1, "slow"), at(2, "left")],
      rename: true,
    });
    expect(answer.references).toMatchObject([{ coverage: "complete" }, { coverage: "complete" }]);
    expect(answer.renames).toMatchObject([{ safe: false }, { safe: true }]);
  },
);

it.each([
  ["std.json.Stringify", "jw.write(row)", false],
  ["*std.json.Stringify", "jw.write(row)", false],
  ["*std.Io.Writer", "jw.write(row)", true],
  ["*std.Io.Writer", "Stringify.value(row, .{}, jw)", false],
  ["*std.json.Stringify", "std.json.Stringify.write(jw, row)", false],
])("checks the receiver of %s for %s", async (writer, call, safe) => {
  const root = await createTempProjectRoot("cg-zig-", [
    {
      path: file,
      contents: [
        "const Row = struct { weight: u8 };",
        "const Other = struct { count: u8 };",
        'const Stringify = @import("std").json.Stringify;',
        `fn send(jw: ${writer}, row: Row) void { _ = ${call}; }`,
      ].join("\n"),
    },
  ]);
  const answer = await probeAnswers(root, await coldSnapshot(root), {
    uses: [],
    declarations: [at(1, "weight"), at(2, "count")],
    rename: true,
  });
  expect(answer.references).toMatchObject([{ coverage: "complete" }, { coverage: "complete" }]);
  expect(answer.renames).toMatchObject([{ safe }, { safe: true }]);
});

it.each(["hasFn", "hasMethod"])("protects the function named by std.meta.%s", async (lookup) => {
  const root = await createTempProjectRoot("cg-zig-", [
    {
      path: file,
      contents: [
        "const Plugin = struct { pub fn stop() void {} pub fn start() void {} };",
        `const ok = std.meta.${lookup}(Plugin, "stop");`,
      ].join("\n"),
    },
  ]);
  const answer = await probeAnswers(root, await coldSnapshot(root), {
    uses: [],
    declarations: [at(1, "stop"), at(1, "start")],
    rename: true,
  });
  expect(answer.references).toMatchObject([{ coverage: "partial" }, { coverage: "complete" }]);
  expect(answer.renames).toMatchObject([{ safe: false }, { safe: true }]);
});

it("keeps unresolved serialization to local and public types", async () => {
  const root = await createTempProjectRoot("cg-zig-", [
    {
      path: file,
      contents:
        "const Local = struct { aField: u8 };\nfn dump(value: anytype) void { std.json.Stringify.value(value, .{}, writer); }",
    },
    {
      path: "other.zig",
      contents: "pub const Public = struct { bField: u8 };\nconst Private = struct { cField: u8 };",
    },
  ]);
  const answer = await probeAnswers(root, await coldSnapshot(root), {
    uses: [],
    declarations: [
      at(1, "aField"),
      { file: "other.zig", line: 1, token: "bField" },
      { file: "other.zig", line: 2, token: "cField" },
    ],
    rename: true,
  });
  expect(answer.references).toMatchObject([
    { coverage: "complete" },
    { coverage: "complete" },
    { coverage: "complete" },
  ]);
  expect(answer.renames).toMatchObject([{ safe: false }, { safe: false }, { safe: true }]);
});

it("forgets runtime name reads after a writer changes, moves or disappears", async () => {
  const types = "pub const Color = enum { red, blue };\npub const Row = struct { size: u8 };";
  const writer = [
    'const api = @import("api.zig");',
    "fn show(c: api.Color, r: api.Row) void {",
    "    _ = @tagName(c);",
    "    _ = std.json.fmt(r, .{});",
    "}",
  ].join("\n");
  const root = await createTempProjectRoot("cg-zig-", [{ path: "api.zig", contents: types }]);
  const declarations = [
    { file: "api.zig", line: 1, token: "red" },
    { file: "api.zig", line: 2, token: "size" },
  ];
  const probe = { uses: [], declarations, rename: true, detail: true };
  const checkWriter = async (source?: string) => {
    const expected = await probeAnswers(root, await coldSnapshot(root), probe);
    expect(expected.references).toMatchObject([{ coverage: "complete" }, { coverage: "complete" }]);
    expect(expected.renames).toMatchObject(
      source
        ? [
            { safe: false, warnings: ["dynamic_access:" + source + ":3:9"] },
            { safe: false, warnings: ["dynamic_access:" + source + ":4:18"] },
          ]
        : [{ safe: true }, { safe: true }],
    );
    for (const build of [...warmBuildsWith(), REOPENED]) {
      const snapshot = await snapshotOf(root, await build.build(root, { timings: {} }));
      expect(await probeAnswers(root, snapshot, probe), build.name).toEqual(expected);
    }
  };
  await checkWriter();
  await writeFiles(root, { [file]: writer });
  await checkWriter(file);
  await moveFile(root, file, "show.zig");
  await checkWriter("show.zig");
  await writeFiles(root, { "show.zig": "fn empty() void {}" });
  await checkWriter();
  await writeFiles(root, { "show.zig": writer });
  await checkWriter("show.zig");
  await fsp.unlink(path.join(root, "show.zig"));
  await checkWriter();
});

it("keeps an ignored dependency and refuses to edit a public name it can read", async () => {
  const read =
    'const lib = @import("lib.zig");\nconst hidden = @import("gen/show.zig");\nfn f() u8 { return lib.make(); }';
  const root = await createTempProjectRoot("cg-zig-", [
    { path: file, contents: read },
    { path: ".gitignore", contents: "gen/\n" },
    { path: "lib.zig", contents: "pub fn make() u8 { return 1; }\nfn local() void {}" },
    { path: "gen/show.zig", contents: 'pub fn run() u8 { return @import("../lib.zig").make(); }' },
  ]);
  const declarations = [
    { file: "lib.zig", line: 1, token: "make" },
    { file: "lib.zig", line: 2, token: "local" },
  ];
  async function assess(ignored: boolean, missing: boolean) {
    const uses = ignored || missing ? [at(2, "gen/show.zig")] : [];
    const probe = { uses, declarations, rename: true };
    const snapshot = await coldSnapshot(root);
    const links = edges(snapshot.index, root);
    expect(links.includes("main.zig -> gen/show.zig")).toBe(ignored);
    const expected = await probeAnswers(root, snapshot, probe);
    const open = ignored || missing;
    if (open) expect(expected.gotos).toEqual(["not_found"]);
    expect(expected.references).toMatchObject([{ coverage: open ? "partial" : "complete" }, { coverage: "complete" }]);
    expect(expected.renames).toMatchObject([{ safe: !open }, { safe: true }]);
    for (const build of [...warmBuildsWith(), REOPENED]) {
      const warm = await snapshotOf(root, await build.build(root, { timings: {} }));
      expect(edges(warm.index, root)).toEqual(links);
      expect(await probeAnswers(root, warm, probe), build.name).toEqual(expected);
    }
  }
  await assess(true, false);
  await fsp.unlink(path.join(root, "gen/show.zig"));
  await assess(false, true);
  await writeFiles(root, { [file]: read.replace('const hidden = @import("gen/show.zig");', "") });
  await assess(false, false);
});

it("keeps imports local to their function or test, including repeated imports and discarded selectors", async () => {
  const main = markedSource(file, [
    "fn one() u32 {",
    '    const leaf = @import("a.zig"); // first alias',
    "    return leaf.value(); // first call",
    "}",
    "fn two() u32 {",
    '    const leaf = @import("b.zig"); // second alias',
    "    return leaf.value(); // second call",
    "}",
    'test "first" {',
    '    const leaf = @import("a.zig"); // third alias',
    "    _ = leaf.value(); // third call",
    "}",
    'test "second" {',
    '    const leaf = @import("a.zig"); // fourth alias',
    "    _ = leaf.value(); // fourth call",
    "}",
    "const Row // name",
    "    = // value",
    '    @import("a.zig").Row;',
    "fn read(r: Row) u32 { return r.key; }",
    'test "discard" { _ = @import("b.zig").Row; }',
  ]);
  const a = markedSource("a.zig", ["pub fn value() u32 { return 1; }", "pub const Row = struct { key: u32 };"]);
  const b = markedSource("b.zig", ["pub fn value() u32 { return 2; }", "pub const Row = struct { other: u32 };"]);
  const root = await createTempProjectRoot(
    "cg-zig-",
    [main, a, b].map(({ name, text }) => ({ path: name, contents: text })),
  );
  const snapshot = await coldSnapshot(root);
  for (const mark of ["first", "second", "third", "fourth"]) {
    await checkBinding(root, snapshot, main.site("leaf", `${mark} alias`), main.site("leaf", `${mark} call`));
  }
  await checkBinding(
    root,
    snapshot,
    a.site("value", "pub fn"),
    ...["first", "third", "fourth"].map((mark) => main.site("value", `${mark} call`)),
  );
  await checkBinding(root, snapshot, b.site("value", "pub fn"), main.site("value", "second call"));
  await checkBinding(root, snapshot, main.site("Row", "const Row"), main.site("Row", "fn read"));
  await checkBinding(root, snapshot, a.site("Row", "pub const"), main.site("Row", 'a.zig").Row'));
  await checkBinding(root, snapshot, b.site("Row", "pub const"), main.site("Row", "discard"));
  await checkBinding(root, snapshot, a.site("key", "struct"), main.site("key", "fn read"));
  const graph = await probeAnswers(root, snapshot, { uses: [], declarations: [], rename: false, detail: true });
  expect(graph.uses).toContain("main.zig:read -> a.zig:Row @");
  expect(graph.uses).not.toContain("main.zig:read -> b.zig:Row @");
});

it("distinguishes sibling and file names, instance fields, and the length of a slice", async () => {
  const main = markedSource(file, [
    "const limit: u32 = 3;",
    "const First = struct {",
    "    const limit: u32 = 2;",
    "    const Self = @This();",
    "    fn cap() u32 { return Self.limit; }",
    "};",
    "const Second = struct { const limit: u32 = 1; };",
    "const Result = struct { count: u32 };",
    "var count: u32 = 0;",
    "const Limits = struct { const len: usize = 3; };",
    "fn apply(result: Result) u32 {",
    "    count = result.count;",
    "    return limit + First.limit + Second.limit + count;",
    "}",
    "fn size(text: []const u8) usize { return text.len + Limits.len; }",
  ]);
  const root = await createTempProjectRoot("cg-zig-", [{ path: file, contents: main.text }]);
  const snapshot = await coldSnapshot(root);
  const { site } = main;
  await checkBinding(root, snapshot, site("limit", "= 3;"), site("limit", "return limit"));
  await checkBinding(
    root,
    snapshot,
    site("limit", "= 2;"),
    site("limit", "Self.limit"),
    site("limit", "return limit", 2),
  );
  await checkBinding(root, snapshot, site("limit", "= 1;"), site("limit", "return limit", 3));
  await checkBinding(
    root,
    snapshot,
    site("count", "var count"),
    site("count", "result.count"),
    site("count", "return limit"),
  );
  await checkBinding(root, snapshot, site("count", "const Result"), site("count", "result.count", 2));
  await checkBinding(root, snapshot, site("len", "const len"), site("len", "text.len", 2));
  const answer = await probeAnswers(root, snapshot, {
    uses: [site("len", "text.len")],
    declarations: [],
    rename: false,
  });
  expect(answer.gotos).toEqual(["not_found"]);
});

async function checkBinding(root: string, snapshot: AgentProjectSnapshot, declaration: Site, ...uses: Site[]) {
  const place = async (site: Site) => `${site.file}:${site.line}:${(await requestAt(root, site)).column}`;
  const target = await place(declaration);
  const answer = await probeAnswers(root, snapshot, { uses, declarations: [declaration], rename: true });
  expect(answer.gotos, target).toEqual(uses.map(() => target));
  const sites = await Promise.all([declaration, ...uses].map(place));
  expect(answer.references, target).toMatchObject([{ coverage: "complete", sites: sites.sort() }]);
  expect(answer.renames, target).toMatchObject([{ safe: true, sites }]);
}

it("keeps the name of an imported value separate from the selector, even for the same spelling", async () => {
  const root = await createTempProjectRoot("cg-zig-", [
    { path: "lib.zig", contents: "pub fn run() void {}" },
    { path: file, contents: 'const run = @import("lib.zig").run;\nfn call() void { run(); }' },
  ]);
  const answer = await probeAnswers(root, await coldSnapshot(root), {
    uses: [at(1, "run", 2), at(2, "run")],
    declarations: [{ file: "lib.zig", line: 1, token: "run" }, at(1, "run")],
    rename: true,
  });
  expect(answer.gotos).toEqual(["lib.zig:1:8", "main.zig:1:7"]);
  expect(answer.calls).toEqual(["main.zig:call -> lib.zig:run @main.zig:2:18"]);
  const lists = [
    ["lib.zig:1:8", "main.zig:1:32"],
    ["main.zig:1:7", "main.zig:2:18"],
  ];
  expect(answer.references).toEqual(lists.map((sites) => ({ coverage: "complete", sites })));
  expect(answer.renames).toEqual(lists.map((sites) => ({ safe: true, sites })));
});

it("keeps uses in a named test and next to an ordinary string, but not a reflected name", async () => {
  const root = await createTempProjectRoot("cg-zig-", [
    {
      path: file,
      contents: [
        'const std = @import("std"); fn load() void {}',
        'test "load" { load(); }',
        'fn get(path: []const u8) bool { return std.mem.eql(u8, path, "path"); }',
        "const Record = struct { pub fn save() void {} };",
        'test "other" { @field(Record, "save")(); }',
      ].join("\n"),
    },
  ]);
  const snapshot = await coldSnapshot(root);
  await checkBinding(root, snapshot, at(1, "load"), at(2, "load", 2));
  await checkBinding(root, snapshot, at(3, "path"), at(3, "path", 2));
  const other = await probeAnswers(root, snapshot, { uses: [], declarations: [at(4, "save")], rename: true });
  expect(other.references).toMatchObject([{ coverage: "partial", sites: ["main.zig:4:32"] }]);
  expect(other.renames).toMatchObject([{ safe: false }]);
});

it("limits a computed field on a pointer to fields, but keeps type lookups open", async () => {
  const root = await createTempProjectRoot("cg-zig-", [
    {
      path: file,
      contents: [
        "const Row = struct { value: u8, pub fn run() void {} };",
        "fn read(ptr: *Row, comptime key: []const u8) u8 { return @field(ptr, key); }",
        "test { Row.run(); }",
      ].join("\n"),
    },
  ]);
  const snapshot = await coldSnapshot(root);
  await checkBinding(root, snapshot, at(1, "run"), at(3, "run"));
  const check = async (declaration: Site) => {
    const answer = await probeAnswers(root, await coldSnapshot(root), {
      uses: [],
      declarations: [declaration],
      rename: true,
    });
    expect(answer.references).toMatchObject([{ coverage: "partial" }]);
    expect(answer.renames).toMatchObject([{ safe: false }]);
  };
  await check(at(1, "value"));
  await writeFiles(root, {
    "other.zig": "fn call(comptime T: type, comptime key: []const u8) void { @field(T, key)(); }",
  });
  await check(at(1, "run"));
});

it("protects reflected fields and tags, but keeps ordinary locals and known arms separate", async () => {
  const root = await createTempProjectRoot("cg-zig-", [
    {
      path: file,
      contents: [
        "const Data = struct { id: u32 };",
        "const Tag = enum { yes, no };",
        "fn raw(value: Data, text: []const u8) void {",
        "    _ = std.json.Stringify.valueAlloc(alloc, value, .{});",
        "    _ = std.meta.stringToEnum(Tag, text);",
        "}",
        "fn run(id: u32) u32 { return id; }",
      ].join("\n"),
    },
  ]);
  const answer = await probeAnswers(root, await coldSnapshot(root), {
    uses: [],
    declarations: [at(1, "id"), at(2, "yes"), at(7, "id")],
    rename: true,
  });
  expect(answer.references.map((r) => typeof r !== "string" && r.coverage)).toEqual([
    "complete",
    "complete",
    "complete",
  ]);
  expect(answer.renames.map((r) => typeof r !== "string" && r.safe)).toEqual([false, false, true]);
});

it("keeps uncertain member, string and namespace reads open, without tainting independent locals", async () => {
  const root = await createTempProjectRoot("cg-zig-", [
    {
      path: file,
      contents: [
        "const Data = struct { code: u32, id: u32, pub fn check() void {} };",
        "fn load(data: anytype, raw: u32) u32 {",
        '  if (@hasDecl(Data, "check")) return @field(data, "code");',
        "  return raw + data.id;",
        "}",
        "const Names = struct { pub fn run() void {} };",
        "usingnamespace Names;",
        "fn invoke() void { run(); }",
      ].join("\n"),
    },
  ]);
  const declarations = [at(1, "code"), at(1, "id"), at(1, "check"), at(6, "run"), at(2, "raw")];
  const result = await probeAnswers(root, await coldSnapshot(root), { uses: [], declarations, rename: true });
  expect(result.references.map((r) => typeof r !== "string" && r.coverage)).toEqual([
    "partial",
    "partial",
    "partial",
    "partial",
    "complete",
  ]);
  expect(result.renames.map((r) => typeof r !== "string" && r.safe)).toEqual([false, false, false, false, true]);
});

it.each([
  "@typeInfo(Row)",
  "std.meta.fields(Row)",
  "std.json.parseFromValue(Row, alloc, input, .{})",
  "std.json.stringify(row, .{}, writer)",
  "std.json.fmt(row, .{})",
  "std.zon.parse.fromSlice(Row, opts)",
  "std.zon.stringify.serialize(row, .{}, writer)",
  "std.json.stringifyAlloc(alloc, row, .{})",
  "std.json.Stringify.valueAlloc(alloc, .{ .item = row }, .{})",
  "std.json.parseFromSlice(std.json.ArrayHashMap(Row), alloc, text, .{})",
])("protects file struct fields read by %s but not unrelated fields", async (call) => {
  const root = await createTempProjectRoot("cg-zig-", [
    {
      path: file,
      contents: [
        'const Row = @import("row.zig");',
        "const Other = struct { unused: u8 };",
        `fn read(row: Row) void { _ = ${call}; }`,
      ].join("\n"),
    },
    { path: "row.zig", contents: "value: u8," },
  ]);
  const answer = await probeAnswers(root, await coldSnapshot(root), {
    uses: [],
    declarations: [{ file: "row.zig", line: 1, token: "value" }, at(2, "unused")],
    rename: true,
  });
  expect(answer.references).toMatchObject([{ coverage: "complete" }, { coverage: "complete" }]);
  expect(answer.renames).toMatchObject([{ safe: false }, { safe: true }]);
});

it("recognizes the enum behind a qualified tag value", async () => {
  const root = await createTempProjectRoot("cg-zig-", [
    {
      path: file,
      contents: [
        'const Color = @import("color.zig").Color;',
        "const Other = enum { cold };",
        "fn run() void { _ = @tagName(Color.red); }",
      ].join("\n"),
    },
    { path: "color.zig", contents: "pub const Color = enum { red, blue };" },
  ]);
  const answer = await probeAnswers(root, await coldSnapshot(root), {
    uses: [],
    declarations: [{ file: "color.zig", line: 1, token: "blue" }, at(2, "cold")],
    rename: true,
  });
  expect(answer.renames).toMatchObject([{ safe: false }, { safe: true }]);
});

it("protects the function name exposed by @src without confusing a sibling", async () => {
  const root = await createTempProjectRoot("cg-zig-", [
    {
      path: file,
      contents: [
        "fn compute() []const u8 { return @src().fn_name; }",
        "const Row = struct { fn display() []const u8 { return @src().fn_name; } };",
        "fn caller() []const u8 { return compute(); }",
      ].join("\n"),
    },
  ]);
  const answer = await probeAnswers(root, await coldSnapshot(root), {
    uses: [],
    declarations: [at(1, "compute"), at(2, "display"), at(3, "caller")],
    rename: true,
  });
  expect(answer.references).toMatchObject([
    { coverage: "complete" },
    { coverage: "complete" },
    { coverage: "complete" },
  ]);
  expect(answer.renames).toMatchObject([{ safe: false }, { safe: false }, { safe: true }]);
});

it("keeps runtime name reads out of written lists and points at the observing call", async () => {
  const root = await createTempProjectRoot("cg-zig-", [
    {
      path: file,
      contents: [
        'const Node = @import("api.zig").Node;',
        "const Choice = union(enum) { selected: u8, other: u8 };",
        "const Unseen = enum { plain };",
        "fn read(value: Choice) void {",
        "    const Packet = struct {};",
        "    _ = @typeName(Packet);",
        "    _ = @tagName(value);",
        "    _ = std.json.parseFromSlice(Node, alloc, text, .{});",
        "}",
      ].join("\n"),
    },
    {
      path: "api.zig",
      contents: "pub const Node = struct { leaf: ?*Leaf };\nconst Leaf = struct { data: u32, next: *Node };",
    },
  ]);
  const answer = await probeAnswers(root, await coldSnapshot(root), {
    uses: [],
    declarations: [
      at(5, "Packet"),
      at(2, "other"),
      { file: "api.zig", line: 2, token: "data" },
      at(3, "plain"),
      { file: "api.zig", line: 1, token: "Node" },
    ],
    rename: true,
    detail: true,
  });
  expect(answer.references.map((r) => typeof r !== "string" && r.coverage)).toEqual(Array(5).fill("complete"));
  expect(answer.renames).toMatchObject([
    { safe: false, warnings: ["dynamic_access:main.zig:6:9"] },
    { safe: false, warnings: ["dynamic_access:main.zig:7:9"] },
    { safe: false, warnings: ["dynamic_access:main.zig:8:18"] },
    { safe: true },
    { safe: true },
  ]);
});

it("limits an unknown tag type to enums of its own file", async () => {
  const root = await createTempProjectRoot("cg-zig-", [
    {
      path: file,
      contents:
        "const First = enum { known };\nconst Row = struct { other: u8 };\nfn read(x: anytype) void { _ = @tagName(x); _ = @typeName(x); }",
    },
    { path: "second.zig", contents: "const Second = enum { foreign };" },
  ]);
  const answer = await probeAnswers(root, await coldSnapshot(root), {
    uses: [],
    declarations: [at(1, "known"), at(2, "other"), at(2, "Row"), { file: "second.zig", line: 1, token: "foreign" }],
    rename: true,
  });
  expect(answer.renames).toMatchObject([{ safe: false }, { safe: true }, { safe: true }, { safe: true }]);
});

it("edits both spellings of a name, but refuses a primitive even in quotes", async () => {
  const root = await createTempProjectRoot("cg-zig-", [
    {
      path: file,
      contents: ["fn load() void {}", 'fn run() void { load(); @"load"(); }', 'fn @"a b"() void {}'].join("\n"),
    },
  ]);
  const snapshot = await coldSnapshot(root);
  const rename = async (newName: string) => {
    const answer = await probeAnswers(root, snapshot, {
      uses: [],
      declarations: [at(1, "load")],
      rename: true,
      newName,
    });
    return answer.renames[0];
  };
  const sites = ["main.zig:1:4", "main.zig:2:17", "main.zig:2:25"];
  expect(await rename("next")).toEqual({ safe: true, sites });
  expect(await rename('@"new label"')).toEqual({ safe: true, sites });
  expect(await rename('@"u8"')).toMatchObject({ safe: false });
  expect(await rename('@"u17"')).toMatchObject({ safe: false });
  expect(await rename("u8")).toMatchObject({ safe: false });
  expect(await rename('@"a b"')).toMatchObject({ safe: false });
});

it("separates list completeness from compiler and shadowing restrictions", async () => {
  const root = await createTempProjectRoot("cg-zig-", [
    {
      path: file,
      contents: [
        "export fn abi() void {}",
        "extern fn read() void;",
        "pub const std_options = .{};",
        "const limit = 2;",
        "fn count(input: u32) u32 { const step = 1; return step + input; }",
        "test count {}",
        "pub fn panic() void {}",
      ].join("\n"),
    },
  ]);
  const snapshot = await coldSnapshot(root);
  const ask = (declarations: Site[], newName = "updated") =>
    probeAnswers(root, snapshot, { uses: [], declarations, rename: true, newName });
  const fixed = await ask([at(1, "abi"), at(2, "read"), at(3, "std_options"), at(7, "panic")]);
  expect(fixed.references.map((r) => typeof r !== "string" && r.coverage)).toEqual([
    "complete",
    "complete",
    "complete",
    "complete",
  ]);
  expect(fixed.renames.map((r) => typeof r !== "string" && r.safe)).toEqual([false, false, false, false]);
  for (const name of ["limit", "step", "u8", "comptime_int", "return", "c_int"]) {
    expect((await ask([at(5, "input")], name)).renames, name).toMatchObject([{ safe: false }]);
  }
  const named = await ask([at(5, "count")], "total");
  expect(named.references).toEqual([{ coverage: "complete", sites: ["main.zig:5:4", "main.zig:6:6"] }]);
  expect(named.renames).toMatchObject([{ safe: false }]);
  expect((await ask([at(4, "limit")], "step")).renames).toMatchObject([{ safe: false }]);
  expect((await ask([at(5, "input")], "length")).renames).toMatchObject([{ safe: true }]);
});

it("refreshes calls and use lists across a missing, edited, moved and restored file", async () => {
  const root = await createTempProjectRoot("cg-zig-", [
    { path: file, contents: 'const Row = @import("api.zig").Row;\nfn use(r: Row) u8 { return r.read(); }' },
  ]);
  const api = "pub const Row = struct {\n    pub fn read(_: @This()) u8 { return 1; }\n};";
  const checkState = async (line?: number) => {
    const declarations: Site[] = line ? [{ file: "api.zig", line, token: "read" }] : [];
    const probe = { uses: [at(2, "read")], declarations, rename: true };
    const result = await probeAnswers(root, await coldSnapshot(root), probe);
    expect(result.gotos).toEqual([line ? `api.zig:${line}:12` : "not_found"]);
    if (line) {
      expect(result.references).toMatchObject([
        { coverage: "complete", sites: expect.arrayContaining(["main.zig:2:30"]) },
      ]);
      expect(result.renames).toMatchObject([{ safe: true }]);
      expect(result.calls).toContain("main.zig:use -> api.zig:read @main.zig:2:30");
    } else {
      expect(result.calls).toEqual([]);
    }
    for (const build of [...warmBuildsWith(), REOPENED]) {
      const warm = await snapshotOf(root, await build.build(root, { timings: {} }));
      expect(await probeAnswers(root, warm, probe), build.name).toEqual(result);
    }
  };
  await checkState();
  await writeFiles(root, { "api.zig": api });
  await checkState(2);
  await writeFiles(root, { "api.zig": "// revised\n" + api });
  await checkState(3);
  await moveFile(root, "api.zig", "elsewhere.zig");
  await checkState();
  await moveFile(root, "elsewhere.zig", "api.zig");
  await checkState(3);
});

it("opens the containing file for @This and a qualified element type behind brackets and pointers", async () => {
  const gotos = await check(
    [
      "const Owner = @This();",
      "const Row = struct { key: u8 };",
      "const Array = [2]Owner.Row;",
      "fn run(a: Array, p: *Owner.Row) !Owner.Row {",
      "    _ = a[0].key;",
      "    _ = p.key;",
      "    return .{ .key = 2 };",
      "}",
    ],
    [at(3, "Row"), at(4, "Row"), at(4, "Row", 2), at(5, "key"), at(6, "key"), at(7, "key")],
  );
  const row = "main.zig:2:7";
  const key = "main.zig:2:22";
  expect(gotos).toEqual([row, row, row, key, key, key]);
});

it("follows written receivers through checked unwraps, payloads and factories and rejects unsupported ones", async () => {
  const lines = [
    "const Row = struct {",
    "    key: u8,",
    "    const Self = @This();",
    "    pub fn init() !Self { return .{ .key = 1 }; }",
    "    fn get(self: *const Self) u8 { return self.key; }",
    "};",
    "const Other = struct { key: bool };",
    "fn run(rs: []const Row, opt: ?*Row, obj: anytype) !void {",
    "    const a = try Row.init();",
    "    _ = a.key;",
    "    _ = opt.?.get();",
    "    _ = (opt orelse return).*.key;",
    "    _ = rs[0].key;",
    "    _ = rs.key;",
    "    _ = opt.key;",
    "    _ = obj.key;",
    "    _ = Row.init().key;",
    "    if (opt) |item| { _ = item.key; }",
    "    for (rs) |v| { _ = v.key; }",
    "    const data = Row{ .key = 3 };",
    "    const more: Other = .{ .key = true };",
    "    _ = data.key;",
    "    _ = more.key;",
    "}",
  ];
  const gotos = await check(lines, [
    at(4, "key"),
    at(5, "key"),
    at(9, "init"),
    at(10, "key"),
    at(11, "get"),
    ...[12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23].map((line) => at(line, "key")),
  ]);
  const key = "main.zig:2:5";
  const other = "main.zig:7:24";
  expect(gotos).toEqual([
    key,
    key,
    "main.zig:4:12",
    key,
    "main.zig:5:8",
    key,
    key,
    "not_found",
    "not_found",
    "not_found",
    "not_found",
    key,
    key,
    key,
    other,
    key,
    other,
  ]);
});

it("reads fields only through their file, union payload or one returned struct, without guessing generic arguments", async () => {
  const gotos = await check(
    [
      'const Row = @import("Row.zig");',
      "fn List(comptime T: type) type {",
      "    return struct { item: T, len: usize };",
      "}",
      "const Choice = union(enum) { row: Row, other: u8 };",
      "fn inspect(c: Choice, list: List(Row), row: Row) void {",
      "    switch (c) { .row => |r| _ = r.id, .other => |k| _ = k.id }",
      "    _ = list.len;",
      "    _ = row.id;",
      "    _ = row.name();",
      "    _ = Row.id;",
      '    _ = @field(row, "value").id;',
      "}",
    ],
    [at(7, "row"), at(7, "id"), at(7, "id", 2), at(8, "len"), at(9, "id"), at(10, "name"), at(11, "id"), at(12, "id")],
    {
      "Row.zig": "id: u8,\npub fn name(self: @This()) u8 { return self.id; }",
    },
  );
  expect(gotos).toEqual([
    "main.zig:5:30",
    "Row.zig:1:1",
    "not_found",
    "main.zig:3:30",
    "Row.zig:1:1",
    "Row.zig:2:8",
    "not_found",
    "not_found",
  ]);
});

it("follows file imports and public aliases without leaking private or missing members", async () => {
  const gotos = await check(
    [
      'const lib = @import("sub/bridge.zig");',
      "const Alias = lib.Row;",
      'const fake = @import("missing.zig");',
      "fn go() void {",
      "    _ = Alias.new();",
      "    _ = Alias.secret();",
      "    _ = lib.helper;",
      "    _ = fake.Row;",
      '    _ = lib.@"x-y";',
      "}",
    ],
    [
      at(1, "bridge"),
      at(2, "Row"),
      at(5, "Alias"),
      at(5, "new"),
      at(6, "secret"),
      at(7, "helper"),
      at(8, "Row"),
      at(9, "x-y"),
    ],
    {
      "sub/bridge.zig": `pub const Row = @import("../row.zig").Item;
const helper = 0;
pub const @"x-y" = 1;`,
      "row.zig": `pub const Item = struct {
    pub fn new() Item { return .{}; }
    fn secret() void {}
};`,
      "decoy.zig": "pub const Row = struct { pub fn new() void {} };",
    },
  );
  expect(gotos).toEqual([
    "sub/bridge.zig:1:1",
    "sub/bridge.zig:1:11",
    "main.zig:2:7",
    "row.zig:2:12",
    "not_found",
    "not_found",
    "not_found",
    "sub/bridge.zig:3:11",
  ]);
});

it("reads tuple entries as types, not declarations covering their whole expression", async () => {
  const gotos = await check(
    [
      "const Kind = enum { item };",
      "const Pair = struct { Kind, ?Kind, []const u8 };",
      "const User = struct { item: Kind };",
    ],
    [at(2, "Kind"), at(2, "Kind", 2), at(2, "u8"), at(3, "item"), at(3, "Kind")],
  );
  expect(gotos).toEqual(["main.zig:1:7", "main.zig:1:7", "not_found", "main.zig:3:23", "main.zig:1:7"]);
});

it("separates mixed assignments, ordered locals, forward items and labels of the same spelling", async () => {
  const gotos = await check(
    [
      "const Box = struct {",
      "    pub fn get() u8 { return limit; }",
      "    const limit = 1;",
      "};",
      'test "use" {',
      "    var x: u8 = 1;",
      "    x, const y = .{ 2, x };",
      "    x = y;",
      "    _ = later;",
      "    const later = x: { break :x x; };",
      "}",
    ],
    [at(2, "limit"), at(7, "x"), at(7, "x", 2), at(8, "x"), at(8, "y"), at(9, "later"), at(10, "x", 2), at(10, "x", 3)],
  );
  expect(gotos).toEqual([
    "main.zig:3:11",
    "main.zig:6:9",
    "main.zig:6:9",
    "main.zig:6:9",
    "main.zig:7:14",
    "not_found",
    "main.zig:10:19",
    "main.zig:6:9",
  ]);
});

it("keeps captures inside their arms and treats illegal shadowing as a doubt", async () => {
  const gotos = await check(
    [
      "fn f(input: ?u8) void {",
      "    if (input) |v| { _ = v; } else { _ = v; }",
      "    if (input) |v| { _ = v; }",
      "    const input = 1;",
      "    _ = input;",
      "}",
    ],
    [at(2, "input"), at(2, "v", 2), at(2, "v", 3), at(3, "v", 2), at(5, "input")],
  );
  expect(gotos).toEqual(["main.zig:1:6", "main.zig:2:17", "not_found", "main.zig:3:17", "not_found"]);
});
