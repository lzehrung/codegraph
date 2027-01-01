pub fn makeRow(input: i32) Row { return .{ .value = input }; } // @def factory=makeRow
pub const Row = struct { // @def original=Row
    value: i32, // @def field=value
    pub fn measure(self: @This()) i32 { // @def method=measure
        return self.value; // @use field=value
    }
};
pub const Other = struct {
    value: i32,
    pub fn measure(self: @This()) i32 { return -self.value; } // @def decoy=measure
};
