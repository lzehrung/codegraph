const lib = @import("lib.zig");
const std = @import("std");
const Alias = @import("lib.zig").Row; // @def alias=Alias @use original=Row
fn preserveAlias(value: Alias) Alias { return value; } // @def aliasFn=preserveAlias
const Choice = union(enum) { row: lib.Row, none };

fn sum(xs: []const lib.Row) i32 {
    var total: i32 = 0;
    for (xs) |entry| { // @def capture=entry
        total += entry.measure(); // @use capture=entry @use method=measure
    }
    for (xs) |entry| { // @def sibling=entry
        total += entry.value; // @use sibling=entry @use field=value
    }
    return total;
}

fn select(choice: Choice) i32 {
    return switch (choice) { .row => |chosen| chosen.measure(), .none => 0 }; // @use method=measure
}

fn generic(value: anytype) i32 {
    return value.measure(); // @unknown measure
}

test "ordinary bindings" {
    const row = preserveAlias(lib.makeRow(7)); // @use aliasFn=preserveAlias @use factory=makeRow
    const items = [_]lib.Row{row};
    try std.testing.expect(sum(&items) == 14); // @outside expect
    try std.testing.expect(select(.{ .row = row }) == 7);
    try std.testing.expect(generic(lib.Other{ .value = 7 }) == -7);
    var count: u32 = 0;
    label: while (true) { // @def block=label
        count += 1;
        break :label; // @use block=label
    }
    try std.testing.expect(count == 1);
}
