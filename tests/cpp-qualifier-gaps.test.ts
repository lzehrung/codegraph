import fsp from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { AgentProjectSnapshot } from "../src/agent/session.js";
import { buildProjectIndexIncremental } from "../src/index.js";
import { clearMemoryCache, closeDiskCacheDatabase } from "../src/indexer/build-cache.js";
import type { BuildOptions } from "../src/indexer/types.js";
import { UNDOUBTED, coverageAt } from "./helpers/cpp-ambiguous-module.js";
import { createTempRootRegistry } from "./helpers/filesystem.js";
import {
  WARM_BUILDS,
  coldSnapshot,
  probeAnswers,
  snapshotOf,
  warmMatchingCold,
  writeFiles,
  type ProbedAnswers,
  type Site,
} from "./helpers/warm-builds.js";

const roots = createTempRootRegistry();

afterEach(async () => {
  clearMemoryCache();
  await roots.cleanup();
});

type Step = {
  name: string;
  change: (root: string) => Promise<void>;
  declarations: readonly Site[];
  /** What the references and the rename preview of each declaration answer after the change. */
  expected: Pick<ProbedAnswers, "references" | "renames">;
};

type Sequence = { files: Record<string, string>; steps: readonly Step[] };

const complete = (...sites: string[]) => ({ coverage: "complete", sites });
const partial = (...sites: string[]) => ({ coverage: "partial", sites });
const safe = (...sites: string[]) => ({ safe: true, sites });
const unsafe = (...sites: string[]) => ({ safe: false, sites });

/**
 * `toolkit::Widget` is visible through `using namespace toolkit;`. A function-local `Widget` with a static `weight` makes
 * lookup of `Widget::weight()` in another function answer with the local member, which says nothing about the namespace
 * type. `only_shadow.cpp` sees its local type in every use, so it never doubts the namespace type.
 */
const SHADOW_TYPES = [
  "#pragma once",
  "namespace toolkit {",
  "struct Widget { static int weight(); };",
  "struct Gadget { static int make(); };",
  "}",
  "",
].join("\n");
const SHADOW_PLAIN = [
  '#include "types.hpp"',
  "using namespace toolkit;",
  "int g() { return Widget::weight(); }",
  "int h() { Widget w; return sizeof(w); }",
  "int k() { return Gadget::make(); }",
  "",
].join("\n");
const SHADOW_LOCAL = [
  '#include "types.hpp"',
  "using namespace toolkit;",
  "int f() { struct Widget { static int weight() { return 0; } }; return Widget::weight(); }",
  "int g() { return Widget::weight(); }",
  "int h() { Widget w; return sizeof(w); }",
  "int k() { return Gadget::make(); }",
  "",
].join("\n");
const SHADOW_FILES = {
  "types.hpp": SHADOW_TYPES,
  "shadowed.cpp": SHADOW_PLAIN,
  "only_shadow.cpp": [
    '#include "types.hpp"',
    "using namespace toolkit;",
    "int f() { struct Widget { static int weight() { return 0; } }; return Widget::weight(); }",
    "",
  ].join("\n"),
  "plain.cpp": ['#include "types.hpp"', "using namespace toolkit;", "int a = Widget::weight();", "Widget v;", ""].join(
    "\n",
  ),
};
const WIDGET = { file: "types.hpp", line: 3, token: "Widget" };
const GADGET = { file: "types.hpp", line: 4, token: "Gadget" };

const SHADOW_ALL_PROVEN = {
  widget: ["plain.cpp:3:9", "plain.cpp:4:1", "shadowed.cpp:3:18", "shadowed.cpp:4:11", "types.hpp:3:8"],
  gadget: ["shadowed.cpp:5:18", "types.hpp:4:8"],
};
const SHADOW: Sequence = {
  files: SHADOW_FILES,
  steps: [
    {
      name: "only a use inside the local type's own function sees a local type",
      change: async () => undefined,
      declarations: [WIDGET, GADGET],
      expected: {
        references: [complete(...SHADOW_ALL_PROVEN.widget), complete(...SHADOW_ALL_PROVEN.gadget)],
        renames: [safe(...SHADOW_ALL_PROVEN.widget), safe(...SHADOW_ALL_PROVEN.gadget)],
      },
    },
    {
      name: "another function declares a local Widget",
      change: async (root) => await writeFiles(root, { "shadowed.cpp": SHADOW_LOCAL }),
      declarations: [WIDGET, GADGET],
      expected: {
        // The qualifier in `g` is unplaced, so only the sites that lookup proves stay, and the unrelated type is untouched.
        references: [
          partial("plain.cpp:3:9", "plain.cpp:4:1", "shadowed.cpp:5:11", "types.hpp:3:8"),
          complete("shadowed.cpp:6:18", "types.hpp:4:8"),
        ],
        renames: [
          unsafe("plain.cpp:3:9", "plain.cpp:4:1", "shadowed.cpp:5:11", "types.hpp:3:8"),
          safe("shadowed.cpp:6:18", "types.hpp:4:8"),
        ],
      },
    },
    {
      name: "the local Widget is removed again",
      change: async (root) => await writeFiles(root, { "shadowed.cpp": SHADOW_PLAIN }),
      declarations: [WIDGET, GADGET],
      expected: {
        references: [complete(...SHADOW_ALL_PROVEN.widget), complete(...SHADOW_ALL_PROVEN.gadget)],
        renames: [safe(...SHADOW_ALL_PROVEN.widget), safe(...SHADOW_ALL_PROVEN.gadget)],
      },
    },
  ],
};

