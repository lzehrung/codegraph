import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createTempProjectRoot } from "./helpers/filesystem.js";
import { coldSnapshot, probeAnswers, REOPENED, snapshotOf, warmBuildsWith, type Site } from "./helpers/warm-builds.js";

beforeEach(() => {
  vi.stubEnv("CODEGRAPH_ENGINE", "rust");
  vi.stubEnv("CODEGRAPH_RUST_ZIG", "1");
});
afterEach(() => vi.unstubAllEnvs());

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
