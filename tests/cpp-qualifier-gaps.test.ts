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
  requestAt,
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
const safe = (...sites: string[]) => ({ safe: true, sites });

/**
 * `toolkit::Widget` is visible through `using namespace toolkit;`. Only the function that declares its own
 * `Widget` sees that local class; `Widget::weight()` in another function still spells the namespace type.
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
        references: [
          complete("plain.cpp:3:9", "plain.cpp:4:1", "shadowed.cpp:4:18", "shadowed.cpp:5:11", "types.hpp:3:8"),
          complete("shadowed.cpp:6:18", "types.hpp:4:8"),
        ],
        renames: [
          safe("plain.cpp:3:9", "plain.cpp:4:1", "shadowed.cpp:4:18", "shadowed.cpp:5:11", "types.hpp:3:8"),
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
 * `Inner` and `Mode` have written qualifier uses. The nested type `Unused` is only spelled in the class body, so no
 * qualifier should change its references or rename edits.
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
const NESTED_QUALIFIER_ANSWERS = {
  references: [
    complete("qualified.cpp:2:26", "qualified.cpp:4:17", ...NESTED_ALL_PROVEN.inner),
    complete("qualified.cpp:5:34", ...NESTED_ALL_PROVEN.mode),
    complete(...NESTED_ALL_PROVEN.unused),
  ],
  renames: [
    safe("qualified.cpp:2:26", "qualified.cpp:4:17", ...NESTED_ALL_PROVEN.inner),
    safe("qualified.cpp:5:34", ...NESTED_ALL_PROVEN.mode),
    safe(...NESTED_ALL_PROVEN.unused),
  ],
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
      expected: NESTED_QUALIFIER_ANSWERS,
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
      expected: NESTED_QUALIFIER_ANSWERS,
    },
  ],
};

/**
 * `noise::Other` has a nested type of the same name. The call through `Other` does not name `Widget::Inner`.
 * Only `real.cpp` spells `Widget::Inner`.
 */