/**
 * `Inner` and `Mode` are nested types, so no export names them and lookup places none of their qualifier uses. `Unused`
 * is a nested type that no file spells as a qualifier; the lexical uses in the class body prove its references.
 */
const NESTED_TYPES = [
  "#pragma once",
  "namespace toolkit {",
  "struct Widget {",
  "  struct Inner { static int make(); };",
  "  enum class Mode { Fast, Slow };",
  "  struct Unused { int v; };",
  "  Inner pick();",
  "  Unused keep();",
  "};",
  "}",
  "",
].join("\n");
const NESTED_QUALIFIED = [
  '#include "types.hpp"',
  "int a = toolkit::Widget::Inner::make();",
  "using namespace toolkit;",
  "int b = Widget::Inner::make();",
  "int m = static_cast<int>(Widget::Mode::Fast);",
  "",
].join("\n");
const INNER = { file: "types.hpp", line: 4, token: "Inner" };
const MODE = { file: "types.hpp", line: 5, token: "Mode" };
const UNUSED = { file: "types.hpp", line: 6, token: "Unused" };

const NESTED_ALL_PROVEN = {
  inner: ["types.hpp:4:10", "types.hpp:7:3"],
  mode: ["types.hpp:5:14"],
  unused: ["types.hpp:6:10", "types.hpp:8:3"],
};
const NESTED: Sequence = {
  files: {
    "types.hpp": NESTED_TYPES,
    "plain.cpp": ['#include "types.hpp"', "toolkit::Widget w;", ""].join("\n"),
  },
  steps: [
    {
      name: "no file spells a nested type as a qualifier",
      change: async () => undefined,
      declarations: [INNER, MODE, UNUSED],
      expected: {
        references: [
          complete(...NESTED_ALL_PROVEN.inner),
          complete(...NESTED_ALL_PROVEN.mode),
          complete(...NESTED_ALL_PROVEN.unused),
        ],
        renames: [safe(...NESTED_ALL_PROVEN.inner), safe(...NESTED_ALL_PROVEN.mode), safe(...NESTED_ALL_PROVEN.unused)],
      },
    },
    {
      name: "a file names two nested types between qualifiers",
      change: async (root) => await writeFiles(root, { "qualified.cpp": NESTED_QUALIFIED }),
      declarations: [INNER, MODE, UNUSED],
      expected: {
        references: [
          partial(...NESTED_ALL_PROVEN.inner),
          partial(...NESTED_ALL_PROVEN.mode),
          complete(...NESTED_ALL_PROVEN.unused),
        ],
        renames: [
          unsafe(...NESTED_ALL_PROVEN.inner),
          unsafe(...NESTED_ALL_PROVEN.mode),
          safe(...NESTED_ALL_PROVEN.unused),
        ],
      },
    },
    {
      name: "that file is deleted",
      change: async (root) => await fsp.rm(path.join(root, "qualified.cpp")),
      declarations: [INNER, MODE, UNUSED],
      expected: {
        references: [
          complete(...NESTED_ALL_PROVEN.inner),
          complete(...NESTED_ALL_PROVEN.mode),
          complete(...NESTED_ALL_PROVEN.unused),
        ],
        renames: [safe(...NESTED_ALL_PROVEN.inner), safe(...NESTED_ALL_PROVEN.mode), safe(...NESTED_ALL_PROVEN.unused)],
      },
    },
    {
      name: "that file is restored",
      change: async (root) => await writeFiles(root, { "qualified.cpp": NESTED_QUALIFIED }),
      declarations: [INNER, MODE, UNUSED],
      expected: {
        references: [
          partial(...NESTED_ALL_PROVEN.inner),
          partial(...NESTED_ALL_PROVEN.mode),
          complete(...NESTED_ALL_PROVEN.unused),
        ],
        renames: [
          unsafe(...NESTED_ALL_PROVEN.inner),
          unsafe(...NESTED_ALL_PROVEN.mode),
          safe(...NESTED_ALL_PROVEN.unused),
        ],
      },
    },
  ],
};

