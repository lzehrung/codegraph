const std = @import("std");
extern "c" fn getchar() c_int;
extern "c" fn printf(format: [*:0]const u8, ...) c_int;

pub fn main() !void {
    const gpa = std.heap.page_allocator;
    const Ast = std.zig.Ast;
    const modern = @hasDecl(Ast, "ParseOptions");
    const Buffer = if (modern) std.ArrayList(u8) else std.ArrayListUnmanaged(u8);
    var buffer: Buffer = .empty;
    while (true) {
        const byte = getchar();
        if (byte < 0) break;
        try buffer.append(gpa, @intCast(byte));
    }
    const source = try buffer.toOwnedSliceSentinel(gpa, 0);
    defer gpa.free(source);
    var tree = try Ast.parse(gpa, source, if (modern) .{ .mode = .zig } else .zig);
    defer tree.deinit(gpa);
    var zir = try std.zig.AstGen.generate(gpa, tree);
    defer zir.deinit(gpa);
    _ = printf("%d %d\n", @as(c_int, @intCast(tree.errors.len)), @as(c_int, @intFromBool(zir.hasCompileErrors())));
    if (tree.errors.len == 0) {
        for (tree.nodes.items(.tag), 0..) |tag, i| {
            if (tag != .fn_decl) continue;
            const node: Ast.Node.Index = if (modern) @enumFromInt(i) else @intCast(i);
            var scratch: [1]Ast.Node.Index = undefined;
            const proto = tree.fullFnProto(&scratch, node).?;
            var it = proto.iterate(&tree);
            while (it.next()) |param| {
                if (param.anytype_ellipsis3 == null) continue;
                const starts = tree.tokens.items(.start);
                const start = starts[proto.ast.fn_token];
                const end = starts[tree.lastToken(node)];
                _ = printf("%u %u 7 0\n", start, end);
                break;
            }
        }
    }

    var tokens = std.zig.Tokenizer.init(source);
    var prev: std.zig.Token.Tag = .eof;
    var import_builtin = false;
    var import_path = false;
    while (true) {
        const token = tokens.next();
        if (token.tag == .eof) break;
        const text = source[token.loc.start..token.loc.end];
        const tag: c_int = switch (token.tag) {
            .identifier => if (prev != .period and std.zig.isPrimitive(text)) 1 else 2,
            .builtin => 3,
            .string_literal => if (import_path) 4 else 5,
            .invalid => 6,
            else => 0,
        };
        if (tag != 0) _ = printf("%zu %zu %d %d\n", token.loc.start, text.len, tag, @as(c_int, @intFromBool(prev == .period)));
        import_path = import_builtin and token.tag == .l_paren;
        import_builtin = token.tag == .builtin and std.mem.eql(u8, text, "@import");
        prev = token.tag;
    }
}
