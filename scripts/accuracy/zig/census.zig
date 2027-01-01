const std = @import("std");
extern "c" fn getchar() c_int;
extern "c" fn printf(format: [*:0]const u8, ...) c_int;

fn isContainerField(tag: std.zig.Ast.Node.Tag) bool {
    return switch (tag) {
        .container_field, .container_field_init, .container_field_align => true,
        else => false,
    };
}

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
    const token_tags = tree.tokens.items(.tag);
    const node_tags = tree.nodes.items(.tag);
    const main_tokens = tree.nodes.items(.main_token);
    var primitive_exprs = try std.DynamicBitSetUnmanaged.initEmpty(gpa, token_tags.len);
    defer primitive_exprs.deinit(gpa);
    var named_fields = try std.DynamicBitSetUnmanaged.initEmpty(gpa, token_tags.len);
    defer named_fields.deinit(gpa);
    if (tree.errors.len == 0) {
        for (node_tags, main_tokens, 0..) |tag, token, i| {
            const node: Ast.Node.Index = if (modern) @enumFromInt(i) else @intCast(i);
            if (tag == .identifier and std.zig.isPrimitive(tree.tokenSlice(token)))
                primitive_exprs.set(token);
            if (isContainerField(tag) and token_tags[token + 1] == .colon) {
                const text = tree.tokenSlice(token);
                if (std.zig.isPrimitive(text) or std.mem.eql(u8, text, "_")) named_fields.set(token);
            }
            // The parser puts an identifier expression beneath a bare enum
            // tag, just as it does for the type of a tuple field.
            if (token_tags[token] == .keyword_enum) {
                var members_buffer: [2]Ast.Node.Index = undefined;
                if (tree.fullContainerDecl(&members_buffer, node)) |container| {
                    for (container.ast.members) |member| {
                        const index = if (modern) @intFromEnum(member) else member;
                        if (!isContainerField(node_tags[index])) continue;
                        const field_token = main_tokens[index];
                        if (std.zig.isPrimitive(tree.tokenSlice(field_token))) named_fields.set(field_token);
                    }
                }
            }
            if (tag != .fn_decl) continue;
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
    var token_index: Ast.TokenIndex = 0;
    while (true) : (token_index += 1) {
        const token = tokens.next();
        if (token.tag == .eof) break;
        const text = source[token.loc.start..token.loc.end];
        const declares = named_fields.isSet(token_index);
        const tag: c_int = switch (token.tag) {
            .identifier => blk: {
                if (declares or prev == .period) break :blk 2;
                if (std.mem.eql(u8, text, "_")) break :blk 0;
                break :blk if (primitive_exprs.isSet(token_index)) 1 else 2;
            },
            .builtin => 3,
            .string_literal => if (import_path) 4 else 5,
            .invalid => 6,
            else => 0,
        };
        const flags = @as(c_int, @intFromBool(prev == .period)) | (@as(c_int, @intFromBool(declares)) << 1);
        if (tag != 0) _ = printf("%zu %zu %d %d\n", token.loc.start, text.len, tag, flags);
        import_path = import_builtin and token.tag == .l_paren;
        import_builtin = token.tag == .builtin and std.mem.eql(u8, text, "@import");
        prev = token.tag;
    }
}