/**
 * A qualifier that lookup places on another type is no spelling of the renamed type. `noise::Other` has a nested type of
 * the same name, so the call through it proves the qualifier names that one and the renamed type stays complete.
 * `real.cpp` spells the renamed type itself.
 */
const NESTED_OUTER = "namespace toolkit { struct Widget { struct Inner { static int make(); }; Inner pick(); }; }";
const TARGET_INNER = { file: "types.hpp", line: 2, token: "Inner" };
const OTHER_INNER = { file: "types.hpp", line: 3, token: "Inner" };
const TARGET_INNER_SITES = ["types.hpp:2:44", "types.hpp:2:74"];
const OTHER_OWNER_STEP = {
  declarations: [TARGET_INNER, OTHER_INNER],
  expected: {
    references: [complete(...TARGET_INNER_SITES), partial("types.hpp:3:41")],
    renames: [safe(...TARGET_INNER_SITES), unsafe("types.hpp:3:41")],
  },
};
const UNRELATED_OWNER: Sequence = {
  files: {
    "types.hpp": [
      "#pragma once",
      NESTED_OUTER,
      "namespace noise { struct Other { struct Inner { static int make(); }; }; }",
      "",
    ].join("\n"),
    "use.cpp": ['#include "types.hpp"', "int f() { return noise::Other::Inner::make(); }", ""].join("\n"),
  },
  steps: [
    { name: "another class has a nested type of the same name", change: async () => undefined, ...OTHER_OWNER_STEP },
    {
      name: "a file spells the renamed type between qualifiers",
      change: async (root) =>
        await writeFiles(root, {
          "real.cpp": ['#include "types.hpp"', "int g() { return toolkit::Widget::Inner::make(); }", ""].join("\n"),
        }),
      declarations: [TARGET_INNER, OTHER_INNER],
      expected: {
        references: [partial(...TARGET_INNER_SITES), partial("types.hpp:3:41")],
        renames: [unsafe(...TARGET_INNER_SITES), unsafe("types.hpp:3:41")],
      },
    },
    {
      name: "that file is deleted",
      change: async (root) => await fsp.rm(path.join(root, "real.cpp")),
      ...OTHER_OWNER_STEP,
    },
  ],
};

/**
 * `noise::Widget` is a namespace, so the call through it names no `toolkit::Widget` even while a local `Widget` in an
 * included header makes every other bare qualifier doubtful. `unplaced.cpp` has such a qualifier.
 */
const WIDGET_TYPE = { file: "types.hpp", line: 3, token: "Widget" };
const HEADER_LOCAL_WIDGET = { file: "helper.hpp", line: 2, token: "Widget" };
const HEADER_LOCAL_SITES = ["helper.hpp:2:25", "helper.hpp:2:78"];
const WIDGET_SITES = ["types.hpp:3:8", "use.cpp:4:11"];
const UNRELATED_NAMESPACE_STEP = {
  declarations: [WIDGET_TYPE, HEADER_LOCAL_WIDGET],
  expected: {
    references: [complete(...WIDGET_SITES), complete(...HEADER_LOCAL_SITES)],
    renames: [safe(...WIDGET_SITES), safe(...HEADER_LOCAL_SITES)],
  },
};
const UNRELATED_NAMESPACE: Sequence = {
  files: {
    "types.hpp": [
      "#pragma once",
      "namespace toolkit {",
      "struct Widget { static int weight(); };",
      "}",
      "namespace noise { namespace Widget { int unrelated(); } }",
      "",
    ].join("\n"),
    "helper.hpp": [
      "#pragma once",
      "inline int f() { struct Widget { static int weight() { return 0; } }; return Widget::weight(); }",
      "",
    ].join("\n"),
    "use.cpp": [
      '#include "types.hpp"',
      '#include "helper.hpp"',
      "using namespace toolkit;",
      "int h() { Widget w; return sizeof(w); }",
      "int j() { return noise::Widget::unrelated(); }",
      "",
    ].join("\n"),
  },
  steps: [
    {
      name: "an unrelated namespace is named like the type",
      change: async () => undefined,
      ...UNRELATED_NAMESPACE_STEP,
    },
    {
      name: "a function spells the type through a using directive",
      change: async (root) =>
        await writeFiles(root, {
          "unplaced.cpp": [
            '#include "types.hpp"',
            '#include "helper.hpp"',
            "using namespace toolkit;",
            "int g() { return Widget::weight(); }",
            "",
          ].join("\n"),
        }),
      declarations: [WIDGET_TYPE],
      expected: { references: [partial(...WIDGET_SITES)], renames: [unsafe(...WIDGET_SITES)] },
    },
    {
      name: "that file is deleted",
      change: async (root) => await fsp.rm(path.join(root, "unplaced.cpp")),
      ...UNRELATED_NAMESPACE_STEP,
    },
  ],
};

