import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createTempProjectRoot } from "./helpers/filesystem.js";
import {
  coldSnapshot,
  moveFile,
  probeAnswers,
  REOPENED,
  snapshotOf,
  warmBuildsWith,
  writeFiles,
  type Site,
} from "./helpers/warm-builds.js";

beforeEach(() => {
  vi.stubEnv("CODEGRAPH_ENGINE", "rust");
  vi.stubEnv("CODEGRAPH_RUST_ZIG", "1");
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
        { coverage: "partial", sites: expect.arrayContaining(["main.zig:2:30"]) },
      ]);
      expect(result.renames).toMatchObject([{ safe: false }]);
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
