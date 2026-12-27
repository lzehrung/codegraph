/** Swift scope and safety scenarios (see `../types.ts`); no compiler is available, so each answer is by rule. */
import type { LanguageScenarios } from "../types.js";

export const swiftScenarios: LanguageScenarios = {
  "local-from-outer": {
    proof: "rule",
    files: {
      "main.swift": `class Form {
    let @[prop]name: String?

    init(value: String?) {
        self.@[um]name = value
    }

    func run() -> String {
        guard let @[local]name = @[use]name else { return "none" }
        return @[after]name
    }
}
`,
    },
    uses: { um: "prop", use: "prop", after: "local" },
    refs: { prop: ["um", "use"], local: ["after"] },
    renames: [{ of: "prop", to: "title", edits: ["prop", "um", "use"] }],
  },
  "header-bindings": {
    proof: "rule",
    files: {
      "main.swift": `let @[outer]item = "outer"

func run(_ xs: [Int], _ found: Int?) -> String {
    var total = 0
    for @[a]item in xs { total += @[ua]item }
    for @[b]item in xs { total += @[ub]item }
    if let @[c]item = found { total += @[uc]item }
    switch found {
    case .some(let @[d]item): total += @[ud]item
    case .none: break
    }
    return @[after]item + String(total)
}
`,
    },
    uses: { ua: "a", ub: "b", uc: "c", ud: "d", after: "outer" },
    refs: { outer: ["after"], a: ["ua"], b: ["ub"], c: ["uc"], d: ["ud"] },
    renames: [
      { of: "outer", to: "label", edits: ["outer", "after"] },
      { of: "a", to: "first", edits: ["a", "ua"] },
    ],
  },
  reassignment: {
    proof: "rule",
    files: {
      "main.swift": `var @[top]total = 0

func add(_ value: Int) {
    @[w1]total = @[r1]total + value
}

func report() -> Int {
    var @[local]total = 5
    @[w2]total += 1
    return @[r3]total
}

add(2)
print(report() + @[r4]total)
`,
    },
    uses: { w1: "top", r1: "top", w2: "local", r3: "local", r4: "top" },
    refs: { top: ["w1", "r1", "r4"], local: ["w2", "r3"] },
    renames: [{ of: "top", to: "sum", edits: ["top", "w1", "r1", "r4"] }],
  },
  "two-types": {
    proof: "rule",
    files: {
      "main.swift": `protocol Runner {
    func @[iface]run() -> String
}

struct First: Runner {
    func @[first]run() -> String { "first" }
}

struct Second: Runner {
    func @[second]run() -> String { "second" }
}

func go(_ flag: Bool) -> String {
    var w: Runner = First()
    if flag { w = Second() }
    return w.@[u]run()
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
    proof: "rule",
    files: {
      "main.swift": `struct @[cls]Node {}

enum Kind {
    case @[constant]Node, leaf
}

func make(_ kind: Kind) -> @[t1]Node? {
    if kind == Kind.@[u1]Node { return @[u2]Node() }
    return nil
}
`,
    },
    uses: { t1: "cls", u1: "constant", u2: "cls" },
    refs: { cls: ["t1", "u2"], constant: ["u1"] },
    renames: [
      { of: "cls", to: "Branch", edits: ["cls", "t1", "u2"] },
      { of: "constant", to: "Tree", edits: ["constant", "u1"] },
    ],
  },
  "unknown-receiver": {
    proof: "rule",
    files: {
      "main.swift": `struct Job {
    func @[run]run() -> String { "job" }
}

func start() {
    let task = JobRegistry.first()
    task.@[u]run()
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
      "main.swift": `protocol Shape {
    func @[iface]area() -> Int
}

struct Square: Shape {
    func @[impl]area() -> Int { 4 }
}

struct Countdown: IteratorProtocol {
    var left = 3
    mutating func @[ext]next() -> Int? {
        left -= 1
        return left > 0 ? left : nil
    }
}

func total(_ shape: Shape) -> Int { shape.@[u1]area() }
`,
    },
    uses: { u1: "iface" },
    renames: [
      { of: "impl", to: "size", edits: ["iface", "impl", "u1"] },
      { of: "ext", to: "advance", unsafe: true },
    ],
  },
  "redeclared-member": {
    proof: "rule",
    files: {
      "main.swift": `class Base {
    var @[prop]label: String { "base" }
}

class Child: Base {
    func @[meth]label(_ prefix: String) -> String { prefix + "child" }
}

func show() -> String {
    let child = Child()
    return child.@[u1]label + child.@[u2]label("x ")
}
`,
    },
    uses: { u1: "prop", u2: "meth" },
    refs: { prop: ["u1"], meth: ["u2"] },
    renames: [
      { of: "prop", to: "title", edits: ["prop", "u1"] },
      { of: "meth", to: "caption", edits: ["meth", "u2"] },
    ],
  },
  "parameter-names": {
    proof: "rule",
    files: {
      "main.swift": `enum @[type]Color {
    case red
}

struct Paint {
    let @[prop]name: String

    func describe(@[p]Color: @[t1]Color) -> String {
        "\\(@[v]Color) \\(self.@[um]name)"
    }
}

func make(_ @[p2]name: String) -> Paint {
    Paint(@[k]name: @[v1]name)
}

let result = make("x").describe(@[k3]Color: @[t2]Color.red)
`,
    },
    uses: { t1: "type", v: "p", um: "prop", k: "prop", v1: "p2", k3: "p", t2: "type" },
    refs: { type: ["t1", "t2"], p: ["v", "k3"], p2: ["v1"], prop: ["um", "k"] },
    renames: [
      { of: "type", to: "Hue", edits: ["type", "t1", "t2"] },
      { of: "prop", to: "label", edits: ["prop", "um", "k"] },
      { of: "p2", to: "title", edits: ["p2", "v1"] },
    ],
  },
  "neighbour-import": {
    proof: "rule",
    files: {
      "Data.swift": `struct @[local]Data {
    func @[lm]describe() -> String { "local" }
}
`,
      "Hidden.swift": `private struct @[hidden]Date {}
`,
      "main.swift": `import Foundation

let d = @[t]Data()
print(d.@[u]describe())
let when = @[t2]Date()
`,
    },
    uses: { t: "local", u: "lm", t2: null },
    refs: { local: ["t"], hidden: [] },
    renames: [{ of: "local", to: "Payload", edits: ["local", "t"] }],
  },
  "re-export": {
    proof: "rule",
    files: {
      "Lib.swift": `struct @[cls]Loader {
    static func @[load]load() -> String { "lib" }
}

typealias @[al]Reader = @[r1]Loader

private func @[hidden]helper() -> String { "private" }
`,
      "main.swift": `func @[own]helper() -> String { "own" }

print(@[u1]Reader.@[u2]load() + @[u3]helper())
`,
    },
    uses: { r1: "cls", u1: ["al", "cls"], u2: "load", u3: "own" },
    refs: { cls: { sites: ["r1"], optional: ["u1", "al"] }, load: ["u2"], own: ["u3"], hidden: [] },
    renames: [
      { of: "cls", to: "Source", edits: ["cls", "r1"] },
      { of: "load", to: "read", edits: ["load", "u2"] },
      { of: "own", to: "assist", edits: ["own", "u3"] },
    ],
  },
  nesting: {
    proof: "rule",
    files: {
      "Core.swift": `class @[base]Base {
    func @[bm]describe() -> String { "top" }
}

struct Outer {
    class @[nested]Base {
        func @[nm]describe() -> String { "nested" }
    }

    static func @[sh]secret() -> String { "s" }

    struct Inner {
        func go() -> String { @[u1]secret() + @[u2]Base().@[u3]describe() }
    }
}
`,
      "main.swift": `class Child: @[u4]Base {}

print(Child().@[u5]describe() + Outer.Inner().go())
`,
    },
    uses: { u1: "sh", u2: "nested", u3: "nm", u4: "base", u5: "bm" },
    refs: { nested: ["u2"], base: ["u4"] },
    renames: [
      { of: "base", to: "Root", edits: ["base", "u4"] },
      { of: "nested", to: "Node", edits: ["nested", "u2"] },
    ],
  },
  "build-variants": {
    proof: "rule",
    files: {
      "main.swift": `#if os(Linux)
func @[linux]openURL() -> String { "linux" }
#else
func @[mac]openURL() -> String { "mac" }
#endif

print(@[u]openURL())
`,
    },
    uses: { u: { either: ["linux", "mac"] } },
    refs: { linux: { possible: ["u"], optional: ["mac"] }, mac: { possible: ["u"], optional: ["linux"] } },
    renames: [{ of: "linux", to: "browse", unsafe: true, edits: ["linux", "mac", "u"] }],
  },
  "two-meanings": {
    proof: "rule",
    files: {
      "main.swift": `let @[var]name: String? = "ann"
if let @[short]name {
    print(@[u]name)
}
`,
    },
    uses: { short: ["var", "short"], u: "short" },
    refs: { var: ["short"], short: ["u"] },
    renames: [
      { of: "var", to: "title", edits: ["var", ["short", "name = title"]] },
      { of: "short", to: "value", edits: [["short", "value = name"], "u"] },
    ],
  },
  "two-spellings": {
    proof: "rule",
    files: {
      "main.swift": `func @[fn]load() -> String { "x" }
let @[kw]\`default\` = 1

print(@[u1]load() + @[u2]\`load\`() + String(@[u3]\`default\`))
`,
    },
    uses: { u1: "fn", u2: "fn", u3: "kw" },
    refs: { fn: ["u1", "u2"], kw: ["u3"] },
    renames: [{ of: "fn", to: "read", edits: ["fn", "u1", "u2"] }],
  },
  "unread-text": {
    proof: "rule",
    files: {
      "main.swift": `import Foundation

class Store: NSObject {
    @objc func @[fn]save() -> String { "saved" }
}

let store = Store()
_ = store.perform(NSSelectorFromString("@[s]save"))
print(store.@[u]save())
`,
    },
    uses: { u: "fn" },
    refs: { fn: { sites: ["u"], optional: ["s"] } },
    renames: [{ of: "fn", to: "persist", unsafe: true, edits: ["fn", "u", "s"] }],
  },
  "broken-line": {
    proof: "rule",
    files: {
      "main.swift": `func @[fn]load() -> Int { 1 }

func run() -> Int {
    let y = @[b]load(1 1)
    return @[u]load()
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
      "main.swift": `func @[fn]load() -> String { "load" }

func fetch() -> String { "fetch" }

func run() -> String {
    func peek() -> String { "peek" }
    return @[u]load() + peek()
}
`,
    },
    uses: { u: "fn" },
    renames: [
      { of: "fn", to: "fetch", unsafe: true },
      { of: "fn", to: "guard", unsafe: true },
      { of: "fn", to: "2load", unsafe: true },
      { of: "fn", to: "peek", unsafe: true },
      { of: "fn", to: "loadAll", edits: ["fn", "u"] },
    ],
  },
  "static-and-mixin": {
    proof: "rule",
    files: {
      "main.swift": `struct Repo {
    static func @[st]table() -> String { "repos" }
}

extension Repo {
    func @[ext]log() -> String { "log" }
}

protocol Traces {}

extension Traces {
    func @[mix]trace() -> String { "trace" }
}

struct Audit: Traces {}

struct Other {
    func @[decoy]log() -> String { "other" }
}

let repo = Repo()
print(repo.@[u1]log() + type(of: repo).@[u2]table() + Audit().@[u3]trace() + Other().@[u4]log())
`,
    },
    uses: { u1: "ext", u2: "st", u3: "mix", u4: "decoy" },
    refs: { ext: ["u1"], st: ["u2"], mix: ["u3"] },
    renames: [
      { of: "ext", to: "write", edits: ["ext", "u1"] },
      { of: "st", to: "name", edits: ["st", "u2"] },
    ],
  },
  "gained-member": {
    proof: "run",
    files: {
      "main.swift": `protocol Order {}
extension Order {
    func @[fn]price() -> Int { 1 }
}

protocol Product {}
extension Product {
    func @[other]amount() -> Int { 2 }
}

struct Cart: Order, Product {}

let cart = Cart()
print(cart.@[u1]price() + cart.@[u2]amount())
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
  "split-body": {
    proof: "run",
    files: {
      "Cart.swift": `struct Cart {
    func @[fn]price() -> Int { 1 }
}

struct Other {
    func @[decoy]price() -> Int { 2 }
}
`,
      "Total.swift": `extension Cart {
    func total() -> Int { @[u]price() + 1 }
}
`,
      "main.swift": `print(Cart().total())
`,
    },
    uses: { u: "fn" },
    refs: { fn: ["u"], decoy: [] },
    renames: [{ of: "fn", to: "cost", edits: ["fn", "u"] }],
  },
  "implicit-name": {
    proof: "run",
    files: {
      "main.swift": `let @[fn]rate = 2

struct Cart {
    var stored = 0
    var total: Int {
        get { stored }
        set { stored = newValue * @[u]rate }
    }
}

var cart = Cart()
cart.total = 3
print(cart.total)
`,
    },
    uses: { u: "fn" },
    refs: { fn: ["u"] },
    renames: [
      { of: "fn", to: "newValue", unsafe: true },
      { of: "fn", to: "factor", edits: ["fn", "u"] },
    ],
  },
};