async function answersOf(
  root: string,
  snapshot: AgentProjectSnapshot,
  declarations: readonly Site[],
): Promise<Pick<ProbedAnswers, "references" | "renames">> {
  const { references, renames } = await probeAnswers(root, snapshot, {
    uses: [],
    declarations: [...declarations],
    rename: true,
    newName: "Renamed",
  });
  return { references, renames };
}

describe.each([
  ["a local type in another function", "cg-cpp-local-shadow-", SHADOW],
  ["a nested type between qualifiers", "cg-cpp-nested-qualifier-", NESTED],
  ["an unrelated nested type of the same name", "cg-cpp-unrelated-owner-", UNRELATED_OWNER],
  ["an unrelated namespace beside a local type", "cg-cpp-unrelated-namespace-", UNRELATED_NAMESPACE],
] as const)("C++ rename with %s", (_title, prefix, sequence) => {
  it("answers each step from a cold build", async () => {
    const root = await roots.create(prefix);
    await writeFiles(root, sequence.files);
    for (const step of sequence.steps) {
      await step.change(root);
      const answers = await answersOf(root, await coldSnapshot(root), step.declarations);
      expect(answers, step.name).toEqual(step.expected);
    }
  });

  it.each(WARM_BUILDS)("answers each step like a cold build ($name)", async (warm) => {
    const root = await roots.create(`${prefix}warm-`);
    await writeFiles(root, sequence.files);
    for (const step of sequence.steps) {
      await step.change(root);
      const { index } = await warmMatchingCold(warm, root);
      const answers = await answersOf(root, await snapshotOf(root, index), step.declarations);
      expect(answers, step.name).toEqual(await answersOf(root, await coldSnapshot(root), step.declarations));
      expect(answers, step.name).toEqual(step.expected);
    }
  });

  it("answers each step like a cold build when a later process reads the disk cache alone", async () => {
    const root = await roots.create(`${prefix}reopened-`);
    const cacheDir = await roots.create(`${prefix}reopened-cache-`);
    const options: BuildOptions = { cache: "disk", cacheDir, threads: 1, logLevel: "silent" };
    await writeFiles(root, sequence.files);
    try {
      for (const step of sequence.steps) {
        await step.change(root);
        await buildProjectIndexIncremental(root, options);
        closeDiskCacheDatabase(root, options);
        clearMemoryCache();
        const reopened = await buildProjectIndexIncremental(root, options);
        const answers = await answersOf(root, await snapshotOf(root, reopened), step.declarations);
        expect(answers, step.name).toEqual(await answersOf(root, await coldSnapshot(root), step.declarations));
        expect(answers, step.name).toEqual(step.expected);
      }
    } finally {
      closeDiskCacheDatabase(root, options);
    }
  });
});

