/** Zig scope and safety scenarios (see `../types.ts`); no compiler is available, so each answer is by rule. */
import type { LanguageScenarios } from "../types.js";

export const zigScenarios: LanguageScenarios = {
  "local-from-outer": "Zig rejects a local with the name of an outer declaration, so no program has this form.",
  "header-bindings": {
    proof: "rule",
    files: {
      "main.zig": `fn run(xs: []const u32, found: ?u32) u32 {
    var total: u32 = 0;
    for (xs) |@[a]item| total += @[ua]item;
    for (xs) |@[b]item| total += @[ub]item;
    if (found) |@[c]item| total += @[uc]item;
    return total;
}
`,
    },
    uses: { ua: "a", ub: "b", uc: "c" },
    refs: { a: ["ua"], b: ["ub"], c: ["uc"] },
    renames: [{ of: "a", to: "first", edits: ["a", "ua"] }],
  },
  reassignment: {
    proof: "rule",
    files: {
      "main.zig": `var @[glob]total: u32 = 0;

fn add(value: u32) void {
    @[w1]total = @[r1]total + value;
}

fn report() u32 {
    var @[local]count: u32 = 5;
    @[w2]count = @[r2]count + 1;
    return @[r3]count + @[r4]total;
}
`,
    },
    uses: { w1: "glob", r1: "glob", w2: "local", r2: "local", r3: "local", r4: "glob" },
    refs: { glob: ["w1", "r1", "r4"], local: ["w2", "r2", "r3"] },
    renames: [{ of: "glob", to: "sum", edits: ["glob", "w1", "r1", "r4"] }],
  },
  "two-types": {
    proof: "rule",
    files: {
      "main.zig": `const First = struct {
    fn @[first]run(_: First) u32 {
        return 1;
    }
};

const Second = struct {
    fn @[second]run(_: Second) u32 {
        return 2;
    }
};

fn call(w: anytype) u32 {
    return w.@[u]run();
}

pub fn main() void {
    _ = call(First{}) + call(Second{});
}
`,
    },
    uses: { u: { either: ["first", "second"] } },
    refs: { first: { possible: ["u"] }, second: { possible: ["u"] } },
    renames: [
      { of: "first", to: "start", unsafe: true, edits: ["first", "second", "u"] },
      { of: "second", to: "start", unsafe: true, edits: ["first", "second", "u"] },
    ],
  },
  "type-and-value": "Zig types are values in one namespace: two declarations with one name in a scope do not compile.",
  "unknown-receiver": {
    proof: "rule",
    files: {
      "main.zig": `const registry = @import("registry");

const Job = struct {
    pub fn @[run]run(_: Job) void {}
};

fn start() void {
    const task = registry.first();
    task.@[u]run();
}
`,
    },
    broken: true,
    uses: { u: null },
    refs: { run: { possible: ["u"] } },
    renames: [{ of: "run", to: "execute", unsafe: true, edits: ["run", "u"] }],
  },
  "override-rename": {
    proof: "rule",
    files: {
      "main.zig": `const std = @import("std");

const Tag = struct {
    pub fn @[ext]format(self: Tag, writer: *std.Io.Writer) std.Io.Writer.Error!void {
        _ = self;
        try writer.writeAll("tag");
    }
};

pub fn main() void {
    std.debug.print("{f}", .{Tag{}});
}
`,
    },
    renames: [{ of: "ext", to: "render", unsafe: true }],
  },
  "redeclared-member": "Zig has no inheritance.",
  "parameter-names": {
    proof: "rule",
    files: {
      "main.zig": `const Server = struct {
    @[field]port: u16,

    fn init(@[p]port: u16) Server {
        return .{ .@[k]port = @[v]port };
    }

    fn get(self: Server) u16 {
        return self.@[u]port;
    }
};
`,
    },
    uses: { k: "field", v: "p", u: "field" },
    refs: { field: ["k", "u"], p: ["v"] },
    renames: [
      { of: "field", to: "addr", edits: ["field", "k", "u"] },
      { of: "p", to: "raw", edits: ["p", "v"] },
    ],
  },
  "neighbour-import": {
    proof: "rule",
    files: {
      "std.zig": `pub const @[local]mem = struct {
    pub fn eql() bool {
        return false;
    }
};
`,
      "main.zig": `const std = @import("std");
const own = @import("std.zig");

pub fn main() void {
    _ = std.@[u]mem;
    _ = own.@[u2]mem;
}
`,
    },
    uses: { u: null, u2: "local" },
    refs: { local: ["u2"] },
    renames: [{ of: "local", to: "bytes", edits: ["local", "u2"] }],
  },
  "re-export": {
    proof: "rule",
    files: {
      "lib.zig": `pub fn @[load]load() u32 {
    return 1;
}

fn @[hidden]helper() u32 {
    return 10;
}
`,
      "api.zig": `const lib = @import("lib.zig");
pub const @[al]fetch = lib.@[r1]load;
`,
      "main.zig": `const api = @import("api.zig");
const lib = @import("lib.zig");

fn @[own]helper() u32 {
    return 100;
}

pub fn main() void {
    _ = api.@[u1]fetch() + lib.@[u2]load() + @[u3]helper();
}
`,
    },
    uses: { r1: "load", u1: ["load", "al"], u2: "load", u3: "own" },
    refs: { load: { sites: ["r1", "u2"], optional: ["u1", "al"] }, own: ["u3"], hidden: [] },
    renames: [
      { of: "load", to: "read", edits: ["load", "r1", "u2"] },
      { of: "own", to: "assist", edits: ["own", "u3"] },
    ],
  },
  nesting: {
    proof: "rule",
    files: {
      "main.zig": `fn @[top]helper() u32 {
    return 1;
}

const Outer = struct {
    pub const Inner = struct {
        fn @[inner]probe() u32 {
            return @[u1]helper();
        }
    };

    pub fn run() u32 {
        return Inner.@[u2]probe();
    }
};

pub fn main() void {
    _ = Outer.run() + Outer.Inner.@[u3]probe();
}
`,
    },
    uses: { u1: "top", u2: "inner", u3: "inner" },
    refs: { top: ["u1"], inner: ["u2", "u3"] },
    renames: [
      { of: "top", to: "base", edits: ["top", "u1"] },
      { of: "inner", to: "check", edits: ["inner", "u2", "u3"] },
    ],
  },
  "build-variants": {
    proof: "rule",
    files: {
      "win.zig": `pub fn @[win]open() u32 {
    return 1;
}
`,
      "posix.zig": `pub fn @[posix]open() u32 {
    return 2;
}
`,
      "main.zig": `const builtin = @import("builtin");
const impl = if (builtin.os.tag == .windows) @import("win.zig") else @import("posix.zig");

pub fn main() void {
    _ = impl.@[u]open();
}
`,
    },
    uses: { u: { either: ["win", "posix"] } },
    refs: { win: { possible: ["u"], optional: ["posix"] }, posix: { possible: ["u"], optional: ["win"] } },
    renames: [{ of: "posix", to: "launch", unsafe: true, edits: ["win", "posix", "u"] }],
  },
  "two-meanings": "Zig has no field shorthand or constructor property.",
  "two-spellings": {
    proof: "rule",
    files: {
      "main.zig": `fn @[fn]load() u32 {
    return 1;
}

pub fn main() void {
    _ = @[u1]load() + @[u2]@"load"();
}
`,
    },
    uses: { u1: "fn", u2: "fn" },
    refs: { fn: ["u1", "u2"] },
    renames: [{ of: "fn", to: "read", edits: ["fn", "u1", "u2"] }],
  },
  "unread-text": {
    proof: "rule",
    files: {
      "main.zig": `const Store = struct {
    pub fn @[fn]save(_: Store) u32 {
        return 1;
    }
};

pub fn main() void {
    const store = Store{};
    _ = @call(.auto, @field(Store, "@[s]save"), .{store}) + store.@[u]save();
}
`,
    },
    uses: { u: "fn" },
    refs: { fn: { sites: ["u"], optional: ["s"] } },
    renames: [{ of: "fn", to: "persist", unsafe: true, edits: ["fn", "u", "s"] }],
  },
  "broken-line": {
    proof: "rule",
    files: {
      "main.zig": `fn @[fn]load() u32 {
    return 1;
}

fn run() u32 {
    const y = @[b]load(1 1);
    return @[u]load();
}
`,
    },
    broken: true,
    uses: { u: "fn" },
    refs: { fn: { sites: ["u"], possible: ["b"] } },
    renames: [{ of: "fn", to: "read", unsafe: true, edits: ["fn", "b", "u"] }],
  },
  "rename-target": {
    proof: "rule",
    files: {
      "main.zig": `fn @[fn]load() u32 {
    return 1;
}

fn fetch() u32 {
    return 2;
}

const Inner = struct {
    fn peek() u32 {
        return 3;
    }

    fn use() u32 {
        return @[u2]load();
    }
};

pub fn main() void {
    _ = @[u]load() + fetch() + Inner.use() + Inner.peek();
}
`,
    },
    uses: { u: "fn", u2: "fn" },
    renames: [
      { of: "fn", to: "fetch", unsafe: true },
      { of: "fn", to: "const", unsafe: true },
      { of: "fn", to: "2load", unsafe: true },
      { of: "fn", to: "peek", unsafe: true },
      { of: "fn", to: "loadAll", edits: ["fn", "u", "u2"] },
    ],
  },
  "static-and-mixin": "Zig calls only methods that take self through a value and has no mixins or extensions.",
  "gained-member": "A Zig type has the declarations that it lists.",
  "split-body": "A Zig container stands in one file, and others name its members behind a dot.",
  "implicit-name": "Zig declares no name by itself but the keywords and `@` functions.",
};
