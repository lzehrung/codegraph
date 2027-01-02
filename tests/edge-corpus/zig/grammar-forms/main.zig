// Forms that need the newer Zig grammar: `bitpack`, and a field named after an old keyword.
const SmallLoc = bitpack struct { // @def SmallLoc @coverage SmallLoc complete @rename SmallLoc safe
    start: u32,
    end: u32, // @def end

    fn length(self: SmallLoc) u32 { // @def length @coverage length complete @rename length safe @goto SmallLoc @ref SmallLoc
        return self.end - self.start; // @goto end @ref end
    }
};

const Data = bitpack union { // @def Data
    node: u32, // @def node
    token: u32,
};

const Flags = bitpack struct(u32) { // @def Flags
    async: bool = false, // @def asyncField=async
    alignment: u31 = 0,
};

fn split(hash: u64, loc: SmallLoc) u32 { // @goto SmallLoc @ref SmallLoc
    const halves: bitpack struct {
        fingerprint: u32,
        index: u32, // @def index
    } = @bitCast(hash);
    const flags: Flags = .{ .async = true }; // @goto Flags @ref Flags @goto asyncField @ref asyncField
    const data: Data = .{ .node = halves.index }; // @goto Data @ref Data @goto node @ref node @goto index @ref index
    if (flags.async) return data.node; // @goto asyncField @ref asyncField @goto node @ref node
    return loc.length(); // @goto length @ref length
}