describe("the files that make a C++ type qualifier unproven", () => {
  it("names the one file whose function-local type leaves a qualifier outside its body unplaced", async () => {
    const root = await roots.create("cg-cpp-local-shadow-files-");
    await writeFiles(root, { ...SHADOW_FILES, "shadowed.cpp": SHADOW_LOCAL });
    const snapshot = await coldSnapshot(root);
    // `only_shadow.cpp` and `plain.cpp` hold no unplaced qualifier, so neither doubts the type.
    expect(await coverageAt(root, snapshot, WIDGET)).toEqual({
      state: "partial",
      reasons: ["strategy_unavailable"],
      affected: ["shadowed.cpp"],
    });
    expect(await coverageAt(root, snapshot, GADGET)).toEqual(UNDOUBTED);
  });

  it("keeps a type complete when every use of the local name sees the local type", async () => {
    const root = await roots.create("cg-cpp-local-shadow-legitimate-");
    await writeFiles(root, {
      "types.hpp": SHADOW_FILES["types.hpp"],
      "only_shadow.cpp": SHADOW_FILES["only_shadow.cpp"],
      "plain.cpp": SHADOW_FILES["plain.cpp"],
    });
    const snapshot = await coldSnapshot(root);
    expect(await coverageAt(root, snapshot, WIDGET)).toEqual(UNDOUBTED);
    expect(await answersOf(root, snapshot, [WIDGET])).toEqual({
      references: [complete("plain.cpp:3:9", "plain.cpp:4:1", "types.hpp:3:8")],
      renames: [safe("plain.cpp:3:9", "plain.cpp:4:1", "types.hpp:3:8")],
    });
  });

  it("covers a local type that a block, a lambda, a member function, or an included header declares", async () => {
    const body = "{ struct Widget { static int weight() { return 0; } }; return Widget::weight(); }";
    const forms: Record<string, Record<string, string>> = {
      block: {
        "use.cpp": [
          '#include "types.hpp"',
          "using namespace toolkit;",
          `int f(bool b) { if (b) ${body} return Widget::weight(); }`,
          "",
        ].join("\n"),
      },
      lambda: {
        "use.cpp": [
          '#include "types.hpp"',
          "using namespace toolkit;",
          `auto lam = [] ${body};`,
          "int g() { return Widget::weight(); }",
          "",
        ].join("\n"),
      },
      "member function": {
        "use.cpp": [
          '#include "types.hpp"',
          "using namespace toolkit;",
          "struct Host { int run(); };",
          `int Host::run() ${body}`,
          "int g() { return Widget::weight(); }",
          "",
        ].join("\n"),
      },
      "included header": {
        "helper.hpp": ["#pragma once", '#include "types.hpp"', `inline int f() ${body}`, ""].join("\n"),
        "use.cpp": [
          '#include "helper.hpp"',
          "using namespace toolkit;",
          "int g() { return Widget::weight(); }",
          "",
        ].join("\n"),
      },
    };
    for (const [name, files] of Object.entries(forms)) {
      const root = await roots.create("cg-cpp-local-shadow-forms-");
      await writeFiles(root, { "types.hpp": SHADOW_TYPES, ...files });
      const snapshot = await coldSnapshot(root);
      expect(await coverageAt(root, snapshot, WIDGET), name).toEqual({
        state: "partial",
        reasons: ["strategy_unavailable"],
        affected: ["use.cpp"],
      });
      expect(await answersOf(root, snapshot, [WIDGET]), name).toEqual({
        references: [partial("types.hpp:3:8")],
        renames: [unsafe("types.hpp:3:8")],
      });
    }
  });

  it("names only the files that spell a nested type as a qualifier", async () => {
    const root = await roots.create("cg-cpp-nested-qualifier-files-");
    await writeFiles(root, { ...NESTED.files, "qualified.cpp": NESTED_QUALIFIED });
    const snapshot = await coldSnapshot(root);
    expect(await coverageAt(root, snapshot, INNER)).toEqual({
      state: "partial",
      reasons: ["strategy_unavailable"],
      affected: ["qualified.cpp"],
    });
    expect(await coverageAt(root, snapshot, UNUSED)).toEqual(UNDOUBTED);
  });

  it("covers a nested type named in an out-of-line definition, a derived or aliased qualifier, a template, and its own header", async () => {
    const outer = (declaration: string) =>
      ["#pragma once", "namespace toolkit { struct Widget {", declaration, "}; }", ""].join("\n");
    const inner = "  struct Inner { static int make(); };";
    const forms: Record<string, { files: Record<string, string>; target: Site; affected: string }> = {
      "out-of-line definition": {
        files: {
          "types.hpp": outer(inner),
          "widget.cpp": '#include "types.hpp"\nint toolkit::Widget::Inner::make() { return 1; }\n',
        },
        target: { file: "types.hpp", line: 3, token: "Inner" },
        affected: "widget.cpp",
      },
      "derived class": {
        files: {
          "types.hpp": outer(inner),
          "use.cpp": '#include "types.hpp"\nstruct D : toolkit::Widget {};\nint a = D::Inner::make();\n',
        },
        target: { file: "types.hpp", line: 3, token: "Inner" },
        affected: "use.cpp",
      },
      "alias of the owner": {
        files: {
          "types.hpp": outer(inner),
          "use.cpp": '#include "types.hpp"\nusing W = toolkit::Widget;\nint a = W::Inner::make();\n',
        },
        target: { file: "types.hpp", line: 3, token: "Inner" },
        affected: "use.cpp",
      },
      "member alias": {
        files: {
          "types.hpp": outer("  using Row = Widget;\n  static int make();"),
          "use.cpp": '#include "types.hpp"\nint a = toolkit::Widget::Row::make();\n',
        },
        target: { file: "types.hpp", line: 3, token: "Row" },
        affected: "use.cpp",
      },
      "template owner": {
        files: {
          "types.hpp": "#pragma once\ntemplate <class T> struct Box { struct Iter { static int make(); }; };\n",
          "use.cpp": '#include "types.hpp"\nint a = Box<int>::Iter::make();\n',
        },
        target: { file: "types.hpp", line: 2, token: "Iter" },
        affected: "use.cpp",
      },
      "own header": {
        files: {
          "types.hpp": [
            "#pragma once",
            "namespace toolkit { struct Widget {",
            inner,
            "};",
            "inline int f() { return Widget::Inner::make(); } }",
            "",
          ].join("\n"),
        },
        target: { file: "types.hpp", line: 3, token: "Inner" },
        affected: "types.hpp",
      },
    };
    for (const [name, form] of Object.entries(forms)) {
      const root = await roots.create("cg-cpp-nested-qualifier-forms-");
      await writeFiles(root, form.files);
      const snapshot = await coldSnapshot(root);
      expect(await coverageAt(root, snapshot, form.target), name).toEqual({
        state: "partial",
        reasons: ["strategy_unavailable"],
        affected: [form.affected],
      });
      const { renames } = await answersOf(root, snapshot, [form.target]);
      expect(renames, name).toHaveLength(1);
      expect(renames[0], name).toMatchObject({ safe: false });
    }
  });

  it("keeps a type complete when its name spells another entity and proves the other entity", async () => {
    const nested = (extra: string[], source: string): Record<string, string> => ({
      "types.hpp": ["#pragma once", NESTED_OUTER, ...extra, ""].join("\n"),
      "use.cpp": ['#include "types.hpp"', source, ""].join("\n"),
    });
    const widgets = (source: string[]): Record<string, string> => ({
      "types.hpp": SHADOW_TYPES,
      "use.cpp": ['#include "types.hpp"', "using namespace toolkit;", ...source, ""].join("\n"),
    });
    const forms: Record<
      string,
      { files: Record<string, string>; declarations: Site[]; references: unknown[]; renames: unknown[] }
    > = {
      "a namespace named like the nested type": {
        files: nested(["namespace Inner { int make(); }"], "int f() { return Inner::make(); }"),
        declarations: [TARGET_INNER],
        references: [complete(...TARGET_INNER_SITES)],
        renames: [safe(...TARGET_INNER_SITES)],
      },
      "a local type named like the nested type": {
        files: nested([], "int f() { struct Inner { static int make() { return 0; } }; return Inner::make(); }"),
        declarations: [TARGET_INNER, { file: "use.cpp", line: 2, token: "Inner" }],
        references: [complete(...TARGET_INNER_SITES), complete("use.cpp:2:18", "use.cpp:2:68")],
        renames: [safe(...TARGET_INNER_SITES), safe("use.cpp:2:18", "use.cpp:2:68")],
      },
      "a template parameter named like the type": {
        files: widgets([
          "int f() { struct Widget { static int weight() { return 0; } }; return Widget::weight(); }",
          "template <class Widget> int j() { return Widget::weight(); }",
          "int h() { Widget w; return sizeof(w); }",
        ]),
        declarations: [WIDGET],
        references: [complete("types.hpp:3:8", "use.cpp:5:11")],
        renames: [safe("types.hpp:3:8", "use.cpp:5:11")],
      },
      "a bare name inside a class that derives from the owner": {
        files: nested(
          ["namespace Inner { int make(); }"],
          "struct D : toolkit::Widget { int f() { return Inner::make(); } };",
        ),
        declarations: [TARGET_INNER],
        references: [partial(...TARGET_INNER_SITES)],
        renames: [unsafe(...TARGET_INNER_SITES)],
      },
      "a bare name inside an out-of-line member function": {
        files: nested(
          ["namespace Inner { int make(); }", "namespace app { struct Host : toolkit::Widget { int run(); }; }"],
          "int app::Host::run() { return Inner::make(); }",
        ),
        declarations: [TARGET_INNER],
        references: [partial(...TARGET_INNER_SITES)],
        renames: [unsafe(...TARGET_INNER_SITES)],
      },
      "a decoy class whose static data member is named through the nested type": {
        files: nested(
          ["namespace noise { struct Other { struct Inner { static const int k = 1; }; }; }"],
          "int a = noise::Other::Inner::k;",
        ),
        declarations: [TARGET_INNER],
        references: [complete(...TARGET_INNER_SITES)],
        renames: [safe(...TARGET_INNER_SITES)],
      },
      "a decoy class whose enumerator is named through its own enum": {
        files: {
          "types.hpp": [
            "#pragma once",
            "namespace toolkit { struct Widget { enum class Mode { Fast }; }; }",
            "namespace noise { struct Other { enum class Mode { Fast }; }; }",
            "",
          ].join("\n"),
          "use.cpp": ['#include "types.hpp"', "int a = static_cast<int>(noise::Other::Mode::Fast);", ""].join("\n"),
        },
        declarations: [
          { file: "types.hpp", line: 2, token: "Mode" },
          { file: "types.hpp", line: 3, token: "Mode" },
        ],
        references: [complete("types.hpp:2:48"), partial("types.hpp:3:45")],
        renames: [safe("types.hpp:2:48"), unsafe("types.hpp:3:45")],
      },
      "an unrelated class that inherits the member type": {
        files: {
          "types.hpp": [
            "#pragma once",
            "namespace toolkit { struct Widget { enum class Mode { Fast }; }; }",
            "namespace noise { struct Other : toolkit::Widget {}; }",
            "",
          ].join("\n"),
          "use.cpp": ['#include "types.hpp"', "int a = static_cast<int>(noise::Other::Mode::Fast);", ""].join("\n"),
        },
        declarations: [{ file: "types.hpp", line: 2, token: "Mode" }],
        references: [partial("types.hpp:2:48")],
        renames: [unsafe("types.hpp:2:48")],
      },
      "the owner reached through a using declaration": {
        files: {
          "types.hpp": ["#pragma once", NESTED_OUTER, ""].join("\n"),
          "use.cpp": ['#include "types.hpp"', "using toolkit::Widget;", "int a = Widget::Inner::make();", ""].join(
            "\n",
          ),
        },
        declarations: [TARGET_INNER],
        references: [partial(...TARGET_INNER_SITES)],
        renames: [unsafe(...TARGET_INNER_SITES)],
      },
    };
    for (const [name, form] of Object.entries(forms)) {
      const root = await roots.create("cg-cpp-unrelated-forms-");
      await writeFiles(root, form.files);
      const answers = await answersOf(root, await coldSnapshot(root), form.declarations);
      expect(answers, name).toEqual({ references: form.references, renames: form.renames });
    }
  });

  it("names only the files that spell the renamed nested type when a decoy class has one of the same name", async () => {
    const nestedHeader = (namespace: string, value: number): string =>
      [
        "#pragma once",
        `namespace ${namespace} { struct Widget {`,
        `  struct Inner { static int make() { return ${value}; } };`,
        "  Inner pick();",
        "}; }",
        "",
      ].join("\n");
    const root = await roots.create("cg-cpp-nested-decoy-");
    await writeFiles(root, {
      "types.hpp": nestedHeader("toolkit", 1),
      "decoy.hpp": nestedHeader("decoy", 2),
      "decoy_use.cpp": [
        '#include "types.hpp"',
        '#include "decoy.hpp"',
        "int decoyCall() { return decoy::Widget::Inner::make(); }",
        "",
      ].join("\n"),
      "invisible.cpp": [
        '#include "decoy.hpp"',
        "int invisibleCall() { return decoy::Widget::Inner::make(); }",
        "",
      ].join("\n"),
      "target_use.cpp": [
        '#include "types.hpp"',
        '#include "decoy.hpp"',
        "int targetCall() { return toolkit::Widget::Inner::make(); }",
        "",
      ].join("\n"),
    });
    const snapshot = await coldSnapshot(root);
    const target = { file: "types.hpp", line: 3, token: "Inner" };
    const decoy = { file: "decoy.hpp", line: 3, token: "Inner" };
    const answers = await probeAnswers(root, snapshot, {
      uses: [
        { file: "target_use.cpp", line: 3, token: "make" },
        { file: "decoy_use.cpp", line: 3, token: "make" },
        { file: "invisible.cpp", line: 2, token: "make" },
      ],
      declarations: [
        target,
        decoy,
        { file: "types.hpp", line: 3, token: "make" },
        { file: "decoy.hpp", line: 3, token: "make" },
      ],
      rename: true,
      newName: "Renamed",
    });
    // Each call lands on its own class's function, and each function lists only its own calls.
    expect(answers.gotos).toEqual(["types.hpp:3:29", "decoy.hpp:3:29", "decoy.hpp:3:29"]);
    expect(answers.references).toEqual([
      partial("types.hpp:3:10", "types.hpp:4:3"),
      partial("decoy.hpp:3:10", "decoy.hpp:4:3"),
      complete("target_use.cpp:3:51", "types.hpp:3:29"),
      complete("decoy.hpp:3:29", "decoy_use.cpp:3:48", "invisible.cpp:2:52"),
    ]);
    expect(answers.calls).toEqual([
      "decoy_use.cpp:decoyCall -> decoy.hpp:make @decoy_use.cpp:3:26",
      "invisible.cpp:invisibleCall -> decoy.hpp:make @invisible.cpp:2:30",
      "target_use.cpp:targetCall -> types.hpp:make @target_use.cpp:3:27",
    ]);
    // A file whose qualifier calls the other class's function does not doubt this class's nested type.
    expect(await coverageAt(root, snapshot, target)).toEqual({
      state: "partial",
      reasons: ["strategy_unavailable"],
      affected: ["target_use.cpp"],
    });
    expect(await coverageAt(root, snapshot, decoy)).toEqual({
      state: "partial",
      reasons: ["strategy_unavailable"],
      affected: ["decoy_use.cpp", "invisible.cpp"],
    });
    expect(answers.renames).toEqual([
      unsafe("types.hpp:3:10", "types.hpp:4:3"),
      unsafe("decoy.hpp:3:10", "decoy.hpp:4:3"),
      safe("target_use.cpp:3:51", "types.hpp:3:29"),
      safe("decoy.hpp:3:29", "decoy_use.cpp:3:48", "invisible.cpp:2:52"),
    ]);
  });

  it("keeps a namespace type and a function-local type separate beside a decoy class of the same name", async () => {
    const root = await roots.create("cg-cpp-shadow-decoy-");
    await writeFiles(root, {
      "types.hpp": [
        "#pragma once",
        "namespace toolkit { struct Widget { static int weight() { return 1; } }; }",
        "",
      ].join("\n"),
      "decoy.hpp": [
        "#pragma once",
        "namespace decoy { struct Widget { static int weight() { return 2; } }; }",
        "",
      ].join("\n"),
      "local.hpp": [
        "#pragma once",
        '#include "types.hpp"',
        "inline int localCall() {",
        "  struct Widget { static int weight() { return 3; } };",
        "  return Widget::weight();",
        "}",
        "",
      ].join("\n"),
      "decoy_use.cpp": [
        '#include "types.hpp"',
        '#include "decoy.hpp"',
        '#include "local.hpp"',
        "using namespace toolkit;",
        "int decoyCall() { return decoy::Widget::weight(); }",
        "int provenType() { Widget value; return sizeof(value); }",
        "",
      ].join("\n"),
    });
    const snapshot = await coldSnapshot(root);
    const answers = await probeAnswers(root, snapshot, {
      uses: [
        { file: "decoy_use.cpp", line: 5, token: "weight" },
        { file: "local.hpp", line: 5, token: "weight" },
      ],
      declarations: [
        { file: "types.hpp", line: 2, token: "Widget" },
        { file: "local.hpp", line: 4, token: "Widget" },
        { file: "types.hpp", line: 2, token: "weight" },
        { file: "decoy.hpp", line: 2, token: "weight" },
        { file: "local.hpp", line: 4, token: "weight" },
      ],
      rename: true,
      newName: "Renamed",
    });
    expect(answers.gotos).toEqual(["decoy.hpp:2:46", "local.hpp:4:30"]);
    // The qualified call through `decoy` is no use of `toolkit::Widget`, and the local type renames on its own.
    expect(answers.references).toEqual([
      complete("decoy_use.cpp:6:20", "types.hpp:2:28"),
      complete("local.hpp:4:10", "local.hpp:5:10"),
      complete("types.hpp:2:48"),
      complete("decoy.hpp:2:46", "decoy_use.cpp:5:41"),
      complete("local.hpp:4:30", "local.hpp:5:18"),
    ]);
    expect(answers.renames).toEqual([
      safe("decoy_use.cpp:6:20", "types.hpp:2:28"),
      safe("local.hpp:4:10", "local.hpp:5:10"),
      safe("types.hpp:2:48"),
      safe("decoy.hpp:2:46", "decoy_use.cpp:5:41"),
      safe("local.hpp:4:30", "local.hpp:5:18"),
    ]);
    expect(answers.calls).toEqual([
      "decoy_use.cpp:decoyCall -> decoy.hpp:weight @decoy_use.cpp:5:26",
      "local.hpp:localCall -> local.hpp:weight @local.hpp:5:18",
    ]);
  });

  it("leaves a C file's references alone when a function declares a local struct of the same tag", async () => {
    const root = await roots.create("cg-c-local-struct-tag-");
    await writeFiles(root, {
      "widget.h": "#pragma once\nstruct Widget { int v; };\n",
      "use.c": [
        '#include "widget.h"',
        "int f(void) { struct Widget { int w; }; struct Widget x = { 1 }; return x.w; }",
        "int g(void) { struct Widget y = { 2 }; return y.v; }",
        "",
      ].join("\n"),
    });
    const snapshot = await coldSnapshot(root);
    const target = { file: "widget.h", line: 2, token: "Widget" };
    // The local tag in `f` shadows the file-scope tag there, so only the use in `g` joins the header's declaration.
    expect(await coverageAt(root, snapshot, target)).toEqual(UNDOUBTED);
    const { references, renames } = await answersOf(root, snapshot, [target]);
    expect(references).toEqual([complete("use.c:3:22", "widget.h:2:8")]);
    expect(renames).toMatchObject([{ sites: ["use.c:3:22", "widget.h:2:8"] }]);
  });
});