const NESTED_OUTER = "namespace toolkit { struct Widget { struct Inner { static int make(); }; Inner pick(); }; }";
const TARGET_INNER = { file: "types.hpp", line: 2, token: "Inner" };
const OTHER_INNER = { file: "types.hpp", line: 3, token: "Inner" };
const TARGET_INNER_SITES = ["types.hpp:2:44", "types.hpp:2:74"];
const OTHER_OWNER_STEP = {
  declarations: [TARGET_INNER, OTHER_INNER],
  expected: {
    references: [complete(...TARGET_INNER_SITES), complete("types.hpp:3:41", "use.cpp:2:32")],
    renames: [safe(...TARGET_INNER_SITES), safe("types.hpp:3:41", "use.cpp:2:32")],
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
        references: [complete("real.cpp:2:35", ...TARGET_INNER_SITES), complete("types.hpp:3:41", "use.cpp:2:32")],
        renames: [safe("real.cpp:2:35", ...TARGET_INNER_SITES), safe("types.hpp:3:41", "use.cpp:2:32")],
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
 * `noise::Widget` is a namespace, so the call through it names no `toolkit::Widget`. The function-local type in
 * the included header also stays separate from the namespace type named through a using directive.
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
      expected: {
        references: [complete("types.hpp:3:8", "unplaced.cpp:4:18", "use.cpp:4:11")],
        renames: [safe("types.hpp:3:8", "unplaced.cpp:4:18", "use.cpp:4:11")],
      },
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
  it("does not count a function-local class's qualifier as a use of the namespace type", async () => {
    const root = await roots.create("cg-cpp-local-shadow-files-");
    await writeFiles(root, { ...SHADOW_FILES, "shadowed.cpp": SHADOW_LOCAL });
    const snapshot = await coldSnapshot(root);
    expect(await answersOf(root, snapshot, [WIDGET])).toEqual({
      references: [
        complete("plain.cpp:3:9", "plain.cpp:4:1", "shadowed.cpp:4:18", "shadowed.cpp:5:11", "types.hpp:3:8"),
      ],
      renames: [safe("plain.cpp:3:9", "plain.cpp:4:1", "shadowed.cpp:4:18", "shadowed.cpp:5:11", "types.hpp:3:8")],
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

  it("names only the files that spell a nested type as a qualifier", async () => {
    const root = await roots.create("cg-cpp-nested-qualifier-files-");
    await writeFiles(root, { ...NESTED.files, "qualified.cpp": NESTED_QUALIFIED });
    const snapshot = await coldSnapshot(root);
    expect(await coverageAt(root, snapshot, INNER)).toEqual(UNDOUBTED);
    expect(await coverageAt(root, snapshot, UNUSED)).toEqual(UNDOUBTED);
    expect(await answersOf(root, snapshot, [INNER, MODE, UNUSED])).toEqual(NESTED_QUALIFIER_ANSWERS);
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

describe("C-family qualifiers with same-named decoys", () => {
  it.each([
    {
      form: "a relative namespace",
      symbol: "Widget",
      use: "namespace outer { int f() { using namespace inner; Widget w; return sizeof(w); } }",
    },
    {
      form: "an explicitly global namespace",
      symbol: "Widget",
      use: "namespace noise { int f() { using namespace ::outer::inner; Widget w; return sizeof(w); } }",
    },
    {
      form: "a type used only as a qualifier",
      symbol: "Widget",
      use: "int f() { using namespace outer::inner; return Widget::weight(); }",
    },
    {
      form: "a template type",
      symbol: "Box",
      use: "int f() { using namespace outer::inner; Box<int> b; return sizeof(b); }",
    },
    {
      form: "a directive in a sibling function",
      symbol: "Widget",
      use: [
        "int f() { using namespace outer::inner; return 0; }",
        "int g() { using namespace noise::outer::inner; Widget w; return sizeof(w); }",
      ].join("\n"),
      decoyUsed: true,
    },
  ])("binds only the type nominated by $form", async ({ symbol, use, decoyUsed }) => {
    const root = await roots.create("cg-cpp-block-using-forms-");
    const declaration = `struct ${symbol} { static int weight() { return 1; } };`;
    const type = symbol === "Box" ? `template <class T> ${declaration}` : declaration;
    await writeFiles(root, {
      "types.hpp": [
        "#pragma once",
        `namespace outer { namespace inner { ${type} } }`,
        `namespace noise { namespace outer { namespace inner { ${type} } } }`,
        "",
      ].join("\n"),
      "use.cpp": `#include "types.hpp"\n${use}\n`,
    });
    const snapshot = await coldSnapshot(root);
    const target = { file: "types.hpp", line: 2, token: symbol };
    const decoy = { ...target, line: 3 };
    const affected = decoyUsed ? decoy : target;
    const excluded = decoyUsed ? target : decoy;
    const affectedPosition = await requestAt(root, affected);
    const excludedPosition = await requestAt(root, excluded);
    const affectedSite = `types.hpp:${affected.line}:${affectedPosition.column}`;
    const excludedSite = `types.hpp:${excluded.line}:${excludedPosition.column}`;
    const useLine = decoyUsed ? 3 : 2;
    const usePosition = await requestAt(root, { file: "use.cpp", line: useLine, token: symbol });
    const useSite = `use.cpp:${useLine}:${usePosition.column}`;
    expect(await coverageAt(root, snapshot, affected)).toEqual(UNDOUBTED);
    expect(await coverageAt(root, snapshot, excluded)).toEqual(UNDOUBTED);
    expect(await answersOf(root, snapshot, [affected, excluded])).toEqual({
      references: [complete(affectedSite, useSite), complete(excludedSite)],
      renames: [safe(affectedSite, useSite), safe(excludedSite)],
    });
  });

  it.each([{ outside: "Widget", use: "use.cpp:3:26", edge: "use.cpp:3:26" }])(
    "keeps local and global member edits separate with $outside outside",
    async ({ outside, use, edge }) => {
      const root = await roots.create("cg-cpp-local-and-global-qualifiers-");
      await writeFiles(root, {
        "types.hpp": "#pragma once\nstruct Widget { static int weight() { return 1; } };\n",
        "use.cpp": [
          '#include "types.hpp"',
          "int f() { struct Widget { static int weight() { return 2; } }; return Widget::weight(); }",
          `int g() { return ${outside}::weight(); }`,
          "",
        ].join("\n"),
      });
      const answers = await probeAnswers(root, await coldSnapshot(root), {
        uses: [
          { file: "use.cpp", line: 2, token: "Widget", occurrence: 2 },
          { file: "use.cpp", line: 2, token: "weight", occurrence: 2 },
          { file: "use.cpp", line: 3, token: "weight" },
        ],
        declarations: [
          { file: "use.cpp", line: 2, token: "Widget" },
          { file: "use.cpp", line: 2, token: "weight" },
          { file: "types.hpp", line: 2, token: "weight" },
        ],
        rename: true,
      });
      expect(answers.gotos).toEqual(["use.cpp:2:18", "use.cpp:2:38", "types.hpp:2:28"]);
      expect(answers.calls).toEqual([
        "use.cpp:f -> use.cpp:weight @use.cpp:2:79",
        `use.cpp:g -> types.hpp:weight @${edge}`,
      ]);
      expect(answers.references).toEqual([
        complete("use.cpp:2:18", "use.cpp:2:71"),
        complete("use.cpp:2:38", "use.cpp:2:79"),
        complete("types.hpp:2:28", use),
      ]);
      expect(answers.renames).toEqual([
        safe("use.cpp:2:18", "use.cpp:2:71"),
        safe("use.cpp:2:38", "use.cpp:2:79"),
        safe("types.hpp:2:28", use),
      ]);
    },
  );

  it("keeps inline member function local-class calls and edits separate from a global class", async () => {
    const root = await roots.create("cg-cpp-inline-member-local-class-");
    await writeFiles(root, {
      "types.hpp": "#pragma once\nstruct Widget { static int weight() { return 1; } };\n",
      "use.cpp": [
        '#include "types.hpp"',
        "struct Host { int run() { struct Widget { static int weight() { return 0; } }; return Widget::weight(); } };",
        "int g() { return Widget::weight(); }",
        "",
      ].join("\n"),
    });
    const answers = await probeAnswers(root, await coldSnapshot(root), {
      uses: [
        { file: "use.cpp", line: 2, token: "weight", occurrence: 2 },
        { file: "use.cpp", line: 3, token: "weight" },
      ],
      declarations: [
        { file: "use.cpp", line: 2, token: "weight" },
        { file: "types.hpp", line: 2, token: "weight" },
      ],
      rename: true,
    });
    expect(answers.gotos).toEqual(["use.cpp:2:54", "types.hpp:2:28"]);
    expect(answers.calls).toEqual([
      "use.cpp:g -> types.hpp:weight @use.cpp:3:26",
      "use.cpp:run -> use.cpp:weight @use.cpp:2:95",
    ]);
    expect(answers.references).toEqual([
      complete("use.cpp:2:54", "use.cpp:2:95"),
      complete("types.hpp:2:28", "use.cpp:3:26"),
    ]);
    expect(answers.renames).toEqual([safe("use.cpp:2:54", "use.cpp:2:95"), safe("types.hpp:2:28", "use.cpp:3:26")]);
  });

  it("keeps a nested class in a visible local owner separate from a namespaced decoy", async () => {
    const root = await roots.create("cg-cpp-nested-local-owner-");
    await writeFiles(root, {
      "decoy.hpp": "namespace noise { struct Outer { struct Inner { static int make() { return 2; } }; }; }\n",
      "use.cpp": [
        '#include "decoy.hpp"',
        "int probe() {",
        "  struct Outer { struct Inner { static int make() { return 1; } }; };",
        "  return Outer::Inner::make() + noise::Outer::Inner::make();",
        "}",
        "",
      ].join("\n"),
    });
    const decoy = { file: "decoy.hpp", line: 1, token: "make" };
    const { column: decoyColumn } = await requestAt(root, decoy);
    const call = { file: "use.cpp", line: 4, token: "make" };
    const answers = await probeAnswers(root, await coldSnapshot(root), {
      uses: [call, { ...call, occurrence: 2 }],
      declarations: [{ ...call, line: 3 }],
      rename: true,
    });
    expect(answers.gotos).toEqual(["use.cpp:3:44", `decoy.hpp:1:${decoyColumn}`]);
    expect(answers.references).toEqual([complete("use.cpp:3:44", "use.cpp:4:24")]);
    expect(answers.renames).toEqual([safe("use.cpp:3:44", "use.cpp:4:24")]);
  });

  it("keeps scoped enum renames separate with a block using-directive and a namesake in another namespace", async () => {
    const root = await roots.create("cg-cpp-enum-using-qualifier-");
    await writeFiles(root, {
      "types.hpp": [
        "namespace toolkit { namespace nested { enum class Weight { Light }; } }",
        "namespace decoy { namespace nested { enum class Weight { Light }; } }",
      ].join("\n"),
      "use.cpp": [
        '#include "types.hpp"',
        "int read() { using namespace toolkit; return static_cast<int>(nested::Weight::Light); }",
        "auto other = decoy::nested::Weight::Light;",
      ].join("\n"),
    });
    const answers = await probeAnswers(root, await coldSnapshot(root), {
      uses: [2, 3].map((line) => ({ file: "use.cpp", line, token: "Weight" })),
      declarations: [1, 2].map((line) => ({ file: "types.hpp", line, token: "Weight" })),
      rename: true,
    });
    expect(answers.gotos).toEqual(["types.hpp:1:51", "types.hpp:2:49"]);
    expect(answers.references).toEqual([
      complete("types.hpp:1:51", "use.cpp:2:71"),
      complete("types.hpp:2:49", "use.cpp:3:29"),
    ]);
    expect(answers.renames).toEqual([safe("types.hpp:1:51", "use.cpp:2:71"), safe("types.hpp:2:49", "use.cpp:3:29")]);
  });

  it("binds out-of-line type qualifiers supplied by a file-scope directive", async () => {
    const root = await roots.create("cg-cpp-out-of-line-using-type-");
    await writeFiles(root, {
      "types.hpp": [
        "#pragma once",
        "namespace toolkit { struct Widget { int size() const; static Widget make(); }; }",
        "namespace decoy { struct Widget {}; }",
        "",
      ].join("\n"),
      "use.cpp": [
        '#include "types.hpp"',
        "using namespace toolkit;",
        "int Widget::size() const { return 0; }",
        "Widget Widget::make() { return Widget{}; }",
        "decoy::Widget other;",
        "",
      ].join("\n"),
    });
    const target = { file: "types.hpp", line: 2, token: "Widget" };
    const { references, renames } = await answersOf(root, await coldSnapshot(root), [
      target,
      { file: "types.hpp", line: 3, token: "Widget" },
    ]);
    const sites = ["types.hpp:2:28", "types.hpp:2:62", "use.cpp:3:5", "use.cpp:4:1", "use.cpp:4:32", "use.cpp:4:8"];
    expect(references).toEqual([complete(...sites), complete("types.hpp:3:26", "use.cpp:5:8")]);
    expect(renames).toEqual([safe(...sites), safe("types.hpp:3:26", "use.cpp:5:8")]);
  });

  it("keeps the current C answers for an inline tag inside a function parameter's struct", async () => {
    const root = await roots.create("cg-c-nested-prototype-tag-");
    await writeFiles(root, {
      "use.c": [
        "struct Tag { int outside; };",
        "int f(struct Payload { struct Tag { int inside; } nested; } *p, struct Tag *v) { return p->nested.inside + v->inside; }",
        "int g(struct Tag *v) { return v->outside; }",
        "",
      ].join("\n"),
    });
    const answers = await probeAnswers(root, await coldSnapshot(root), {
      uses: [
        { file: "use.c", line: 2, token: "Tag", occurrence: 2 },
        { file: "use.c", line: 3, token: "Tag" },
      ],
      declarations: [{ file: "use.c", line: 1, token: "Tag" }],
      rename: true,
    });
    expect(answers.gotos).toEqual(["use.c:2:31", "use.c:1:8"]);
    expect(answers.renames).toEqual([safe("use.c:1:8", "use.c:3:14")]);
  });
});
