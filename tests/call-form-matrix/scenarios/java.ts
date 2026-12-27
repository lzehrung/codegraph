/** Java scope and safety scenarios (see `../types.ts`). */
import type { LanguageScenarios } from "../types.js";
import { corpusFiles } from "./corpus.js";

export const javaScenarios: LanguageScenarios = {
  "local-from-outer": {
    proof: "run",
    files: {
      "Main.java": `public class Main {
    static int @[fn]compute(int x) {
        return x + 1;
    }

    static int run() {
        int @[local]compute = @[use]compute(1);
        return @[after]compute;
    }

    public static void main(String[] args) {
        System.out.println(run() + " " + @[u2]compute(2));
    }
}
`,
    },
    uses: { use: "fn", after: "local", u2: "fn" },
    refs: { fn: ["use", "u2"], local: ["after"] },
    renames: [{ of: "fn", to: "total", edits: ["fn", "use", "u2"] }],
  },
  "header-bindings": {
    proof: "compiled",
    files: corpusFiles("java/statement-header-scopes", {
      field: ["Scope.java", 10, "value"],
      f1: ["Scope.java", 16, "value"],
      loop: ["Scope.java", 18, "value"],
      l1: ["Scope.java", 19, "value"],
      l2: ["Scope.java", 20, "value"],
      l3: ["Scope.java", 22, "value"],
      f2: ["Scope.java", 25, "value"],
      next: ["Scope.java", 26, "value"],
      n1: ["Scope.java", 27, "value"],
      f3: ["Scope.java", 30, "value"],
      each: ["Scope.java", 33, "value"],
      items: ["Scope.java", 34, "value"],
      e1: ["Scope.java", 35, "value"],
      resource: ["Scope.java", 37, "value"],
      r1: ["Scope.java", 38, "value"],
      caught: ["Scope.java", 39, "value"],
      c1: ["Scope.java", 40, "value"],
      lambda: ["Scope.java", 42, "value"],
      m1: ["Scope.java", 43, "value"],
      f4: ["Scope.java", 44, "value"],
    }),
    uses: {
      f1: "field",
      l1: "loop",
      l2: "loop",
      l3: "loop",
      f2: "field",
      n1: "next",
      f3: "field",
      items: "field",
      e1: "each",
      r1: "resource",
      c1: "caught",
      m1: "lambda",
      f4: "field",
    },
    refs: {
      field: ["f1", "f2", "f3", "items", "f4"],
      loop: ["l1", "l2", "l3"],
      next: ["n1"],
      each: ["e1"],
      resource: ["r1"],
      caught: ["c1"],
      lambda: ["m1"],
    },
    renames: [
      { of: "loop", to: "index", edits: ["loop", "l1", "l2", "l3"] },
      { of: "field", to: "held", edits: ["field", "f1", "f2", "f3", "items", "f4"] },
    ],
  },
  reassignment: {
    proof: "run",
    files: {
      "Main.java": `public class Main {
    static int @[field]total = 0;

    static void add(int value) {
        @[w1]total = @[r1]total + value;
    }

    static String report() {
        String @[local]total = "local";
        @[w2]total = @[r2]total + "!";
        return @[r3]total;
    }

    public static void main(String[] args) {
        add(2);
        System.out.println(report() + Main.@[r4]total);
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
      "Runner.java": `public interface Runner {
    String @[iface]run();
}
`,
      "First.java": `public class First implements Runner {
    public String @[first]run() {
        return "first";
    }
}
`,
      "Second.java": `public class Second implements Runner {
    public String @[second]run() {
        return "second";
    }
}
`,
      "Main.java": `public class Main {
    static String go(boolean flag) {
        Runner w = new First();
        if (flag) w = new Second();
        return w.@[u]run();
    }

    public static void main(String[] args) {
        System.out.println(go(false) + go(true));
    }
}
`,
    },
    uses: { u: "iface" },
    renames: [
      { of: "first", to: "start", unsafe: true, edits: ["iface", "first", "second", "u"] },
      { of: "second", to: "start", unsafe: true, edits: ["iface", "first", "second", "u"] },
    ],
  },
  "type-and-value": {
    proof: "run",
    files: {
      "Main.java": `public class Main {
    static class @[cls]Node {}

    enum Kind {
        @[constant]Node,
        Leaf
    }

    static Object make(Kind kind) {
        String label = switch (kind) {
            case @[u5]Node -> "n";
            default -> "l";
        };
        if (kind == Kind.@[u1]Node) return new @[u2]Node();
        return label;
    }

    public static void main(String[] args) {
        System.out.println(make(Kind.@[u3]Node) instanceof @[u4]Node);
    }
}
`,
    },
    uses: { u5: "constant", u1: "constant", u2: "cls", u3: "constant", u4: "cls" },
    refs: { cls: ["u2", "u4"], constant: ["u5", "u1", "u3"] },
    renames: [
      { of: "cls", to: "Branch", edits: ["cls", "u2", "u4"] },
      { of: "constant", to: "Tree", edits: ["constant", "u5", "u1", "u3"] },
    ],
  },
  "unknown-receiver": {
    proof: "rule",
    files: {
      "Main.java": `public class Main {
    static class Job {
        String @[run]run() {
            return "job";
        }
    }

    static void start() {
        var task = JobRegistry.first();
        task.@[u]run();
    }
}
`,
    },
    broken: true,
    uses: { u: null },
    refs: { run: { possible: ["u"] } },
    renames: [{ of: "run", to: "execute", unsafe: true, edits: ["run", "u"] }],
  },
  "override-rename": {
    proof: "compiled",
    files: {
      "Shape.java": `public interface Shape {
    int @[iface]area();
}
`,
      "Square.java": `public class Square implements Shape {
    public int @[impl]area() {
        return 4;
    }
}
`,
      "Job.java": `public class Job implements Runnable {
    public void @[ext]run() {
        System.out.println("ran");
    }
}
`,
      "Main.java": `public class Main {
    static int total(Shape shape) {
        return shape.@[u1]area();
    }

    public static void main(String[] args) {
        System.out.println(total(new Square()));
        new Thread(new Job()).run();
    }
}
`,
    },
    uses: { u1: "iface" },
    renames: [
      { of: "impl", to: "size", edits: ["iface", "impl", "u1"] },
      { of: "ext", to: "execute", unsafe: true },
    ],
  },
  "redeclared-member": {
    proof: "run",
    files: {
      "Base.java": `public class Base {
    protected int @[field]count = 1;
}
`,
      "Child.java": `public class Child extends Base {
    int @[meth]count() {
        return 2;
    }
}
`,
      "Main.java": `public class Main {
    public static void main(String[] args) {
        Child child = new Child();
        System.out.println(child.@[u1]count + " " + child.@[u2]count());
    }
}
`,
    },
    uses: { u1: "field", u2: "meth" },
    refs: { field: ["u1"], meth: ["u2"] },
    renames: [
      { of: "field", to: "total", edits: ["field", "u1"] },
      { of: "meth", to: "size", edits: ["meth", "u2"] },
    ],
  },
  "parameter-names": {
    proof: "run",
    files: {
      "Main.java": `public class Main {
    enum @[type]Color {
        RED
    }

    static class Paint {
        private final String @[field]name;

        Paint(String @[p1]name) {
            this.@[um]name = @[v1]name;
        }

        String describe(@[t1]Color @[p2]Color) {
            return @[v2]Color.name() + this.@[um2]name;
        }
    }

    public static void main(String[] args) {
        System.out.println(new Paint("x").describe(@[t2]Color.RED));
    }
}
`,
    },
    uses: { um: "field", v1: "p1", t1: "type", v2: "p2", um2: "field", t2: "type" },
    refs: { type: ["t1", "t2"], p2: ["v2"], field: ["um", "um2"] },
    renames: [
      { of: "type", to: "Hue", edits: ["type", "t1", "t2"] },
      { of: "p2", to: "shade", edits: ["p2", "v2"] },
      { of: "field", to: "label", edits: ["field", "um", "um2"] },
    ],
  },
  "neighbour-import": {
    proof: "run",
    files: {
      "List.java": `public class List {
    public static String @[local]of(String a) {
        return "local " + a;
    }
}
`,
      "Main.java": `import java.util.List;

public class Main {
    public static void main(String[] args) {
        System.out.println(@[t]List.@[u]of("a"));
    }
}
`,
    },
    uses: { t: null, u: null },
    refs: { local: [] },
    renames: [{ of: "local", to: "make", edits: ["local"] }],
  },
  "re-export": {
    proof: "run",
    files: {
      "lib/Tools.java": `package lib;

public class Tools {
    public static String @[load]load() {
        return "lib";
    }

    private static String @[hidden]helper() {
        return "private";
    }
}
`,
      "Main.java": `import static lib.Tools.*;

public class Main {
    static String @[own]helper() {
        return "own";
    }

    public static void main(String[] args) {
        System.out.println(@[u1]load() + @[u2]helper() + lib.Tools.@[u3]load());
    }
}
`,
    },
    uses: { u1: "load", u2: "own", u3: "load" },
    refs: { load: ["u1", "u3"], own: ["u2"], hidden: [] },
    renames: [
      { of: "load", to: "read", edits: ["load", "u1", "u3"] },
      { of: "own", to: "assist", edits: ["own", "u2"] },
    ],
  },
  nesting: {
    proof: "run",
    files: {
      "pkg/Outer.java": `package pkg;

public class Outer {
    public static class @[nested]Base {
        public String @[bm]describe() {
            return "nested";
        }
    }

    static String @[sh]secret() {
        return "outer";
    }

    public static class Inner {
        public static String run() {
            return @[u1]secret();
        }
    }
}
`,
      "pkg/Base.java": `package pkg;

public class @[top]Base {
    public String @[tm]describe() {
        return "top";
    }
}
`,
      "pkg/Use.java": `package pkg;

public class Use {
    public static String run() {
        return new @[u4]Base().@[u5]describe();
    }
}
`,
      "Main.java": `import pkg.Outer;
import pkg.Use;

public class Main extends Outer.@[u2]Base {
    public static void main(String[] args) {
        System.out.println(new Main().@[u3]describe() + Outer.Inner.run() + Use.run());
    }
}
`,
    },
    uses: { u1: "sh", u4: "top", u5: "tm", u2: "nested", u3: "bm" },
    refs: { nested: ["u2"], top: ["u4"] },
    renames: [{ of: "nested", to: "Node", edits: ["nested", "u2"] }],
  },
  "build-variants": {
    proof: "rule",
    files: {
      "app/src/debug/java/app/Config.java": `package app;

public class @[debug]Config {
    public static String @[dm]url() {
        return "debug";
    }
}
`,
      "app/src/release/java/app/Config.java": `package app;

public class @[release]Config {
    public static String @[rm]url() {
        return "release";
    }
}
`,
      "app/src/main/java/app/Main.java": `package app;

public class Main {
    public static void main(String[] args) {
        System.out.println(@[t]Config.@[u]url());
    }
}
`,
    },
    uses: { t: { either: ["debug", "release"] }, u: { either: ["dm", "rm"] } },
    renames: [
      { of: "debug", to: "Settings", unsafe: true, edits: ["debug", "release", "t"] },
      { of: "dm", to: "endpoint", unsafe: true, edits: ["dm", "rm", "u"] },
    ],
  },
  "two-meanings": {
    proof: "run",
    files: {
      "Main.java": `public class Main {
    record User(String @[comp]name) {
        User {
            if (@[c]name == null) throw new IllegalArgumentException();
        }
    }

    public static void main(String[] args) {
        String @[var]name = "ann";
        User user = new User(@[v]name);
        System.out.println(user.@[u]name());
    }
}
`,
    },
    uses: { c: "comp", v: "var", u: "comp" },
    refs: { comp: ["c", "u"], var: ["v"] },
    renames: [
      { of: "comp", to: "title", edits: ["comp", "c", "u"] },
      { of: "var", to: "who", edits: ["var", "v"] },
    ],
  },
  "two-spellings": {
    proof: "compiled",
    files: {
      "Main.java": `public class Main {
    static String @[fn]load() {
        return "x";
    }

    public static void main(String[] args) {
        System.out.println(@[u1]load() + @[u2]\\u006Coad());
    }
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
      "Main.java": `public class Main {
    public static class Store {
        public String @[fn]save() {
            return "saved";
        }
    }

    public static void main(String[] args) throws Exception {
        // plain @[c]words here
        Store store = new Store();
        Object out = Store.class.getMethod("@[s]save").invoke(store);
        System.out.println(store.@[u]save() + out);
    }
}
`,
    },
    uses: { u: "fn", c: null },
    refs: { fn: { sites: ["u"], optional: ["s"] } },
    renames: [{ of: "fn", to: "persist", unsafe: true, edits: ["fn", "u", "s"] }],
  },
  "broken-line": {
    proof: "rule",
    files: {
      "Main.java": `public class Main {
    static int @[fn]load() {
        return 1;
    }

    static int run() {
        int y = @[b]load(1 1);
        return @[u]load();
    }
}
`,
    },
    broken: true,
    uses: { u: "fn" },
    refs: { fn: { sites: ["u"], possible: ["b"] } },
    renames: [{ of: "fn", to: "read", unsafe: true, edits: ["fn", "b", "u"] }],
  },
  "rename-target": {
    proof: "run",
    files: {
      "Main.java": `public class Main {
    static String @[fn]load() {
        return "load";
    }

    static String fetch() {
        return "fetch";
    }

    static String run() {
        String read = "local";
        return @[u]load() + read;
    }

    static class Inner {
        static String peek() {
            return "peek";
        }

        static String use() {
            return @[u2]load();
        }
    }

    public static void main(String[] args) {
        System.out.println(run() + fetch() + Inner.use());
    }
}
`,
    },
    uses: { u: "fn", u2: "fn" },
    renames: [
      { of: "fn", to: "fetch", unsafe: true },
      { of: "fn", to: "int", unsafe: true },
      { of: "fn", to: "2load", unsafe: true },
      { of: "fn", to: "peek", unsafe: true },
      { of: "fn", to: "read", unsafe: true, edits: ["fn", "u", "u2"] },
    ],
  },
  "static-and-mixin": {
    proof: "run",
    files: {
      "Main.java": `public class Main {
    interface Loggable {
        default String @[mix]log() {
            return "log";
        }
    }

    static class Repo implements Loggable {
        static String @[st]table() {
            return "repos";
        }
    }

    static class Other {
        String @[decoy]log() {
            return "other";
        }
    }

    public static void main(String[] args) {
        Repo repo = new Repo();
        System.out.println(repo.@[u1]log() + repo.@[u2]table() + Repo.@[u3]table() + new Other().@[u4]log());
    }
}
`,
    },
    uses: { u1: "mix", u2: "st", u3: "st", u4: "decoy" },
    refs: { mix: ["u1"], st: ["u2", "u3"] },
    renames: [
      { of: "mix", to: "write", unsafe: true, edits: ["mix", "u1"] },
      { of: "st", to: "name", edits: ["st", "u2", "u3"] },
    ],
  },
  "gained-member": {
    proof: "run",
    files: {
      "Main.java": `public class Main {
    interface Order {
        default int @[fn]price() {
            return 1;
        }
    }

    interface Product {
        default int @[other]amount() {
            return 2;
        }
    }

    static class Cart implements Order, Product {}

    public static void main(String[] args) {
        Cart cart = new Cart();
        System.out.println(cart.@[u1]price() + cart.@[u2]amount());
    }
}
`,
    },
    uses: { u1: "fn", u2: "other" },
    refs: { fn: ["u1"], other: ["u2"] },
    renames: [
      { of: "fn", to: "amount", unsafe: true },
      { of: "other", to: "price", unsafe: true },
      { of: "fn", to: "cost", edits: ["fn", "u1"] },
    ],
  },
  "split-body": "A Java class body stands in one file.",
  "implicit-name": "Java keeps such names for itself, as the keywords `this` and `super`.",
};
