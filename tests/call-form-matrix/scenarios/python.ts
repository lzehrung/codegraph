/** Python scope and safety scenarios (see `../types.ts`). */
import type { LanguageScenarios } from "../types.js";

export const pythonScenarios: LanguageScenarios = {
  "local-from-outer": {
    proof: "run",
    files: {
      "main.py": `def @[fn]compute(x):
    return x + 1


def run():
    @[local]compute = @[use]compute(1)
    return @[after]compute


try:
    run()
except UnboundLocalError:
    print("unbound")
print(@[u2]compute(2))
`,
    },
    uses: { use: "local", after: "local", u2: "fn" },
    refs: { fn: ["u2"], local: ["use", "after"] },
    renames: [{ of: "fn", to: "total", edits: ["fn", "u2"] }],
  },
  "header-bindings": {
    proof: "run",
    files: {
      "main.py": `@[outer]item = "global"


def run(xs, ys):
    total = 0
    for @[a]item in xs:
        total += @[ua]item
    for @[b]item in ys:
        total += @[ub]item
    try:
        int("x")
    except ValueError as @[c]error:
        print(type(@[uc]error).__name__)
    with open(__file__) as @[d]item:
        print(@[ud]item.name.endswith(".py"))
    return @[after]item.closed, total


print(run([1], [2]), @[g]item)
`,
    },
    uses: {
      ua: ["a", "b", "d"],
      ub: ["a", "b", "d"],
      uc: "c",
      ud: ["a", "b", "d"],
      after: ["a", "b", "d"],
      g: "outer",
    },
    refs: { outer: ["g"], a: { sites: ["ua", "ub", "ud", "after"], optional: ["b", "d"] } },
    renames: [
      { of: "outer", to: "label", edits: ["outer", "g"] },
      { of: "a", to: "entry", edits: ["a", "b", "d", "ua", "ub", "ud", "after"] },
    ],
  },
  reassignment: {
    proof: "run",
    files: {
      "main.py": `@[outer]total = 0


def add(values):
    global @[g]total
    for value in values:
        @[w1]total = @[r1]total + value


def report():
    @[inner]total = "local"
    @[w2]total = @[r2]total + "!"
    return @[r3]total


add([1, 2])
print(report(), @[r4]total)
`,
    },
    uses: { g: "outer", w1: ["outer", "g"], r1: "outer", r2: "inner", r3: ["inner", "w2"], r4: "outer" },
    refs: { outer: ["g", "w1", "r1", "r4"], inner: { sites: ["r2", "r3"], optional: ["w2"] } },
    renames: [
      { of: "outer", to: "grand", edits: ["outer", "g", "w1", "r1", "r4"] },
      { of: "inner", to: "text", edits: ["inner", "w2", "r2", "r3"] },
    ],
  },
  "two-types": {
    proof: "run",
    files: {
      "main.py": `class First:
    def @[first]run(self):
        return "first"


class Second:
    def @[second]run(self):
        return "second"


def go(flag):
    w = First()
    if flag:
        w = Second()
    return w.@[u]run()


print(go(False), go(True))
`,
    },
    uses: { u: { either: ["first", "second"] } },
    refs: { first: { possible: ["u"] }, second: { possible: ["u"] } },
    renames: [
      { of: "first", to: "start", unsafe: true, edits: ["first", "second", "u"] },
      { of: "second", to: "start", unsafe: true, edits: ["first", "second", "u"] },
    ],
  },
  "type-and-value": {
    proof: "run",
    files: {
      "main.py": `from enum import Enum


class @[cls]Node:
    pass


class Kind(Enum):
    @[member]Node = "node"
    Leaf = "leaf"


def make(kind):
    if kind is Kind.@[u1]Node:
        return @[u2]Node()
    return None


print(isinstance(make(Kind.@[u3]Node), @[u4]Node))
`,
    },
    uses: { u1: "member", u2: "cls", u3: "member", u4: "cls" },
    refs: { cls: ["u2", "u4"], member: ["u1", "u3"] },
    renames: [
      { of: "cls", to: "Branch", edits: ["cls", "u2", "u4"] },
      { of: "member", to: "Tree", edits: ["member", "u1", "u3"] },
    ],
  },
  "unknown-receiver": {
    proof: "run",
    files: {
      "main.py": `class Job:
    def @[run]run(self):
        return "job"


def start(task):
    return task.@[u]run()


print(start(Job()))
`,
    },
    uses: { u: null },
    refs: { run: { possible: ["u"] } },
    renames: [{ of: "run", to: "execute", unsafe: true, edits: ["run", "u"] }],
  },
  "override-rename": {
    proof: "run",
    files: {
      "main.py": `import logging
import sys


class Shape:
    def @[base]area(self):
        return 1


class Square(Shape):
    def @[impl]area(self):
        return 4


class Tagged(logging.Formatter):
    def @[ext]format(self, record):
        return "tag " + record.getMessage()


def total(shapes):
    return sum(s.@[poly]area() for s in shapes)


print(total([Shape(), Square()]))
handler = logging.StreamHandler(sys.stdout)
handler.setFormatter(Tagged())
log = logging.getLogger("x")
log.addHandler(handler)
log.warning("y")
`,
    },
    uses: { poly: null },
    renames: [
      { of: "impl", to: "size", unsafe: true, edits: ["base", "impl", "poly"] },
      { of: "ext", to: "render", unsafe: true },
    ],
  },
  "redeclared-member": {
    proof: "run",
    files: {
      "main.py": `class Base:
    @[base]title = "base"


class Child(Base):
    @property
    def @[child]title(self):
        return "child"


def show(item):
    return item.@[poly]title


print(show(Base()), show(Child()), Child().@[u2]title)
`,
    },
    uses: { poly: null, u2: "child" },
    renames: [
      { of: "base", to: "label", unsafe: true, edits: ["base", "child", "poly", "u2"] },
      { of: "child", to: "label", unsafe: true, edits: ["base", "child", "poly", "u2"] },
    ],
  },
  "parameter-names": {
    proof: "run",
    files: {
      "main.py": `from datetime import @[imp]date


class Report:
    def __init__(self, title):
        self.@[um]title = title


def stamp(@[p2]date: @[ann]date) -> str:
    return @[v2]date.isoformat()


def make(*, @[kw]title):
    return Report(title=@[v3]title)


@[var]title = "q3"
report = make(@[k1]title=@[v4]title)
print(report.@[u1]title, stamp(date(2024, 1, 2)))
`,
    },
    uses: { ann: ["imp", null], v2: "p2", v3: "kw", k1: "kw", v4: "var", u1: "um" },
    refs: { kw: ["v3", "k1"], um: ["u1"], p2: ["v2"] },
    renames: [
      { of: "kw", to: "heading", edits: ["kw", "v3", "k1"] },
      { of: "um", to: "heading", edits: ["um", "u1"] },
      { of: "p2", to: "day", edits: ["p2", "v2"] },
    ],
  },
  "neighbour-import": {
    proof: "run",
    files: {
      "app/__init__.py": "",
      "app/logging.py": `def @[local]getLogger(name):
    return "local"
`,
      "app/util.py": `def @[mod]tool():
    return "module"
`,
      "app/util/__init__.py": `def @[pkg]tool():
    return "package"
`,
      "app/main.py": `import logging

from app.util import @[i]tool

print(logging.@[u1]getLogger("x").name, @[u2]tool())
`,
    },
    uses: { u1: null, u2: "pkg" },
    refs: { local: [], mod: [], pkg: ["i", "u2"] },
    renames: [{ of: "pkg", to: "build", edits: ["pkg", "i", "u2"] }],
  },
  "re-export": {
    proof: "run",
    files: {
      "pkg/__init__.py": `from .lib import @[r1]load
`,
      "pkg/lib.py": `def @[load]load():
    return "lib"


def @[hidden]_helper():
    return "private"
`,
      "main.py": `from pkg.lib import *
from pkg import @[i1]load as @[alias]fetch


def run():
    try:
        return @[u4]_helper()
    except NameError:
        return "missing"


print(@[u1]load(), @[u2]fetch(), run())
`,
    },
    uses: { r1: "load", u1: "load", u2: "load", u4: null },
    refs: { load: { sites: ["r1", "i1", "u1"], optional: ["u2", "alias"] }, hidden: [] },
    renames: [
      { of: "load", to: "read", edits: ["load", "r1", "u1", "i1"] },
      { of: "hidden", to: "_assist", edits: ["hidden"] },
    ],
  },
  nesting: {
    proof: "run",
    files: {
      "shapes.py": `class Outer:
    class @[nested]Base:
        def @[bm]describe(self):
            return "nested"
`,
      "main.py": `from shapes import Outer


def @[top]load():
    return "module"


class Loader:
    def @[meth]load(self):
        return "method"

    def run(self):
        return @[u1]load()


class Base:
    def @[decoy]describe(self):
        return "top"


class Child(Outer.@[u2]Base):
    pass


print(Loader().run(), Child().@[u3]describe())
`,
    },
    uses: { u1: "top", u2: "nested", u3: "bm" },
    refs: { top: ["u1"], meth: [] },
    renames: [
      { of: "top", to: "read", edits: ["top", "u1"] },
      { of: "meth", to: "read", edits: ["meth"] },
    ],
  },
  "build-variants": {
    proof: "rule",
    files: {
      "stubs.py": `class @[stub]Client:
    def send(self) -> str: ...
`,
      "impl.py": `class @[impl]Client:
    def send(self) -> str:
        return "sent"
`,
      "main.py": `from typing import TYPE_CHECKING

if TYPE_CHECKING:
    from stubs import @[i1]Client
else:
    from impl import @[i2]Client


def go(client: @[t]Client) -> str:
    return client.send()


print(go(@[u1]Client()))
`,
    },
    uses: { u1: ["impl", "stub"] },
    refs: { impl: { sites: ["i2"], optional: ["i1", "t", "u1"] } },
    renames: [
      { of: "impl", to: "Sender", unsafe: true, edits: ["impl", "stub", "i1", "i2", "t", "u1"] },
      { of: "stub", to: "Sender", unsafe: true, edits: ["impl", "stub", "i1", "i2", "t", "u1"] },
    ],
  },
  "two-meanings": {
    proof: "run",
    files: {
      "main.py": `from dataclasses import dataclass


@dataclass
class User:
    @[field]name: str


@[var]name = "ann"
user = User(@[kw]name=@[v]name)
print(user.@[u]name)
`,
    },
    uses: { kw: "field", v: "var", u: "field" },
    refs: { field: ["kw", "u"], var: ["v"] },
    renames: [
      { of: "field", to: "title", edits: ["field", "kw", "u"] },
      { of: "var", to: "who", edits: ["var", "v"] },
    ],
  },
  "two-spellings":
    "Python has no escape for a name: only Unicode compatibility characters spell one name twice, which ordinary code does not type.",
  "unread-text": {
    proof: "run",
    files: {
      "main.py": `class Store:
    def @[fn]save(self):
        return "saved"


def @[caller]run(store):
    # plain @[c]words here
    return getattr(store, "@[s]save")()


print(Store().@[u]save(), run(Store()))
`,
    },
    uses: { u: "fn", c: null },
    refs: { fn: { sites: ["u"], optional: ["s"] } },
    renames: [{ of: "fn", to: "persist", unsafe: true, edits: ["fn", "u", "s"] }],
  },
  "broken-line": {
    proof: "rule",
    files: {
      "main.py": `def @[fn]load():
    return 1


def run():
    y = @[b]load(1 1)
    return @[u]load()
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
      "main.py": `def @[fn]load():
    return "load"


def fetch():
    return "fetch"


def run():
    read = "local"
    return @[u]load() + read


print(run(), fetch())
`,
    },
    uses: { u: "fn" },
    renames: [
      { of: "fn", to: "fetch", unsafe: true },
      { of: "fn", to: "class", unsafe: true },
      { of: "fn", to: "2load", unsafe: true },
      { of: "fn", to: "read", unsafe: true },
      { of: "fn", to: "load_all", edits: ["fn", "u"] },
    ],
  },
  "static-and-mixin": {
    proof: "run",
    files: {
      "main.py": `class LogMixin:
    def @[mix]log(self):
        return "log"


class Repo(LogMixin):
    @staticmethod
    def @[st]table():
        return "repos"


class Other:
    def @[decoy]log(self):
        return "other"


repo = Repo()
print(repo.@[u1]log(), repo.@[u2]table(), Repo.@[u3]table(), Other().@[u4]log())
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
      "main.py": `class Order:
    def @[fn]price(self):
        return 1


class Product:
    def @[other]amount(self):
        return 2


class Cart(Order, Product):
    pass


cart = Cart()
print(cart.@[u1]price(), cart.@[u2]amount())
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
  "split-body": "A Python class body stands in one place, and other files name its members behind a dot.",
  "implicit-name": {
    proof: "run",
    files: {
      "main.py": `def @[fn]load():
    return "load"


if __name__ == "__main__":
    print(@[u]load())
`,
    },
    uses: { u: "fn" },
    refs: { fn: ["u"] },
    renames: [
      { of: "fn", to: "__name__", unsafe: true },
      { of: "fn", to: "load_all", edits: ["fn", "u"] },
    ],
  },
};
