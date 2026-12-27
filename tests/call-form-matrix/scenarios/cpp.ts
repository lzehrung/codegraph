/** C++ scope and safety scenarios (see `../types.ts`). */
import type { LanguageScenarios } from "../types.js";
import { corpusFiles } from "./corpus.js";

export const cppScenarios: LanguageScenarios = {
  "local-from-outer": {
    proof: "run",
    files: {
      "main.cpp": `#include <cstdio>

struct Machine {
    int @[fn]compute(int x) { return x + 1; }
    int run() {
        int @[local]compute = this->@[use]compute(1);
        return @[after]compute;
    }
};

int main() { std::printf("%d\\n", Machine{}.run()); }
`,
    },
    uses: { use: "fn", after: "local" },
    refs: { fn: ["use"], local: ["after"] },
    renames: [{ of: "fn", to: "total", edits: ["fn", "use"] }],
  },
  "header-bindings": {
    proof: "compiled",
    files: corpusFiles("cpp/statement-header-scopes", {
      outer: ["use.cpp", 1, "value"],
      u1: ["use.cpp", 6, "value"],
      cond: ["use.cpp", 8, "value"],
      c1: ["use.cpp", 9, "value"],
      nested: ["use.cpp", 10, "value"],
      n1: ["use.cpp", 11, "value"],
      c2: ["use.cpp", 13, "value"],
      c3: ["use.cpp", 15, "value"],
      u2: ["use.cpp", 17, "value"],
      init: ["use.cpp", 18, "value"],
      i0: ["use.cpp", 19, "value"],
      i1: ["use.cpp", 20, "value"],
      i2: ["use.cpp", 22, "value"],
      u3: ["use.cpp", 24, "value"],
      loop: ["use.cpp", 25, "value"],
      w1: ["use.cpp", 26, "value"],
      u4: ["use.cpp", 27, "value"],
      choice: ["use.cpp", 28, "value"],
      s1: ["use.cpp", 29, "value"],
      u5: ["use.cpp", 31, "value"],
      chosen: ["use.cpp", 32, "value"],
      t0: ["use.cpp", 33, "value"],
      t1: ["use.cpp", 34, "value"],
      u6: ["use.cpp", 36, "value"],
      u7: ["use.cpp", 38, "value"],
      caught: ["use.cpp", 39, "value"],
      k1: ["use.cpp", 40, "value"],
      u8: ["use.cpp", 42, "value"],
      plain: ["use.cpp", 43, "value"],
      p1: ["use.cpp", 44, "value"],
      u9: ["use.cpp", 47, "value"],
    }),
    uses: {
      u1: "outer",
      c1: "cond",
      n1: "nested",
      c2: "cond",
      c3: "cond",
      u2: "outer",
      i0: "init",
      i1: "init",
      i2: "init",
      u3: "outer",
      w1: "loop",
      u4: "outer",
      s1: "choice",
      u5: "outer",
      t0: "chosen",
      t1: "chosen",
      u6: "outer",
      u7: "outer",
      k1: "caught",
      u8: "outer",
      p1: "plain",
      u9: "outer",
    },
    refs: {
      outer: ["u1", "u2", "u3", "u4", "u5", "u6", "u7", "u8", "u9"],
      cond: ["c1", "c2", "c3"],
      nested: ["n1"],
      init: ["i0", "i1", "i2"],
      loop: ["w1"],
      choice: ["s1"],
      chosen: ["t0", "t1"],
      caught: ["k1"],
      plain: ["p1"],
    },
    renames: [
      { of: "cond", to: "flag", edits: ["cond", "c1", "c2", "c3"] },
      { of: "outer", to: "compute", edits: ["outer", "u1", "u2", "u3", "u4", "u5", "u6", "u7", "u8", "u9"] },
    ],
  },
  reassignment: {
    proof: "run",
    files: {
      "main.cpp": `#include <cstdio>

static int @[glob]total = 0;

void add(int value) { @[w1]total = @[r1]total + value; }

int report() {
    int @[local]total = 5;
    @[w2]total = @[r2]total + 1;
    return @[r3]total;
}

int main() {
    add(2);
    std::printf("%d %d\\n", report(), @[r4]total);
}
`,
    },
    uses: { w1: "glob", r1: "glob", w2: "local", r2: "local", r3: "local", r4: "glob" },
    refs: { glob: ["w1", "r1", "r4"], local: ["w2", "r2", "r3"] },
    renames: [{ of: "glob", to: "sum", edits: ["glob", "w1", "r1", "r4"] }],
  },
  "two-types": {
    proof: "run",
    files: {
      "main.cpp": `#include <cstdio>

struct Runner {
    virtual const char* @[base]run() { return "base"; }
    virtual ~Runner() = default;
};
struct First : Runner {
    const char* @[first]run() override { return "first"; }
};
struct Second : Runner {
    const char* @[second]run() override { return "second"; }
};

const char* go(bool flag) {
    static First first;
    static Second second;
    Runner* w = &first;
    if (flag) w = &second;
    return w->@[u]run();
}

int main() { std::printf("%s %s\\n", go(false), go(true)); }
`,
    },
    uses: { u: "base" },
    renames: [
      { of: "first", to: "start", unsafe: true, edits: ["base", "first", "second", "u"] },
      { of: "second", to: "start", unsafe: true, edits: ["base", "first", "second", "u"] },
    ],
  },
  "type-and-value": {
    proof: "run",
    files: {
      "main.cpp": `#include <cstdio>

struct @[tag]stats {
    int count;
};

static int @[fn]stats(const struct @[t1]stats& s) { return s.count; }

int main() {
    struct @[t2]stats s{4};
    std::printf("%d\\n", @[u1]stats(s));
}
`,
    },
    uses: { t1: "tag", t2: "tag", u1: "fn" },
    refs: { tag: ["t1", "t2"], fn: ["u1"] },
    renames: [
      { of: "tag", to: "report", edits: ["tag", "t1", "t2"] },
      { of: "fn", to: "total", edits: ["fn", "u1"] },
    ],
  },
  "unknown-receiver": {
    proof: "compiled",
    files: {
      "main.cpp": `#include <cstdio>

struct Job {
    const char* @[run]run() { return "job"; }
};

template <class T>
const char* start(T& task) {
    return task.@[u]run();
}

int main() {
    Job job;
    std::printf("%s\\n", start(job));
}
`,
    },
    uses: { u: null },
    refs: { run: { possible: ["u"] } },
    renames: [{ of: "run", to: "execute", unsafe: true, edits: ["run", "u"] }],
  },
  "override-rename": {
    proof: "run",
    files: {
      "main.cpp": `#include <cstdio>
#include <exception>

struct Shape {
    virtual int @[base]area() const = 0;
    virtual ~Shape() = default;
};
struct Square : Shape {
    int @[impl]area() const override { return 4; }
};
struct Oops : std::exception {
    const char* @[ext]what() const noexcept override { return "oops"; }
};

int total(const Shape& shape) { return shape.@[u1]area(); }

int main() {
    std::printf("%d\\n", total(Square{}));
    try {
        throw Oops{};
    } catch (const std::exception& error) {
        std::puts(error.what());
    }
}
`,
    },
    uses: { u1: "base" },
    renames: [
      { of: "impl", to: "size", edits: ["base", "impl", "u1"] },
      { of: "ext", to: "why", unsafe: true },
    ],
  },
  "redeclared-member": {
    proof: "run",
    files: {
      "main.cpp": `#include <cstdio>

struct Base {
    int @[base]size() const { return 1; }
};
struct Child : Base {
    int @[field]size = 2;
};

int main() {
    Child child;
    std::printf("%d %d\\n", child.@[u1]size, child.Base::@[u2]size());
}
`,
    },
    uses: { u1: "field", u2: "base" },
    refs: { field: ["u1"], base: ["u2"] },
    renames: [
      { of: "field", to: "count", edits: ["field", "u1"] },
      { of: "base", to: "length", edits: ["base", "u2"] },
    ],
  },
  "parameter-names": {
    proof: "run",
    files: {
      "main.cpp": `#include <cstdio>

struct @[type]options {
    bool @[field]verbose;
};

static int apply(const struct @[t1]options& @[param]options) {
    return @[v1]options.@[u1]verbose ? 1 : 0;
}

struct Server {
    int @[mf]port;
    explicit Server(int @[p2]port) : @[init]port(@[v2]port) {}
};

int main() {
    struct @[t2]options o{.@[k]verbose = true};
    Server server(8);
    std::printf("%d %d\\n", apply(o), server.@[u2]port);
}
`,
    },
    uses: { t1: "type", v1: "param", u1: "field", init: "mf", v2: "p2", t2: "type", k: "field", u2: "mf" },
    refs: { type: ["t1", "t2"], field: ["u1", "k"], param: ["v1"], mf: ["init", "u2"], p2: ["v2"] },
    renames: [
      { of: "field", to: "loud", edits: ["field", "u1", "k"] },
      { of: "type", to: "settings", edits: ["type", "t1", "t2"] },
      { of: "mf", to: "addr", edits: ["mf", "init", "u2"] },
    ],
  },
  "neighbour-import": {
    proof: "run",
    files: {
      "math.h": `double @[local]sqrt(double x);
`,
      "util.h": `inline int @[near]width() { return 1; }
`,
      "include/util.h": `inline int @[far]width() { return 2; }
`,
      "main.cpp": `#include <math.h>
#include <cstdio>
#include "util.h"

int main() { std::printf("%.0f %d\\n", ::@[u]sqrt(16.0), @[u2]width()); }
`,
    },
    uses: { u: null, u2: "near" },
    refs: { local: [], near: ["u2"], far: [] },
    renames: [
      { of: "local", to: "root", edits: ["local"] },
      { of: "far", to: "w2", edits: ["far"] },
    ],
  },
  "re-export": {
    proof: "run",
    files: {
      "lib.hpp": `#pragma once

namespace lib {
inline int @[load]load() { return 1; }
namespace detail {
inline int @[hidden]helper() { return 10; }
}
}
`,
      "main.cpp": `#include <cstdio>
#include "lib.hpp"

namespace l = lib;
using lib::@[r1]load;
using namespace lib;

static int @[own]helper() { return 100; }

int main() {
    std::printf("%d %d %d %d\\n", @[u1]load(), l::@[u2]load(), @[u3]helper(), detail::@[u4]helper());
}
`,
    },
    uses: { r1: "load", u1: "load", u2: "load", u3: "own", u4: "hidden" },
    refs: { load: ["r1", "u1", "u2"], own: ["u3"], hidden: ["u4"] },
    renames: [
      { of: "load", to: "fetch", edits: ["load", "r1", "u1", "u2"] },
      { of: "own", to: "assist", edits: ["own", "u3"] },
    ],
  },
  nesting: {
    proof: "run",
    files: {
      "base.hpp": `#pragma once

namespace app {
inline int @[top]helper() { return 1; }
namespace detail {
inline int @[inner]helper() { return 2; }
inline int probe() { return @[u0]helper(); }
}
struct @[base]Base {
    int @[bm]describe() const { return 7; }
};
}
`,
      "main.cpp": `#include <cstdio>
#include "base.hpp"

namespace app {
struct Child : @[u1]Base {
    int run() const { return @[u2]helper() + @[u3]describe(); }
};
}

int main() { std::printf("%d %d\\n", app::Child{}.run(), app::detail::probe()); }
`,
    },
    uses: { u0: "inner", u1: "base", u2: "top", u3: "bm" },
    refs: { top: ["u2"], inner: ["u0"], base: ["u1"] },
    renames: [
      { of: "top", to: "assist", edits: ["top", "u2"] },
      { of: "base", to: "Root", edits: ["base", "u1"] },
    ],
  },
  "build-variants": {
    proof: "compiled",
    files: {
      "main.cpp": `#include <cstdio>

#ifdef _WIN32
static const char* @[win]platform() { return "windows"; }
#else
static const char* @[posix]platform() { return "posix"; }
#endif

int main() { std::printf("%s\\n", @[u]platform()); }
`,
    },
    uses: { u: { either: ["win", "posix"] } },
    refs: { win: { possible: ["u"], optional: ["posix"] }, posix: { possible: ["u"], optional: ["win"] } },
    renames: [{ of: "posix", to: "os_name", unsafe: true, edits: ["win", "posix", "u"] }],
  },
  "two-meanings": {
    proof: "run",
    files: {
      "main.cpp": `#include <cstdio>
#include <string>
#include <utility>

int main() {
    std::string @[var]name = "ann";
    auto length = [@[cap]name]() { return @[u1]name.size(); };
    std::pair<int, int> pair{1, 2};
    auto [@[a]first, second] = pair;
    std::printf("%zu %zu %d\\n", length(), @[u2]name.size(), @[u3]first + second);
}
`,
    },
    uses: { cap: "var", u1: ["cap", "var"], u2: "var", u3: "a" },
    refs: { var: ["cap", "u1", "u2"], a: ["u3"] },
    renames: [
      { of: "var", to: "who", edits: ["var", "cap", "u1", "u2"] },
      { of: "a", to: "head", edits: ["a", "u3"] },
    ],
  },
  "two-spellings":
    "C++ names have one spelling apart from universal character names, which ordinary code does not use.",
  "unread-text": {
    proof: "run",
    files: {
      "main.cpp": `#include <cstdio>

static int @[fn]load() { return 3; }

#define LOAD() @[s]load()

int main() { std::printf("%d %d\\n", LOAD(), @[u]load()); }
`,
    },
    uses: { s: ["fn", null], u: "fn" },
    refs: { fn: { sites: ["u"], possible: ["s"] } },
    renames: [{ of: "fn", to: "fetch", unsafe: true, edits: ["fn", "s", "u"] }],
  },
  "broken-line": {
    proof: "rule",
    files: {
      "main.cpp": `static int @[fn]load() { return 1; }

int run() {
    int y = @[b]load(1 1);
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
    proof: "run",
    files: {
      "main.cpp": `#include <cstdio>

static int @[fn]load() { return 1; }

static int fetch() { return 2; }

static int run() {
    int read = 10;
    return @[u]load() + read;
}

int main() { std::printf("%d\\n", run() + fetch()); }
`,
    },
    uses: { u: "fn" },
    renames: [
      { of: "fn", to: "fetch", unsafe: true },
      { of: "fn", to: "new", unsafe: true },
      { of: "fn", to: "2load", unsafe: true },
      { of: "fn", to: "read", unsafe: true },
      { of: "fn", to: "load_all", edits: ["fn", "u"] },
    ],
  },
  "static-and-mixin": {
    proof: "run",
    files: {
      "main.cpp": `#include <cstdio>

struct Loggable {
    int @[mix]log() const { return 1; }
};
struct Repo : Loggable {
    static int @[st]table() { return 2; }
};
struct Other {
    int @[decoy]log() const { return 3; }
};

int main() {
    Repo repo;
    std::printf("%d %d %d %d\\n", repo.@[u1]log(), repo.@[u2]table(), Repo::@[u3]table(), Other{}.@[u4]log());
}
`,
    },
    uses: { u1: "mix", u2: "st", u3: "st", u4: "decoy" },
    refs: { mix: ["u1"], st: ["u2", "u3"] },
    renames: [
      { of: "mix", to: "write", edits: ["mix", "u1"] },
      { of: "st", to: "name", edits: ["st", "u2", "u3"] },
    ],
  },
  "gained-member": {
    proof: "run",
    files: {
      "main.cpp": `#include <cstdio>

struct Order {
    int @[fn]price() const { return 1; }
};
struct Product {
    int @[other]amount() const { return 2; }
};
struct Cart : Order, Product {};

int main() {
    Cart cart;
    std::printf("%d %d\\n", cart.@[u1]price(), cart.@[u2]amount());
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
  "split-body": {
    proof: "run",
    files: {
      "price.h": `namespace shop {
inline int @[fn]price() { return 1; }
}
namespace other {
inline int @[decoy]price() { return 2; }
}
`,
      "main.cpp": `#include "price.h"
#include <cstdio>

namespace shop {
int total() { return @[u]price() + 1; }
}

int main() { std::printf("%d\\n", shop::total()); }
`,
    },
    uses: { u: "fn" },
    refs: { fn: ["u"], decoy: [] },
    renames: [{ of: "fn", to: "cost", edits: ["fn", "u"] }],
  },
  "implicit-name": "C++ keeps such names for itself, as the keyword `this` and reserved ones such as `__func__`.",
};
