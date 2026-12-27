/** C# scope and safety scenarios (see `../types.ts`). */
import type { LanguageScenarios } from "../types.js";
import { corpusFiles } from "./corpus.js";

export const csharpScenarios: LanguageScenarios = {
  "local-from-outer": {
    proof: "compiled",
    files: {
      "Program.cs": `class Program
{
    string @[field]name = "ann";

    string Run()
    {
        var @[local]name = @[use]name ?? "none";
        return @[after]name;
    }

    static void Main() { }
}
`,
    },
    broken: true,
    uses: { use: "local", after: "local" },
    refs: { field: [], local: ["use", "after"] },
    renames: [{ of: "field", to: "title", edits: ["field"] }],
  },
  "header-bindings": {
    proof: "compiled",
    files: corpusFiles("csharp/statement-header-scopes", {
      field: ["Scope.cs", 9, "value"],
      f1: ["Scope.cs", 15, "value"],
      resource: ["Scope.cs", 16, "value"],
      r1: ["Scope.cs", 18, "value"],
      f2: ["Scope.cs", 21, "value"],
      next: ["Scope.cs", 22, "value"],
      n1: ["Scope.cs", 23, "value"],
      f3: ["Scope.cs", 24, "value"],
      pinned: ["Scope.cs", 26, "value"],
      p1: ["Scope.cs", 27, "value"],
      f4: ["Scope.cs", 29, "value"],
      k1: ["Scope.cs", 30, "value"],
      k2: ["Scope.cs", 31, "value"],
      loop: ["Scope.cs", 33, "value"],
      l1: ["Scope.cs", 34, "value"],
      each: ["Scope.cs", 37, "value"],
      items: ["Scope.cs", 38, "value"],
      e1: ["Scope.cs", 39, "value"],
      t1: ["Scope.cs", 42, "value"],
      caught: ["Scope.cs", 43, "value"],
      c1: ["Scope.cs", 44, "value"],
      c2: ["Scope.cs", 45, "value"],
      f5: ["Scope.cs", 47, "value"],
      held: ["Scope.cs", 52, "value"],
      h1: ["Scope.cs", 53, "value"],
    }),
    uses: {
      f1: "field",
      r1: "resource",
      f2: "field",
      n1: "next",
      f3: "field",
      p1: "pinned",
      f4: "field",
      k1: "field",
      k2: "field",
      l1: "loop",
      items: "field",
      e1: "each",
      t1: "field",
      c1: "caught",
      c2: "caught",
      f5: "field",
      h1: "held",
    },
    refs: {
      field: ["f1", "f2", "f3", "f4", "k1", "k2", "items", "t1", "f5"],
      resource: ["r1"],
      next: ["n1"],
      pinned: ["p1"],
      loop: ["l1"],
      each: ["e1"],
      caught: ["c1", "c2"],
      held: ["h1"],
    },
    renames: [
      { of: "next", to: "other", edits: ["next", "n1"] },
      { of: "pinned", to: "pointer", edits: ["pinned", "p1"] },
    ],
  },
  reassignment: {
    proof: "run",
    files: {
      "Program.cs": `using System;

class Program
{
    static int @[field]total = 0;

    static void Add(int value) { @[w1]total = @[r1]total + value; }

    static string Report()
    {
        var @[local]total = "local";
        @[w2]total = @[r2]total + "!";
        return @[r3]total;
    }

    static void Main()
    {
        Add(2);
        Console.WriteLine(Report() + Program.@[r4]total);
    }
}
`,
    },
    uses: { w1: "field", r1: "field", w2: "local", r2: "local", r3: "local", r4: "field" },
    refs: { field: ["w1", "r1", "r4"], local: ["w2", "r2", "r3"] },
    renames: [{ of: "field", to: "sum", edits: ["field", "w1", "r1", "r4"] }],
  },
  "two-types": {
    proof: "run",
    files: {
      "Runner.cs": `interface IRunner
{
    string @[iface]Run();
}
class First : IRunner
{
    public string @[first]Run() => "first";
}
class Second : IRunner
{
    public string @[second]Run() => "second";
}
`,
      "Program.cs": `using System;

class Program
{
    static string Go(bool flag)
    {
        IRunner w = new First();
        if (flag) w = new Second();
        return w.@[u]Run();
    }

    static void Main() => Console.WriteLine(Go(false) + Go(true));
}
`,
    },
    uses: { u: "iface" },
    renames: [
      { of: "first", to: "Start", unsafe: true, edits: ["iface", "first", "second", "u"] },
      { of: "second", to: "Start", unsafe: true, edits: ["iface", "first", "second", "u"] },
    ],
  },
  "type-and-value": {
    proof: "run",
    files: {
      "Program.cs": `using System;

enum @[type]Color
{
    Red
}

class Paint
{
    public @[t1]Color @[prop]Color { get; set; }

    public string Describe() => @[u1]Color.ToString() + @[u2]Color.Red;
}

class Program
{
    static void Main()
    {
        var paint = new Paint { @[k]Color = @[t2]Color.Red };
        Console.WriteLine(paint.Describe() + paint.@[u3]Color);
    }
}
`,
    },
    uses: { t1: "type", u1: "prop", u2: "type", k: "prop", t2: "type", u3: "prop" },
    refs: { type: ["t1", "u2", "t2"], prop: ["u1", "k", "u3"] },
    renames: [
      { of: "type", to: "Hue", edits: ["type", "t1", "u2", "t2"] },
      { of: "prop", to: "Tint", edits: ["prop", "u1", "k", "u3"] },
    ],
  },
  "unknown-receiver": {
    proof: "rule",
    files: {
      "Program.cs": `class Job
{
    public string @[run]Run() => "job";
}

class Program
{
    static void Start()
    {
        var task = JobRegistry.First();
        task.@[u]Run();
    }

    static void Main() { }
}
`,
    },
    broken: true,
    uses: { u: null },
    refs: { run: { possible: ["u"] } },
    renames: [{ of: "run", to: "Execute", unsafe: true, edits: ["run", "u"] }],
  },
  "override-rename": {
    proof: "compiled",
    files: {
      "Program.cs": `using System;

interface IShape
{
    int @[iface]Area();
}

class Square : IShape
{
    public int @[impl]Area() => 4;
}

class Handle : IDisposable
{
    public void @[ext]Dispose() => Console.WriteLine("disposed");
}

class Program
{
    static int Total(IShape shape) => shape.@[u1]Area();

    static void Main()
    {
        Console.WriteLine(Total(new Square()));
        using var handle = new Handle();
    }
}
`,
    },
    uses: { u1: "iface" },
    renames: [
      { of: "impl", to: "Size", edits: ["iface", "impl", "u1"] },
      { of: "ext", to: "Close", unsafe: true },
    ],
  },
  "redeclared-member": {
    proof: "run",
    files: {
      "Program.cs": `using System;

class Base
{
    public string @[base]Name() => "base";
}

class Child : Base
{
    public new string @[prop]Name => "child";
}

class Program
{
    static void Main()
    {
        var child = new Child();
        Console.WriteLine(child.@[u1]Name + ((Base)child).@[u2]Name());
    }
}
`,
    },
    uses: { u1: "prop", u2: "base" },
    refs: { prop: ["u1"], base: ["u2"] },
    renames: [
      { of: "prop", to: "Title", edits: ["prop", "u1"] },
      { of: "base", to: "Label", edits: ["base", "u2"] },
    ],
  },
  "parameter-names": {
    proof: "run",
    files: {
      "Program.cs": `using System;

enum @[type]Color
{
    Red
}

class Paint
{
    private string @[field]name;

    public Paint(string @[p1]name) { this.@[um]name = @[v1]name; }

    public string Describe(@[t1]Color @[p2]Color) => @[v2]Color.ToString() + this.@[um2]name;
}

class Program
{
    static void Main()
    {
        Console.WriteLine(new Paint(@[k]name: "x").Describe(@[t2]Color.Red));
    }
}
`,
    },
    uses: { um: "field", v1: "p1", t1: "type", v2: "p2", um2: "field", k: "p1", t2: "type" },
    refs: { p1: ["v1", "k"], type: ["t1", "t2"], p2: ["v2"], field: ["um", "um2"] },
    renames: [
      { of: "p1", to: "label", edits: ["p1", "v1", "k"] },
      { of: "type", to: "Hue", edits: ["type", "t1", "t2"] },
      { of: "field", to: "title", edits: ["field", "um", "um2"] },
    ],
  },
  "neighbour-import": {
    proof: "run",
    files: {
      "Path.cs": `namespace Tools
{
    public static class Path
    {
        public static string @[local]Combine(string a, string b) => "local";
    }
}
`,
      "Program.cs": `using System;
using System.IO;

namespace App
{
    class Program
    {
        static void Main() => Console.WriteLine(@[t]Path.@[u]Combine("a", "b"));
    }
}
`,
    },
    uses: { t: null, u: null },
    refs: { local: [] },
    renames: [{ of: "local", to: "Join", edits: ["local"] }],
  },
  "re-export": {
    proof: "run",
    files: {
      "Lib.cs": `namespace Lib
{
    public static class Tools
    {
        public static string @[load]Load() => "lib";
        private static string @[hidden]Helper() => "private";
    }

    public class @[loader]Loader
    {
        public string Go() => "loader";
    }
}
`,
      "Program.cs": `using System;
using static Lib.Tools;
using @[alias]Alias = Lib.@[r1]Loader;

class Program
{
    static string @[own]Helper() => "own";

    static void Main() =>
        Console.WriteLine(@[u1]Load() + @[u2]Helper() + new @[u3]Alias().Go() + Lib.Tools.@[u4]Load());
}
`,
    },
    uses: { r1: "loader", u1: "load", u2: "own", u3: ["loader", "alias"], u4: "load" },
    refs: { load: ["u1", "u4"], own: ["u2"], loader: { sites: ["r1"], optional: ["u3", "alias"] }, hidden: [] },
    renames: [
      { of: "load", to: "Read", edits: ["load", "u1", "u4"] },
      { of: "loader", to: "Reader", edits: ["loader", "r1"] },
    ],
  },
  nesting: {
    proof: "run",
    files: {
      "Core.cs": `namespace App.Core
{
    public class @[base]Base
    {
        public string @[bm]Describe() => "core";
    }

    public class Outer
    {
        public static string @[sh]Secret() => "outer";

        public class @[nested]Base
        {
            public string @[nm]Describe() => "nested";
        }

        public class Inner
        {
            public static string Run() => @[u1]Secret() + new @[u2]Base().@[u3]Describe();
        }
    }
}
`,
      "Program.cs": `using System;
using App.Core;

class Child : @[u4]Base { }

class Program
{
    static void Main() => Console.WriteLine(new Child().@[u5]Describe() + Outer.Inner.Run());
}
`,
    },
    uses: { u1: "sh", u2: "nested", u3: "nm", u4: "base", u5: "bm" },
    refs: { base: ["u4"], nested: ["u2"] },
    renames: [
      { of: "base", to: "Root", edits: ["base", "u4"] },
      { of: "nested", to: "Node", edits: ["nested", "u2"] },
    ],
  },
  "build-variants": {
    proof: "compiled",
    files: {
      "Program.cs": `using System;

class Program
{
#if DEBUG
    static string @[debug]Url() => "debug";
#else
    static string @[release]Url() => "release";
#endif

    static void Main() => Console.WriteLine(@[u]Url());
}
`,
    },
    // A build without flags defines no DEBUG, so opening the second is defensible.
    uses: { u: ["release", null] },
    refs: { debug: { possible: ["u"], optional: ["release"] }, release: { possible: ["u"], optional: ["debug"] } },
    renames: [{ of: "debug", to: "Endpoint", unsafe: true, edits: ["debug", "release", "u"] }],
  },
  "two-meanings": {
    proof: "run",
    files: {
      "Program.cs": `using System;

record User(string @[comp]Name);

class Program
{
    static void Main()
    {
        var @[var]Name = "ann";
        var user = new User(@[k]Name: @[v]Name);
        var view = new { @[short]Name };
        Console.WriteLine(user.@[u]Name + view.@[u2]Name);
    }
}
`,
    },
    uses: { k: "comp", v: "var", u: "comp", u2: ["short", "var"] },
    refs: { comp: ["k", "u"], var: ["v", "short"] },
    renames: [
      { of: "comp", to: "Title", edits: ["comp", "k", "u"] },
      { of: "var", to: "who", edits: ["var", "v", ["short", "Name = who"]] },
    ],
  },
  "two-spellings": {
    proof: "run",
    files: {
      "Program.cs": `using System;

class Program
{
    static string @[fn]load() => "x";

    static void Main() => Console.WriteLine(@[u1]load() + @[u2]@load());
}
`,
    },
    uses: { u1: "fn", u2: "fn" },
    refs: { fn: ["u1", "u2"] },
    renames: [{ of: "fn", to: "read", edits: ["fn", "u1", "u2"] }],
  },
  "unread-text": {
    proof: "run",
    files: {
      "Program.cs": `using System;

class Store
{
    public string @[fn]Save() => "saved";
}

class Program
{
    static void Main()
    {
        // plain @[c]words here
        var store = new Store();
        var result = typeof(Store).GetMethod("@[s]Save")!.Invoke(store, null);
        Console.WriteLine(store.@[u]Save() + result);
    }
}
`,
    },
    uses: { u: "fn", c: null },
    refs: { fn: { sites: ["u"], optional: ["s"] } },
    renames: [{ of: "fn", to: "Persist", unsafe: true, edits: ["fn", "u", "s"] }],
  },
  "broken-line": {
    proof: "rule",
    files: {
      "Program.cs": `class Program
{
    static int @[fn]Load() => 1;

    static int Run()
    {
        var y = @[b]Load(1 1);
        return @[u]Load();
    }

    static void Main() { }
}
`,
    },
    broken: true,
    uses: { u: "fn" },
    refs: { fn: { sites: ["u"], possible: ["b"] } },
    renames: [{ of: "fn", to: "Read", unsafe: true, edits: ["fn", "b", "u"] }],
  },
  "rename-target": {
    proof: "run",
    files: {
      "Program.cs": `using System;

class Program
{
    static string @[fn]Load() => "load";

    static string Fetch() => "fetch";

    static string Run()
    {
        var read = "local";
        return @[u]Load() + read;
    }

    class Inner
    {
        static string Peek() => "peek";

        public static string Use() => @[u2]Load();
    }

    static void Main() => Console.WriteLine(Run() + Fetch() + Inner.Use());
}
`,
    },
    uses: { u: "fn", u2: "fn" },
    renames: [
      { of: "fn", to: "Fetch", unsafe: true },
      { of: "fn", to: "lock", unsafe: true },
      { of: "fn", to: "2load", unsafe: true },
      { of: "fn", to: "read", unsafe: true },
      { of: "fn", to: "Peek", unsafe: true },
      { of: "fn", to: "LoadAll", edits: ["fn", "u", "u2"] },
    ],
  },
  "static-and-mixin": {
    proof: "run",
    files: {
      "Program.cs": `using System;

class Repo
{
    public static string @[st]Table() => "repos";
}

static class RepoExtensions
{
    public static string @[ext]Log(this Repo repo) => "log";
}

interface ILogs
{
    string @[mix]Trace() => "trace";
}

class Audit : ILogs { }

class Other
{
    public string @[decoy]Log() => "other";
}

class Program
{
    static void Main()
    {
        var repo = new Repo();
        ILogs audit = new Audit();
        Console.WriteLine(repo.@[u1]Log() + Repo.@[u2]Table() + audit.@[u3]Trace() + new Other().@[u4]Log());
    }
}
`,
    },
    uses: { u1: "ext", u2: "st", u3: "mix", u4: "decoy" },
    refs: { ext: ["u1"], st: ["u2"], mix: ["u3"] },
    renames: [
      { of: "ext", to: "Write", edits: ["ext", "u1"] },
      { of: "st", to: "Name", edits: ["st", "u2"] },
    ],
  },
  "gained-member": {
    proof: "run",
    files: {
      "Program.cs": `using System;

class Product
{
    public int @[other]Amount() => 2;
}

class Cart : Product
{
    public int @[fn]Price() => 1;
}

class Program
{
    static void Main()
    {
        var cart = new Cart();
        Console.WriteLine(cart.@[u1]Price() + cart.@[u2]Amount());
    }
}
`,
    },
    uses: { u1: "fn", u2: "other" },
    refs: { fn: ["u1"], other: ["u2"] },
    renames: [
      { of: "fn", to: "Amount", unsafe: true },
      { of: "other", to: "Price", unsafe: true },
      { of: "fn", to: "Cost", edits: ["fn", "u1"] },
    ],
  },
  "split-body": {
    proof: "run",
    files: {
      "Cart.Price.cs": `partial class Cart
{
    int @[fn]Price() => 1;
}

class Other
{
    int @[decoy]Price() => 2;
}
`,
      "Cart.Total.cs": `using System;

partial class Cart
{
    int Total() => @[u]Price() + 1;

    static void Main() => Console.WriteLine(new Cart().Total());
}
`,
    },
    uses: { u: "fn" },
    refs: { fn: ["u"], decoy: [] },
    renames: [{ of: "fn", to: "Cost", edits: ["fn", "u"] }],
  },
  "implicit-name": {
    proof: "run",
    files: {
      "Program.cs": `using System;

class Cart
{
    static int @[fn]rate = 2;
    int total;

    public int Total
    {
        get => total;
        set => total = value * @[u]rate;
    }

    static void Main() => Console.WriteLine(new Cart { Total = 3 }.Total);
}
`,
    },
    uses: { u: "fn" },
    refs: { fn: ["u"] },
    renames: [
      { of: "fn", to: "value", unsafe: true },
      { of: "fn", to: "factor", edits: ["fn", "u"] },
    ],
  },
};
