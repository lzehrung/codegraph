const forms = {
  init: ["", "Row.init(7)"],
  literal: ["", "(Row{ .value = 7 })"],
  typed: ["const row: Row = .{ .value = 7 };", "row"],
  inferred: ["const row = Row.init(7);", "row"],
  pointer: ["var row = Row.init(7); const ptr: *Row = &row;", "ptr"],
  dereference: ["const row = Row.init(7); const ptr = &row;", "ptr.*"],
  optional: ["const row: ?Row = Row.init(7);", "row.?"],
  optionalCapture: ["const maybe: ?Row = Row.init(7); if (maybe) |row| {", "row", "} else unreachable;"],
  try: ["", "(try getError())"],
  errorCapture: ["if (getError()) |row| {", "row", "} else |_| unreachable;"],
  array: ["const rows = [_]Row{Row.init(7)};", "rows[0]"],
  slice: ["const rows = [_]Row{Row.init(7)}; const slice: []const Row = &rows;", "slice[0]"],
  forCapture: ["const rows = [_]Row{Row.init(7)}; for (rows) |row| {", "row", "}"],
  whileCapture: ["var next: ?Row = Row.init(7); while (next) |row| : (next = null) {", "row", "}"],
  switchCapture: [
    "const choice: Choice = .{ .row = Row.init(7) }; switch (choice) { .row => |row| {",
    "row",
    "}, .none => unreachable, }",
  ],
  field: ["const box = Box{ .row = Row.init(7) };", "box.row"],
  result: ["", "getRow()"],
  self: ["const box = Box{ .row = Row.init(7) }; const self: *const Box = &box;", "self.row"],
  this: [
    "const Owner = struct { const Self = @This(); fn get(_: Self) Row { return Row.init(7); } };",
    "(Owner{}).get()",
  ],
  generic: ["const list: List(Row) = .{ .item = Row.init(7) };", "list.get()"],
  parameter: ["const inner = struct { fn call(row: Row) !void {", "row", "} }; try inner.call(Row.init(7));"],
};

const contexts = {
  condition: "if (VALUE != 7) return error.ValueChanged;",
  argument: "try expect(VALUE == 7);",
  initializer: "const result = VALUE; try expect(result == 7);",
  assignment: "var result: i32 = 0; result += VALUE; try expect(result == 7);",
  arithmetic: "try expect(3 + VALUE == 10);",
  switch: "switch (VALUE) { 7 => {}, else => return error.ValueChanged, }",
  index: "const values = [_]i32{ 7, 7, 7, 7, 7, 7, 7, 7 }; try expect(values[@intCast(VALUE)] == 7);",
  array: "const values = [_]i32{VALUE}; try expect(values[0] == 7);",
  struct: "const value = .{ .output = VALUE }; try expect(value.output == 7);",
  boolean: "try expect(true and VALUE == 7);",
};

const header = `pub const Row = struct {
    value: i32,
    const Self = @This();
    pub fn init(value: i32) Self { return .{ .value = value }; }
    pub fn measure(self: Self) i32 { return self.value; } // @def row=measure
};
pub const Decoy = struct {
    pub fn measure(_: @This()) i32 { return -1; } // @def decoy=measure
};
`;

export function* zigPlaces() {
  for (const [form, [begin, receiver, end = ""]] of Object.entries(forms)) {
    const body = Object.entries(contexts)
      .map(
        ([place, text]) => `test "${place}" {
    ${begin}
    ${text.replace("VALUE", `${receiver}.measure()`)} // @use row=measure
    ${end}
}`,
      )
      .join("\n");
    yield {
      id: `program-${form}`,
      run: true,
      roots: ["main.zig"],
      files: {
        "row.zig": header,
        "main.zig": `const Row = @import("row.zig").Row;
const expect = @import("std").testing.expect;
const Choice = union(enum) { row: Row, none };
const Box = struct { row: Row };
fn getError() error{Oops}!Row { return Row.init(7); }
fn getRow() Row { return Row.init(7); }
fn List(comptime T: type) type {
    return struct { item: T, fn get(self: @This()) T { return self.item; } };
}
${body}
`,
      },
    };
  }
}
