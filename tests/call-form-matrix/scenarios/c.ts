/** C scope and safety scenarios (see `../types.ts`). */
import type { LanguageScenarios } from "../types.js";
import { corpusFiles } from "./corpus.js";

export const cScenarios: LanguageScenarios = {
  "local-from-outer": {
    proof: "compiled",
    files: {
      "main.c": `static int @[fn]compute(int x) { return x + 1; }

int run(void) {
    int @[local]compute = @[use]compute(1);
    return @[after]compute;
}

int main(void) { return @[u2]compute(2) + run(); }
`,
    },
    broken: true,
    uses: { use: "local", after: "local", u2: "fn" },
    refs: { fn: ["u2"], local: ["use", "after"] },
    renames: [{ of: "fn", to: "total", edits: ["fn", "u2"] }],
  },
  "header-bindings": {
    proof: "compiled",
    files: corpusFiles("c/statement-header-scopes", {
      outer: ["use.c", 1, "value"],
      u1: ["use.c", 3, "value"],
      loop: ["use.c", 5, "value"],
      i1: ["use.c", 6, "value"],
      i2: ["use.c", 7, "value"],
      i3: ["use.c", 8, "value"],
      u2: ["use.c", 10, "value"],
    }),
    uses: { u1: "outer", i1: "loop", i2: "loop", i3: "loop", u2: "outer" },
    refs: { outer: ["u1", "u2"], loop: ["i1", "i2", "i3"] },
    renames: [
      { of: "loop", to: "index", edits: ["loop", "i1", "i2", "i3"] },
      { of: "outer", to: "limit", edits: ["outer", "u1", "u2"] },
    ],
  },
  reassignment: {
    proof: "run",
    files: {
      "main.c": `#include <stdio.h>

static int @[glob]total = 0;

void add(int value) { @[w1]total = @[r1]total + value; }

int report(void) {
    int @[local]total = 5;
    @[w2]total = @[r2]total + 1;
    return @[r3]total;
}

int main(void) { add(2); printf("%d %d\\n", report(), @[r4]total); return 0; }
`,
    },
    uses: { w1: "glob", r1: "glob", w2: "local", r2: "local", r3: "local", r4: "glob" },
    refs: { glob: ["w1", "r1", "r4"], local: ["w2", "r2", "r3"] },
    renames: [{ of: "glob", to: "sum", edits: ["glob", "w1", "r1", "r4"] }],
  },
  "two-types": "C has no methods: a call never means one of two types' methods.",
  "type-and-value": {
    proof: "run",
    files: {
      "main.c": `#include <stdio.h>

struct @[tag]stats { int count; };

static int @[fn]stats(const struct @[t1]stats *s) { return s->count; }

int main(void) {
    struct @[t2]stats s = {4};
    printf("%d\\n", @[u1]stats(&s));
    return 0;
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
  "unknown-receiver": "C has no methods: a call through a pointer names a declared field or variable.",
  "override-rename": "C has no methods, inheritance or interfaces.",
  "redeclared-member": "C has no inheritance.",
  "parameter-names": {
    proof: "run",
    files: {
      "main.c": `#include <stdio.h>

struct @[tag]config { int @[field]port; };

static int start(const struct @[t1]config *@[param]config) { return @[v1]config->@[u1]port; }

int main(void) {
    int @[var]port = 80;
    struct @[t2]config c = { .@[k]port = @[v2]port };
    printf("%d\\n", start(&c));
    return 0;
}
`,
    },
    uses: { t1: "tag", v1: "param", u1: "field", t2: "tag", k: "field", v2: "var" },
    refs: { tag: ["t1", "t2"], field: ["u1", "k"], param: ["v1"], var: ["v2"] },
    renames: [
      { of: "field", to: "addr", edits: ["field", "u1", "k"] },
      { of: "tag", to: "settings", edits: ["tag", "t1", "t2"] },
      { of: "param", to: "cfg", edits: ["param", "v1"] },
    ],
  },
  "neighbour-import": {
    proof: "run",
    files: {
      "math.h": `double @[local]sqrt(double x);
`,
      "util.h": `static inline int @[near]width(void) { return 1; }
`,
      "include/util.h": `static inline int @[far]width(void) { return 2; }
`,
      "main.c": `#include <math.h>
#include <stdio.h>
#include "util.h"

int main(void) { printf("%.0f %d\\n", @[u]sqrt(16.0), @[u2]width()); return 0; }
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
      "lib.h": `int @[decl]load(void);
`,
      "api.h": `#include "lib.h"
`,
      "lib.c": `#include "lib.h"

static int @[hidden]helper(void) { return 10; }

int @[def]load(void) { return @[u0]helper(); }
`,
      "main.c": `#include <stdio.h>
#include "api.h"

static int @[own]helper(void) { return 1; }

int main(void) { printf("%d %d\\n", @[u1]load(), @[u2]helper()); return 0; }
`,
    },
    uses: { u0: "hidden", u1: ["decl", "def"], u2: "own" },
    refs: { decl: { sites: ["u1"], optional: ["def"] }, hidden: ["u0"], own: ["u2"] },
    renames: [
      { of: "decl", to: "fetch", edits: ["decl", "def", "u1"] },
      { of: "own", to: "assist", edits: ["own", "u2"] },
    ],
  },
  nesting: {
    proof: "run",
    files: {
      "main.c": `#include <stdio.h>

struct outer {
    struct @[inner]inner { int @[f]x; } value;
};

static struct @[t]inner make(void) {
    struct @[t2]inner n = {2};
    return n;
}

int main(void) { printf("%d\\n", make().@[u]x); return 0; }
`,
    },
    uses: { t: "inner", t2: "inner", u: "f" },
    refs: { inner: ["t", "t2"] },
    renames: [{ of: "inner", to: "node", edits: ["inner", "t", "t2"] }],
  },
  "build-variants": {
    proof: "compiled",
    files: {
      "main.c": `#include <stdio.h>

#ifdef _WIN32
static const char *@[win]platform(void) { return "windows"; }
#else
static const char *@[posix]platform(void) { return "posix"; }
#endif

int main(void) { printf("%s\\n", @[u]platform()); return 0; }
`,
    },
    uses: { u: { either: ["win", "posix"] } },
    refs: { win: { possible: ["u"], optional: ["posix"] }, posix: { possible: ["u"], optional: ["win"] } },
    renames: [{ of: "posix", to: "os_name", unsafe: true, edits: ["win", "posix", "u"] }],
  },
  "two-meanings": "C has no shorthand or constructor property: each token declares or uses one thing.",
  "two-spellings": "C names have one spelling apart from universal character names, which ordinary code does not use.",
  "unread-text": {
    proof: "run",
    files: {
      "main.c": `#include <stdio.h>

static int @[fn]load(void) { return 3; }

#define LOAD() @[s]load()

int main(void) { printf("%d %d\\n", LOAD(), @[u]load()); return 0; }
`,
    },
    uses: { s: ["fn", null], u: "fn" },
    refs: { fn: { sites: ["u"], possible: ["s"] } },
    renames: [{ of: "fn", to: "fetch", unsafe: true, edits: ["fn", "s", "u"] }],
  },
  "broken-line": {
    proof: "rule",
    files: {
      "main.c": `static int @[fn]load(void) { return 1; }

int run(void) {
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
      "main.c": `#include <stdio.h>

static int @[fn]load(void) { return 1; }

static int fetch(void) { return 2; }

static int run(void) {
    int read = 10;
    return @[u]load() + read;
}

int main(void) { printf("%d\\n", run() + fetch()); return 0; }
`,
    },
    uses: { u: "fn" },
    renames: [
      { of: "fn", to: "fetch", unsafe: true },
      { of: "fn", to: "int", unsafe: true },
      { of: "fn", to: "2load", unsafe: true },
      { of: "fn", to: "read", unsafe: true },
      { of: "fn", to: "load_all", edits: ["fn", "u"] },
    ],
  },
  "static-and-mixin": "C has no static members, extension methods or mixins.",
  "gained-member": "A C struct has the members that it lists.",
  "split-body": "C has no body with parts; a header names what another file defines.",
  "implicit-name": "C declares no name by itself but reserved ones such as `__func__`.",
};
