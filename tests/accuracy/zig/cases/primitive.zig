const Box = struct {
    type: u8, // @def primitiveField=type @outside u8
    undefined: bool, // @def undefinedField=undefined @outside bool
    null: bool, // @def nullField=null @outside bool
    true: bool, // @def trueField=true @outside bool
    _: usize, // @def underscoreField=_ @outside usize
};
const Kind = enum {
    f16, // @def floatTag=f16
    u8, // @def byteTag=u8
};
const Tuple = struct {
    u8, // @outside u8
    f16, // @outside f16
};

fn sizeOf(value: u8) usize { // @def plainBuiltin=sizeOf @outside u8
    return @sizeOf(@TypeOf(value));
}

test "primitive spellings have distinct bindings" {
    const box: Box = .{
        .type = 7, // @use primitiveField=type
        .undefined = true, // @use undefinedField=undefined @outside true
        .null = false, // @use nullField=null @outside false
        .true = false, // @use trueField=true @outside false
        ._ = 2, // @unknown _
    };
    const float_tag: Kind = .f16; // @use floatTag=f16
    const byte_tag = Kind.u8; // @use byteTag=u8
    const empty: ?u8 = null; // @outside u8 @outside null
    var overwritten: u8 = undefined; // @outside u8 @outside undefined
    overwritten = 0;
    const @"type" = box.type; // @def quoted=type @use primitiveField=type
    const quoted_value = @"type"; // @use quoted=type
    if (box.true or !box.undefined or box.null or box._ != 2) return error.Flags; // @use trueField=true @use undefinedField=undefined @use nullField=null @unknown _
    if (float_tag == byte_tag or empty != null or overwritten != 0) return error.Values;
    if (sizeOf(quoted_value) != @sizeOf(u8)) return error.Size; // @use plainBuiltin=sizeOf @outside u8
    _ = @as(u8, 0); // @outside u8
}
