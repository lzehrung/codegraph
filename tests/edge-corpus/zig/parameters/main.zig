const api = @import("api.zig");

fn identity(
    comptime Item: type, // @def item=Item @coverage item complete @rename item safe
    value: Item, // @def value @goto item @ref item @rename item safe
    _: usize, // @goto not_found=_
) Item { // @goto item @ref item @rename item safe
    return value; // @goto value @ref value @rename value safe
}

fn inferred(input: anytype) // @def input @coverage input complete
    @TypeOf(input) // @goto input @ref input @rename input safe
{
    return input; // @goto input @ref input
}

fn make(comptime Element: type) type { // @def element=Element @coverage element complete
    return struct {
        fn convert(value: Element) // @goto element @ref element @not-ref value
            Element // @goto element @ref element @rename element safe
        {
            return value; // @not-ref value
        }
    };
}

extern fn consume(protoName: c_int) void; // @def protoName @coverage protoName complete
const Callback = *const fn (signatureName: c_int) void; // @goto not_found=signatureName

fn call(receiver: api.Ops, run: i32) i32 { // @def receiver @def parameter=run @coverage parameter complete
    const result = receiver.run(); // @goto receiver @ref receiver @goto method @ref method @rename method unsafe @not-ref parameter @not-ref decoy
    return result + run; // @goto parameter @ref parameter @rename parameter safe @not-ref method
}

fn picks(optional: ?i32, count: i32) i32 { // @def count
    const typed = api.Ops{ .count = 0 }; // @not-ref count
    const result = if (optional) |payload| payload else count; // @goto count @ref count
    return result + typed.count; // @not-ref count
}

fn fresh(protoName: c_int) c_int { // @def freshParameter=protoName
    return protoName; // @goto freshParameter @ref freshParameter @not-ref protoName
}

fn quoted(
    unquoted: i32, // @def unquoted @coverage unquoted partial @rename unquoted unsafe
) i32 {
    return @"unquoted";
}

fn tags(tag: i32) i32 { // @def tag @coverage tag complete
    const Kind = enum { tag }; // @not-ref tag
    const kind: Kind = .tag; // @not-ref tag
    _ = kind;
    const Failures = error{tag}; // @not-ref tag
    _ = Failures;
    const zero = tag: { // @not-ref tag
        break :tag 0; // @not-ref tag
    };
    return zero + tag; // @goto tag @ref tag @rename tag safe
}