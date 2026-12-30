import fsp from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { buildProjectIndexIncremental } from "../src/index.js";
import { clearMemoryCache, closeDiskCacheDatabase } from "../src/indexer/build-cache.js";
import type { BuildOptions } from "../src/indexer/types.js";
import { JAVA_UNICODE_ESCAPE_BLOOM_TOKEN } from "../src/util/bloom-filter.js";
import { createTempRootRegistry } from "./helpers/filesystem.js";
import {
  answersAt,
  doubtedBy,
  unaccountedAt,
  type Answers,
  type DeclarationAnswer,
  type Probe,
} from "./helpers/jvm-ambiguous-package.js";
import { WARM_BUILDS, coldSnapshot, snapshotOf, warmMatchingCold, writeFiles } from "./helpers/warm-builds.js";
import { useTypeScriptEngine } from "./helpers/engine.js";

const roots = createTempRootRegistry();

afterEach(async () => {
  clearMemoryCache();
  await roots.cleanup();
});

type Step = {
  name: string;
  change: (root: string) => Promise<void>;
  /** The labels of `probe.declarations` that exist after the change. */
  declarations: readonly string[];
  /** The labels of `probe.uses` whose token exists after the change; every use when omitted. */
  uses?: readonly string[];
  expected: Answers;
};

type Suite = {
  files: Record<string, string>;
  probe: Probe;
  steps: readonly Step[];
};

function subset(probe: Probe, step: Step): Probe {
  const uses = step.uses ? Object.fromEntries(step.uses.map((label) => [label, probe.uses[label]!])) : probe.uses;
  return {
    uses,
    declarations: Object.fromEntries(step.declarations.map((label) => [label, probe.declarations[label]!])),
    ...(probe.edges ? { edges: probe.edges } : {}),
    ...(probe.maxReferences ? { maxReferences: probe.maxReferences } : {}),
  };
}

/** Each step must answer as `expected`, and as a cold build of the same files. */
function declareWarmSteps(suite: Suite): void {
  it.each(WARM_BUILDS)("answers like a cold build as the declarers and the importers change ($name)", async (warm) => {
    useTypeScriptEngine("the package of a Java or Kotlin file");
    const root = await roots.create("cg-jvm-ambiguous-package-warm-");
    await writeFiles(root, suite.files);
    for (const step of suite.steps) {
      await step.change(root);
      const { index } = await warmMatchingCold(warm, root);
      const probe = subset(suite.probe, step);
      const answers = await answersAt(root, await snapshotOf(root, index), probe);
      expect(answers, step.name).toEqual(await answersAt(root, await coldSnapshot(root), probe));
      expect(answers, step.name).toEqual(step.expected);
    }
  });

  it("answers like a cold build when a later process reads the disk cache alone", async () => {
    useTypeScriptEngine("the package of a Java or Kotlin file");
    const root = await roots.create("cg-jvm-ambiguous-package-reopened-");
    const cacheDir = await roots.create("cg-jvm-ambiguous-package-reopened-cache-");
    const options: BuildOptions = { cache: "disk", cacheDir, threads: 1, logLevel: "silent" };
    await writeFiles(root, suite.files);
    try {
      for (const step of suite.steps) {
        await step.change(root);
        await buildProjectIndexIncremental(root, options);
        closeDiskCacheDatabase(root, options);
        clearMemoryCache();
        const reopened = await buildProjectIndexIncremental(root, options);
        const probe = subset(suite.probe, step);
        const answers = await answersAt(root, await snapshotOf(root, reopened), probe);
        expect(answers, step.name).toEqual(await answersAt(root, await coldSnapshot(root), probe));
        expect(answers, step.name).toEqual(step.expected);
      }
    } finally {
      closeDiskCacheDatabase(root, options);
    }
  });
}

const ALL_DECLARATIONS = ["aGreet", "bGreet", "dGreet", "aGadget", "bGadget", "dGadget"] as const;

/**
 * `lib/A.kt` and `lib/B.kt` both declare `greet` and `Gadget` in package `lib`, so no import of either name binds, and
 * the uses in `app` may reach either declaration. `other/D.kt` declares them in another package, which only
 * `Control.kt` imports. `Alias.kt` imports `greet` under another name.
 */
const KOTLIN_FILES: Record<string, string> = {
  "lib/A.kt": "package lib\nfun greet() = 1\nclass Gadget\n",
  "lib/B.kt": "package lib\nfun greet() = 2\nclass Gadget\n",
  "other/D.kt": "package other\nfun greet() = 3\nclass Gadget\n",
  "app/Use.kt": "package app\nimport lib.greet\nimport lib.Gadget\nfun f(value: Gadget) = greet()\n",
  "app/Second.kt": "package app\nimport lib.greet\nfun g() = greet()\n",
  "app/Alias.kt": "package app\nimport lib.greet as hello\nfun h() = hello()\n",
  "app/Control.kt": "package app\nimport other.greet\nimport other.Gadget\nfun c(value: Gadget) = greet()\n",
};

const KOTLIN_PROBE: Probe = {
  uses: {
    greet: { file: "app/Use.kt", line: 4, token: "greet" },
    gadget: { file: "app/Use.kt", line: 4, token: "Gadget" },
    hello: { file: "app/Alias.kt", line: 3, token: "hello" },
    controlGreet: { file: "app/Control.kt", line: 4, token: "greet" },
    controlGadget: { file: "app/Control.kt", line: 4, token: "Gadget" },
  },
  declarations: {
    aGreet: { file: "lib/A.kt", line: 2, token: "greet" },
    bGreet: { file: "lib/B.kt", line: 2, token: "greet" },
    dGreet: { file: "other/D.kt", line: 2, token: "greet" },
    aGadget: { file: "lib/A.kt", line: 3, token: "Gadget" },
    bGadget: { file: "lib/B.kt", line: 3, token: "Gadget" },
    dGadget: { file: "other/D.kt", line: 3, token: "Gadget" },
  },
};

/** The decoy's answers: its package has one declarer, which `Control.kt` imports. */
const KOTLIN_DECOY = {
  dGreet: {
    coverage: "complete",
    sites: ["app/Control.kt:2:14", "app/Control.kt:4:24", "other/D.kt:2:5"],
    safe: true,
  },
  dGadget: {
    coverage: "complete",
    sites: ["app/Control.kt:3:14", "app/Control.kt:4:14", "other/D.kt:3:7"],
    safe: true,
  },
} satisfies Record<string, DeclarationAnswer>;

const KOTLIN_UNBOUND_GOTOS = {
  greet: "not_found",
  gadget: "not_found",
  hello: "not_found",
  controlGreet: "other/D.kt:2:5",
  controlGadget: "other/D.kt:3:7",
};

/** Two files declare each name: the importers bind neither, so neither declaration proves the uses are not its own. */
const KOTLIN_AMBIGUOUS: Answers = {
  gotos: KOTLIN_UNBOUND_GOTOS,
  declarations: {
    aGreet: {
      coverage: doubtedBy("app/Alias.kt", "app/Second.kt", "app/Use.kt"),
      sites: ["lib/A.kt:2:5"],
      safe: false,
    },
    bGreet: {
      coverage: doubtedBy("app/Alias.kt", "app/Second.kt", "app/Use.kt"),
      sites: ["lib/B.kt:2:5"],
      safe: false,
    },
    aGadget: { coverage: doubtedBy("app/Use.kt"), sites: ["lib/A.kt:3:7"], safe: false },
    bGadget: { coverage: doubtedBy("app/Use.kt"), sites: ["lib/B.kt:3:7"], safe: false },
    dGreet: { ...KOTLIN_DECOY.dGreet, ...unaccountedAt("app/Alias.kt:2:12") },
    dGadget: { ...KOTLIN_DECOY.dGadget, ...unaccountedAt("app/Use.kt:3:12") },
  },
};

/** `lib/B.kt` is gone: every import of `lib` binds `lib/A.kt`. */
const KOTLIN_BOUND: Answers = {
  gotos: { ...KOTLIN_UNBOUND_GOTOS, greet: "lib/A.kt:2:5", gadget: "lib/A.kt:3:7", hello: "lib/A.kt:2:5" },
  declarations: {
    aGreet: {
      coverage: "complete",
      sites: [
        "app/Alias.kt:2:12",
        "app/Alias.kt:2:21",
        "app/Alias.kt:3:11",
        "app/Second.kt:2:12",
        "app/Second.kt:3:11",
        "app/Use.kt:2:12",
        "app/Use.kt:4:24",
        "lib/A.kt:2:5",
      ],
      safe: true,
    },
    aGadget: { coverage: "complete", sites: ["app/Use.kt:3:12", "app/Use.kt:4:14", "lib/A.kt:3:7"], safe: true },
    ...KOTLIN_DECOY,
  },
};

/** Every importer of `lib` imports the decoy's package instead, so nothing imports the two declarations of `lib`. */
const KOTLIN_UNIMPORTED: Answers = {
  gotos: {
    greet: "other/D.kt:2:5",
    gadget: "other/D.kt:3:7",
    hello: "other/D.kt:2:5",
    controlGreet: "other/D.kt:2:5",
    controlGadget: "other/D.kt:3:7",
  },
  declarations: {
    aGreet: { coverage: "complete", sites: ["lib/A.kt:2:5"], safe: true },
    bGreet: { coverage: "complete", sites: ["lib/B.kt:2:5"], safe: true },
    aGadget: { coverage: "complete", sites: ["lib/A.kt:3:7"], safe: true },
    bGadget: { coverage: "complete", sites: ["lib/B.kt:3:7"], safe: true },
    dGreet: {
      coverage: "complete",
      sites: [
        "app/Alias.kt:2:14",
        "app/Alias.kt:2:23",
        "app/Alias.kt:3:11",
        "app/Control.kt:2:14",
        "app/Control.kt:4:24",
        "app/Second.kt:2:14",
        "app/Second.kt:3:11",
        "app/Use.kt:2:14",
        "app/Use.kt:4:24",
        "other/D.kt:2:5",
      ],
      safe: true,
    },
    dGadget: {
      coverage: "complete",
      sites: ["app/Control.kt:3:14", "app/Control.kt:4:14", "app/Use.kt:3:14", "app/Use.kt:4:14", "other/D.kt:3:7"],
      safe: true,
    },
  },
};

/** `lib/B.kt` declares the names in a package of its own: `lib` has one declarer again, and `third` is imported by no one. */
const KOTLIN_MOVED: Answers = {
  ...KOTLIN_BOUND,
  declarations: {
    ...KOTLIN_BOUND.declarations,
    bGreet: { coverage: "complete", sites: ["lib/B.kt:2:5"], safe: true },
    bGadget: { coverage: "complete", sites: ["lib/B.kt:3:7"], safe: true },
  },
};

/** The files that import `lib` in the Kotlin fixture, and the same files importing the decoy's package instead. */
const IMPORTERS = ["app/Use.kt", "app/Second.kt", "app/Alias.kt"] as const;
const IMPORTING_LIB = Object.fromEntries(IMPORTERS.map((file) => [file, KOTLIN_FILES[file]!]));
const IMPORTING_OTHER = Object.fromEntries(
  IMPORTERS.map((file) => [file, KOTLIN_FILES[file]!.replaceAll("import lib.", "import other.")]),
);

const KOTLIN_STEPS: readonly Step[] = [
  { name: "two declarers", change: async () => undefined, declarations: ALL_DECLARATIONS, expected: KOTLIN_AMBIGUOUS },
  {
    name: "the second declarer is deleted",
    change: async (root) => await fsp.rm(path.join(root, "lib/B.kt")),
    declarations: ["aGreet", "dGreet", "aGadget", "dGadget"],
    expected: KOTLIN_BOUND,
  },
  {
    name: "the second declarer is restored",
    change: async (root) => await writeFiles(root, { "lib/B.kt": KOTLIN_FILES["lib/B.kt"]! }),
    declarations: ALL_DECLARATIONS,
    expected: KOTLIN_AMBIGUOUS,
  },
  {
    name: "the importers import the decoy's package instead",
    change: async (root) => await writeFiles(root, IMPORTING_OTHER),
    declarations: ALL_DECLARATIONS,
    expected: KOTLIN_UNIMPORTED,
  },
  {
    name: "the importers import the ambiguous package again",
    change: async (root) => await writeFiles(root, IMPORTING_LIB),
    declarations: ALL_DECLARATIONS,
    expected: KOTLIN_AMBIGUOUS,
  },
  {
    name: "the second declarer moves to another package",
    change: async (root) => await writeFiles(root, { "lib/B.kt": "package third\nfun greet() = 2\nclass Gadget\n" }),
    declarations: ALL_DECLARATIONS,
    expected: KOTLIN_MOVED,
  },
  {
    name: "the second declarer returns to the package",
    change: async (root) => await writeFiles(root, { "lib/B.kt": KOTLIN_FILES["lib/B.kt"]! }),
    declarations: ALL_DECLARATIONS,
    expected: KOTLIN_AMBIGUOUS,
  },
];

describe("a Kotlin function and class that two files of one package declare", () => {
  it("makes the references of each declaration partial and its rename unsafe, naming the importers, in a cold build", async () => {
    useTypeScriptEngine("the package of a Java or Kotlin file");
    const root = await roots.create("cg-kotlin-ambiguous-package-");
    await writeFiles(root, KOTLIN_FILES);
    const answers = await answersAt(root, await coldSnapshot(root), KOTLIN_PROBE);
    // Only Control imports the decoys, but the unbound imports elsewhere still leave a doubt for each name.
    expect(answers).toEqual(KOTLIN_AMBIGUOUS);
  });

  it("keeps a name with one declarer, and a name nothing imports, complete and safe to rename", async () => {
    useTypeScriptEngine("a member of a known Java or Kotlin value");
    // `lib/B.kt` declares neither name: `lib.greet` and `lib.Gadget` have one declarer, which every importer binds.
    const single = await roots.create("cg-kotlin-single-declarer-");
    await writeFiles(single, { ...KOTLIN_FILES, "lib/B.kt": "package lib\nclass Other\n" });
    const bound = await answersAt(single, await coldSnapshot(single), {
      uses: {},
      declarations: { aGreet: KOTLIN_PROBE.declarations.aGreet!, aGadget: KOTLIN_PROBE.declarations.aGadget! },
    });
    expect(bound.declarations.aGreet).toMatchObject({ coverage: "complete", safe: true });
    expect(bound.declarations.aGadget).toMatchObject({ coverage: "complete", safe: true });
    expect(bound.declarations.aGreet?.sites).toContain("app/Use.kt:4:24");

    // Two files declare both names, and no file imports them.
    const unimported = await roots.create("cg-kotlin-unimported-declarers-");
    await writeFiles(unimported, {
      "lib/A.kt": KOTLIN_FILES["lib/A.kt"]!,
      "lib/B.kt": KOTLIN_FILES["lib/B.kt"]!,
      "other/D.kt": KOTLIN_FILES["other/D.kt"]!,
      "app/Control.kt": KOTLIN_FILES["app/Control.kt"]!,
    });
    const answers = await answersAt(unimported, await coldSnapshot(unimported), {
      uses: {},
      declarations: KOTLIN_PROBE.declarations,
    });
    for (const label of ["aGreet", "bGreet", "aGadget", "bGadget"]) {
      expect(answers.declarations[label], label).toMatchObject({ coverage: "complete", safe: true });
    }
  });

  declareWarmSteps({ files: KOTLIN_FILES, probe: KOTLIN_PROBE, steps: KOTLIN_STEPS });
});

describe("a Java class that two files of one package declare", () => {
  const FILES: Record<string, string> = {
    "lib/A.java": "package lib;\npublic class Gadget {}\n",
    "lib/B.java": "package lib;\npublic class Gadget {}\n",
    "other/D.java": "package other;\npublic class Gadget {}\n",
    "app/Use.java": "package app;\nimport lib.Gadget;\nclass Use { Gadget value; }\n",
    "app/Second.java": "package app;\nimport lib.Gadget;\nclass Second { Gadget value; }\n",
    "app/Control.java": "package app;\nimport other.Gadget;\nclass Control { Gadget value; }\n",
  };
  const PROBE: Probe = {
    uses: {
      gadget: { file: "app/Use.java", line: 3, token: "Gadget" },
      controlGadget: { file: "app/Control.java", line: 3, token: "Gadget" },
    },
    declarations: {
      aGadget: { file: "lib/A.java", line: 2, token: "Gadget" },
      bGadget: { file: "lib/B.java", line: 2, token: "Gadget" },
      dGadget: { file: "other/D.java", line: 2, token: "Gadget" },
    },
  };
  const DECOY = {
    dGadget: {
      coverage: "complete",
      sites: ["app/Control.java:2:14", "app/Control.java:3:17", "other/D.java:2:14"],
      safe: true,
    },
  } satisfies Record<string, DeclarationAnswer>;
  const AMBIGUOUS: Answers = {
    gotos: { gadget: "not_found", controlGadget: "other/D.java:2:14" },
    declarations: {
      aGadget: { coverage: doubtedBy("app/Second.java", "app/Use.java"), sites: ["lib/A.java:2:14"], safe: false },
      bGadget: { coverage: doubtedBy("app/Second.java", "app/Use.java"), sites: ["lib/B.java:2:14"], safe: false },
      dGadget: { ...DECOY.dGadget, ...unaccountedAt("app/Second.java:2:12") },
    },
  };
  const BOUND: Answers = {
    gotos: { gadget: "lib/A.java:2:14", controlGadget: "other/D.java:2:14" },
    declarations: {
      aGadget: {
        coverage: "complete",
        sites: [
          "app/Second.java:2:12",
          "app/Second.java:3:16",
          "app/Use.java:2:12",
          "app/Use.java:3:13",
          "lib/A.java:2:14",
        ],
        safe: true,
      },
      ...DECOY,
    },
  };
  const JAVA_IMPORTERS = ["app/Use.java", "app/Second.java"] as const;
  const STEPS: readonly Step[] = [
    {
      name: "two declarers",
      change: async () => undefined,
      declarations: ["aGadget", "bGadget", "dGadget"],
      expected: AMBIGUOUS,
    },
    {
      name: "the second declarer is deleted",
      change: async (root) => await fsp.rm(path.join(root, "lib/B.java")),
      declarations: ["aGadget", "dGadget"],
      expected: BOUND,
    },
    {
      name: "the second declarer is restored",
      change: async (root) => await writeFiles(root, { "lib/B.java": FILES["lib/B.java"]! }),
      declarations: ["aGadget", "bGadget", "dGadget"],
      expected: AMBIGUOUS,
    },
    {
      name: "the importers import the decoy's package instead",
      change: async (root) =>
        await writeFiles(
          root,
          Object.fromEntries(
            JAVA_IMPORTERS.map((file) => [file, FILES[file]!.replace("import lib.Gadget;", "import other.Gadget;")]),
          ),
        ),
      declarations: ["aGadget", "bGadget", "dGadget"],
      expected: {
        gotos: { gadget: "other/D.java:2:14", controlGadget: "other/D.java:2:14" },
        declarations: {
          aGadget: { coverage: "complete", sites: ["lib/A.java:2:14"], safe: true },
          bGadget: { coverage: "complete", sites: ["lib/B.java:2:14"], safe: true },
          dGadget: {
            coverage: "complete",
            sites: [
              "app/Control.java:2:14",
              "app/Control.java:3:17",
              "app/Second.java:2:14",
              "app/Second.java:3:16",
              "app/Use.java:2:14",
              "app/Use.java:3:13",
              "other/D.java:2:14",
            ],
            safe: true,
          },
        },
      },
    },
    {
      name: "the importers import the ambiguous package again",
      change: async (root) =>
        await writeFiles(root, Object.fromEntries(JAVA_IMPORTERS.map((file) => [file, FILES[file]!]))),
      declarations: ["aGadget", "bGadget", "dGadget"],
      expected: AMBIGUOUS,
    },
  ];

  it("keeps the exact sites while marking both unbound declarations and the decoy unsafe", async () => {
    useTypeScriptEngine("the package of a Java or Kotlin file");
    const root = await roots.create("cg-java-ambiguous-package-");
    await writeFiles(root, FILES);
    expect(await answersAt(root, await coldSnapshot(root), PROBE)).toEqual(AMBIGUOUS);
  });

  it("names a file that imports a member of the class statically, which two declarations of the class may own", async () => {
    useTypeScriptEngine("the package of a Java or Kotlin file");
    const root = await roots.create("cg-java-ambiguous-static-import-");
    const withMember = (pkg: string) =>
      `package ${pkg};\npublic class Gadget { public static int make() { return 1; } }\n`;
    await writeFiles(root, {
      "lib/A.java": withMember("lib"),
      "lib/B.java": withMember("lib"),
      "other/D.java": withMember("other"),
      "app/Static.java": "package app;\nimport static lib.Gadget.make;\nclass Static { int x = make(); }\n",
    });
    const answers = await answersAt(root, await coldSnapshot(root), { uses: {}, declarations: PROBE.declarations });
    // The import also leaves its use of `make` unproven, so the class has a second reason beside the unbound import.
    for (const label of ["aGadget", "bGadget"]) {
      expect(answers.declarations[label]?.coverage, label).toMatch(
        /^partial .*unresolved_import.*: app\/Static\.java$/,
      );
      expect(answers.declarations[label]?.safe, label).toBe(false);
    }
    expect(answers.declarations.dGadget).toMatchObject(unaccountedAt("app/Static.java:2:19"));
  });

  declareWarmSteps({ files: FILES, probe: PROBE, steps: STEPS });
});

describe("what a Java and a Kotlin importer can name", () => {
  const PROBE: Probe = {
    uses: {
      kotlin: { file: "app/KUse.kt", line: 3, token: "Widget" },
      java: { file: "app/JUse.java", line: 3, token: "Widget" },
    },
    declarations: {
      kotlinClass: { file: "lib/Widget.kt", line: 2, token: "Widget" },
      factory: { file: "lib/WidgetFactory.kt", line: 2, token: "Widget" },
      decoy: { file: "other/Widget.kt", line: 2, token: "Widget" },
    },
  };

  /**
   * `Widget` is a class in `lib/Widget.kt` and a function in `lib/WidgetFactory.kt`, and `other/Widget.kt` declares a
   * class of that name in another package. The Kotlin file calls `Widget(1)` and the Java file constructs `new Widget()`,
   * each beside an import of `lib.Widget`.
   */
  const CLASS_FACTORY_FILES: Record<string, string> = {
    "lib/Widget.kt": "package lib\nclass Widget\n",
    "lib/WidgetFactory.kt": "package lib\nfun Widget(size: Int): Widget = Widget()\n",
    "other/Widget.kt": "package other\nclass Widget(val n: Int)\n",
    "app/KUse.kt": "package app\nimport lib.Widget\nfun k(w: Widget): Widget = Widget(1)\n",
    "app/JUse.java": "package app;\nimport lib.Widget;\nclass JUse { Widget j() { return new Widget(); } }\n",
    "app/Control.kt": "package app\nimport other.Widget\nfun control(w: Widget): Widget = Widget(2)\n",
  };
  const CLASS_FACTORY_PROBE: Probe = {
    uses: {
      kotlinCall: { file: "app/KUse.kt", line: 3, token: "Widget(1)" },
      kotlinType: { file: "app/KUse.kt", line: 3, token: "Widget" },
      javaConstruction: { file: "app/JUse.java", line: 3, token: "Widget()" },
      javaType: { file: "app/JUse.java", line: 3, token: "Widget" },
      controlCall: { file: "app/Control.kt", line: 3, token: "Widget(2)" },
    },
    declarations: PROBE.declarations,
    edges: true,
  };
  /**
   * The Kotlin import names the class and the function, so it binds neither and the call stays unresolved, with no call
   * edge. The Java import names a type, the class, which the construction keeps with its instantiates edge. The decoy keeps
   * its own call, edge and safe rename.
   */
  const CLASS_FACTORY: Answers = {
    gotos: {
      kotlinCall: "not_found",
      kotlinType: "not_found",
      javaConstruction: "lib/Widget.kt:2:7",
      javaType: "lib/Widget.kt:2:7",
      controlCall: "other/Widget.kt:2:7",
    },
    declarations: {
      kotlinClass: {
        coverage: doubtedBy("app/KUse.kt"),
        sites: [
          "app/JUse.java:2:12",
          "app/JUse.java:3:14",
          "app/JUse.java:3:38",
          "lib/Widget.kt:2:7",
          "lib/WidgetFactory.kt:2:24",
        ],
        safe: false,
      },
      factory: {
        coverage: doubtedBy("app/KUse.kt"),
        sites: ["lib/WidgetFactory.kt:2:33", "lib/WidgetFactory.kt:2:5"],
        safe: false,
      },
      decoy: {
        ...unaccountedAt("app/KUse.kt:2:12"),
        sites: [
          "app/Control.kt:2:14",
          "app/Control.kt:3:16",
          "app/Control.kt:3:25",
          "app/Control.kt:3:34",
          "other/Widget.kt:2:7",
        ],
      },
    },
    edges: [
      "calls app/Control.kt:control -> other/Widget.kt:Widget @app/Control.kt:3:34",
      "calls lib/WidgetFactory.kt:Widget -> lib/WidgetFactory.kt:Widget @lib/WidgetFactory.kt:2:33",
      "instantiates app/JUse.java:j -> lib/Widget.kt:Widget @app/JUse.java:3:38",
    ],
  };

  it("counts a Kotlin function beside its class for a Kotlin importer only, as a Java import names a type", async () => {
    useTypeScriptEngine("the package of a Java or Kotlin file");
    const root = await roots.create("cg-kotlin-factory-beside-class-");
    await writeFiles(root, CLASS_FACTORY_FILES);
    expect(await answersAt(root, await coldSnapshot(root), CLASS_FACTORY_PROBE)).toEqual(CLASS_FACTORY);
  });

  declareWarmSteps({
    files: CLASS_FACTORY_FILES,
    probe: CLASS_FACTORY_PROBE,
    steps: [
      {
        name: "a Kotlin call and a Java construction",
        change: async () => undefined,
        declarations: ["kotlinClass", "factory", "decoy"],
        expected: CLASS_FACTORY,
      },
    ],
  });

  it("counts a Java class and a Kotlin class of one name for importers of both languages", async () => {
    useTypeScriptEngine("the package of a Java or Kotlin file");
    const root = await roots.create("cg-java-kotlin-same-class-");
    await writeFiles(root, {
      "lib/Widget.java": "package lib;\npublic class Widget {}\n",
      "lib/Widget.kt": "package lib\nclass Widget\n",
      "app/JUse.java": "package app;\nimport lib.Widget;\nclass JUse { Widget w; }\n",
      "app/KUse.kt": "package app\nimport lib.Widget\nfun k(w: Widget) = w\n",
    });
    const probe: Probe = {
      uses: PROBE.uses,
      declarations: {
        javaClass: { file: "lib/Widget.java", line: 2, token: "Widget" },
        kotlinClass: { file: "lib/Widget.kt", line: 2, token: "Widget" },
      },
    };
    const answers = await answersAt(root, await coldSnapshot(root), probe);
    for (const label of ["javaClass", "kotlinClass"]) {
      expect(answers.declarations[label], label).toMatchObject({
        coverage: doubtedBy("app/JUse.java", "app/KUse.kt"),
        safe: false,
      });
    }
  });
});

/**
 * The declarers of `lib.greet` and `lib.Gadget` are `lib/A.kt` and `lib/B.kt`. `lib/Peer.kt` names both from their own
 * package without an import, so goto binds neither, and `lib/Quiet.kt` is a file of the package that names neither.
 */
const PEER_KOTLIN_FILES: Record<string, string> = {
  "lib/A.kt": KOTLIN_FILES["lib/A.kt"]!,
  "lib/B.kt": KOTLIN_FILES["lib/B.kt"]!,
  "lib/Peer.kt": "package lib\nfun peer(value: Gadget) = greet()\n",
  "lib/Quiet.kt": "package lib\nfun quiet() = 0\n",
  "other/D.kt": KOTLIN_FILES["other/D.kt"]!,
  "app/Control.kt": KOTLIN_FILES["app/Control.kt"]!,
};

const PEER_KOTLIN_PROBE: Probe = {
  uses: {
    peerGreet: { file: "lib/Peer.kt", line: 2, token: "greet" },
    peerGadget: { file: "lib/Peer.kt", line: 2, token: "Gadget" },
    controlGreet: KOTLIN_PROBE.uses.controlGreet!,
    controlGadget: KOTLIN_PROBE.uses.controlGadget!,
  },
  declarations: KOTLIN_PROBE.declarations,
};

const PEER_KOTLIN_AMBIGUOUS: Answers = {
  gotos: {
    peerGreet: "not_found",
    peerGadget: "not_found",
    controlGreet: "other/D.kt:2:5",
    controlGadget: "other/D.kt:3:7",
  },
  declarations: {
    aGreet: { coverage: doubtedBy("lib/Peer.kt"), sites: ["lib/A.kt:2:5"], safe: false },
    bGreet: { coverage: doubtedBy("lib/Peer.kt"), sites: ["lib/B.kt:2:5"], safe: false },
    aGadget: { coverage: doubtedBy("lib/Peer.kt"), sites: ["lib/A.kt:3:7"], safe: false },
    bGadget: { coverage: doubtedBy("lib/Peer.kt"), sites: ["lib/B.kt:3:7"], safe: false },
    dGreet: { ...KOTLIN_DECOY.dGreet, ...unaccountedAt("lib/Peer.kt:2:27") },
    dGadget: { ...KOTLIN_DECOY.dGadget, ...unaccountedAt("lib/Peer.kt:2:17") },
  },
};

/** `lib/B.kt` is gone: the peer binds `lib/A.kt`. */
const PEER_KOTLIN_BOUND: Answers = {
  gotos: {
    peerGreet: "lib/A.kt:2:5",
    peerGadget: "lib/A.kt:3:7",
    controlGreet: "other/D.kt:2:5",
    controlGadget: "other/D.kt:3:7",
  },
  declarations: {
    aGreet: { coverage: "complete", sites: ["lib/A.kt:2:5", "lib/Peer.kt:2:27"], safe: true },
    aGadget: { coverage: "complete", sites: ["lib/A.kt:3:7", "lib/Peer.kt:2:17"], safe: true },
    ...KOTLIN_DECOY,
  },
};

/** Two declarers, but no file of the package names either name. */
const PEER_KOTLIN_UNNAMED: Answers = {
  gotos: { controlGreet: "other/D.kt:2:5", controlGadget: "other/D.kt:3:7" },
  declarations: {
    aGreet: { coverage: "complete", sites: ["lib/A.kt:2:5"], safe: true },
    bGreet: { coverage: "complete", sites: ["lib/B.kt:2:5"], safe: true },
    aGadget: { coverage: "complete", sites: ["lib/A.kt:3:7"], safe: true },
    bGadget: { coverage: "complete", sites: ["lib/B.kt:3:7"], safe: true },
    ...KOTLIN_DECOY,
  },
};

const PEER_KOTLIN_STEPS: readonly Step[] = [
  {
    name: "two declarers",
    change: async () => undefined,
    declarations: ALL_DECLARATIONS,
    expected: PEER_KOTLIN_AMBIGUOUS,
  },
  {
    name: "the second declarer is deleted",
    change: async (root) => await fsp.rm(path.join(root, "lib/B.kt")),
    declarations: ["aGreet", "dGreet", "aGadget", "dGadget"],
    expected: PEER_KOTLIN_BOUND,
  },
  {
    name: "the second declarer is restored",
    change: async (root) => await writeFiles(root, { "lib/B.kt": PEER_KOTLIN_FILES["lib/B.kt"]! }),
    declarations: ALL_DECLARATIONS,
    expected: PEER_KOTLIN_AMBIGUOUS,
  },
  {
    name: "the peer stops naming the declarations",
    change: async (root) => await writeFiles(root, { "lib/Peer.kt": "package lib\nfun peer() = 0\n" }),
    uses: ["controlGreet", "controlGadget"],
    declarations: ALL_DECLARATIONS,
    expected: PEER_KOTLIN_UNNAMED,
  },
  {
    name: "the peer names the declarations again",
    change: async (root) => await writeFiles(root, { "lib/Peer.kt": PEER_KOTLIN_FILES["lib/Peer.kt"]! }),
    declarations: ALL_DECLARATIONS,
    expected: PEER_KOTLIN_AMBIGUOUS,
  },
];

describe("a Kotlin name that two files of one package declare, used from the package without an import", () => {
  it("makes the references partial and the rename unsafe, naming only the file that may use the name", async () => {
    useTypeScriptEngine("the package of a Java or Kotlin file");
    const root = await roots.create("cg-kotlin-ambiguous-peer-");
    await writeFiles(root, PEER_KOTLIN_FILES);
    // `lib/Quiet.kt` shares the package and names neither declaration, and the decoy's package has one declarer.
    expect(await answersAt(root, await coldSnapshot(root), PEER_KOTLIN_PROBE)).toEqual(PEER_KOTLIN_AMBIGUOUS);
  });

  declareWarmSteps({ files: PEER_KOTLIN_FILES, probe: PEER_KOTLIN_PROBE, steps: PEER_KOTLIN_STEPS });
});

describe("a Java class that two files of one package declare, used from the package without an import", () => {
  const FILES: Record<string, string> = {
    "lib/A.java": "package lib;\npublic class Gadget {}\n",
    "lib/B.java": "package lib;\npublic class Gadget {}\n",
    "lib/Peer.java": "package lib;\nclass Peer { Gadget value; }\n",
    "lib/Quiet.java": "package lib;\nclass Quiet { int count; }\n",
    "other/D.java": "package other;\npublic class Gadget {}\n",
    "app/Control.java": "package app;\nimport other.Gadget;\nclass Control { Gadget value; }\n",
  };
  const PROBE: Probe = {
    uses: {
      peer: { file: "lib/Peer.java", line: 2, token: "Gadget" },
      controlGadget: { file: "app/Control.java", line: 3, token: "Gadget" },
    },
    declarations: {
      aGadget: { file: "lib/A.java", line: 2, token: "Gadget" },
      bGadget: { file: "lib/B.java", line: 2, token: "Gadget" },
      dGadget: { file: "other/D.java", line: 2, token: "Gadget" },
    },
  };
  const DECOY: DeclarationAnswer = {
    coverage: "complete",
    sites: ["app/Control.java:2:14", "app/Control.java:3:17", "other/D.java:2:14"],
    safe: true,
  };
  const AMBIGUOUS: Answers = {
    gotos: { peer: "not_found", controlGadget: "other/D.java:2:14" },
    declarations: {
      aGadget: { coverage: doubtedBy("lib/Peer.java"), sites: ["lib/A.java:2:14"], safe: false },
      bGadget: { coverage: doubtedBy("lib/Peer.java"), sites: ["lib/B.java:2:14"], safe: false },
      dGadget: { ...DECOY, ...unaccountedAt("lib/Peer.java:2:14") },
    },
  };
  const STEPS: readonly Step[] = [
    {
      name: "two declarers",
      change: async () => undefined,
      declarations: ["aGadget", "bGadget", "dGadget"],
      expected: AMBIGUOUS,
    },
    {
      name: "the second declarer is deleted",
      change: async (root) => await fsp.rm(path.join(root, "lib/B.java")),
      declarations: ["aGadget", "dGadget"],
      expected: {
        gotos: { peer: "lib/A.java:2:14", controlGadget: "other/D.java:2:14" },
        declarations: {
          aGadget: { coverage: "complete", sites: ["lib/A.java:2:14", "lib/Peer.java:2:14"], safe: true },
          dGadget: DECOY,
        },
      },
    },
    {
      name: "the second declarer is restored",
      change: async (root) => await writeFiles(root, { "lib/B.java": FILES["lib/B.java"]! }),
      declarations: ["aGadget", "bGadget", "dGadget"],
      expected: AMBIGUOUS,
    },
    {
      name: "the peer stops naming the class",
      change: async (root) => await writeFiles(root, { "lib/Peer.java": "package lib;\nclass Peer { int count; }\n" }),
      uses: ["controlGadget"],
      declarations: ["aGadget", "bGadget", "dGadget"],
      expected: {
        gotos: { controlGadget: "other/D.java:2:14" },
        declarations: {
          aGadget: { coverage: "complete", sites: ["lib/A.java:2:14"], safe: true },
          bGadget: { coverage: "complete", sites: ["lib/B.java:2:14"], safe: true },
          dGadget: DECOY,
        },
      },
    },
    {
      name: "the peer names the class again",
      change: async (root) => await writeFiles(root, { "lib/Peer.java": FILES["lib/Peer.java"]! }),
      declarations: ["aGadget", "bGadget", "dGadget"],
      expected: AMBIGUOUS,
    },
  ];

  it("makes the references partial and the rename unsafe, naming only the file that may use the class", async () => {
    useTypeScriptEngine("the package of a Java or Kotlin file");
    const root = await roots.create("cg-java-ambiguous-peer-");
    await writeFiles(root, FILES);
    // `lib/Quiet.java` shares the package and names no `Gadget`, and the decoy's package has one declarer.
    expect(await answersAt(root, await coldSnapshot(root), PROBE)).toEqual(AMBIGUOUS);
  });

  declareWarmSteps({ files: FILES, probe: PROBE, steps: STEPS });
});

/**
 * `star/Star.kt` imports every name of `lib` and uses both, which no import of either name binds. `star/Quiet.kt` imports
 * `lib` and names neither, and `star/Other.kt` imports the decoy's package and uses its `greet`.
 */
const STAR_KOTLIN_FILES: Record<string, string> = {
  "lib/A.kt": KOTLIN_FILES["lib/A.kt"]!,
  "lib/B.kt": KOTLIN_FILES["lib/B.kt"]!,
  "star/Star.kt": "package star\nimport lib.*\nfun s(value: Gadget) = greet()\n",
  "star/Quiet.kt": "package star\nimport lib.*\nfun quiet() = 0\n",
  "star/Other.kt": "package star\nimport other.*\nfun o() = greet()\n",
  "other/D.kt": KOTLIN_FILES["other/D.kt"]!,
  "app/Control.kt": KOTLIN_FILES["app/Control.kt"]!,
};

const STAR_KOTLIN_PROBE: Probe = {
  uses: {
    starGreet: { file: "star/Star.kt", line: 3, token: "greet" },
    starGadget: { file: "star/Star.kt", line: 3, token: "Gadget" },
    otherGreet: { file: "star/Other.kt", line: 3, token: "greet" },
    controlGreet: KOTLIN_PROBE.uses.controlGreet!,
    controlGadget: KOTLIN_PROBE.uses.controlGadget!,
  },
  declarations: KOTLIN_PROBE.declarations,
};

/** A use through a star import leaves the rename of the name it reaches unsafe, so the decoy's `greet` stays unsafe. */
const STAR_KOTLIN_DECOY = {
  dGreet: {
    coverage: "complete",
    sites: ["app/Control.kt:2:14", "app/Control.kt:4:24", "other/D.kt:2:5", "star/Other.kt:3:11"],
    safe: false,
  },
  dGadget: KOTLIN_DECOY.dGadget,
} satisfies Record<string, DeclarationAnswer>;

const STAR_KOTLIN_UNBOUND_GOTOS = {
  otherGreet: "other/D.kt:2:5",
  controlGreet: "other/D.kt:2:5",
  controlGadget: "other/D.kt:3:7",
};

const STAR_KOTLIN_AMBIGUOUS: Answers = {
  gotos: { ...STAR_KOTLIN_UNBOUND_GOTOS, starGreet: "not_found", starGadget: "not_found" },
  declarations: {
    aGreet: { coverage: doubtedBy("star/Star.kt"), sites: ["lib/A.kt:2:5"], safe: false },
    bGreet: { coverage: doubtedBy("star/Star.kt"), sites: ["lib/B.kt:2:5"], safe: false },
    aGadget: { coverage: doubtedBy("star/Star.kt"), sites: ["lib/A.kt:3:7"], safe: false },
    bGadget: { coverage: doubtedBy("star/Star.kt"), sites: ["lib/B.kt:3:7"], safe: false },
    dGreet: { ...STAR_KOTLIN_DECOY.dGreet, ...unaccountedAt("star/Star.kt:3:24") },
    dGadget: { ...STAR_KOTLIN_DECOY.dGadget, ...unaccountedAt("star/Star.kt:3:14") },
  },
};

/** `lib/B.kt` is gone: the star import binds `lib/A.kt`. */
const STAR_KOTLIN_BOUND: Answers = {
  gotos: { ...STAR_KOTLIN_UNBOUND_GOTOS, starGreet: "lib/A.kt:2:5", starGadget: "lib/A.kt:3:7" },
  declarations: {
    aGreet: { coverage: "complete", sites: ["lib/A.kt:2:5", "star/Star.kt:3:24"], safe: false },
    aGadget: { coverage: "complete", sites: ["lib/A.kt:3:7", "star/Star.kt:3:14"], safe: false },
    ...STAR_KOTLIN_DECOY,
  },
};

/** `star/Star.kt` imports the decoy's package instead, so no file imports the two declarations of `lib` in full. */
const STAR_KOTLIN_SWITCHED: Answers = {
  gotos: { ...STAR_KOTLIN_UNBOUND_GOTOS, starGreet: "other/D.kt:2:5", starGadget: "other/D.kt:3:7" },
  declarations: {
    aGreet: { coverage: "complete", sites: ["lib/A.kt:2:5"], safe: true },
    bGreet: { coverage: "complete", sites: ["lib/B.kt:2:5"], safe: true },
    aGadget: { coverage: "complete", sites: ["lib/A.kt:3:7"], safe: true },
    bGadget: { coverage: "complete", sites: ["lib/B.kt:3:7"], safe: true },
    dGreet: {
      coverage: "complete",
      sites: [
        "app/Control.kt:2:14",
        "app/Control.kt:4:24",
        "other/D.kt:2:5",
        "star/Other.kt:3:11",
        "star/Star.kt:3:24",
      ],
      safe: false,
    },
    dGadget: {
      coverage: "complete",
      sites: ["app/Control.kt:3:14", "app/Control.kt:4:14", "other/D.kt:3:7", "star/Star.kt:3:14"],
      safe: false,
    },
  },
};

const STAR_KOTLIN_STEPS: readonly Step[] = [
  {
    name: "two declarers",
    change: async () => undefined,
    declarations: ALL_DECLARATIONS,
    expected: STAR_KOTLIN_AMBIGUOUS,
  },
  {
    name: "the second declarer is deleted",
    change: async (root) => await fsp.rm(path.join(root, "lib/B.kt")),
    declarations: ["aGreet", "dGreet", "aGadget", "dGadget"],
    expected: STAR_KOTLIN_BOUND,
  },
  {
    name: "the second declarer is restored",
    change: async (root) => await writeFiles(root, { "lib/B.kt": STAR_KOTLIN_FILES["lib/B.kt"]! }),
    declarations: ALL_DECLARATIONS,
    expected: STAR_KOTLIN_AMBIGUOUS,
  },
  {
    name: "the importer imports the decoy's package instead",
    change: async (root) =>
      await writeFiles(root, { "star/Star.kt": "package star\nimport other.*\nfun s(value: Gadget) = greet()\n" }),
    declarations: ALL_DECLARATIONS,
    expected: STAR_KOTLIN_SWITCHED,
  },
  {
    name: "the importer imports the ambiguous package again",
    change: async (root) => await writeFiles(root, { "star/Star.kt": STAR_KOTLIN_FILES["star/Star.kt"]! }),
    declarations: ALL_DECLARATIONS,
    expected: STAR_KOTLIN_AMBIGUOUS,
  },
];

describe("a Kotlin name that two files of one package declare, used through a star import of the package", () => {
  it("makes the references partial and the rename unsafe, naming only the star importer that may use the name", async () => {
    useTypeScriptEngine("the package of a Java or Kotlin file");
    const root = await roots.create("cg-kotlin-ambiguous-star-");
    await writeFiles(root, STAR_KOTLIN_FILES);
    // `star/Quiet.kt` imports `lib` and names neither declaration, and `star/Other.kt` imports the decoy's package.
    expect(await answersAt(root, await coldSnapshot(root), STAR_KOTLIN_PROBE)).toEqual(STAR_KOTLIN_AMBIGUOUS);
  });

  declareWarmSteps({ files: STAR_KOTLIN_FILES, probe: STAR_KOTLIN_PROBE, steps: STAR_KOTLIN_STEPS });
});

describe("a Java class that two files of one package declare, used through a star import of the package", () => {
  const FILES: Record<string, string> = {
    "lib/A.java": "package lib;\npublic class Gadget {}\n",
    "lib/B.java": "package lib;\npublic class Gadget {}\n",
    "star/Star.java": "package star;\nimport lib.*;\nclass Star { Gadget value; }\n",
    "star/Quiet.java": "package star;\nimport lib.*;\nclass StarQuiet { int count; }\n",
    "star/Other.java": "package star;\nimport other.*;\nclass StarOther { Gadget value; }\n",
    "other/D.java": "package other;\npublic class Gadget {}\n",
    "app/Control.java": "package app;\nimport other.Gadget;\nclass Control { Gadget value; }\n",
  };
  const PROBE: Probe = {
    uses: {
      star: { file: "star/Star.java", line: 3, token: "Gadget" },
      other: { file: "star/Other.java", line: 3, token: "Gadget" },
      controlGadget: { file: "app/Control.java", line: 3, token: "Gadget" },
    },
    declarations: {
      aGadget: { file: "lib/A.java", line: 2, token: "Gadget" },
      bGadget: { file: "lib/B.java", line: 2, token: "Gadget" },
      dGadget: { file: "other/D.java", line: 2, token: "Gadget" },
    },
  };
  /** The decoy's `Gadget` is used through a star import, which leaves its rename unsafe. */
  const DECOY: DeclarationAnswer = {
    coverage: "complete",
    sites: ["app/Control.java:2:14", "app/Control.java:3:17", "other/D.java:2:14", "star/Other.java:3:19"],
    safe: false,
  };
  const AMBIGUOUS: Answers = {
    gotos: { star: "not_found", other: "other/D.java:2:14", controlGadget: "other/D.java:2:14" },
    declarations: {
      aGadget: { coverage: doubtedBy("star/Star.java"), sites: ["lib/A.java:2:14"], safe: false },
      bGadget: { coverage: doubtedBy("star/Star.java"), sites: ["lib/B.java:2:14"], safe: false },
      dGadget: { ...DECOY, ...unaccountedAt("star/Star.java:3:14") },
    },
  };
  const STEPS: readonly Step[] = [
    {
      name: "two declarers",
      change: async () => undefined,
      declarations: ["aGadget", "bGadget", "dGadget"],
      expected: AMBIGUOUS,
    },
    {
      name: "the second declarer is deleted",
      change: async (root) => await fsp.rm(path.join(root, "lib/B.java")),
      declarations: ["aGadget", "dGadget"],
      expected: {
        gotos: { star: "lib/A.java:2:14", other: "other/D.java:2:14", controlGadget: "other/D.java:2:14" },
        declarations: {
          aGadget: { coverage: "complete", sites: ["lib/A.java:2:14", "star/Star.java:3:14"], safe: false },
          dGadget: DECOY,
        },
      },
    },
    {
      name: "the second declarer is restored",
      change: async (root) => await writeFiles(root, { "lib/B.java": FILES["lib/B.java"]! }),
      declarations: ["aGadget", "bGadget", "dGadget"],
      expected: AMBIGUOUS,
    },
    {
      name: "the importer imports the decoy's package instead",
      change: async (root) =>
        await writeFiles(root, { "star/Star.java": "package star;\nimport other.*;\nclass Star { Gadget value; }\n" }),
      declarations: ["aGadget", "bGadget", "dGadget"],
      expected: {
        gotos: { star: "other/D.java:2:14", other: "other/D.java:2:14", controlGadget: "other/D.java:2:14" },
        declarations: {
          aGadget: { coverage: "complete", sites: ["lib/A.java:2:14"], safe: true },
          bGadget: { coverage: "complete", sites: ["lib/B.java:2:14"], safe: true },
          dGadget: { ...DECOY, sites: [...DECOY.sites, "star/Star.java:3:14"].sort() },
        },
      },
    },
    {
      name: "the importer imports the ambiguous package again",
      change: async (root) => await writeFiles(root, { "star/Star.java": FILES["star/Star.java"]! }),
      declarations: ["aGadget", "bGadget", "dGadget"],
      expected: AMBIGUOUS,
    },
  ];

  it("makes the references partial and the rename unsafe, naming only the star importer that may use the class", async () => {
    useTypeScriptEngine("the package of a Java or Kotlin file");
    const root = await roots.create("cg-java-ambiguous-star-");
    await writeFiles(root, FILES);
    // `star/Quiet.java` imports `lib` and names no `Gadget`, and `star/Other.java` imports the decoy's package.
    expect(await answersAt(root, await coldSnapshot(root), PROBE)).toEqual(AMBIGUOUS);
  });

  declareWarmSteps({ files: FILES, probe: PROBE, steps: STEPS });
});

/**
 * A Kotlin source of 170 declarations whose Bloom filter holds the Java escape marker by chance, because a filter sized
 * for its identifiers answers about 1% of the tokens it never saw. It spells neither `readLines` nor `writeEnv`.
 */
function collidingKotlinSource(): string {
  const declarations = Array.from({ length: 170 }, (_, position) => `  val c1fx${position.toString(36)} = 0`);
  return `package okio.samples\n\nfun explore() {\n${declarations.join("\n")}\n}\n`;
}

describe("a package file whose Bloom filter holds the Java marker by chance", () => {
  it("leaves two Kotlin declarations that no file uses complete and safe to rename", async () => {
    useTypeScriptEngine("the package of a Java or Kotlin file");
    const root = await roots.create("cg-kotlin-marker-collision-");
    await writeFiles(root, {
      "samples/WriteFile.kt": "package okio.samples\n\nfun writeEnv(path: String) {}\n",
      "samples/WriteJavaIoFile.kt": "package okio.samples\n\nfun writeEnv(file: Int) {}\n",
      "samples/ExploreCharsets.kt": collidingKotlinSource(),
    });
    const snapshot = await coldSnapshot(root);
    // Kotlin records no escape marker, so the filter's answer for it is a collision, as for okio's ExploreCharsets.kt.
    // If the filter's layout changes, this fixture needs another seed: change `c1f` until the marker answers again.
    const filter = snapshot.index.bloomFilters?.get(path.join(root, "samples/ExploreCharsets.kt"));
    expect(filter?.mightContain(JAVA_UNICODE_ESCAPE_BLOOM_TOKEN)).toBe(true);
    expect(filter?.mightContain("writeEnv")).toBe(false);
    const answers = await answersAt(root, snapshot, {
      uses: {},
      declarations: {
        byPath: { file: "samples/WriteFile.kt", line: 3, token: "writeEnv" },
        byFile: { file: "samples/WriteJavaIoFile.kt", line: 3, token: "writeEnv" },
      },
    });
    expect(answers.declarations).toEqual({
      byPath: { coverage: "complete", sites: ["samples/WriteFile.kt:3:5"], safe: true },
      byFile: { coverage: "complete", sites: ["samples/WriteJavaIoFile.kt:3:5"], safe: true },
    });
  });
});

/**
 * `worker` is an extension of `Module` in one file and of `Scope` in another, as Koin declares `Module.worker` and
 * `ScopeDSL.worker`. Their peers in the package call it on the receiver they extend, which binds each call to one of them.
 */
describe("a Kotlin name that two files of one package declare as extensions of two receivers", () => {
  const FILES: Record<string, string> = {
    "lib/ModuleExt.kt": "package lib\nclass Module\nclass Scope\nfun Module.worker(n: Int): Int = n\n",
    "lib/ScopeExt.kt": "package lib\nfun Scope.worker(n: Int): Int = n + 1\n",
    "lib/WorkerOf.kt": "package lib\nfun Module.build(): Int = worker(1) + worker(2)\n",
    "lib/ScopeWorkerOf.kt": "package lib\nfun Scope.make(): Int = worker(3)\n",
    "lib/Quiet.kt": "package lib\nfun quiet(): Int = 0\n",
    "other/Decoy.kt": "package other\nclass Box\nfun Box.worker(): Int = 0\n",
    "app/Control.kt": "package app\nimport other.Box\nimport other.worker\nfun control(b: Box): Int = b.worker()\n",
  };
  const PROBE: Probe = {
    uses: {
      moduleCall: { file: "lib/WorkerOf.kt", line: 2, token: "worker" },
      scopeCall: { file: "lib/ScopeWorkerOf.kt", line: 2, token: "worker" },
      controlCall: { file: "app/Control.kt", line: 4, token: "worker" },
    },
    declarations: {
      module: { file: "lib/ModuleExt.kt", line: 4, token: "worker" },
      scope: { file: "lib/ScopeExt.kt", line: 2, token: "worker" },
      decoy: { file: "other/Decoy.kt", line: 3, token: "worker" },
    },
    edges: true,
  };
  const DECOY: DeclarationAnswer = {
    coverage: "complete",
    sites: ["app/Control.kt:3:14", "app/Control.kt:4:30", "other/Decoy.kt:3:9"],
    safe: true,
  };
  /** Every peer call binds to the extension of its receiver, so the two declarations stay as they were without the rule. */
  const BOUND: Answers = {
    gotos: {
      moduleCall: "lib/ModuleExt.kt:4:12",
      scopeCall: "lib/ScopeExt.kt:2:11",
      controlCall: "other/Decoy.kt:3:9",
    },
    declarations: {
      module: {
        coverage: "complete",
        sites: ["lib/ModuleExt.kt:4:12", "lib/WorkerOf.kt:2:27", "lib/WorkerOf.kt:2:39"],
        safe: true,
      },
      scope: { coverage: "complete", sites: ["lib/ScopeExt.kt:2:11", "lib/ScopeWorkerOf.kt:2:25"], safe: true },
      decoy: DECOY,
    },
    edges: [
      "calls app/Control.kt:control -> other/Decoy.kt:worker @app/Control.kt:4:30",
      "calls lib/ScopeWorkerOf.kt:make -> lib/ScopeExt.kt:worker @lib/ScopeWorkerOf.kt:2:25",
      "calls lib/WorkerOf.kt:build -> lib/ModuleExt.kt:worker @lib/WorkerOf.kt:2:27",
      "calls lib/WorkerOf.kt:build -> lib/ModuleExt.kt:worker @lib/WorkerOf.kt:2:39",
    ],
  };
  /** `lib/WorkerOf.kt` also calls `worker` where no receiver is in scope, which binds neither declaration. */
  const WITH_FREE_CALL = "package lib\nfun Module.build(): Int = worker(1)\nfun free(): Int = worker(2)\n";
  const FREE_CALL: Answers = {
    gotos: { ...BOUND.gotos, moduleCall: "lib/ModuleExt.kt:4:12" },
    declarations: {
      module: {
        coverage: doubtedBy("lib/WorkerOf.kt"),
        sites: ["lib/ModuleExt.kt:4:12", "lib/WorkerOf.kt:2:27"],
        safe: false,
      },
      scope: {
        coverage: doubtedBy("lib/WorkerOf.kt"),
        sites: ["lib/ScopeExt.kt:2:11", "lib/ScopeWorkerOf.kt:2:25"],
        safe: false,
      },
      decoy: { ...DECOY, ...unaccountedAt("lib/WorkerOf.kt:3:19") },
    },
    edges: [
      "calls app/Control.kt:control -> other/Decoy.kt:worker @app/Control.kt:4:30",
      "calls lib/ScopeWorkerOf.kt:make -> lib/ScopeExt.kt:worker @lib/ScopeWorkerOf.kt:2:25",
      "calls lib/WorkerOf.kt:build -> lib/ModuleExt.kt:worker @lib/WorkerOf.kt:2:27",
    ],
  };
  const STEPS: readonly Step[] = [
    {
      name: "peers call by receiver",
      change: async () => undefined,
      declarations: ["module", "scope", "decoy"],
      expected: BOUND,
    },
    {
      name: "a peer calls it without a receiver",
      change: async (root) => await writeFiles(root, { "lib/WorkerOf.kt": WITH_FREE_CALL }),
      declarations: ["module", "scope", "decoy"],
      expected: FREE_CALL,
    },
    {
      name: "the peer calls it by receiver again",
      change: async (root) => await writeFiles(root, { "lib/WorkerOf.kt": FILES["lib/WorkerOf.kt"]! }),
      declarations: ["module", "scope", "decoy"],
      expected: BOUND,
    },
  ];

  it("keeps both declarations complete and safe while every peer call binds by its receiver", async () => {
    const root = await roots.create("cg-kotlin-receiver-peers-");
    await writeFiles(root, FILES);
    expect(await answersAt(root, await coldSnapshot(root), PROBE)).toEqual(BOUND);
  });

  it("still names a file whose import of the name is unresolved, beside peers whose calls bind", async () => {
    useTypeScriptEngine("the package of a Java or Kotlin file");
    const root = await roots.create("cg-kotlin-receiver-peers-import-");
    await writeFiles(root, {
      ...FILES,
      "app/AppModule.kt": "package app\nimport lib.Module\nimport lib.worker\nfun Module.setup(): Int = worker(5)\n",
    });
    const answers = await answersAt(root, await coldSnapshot(root), {
      uses: PROBE.uses,
      declarations: PROBE.declarations,
    });
    for (const label of ["module", "scope"]) {
      expect(answers.declarations[label], label).toMatchObject({
        coverage: doubtedBy("app/AppModule.kt"),
        safe: false,
      });
    }
    expect(answers.declarations.decoy).toEqual({ ...DECOY, ...unaccountedAt("app/AppModule.kt:3:12") });
  });

  declareWarmSteps({ files: FILES, probe: PROBE, steps: STEPS });
});

describe("a Kotlin expect and actual declaration of one package, imported and used from it", () => {
  const FILES: Record<string, string> = {
    "src/commonMain/kotlin/platform/Common.kt": "package platform\nexpect fun isBrowser(): Boolean\n",
    "src/jvmMain/kotlin/platform/Jvm.kt": "package platform\nactual fun isBrowser(): Boolean = false\n",
    "src/commonMain/kotlin/platform/Peer.kt": "package platform\nfun peer(): Boolean = isBrowser()\n",
    "src/commonMain/kotlin/platform/Quiet.kt": "package platform\nfun quiet(): Boolean = false\n",
    "src/commonMain/kotlin/app/Use.kt": "package app\nimport platform.isBrowser\nfun use(): Boolean = isBrowser()\n",
    "src/commonMain/kotlin/app/Control.kt":
      "package app\nimport other.isBrowser\nfun control(): Boolean = isBrowser()\n",
    "src/commonMain/kotlin/other/Decoy.kt": "package other\nfun isBrowser(): Boolean = true\n",
  };
  const PROBE: Probe = {
    uses: {
      importer: { file: "src/commonMain/kotlin/app/Use.kt", line: 3, token: "isBrowser" },
      peer: { file: "src/commonMain/kotlin/platform/Peer.kt", line: 2, token: "isBrowser" },
      control: { file: "src/commonMain/kotlin/app/Control.kt", line: 3, token: "isBrowser" },
    },
    declarations: {
      expected: { file: "src/commonMain/kotlin/platform/Common.kt", line: 2, token: "isBrowser" },
      actual: { file: "src/jvmMain/kotlin/platform/Jvm.kt", line: 2, token: "isBrowser" },
      decoy: { file: "src/commonMain/kotlin/other/Decoy.kt", line: 2, token: "isBrowser" },
    },
    edges: true,
  };
  const DECOY: DeclarationAnswer = {
    coverage: "complete",
    sites: [
      "src/commonMain/kotlin/app/Control.kt:2:14",
      "src/commonMain/kotlin/app/Control.kt:3:26",
      "src/commonMain/kotlin/other/Decoy.kt:2:5",
    ],
    safe: true,
  };
  const COMMON = "src/commonMain/kotlin";
  /**
   * The pair is already partial because the package spans source sets. The importer binds neither declaration, which adds
   * `unresolved_import` and names it; the peer binds the expect declaration, so it stays a retained site and call edge.
   */
  const PAIR: Answers = {
    gotos: {
      importer: "not_found",
      peer: `${COMMON}/platform/Common.kt:2:12`,
      control: `${COMMON}/other/Decoy.kt:2:5`,
    },
    declarations: {
      expected: {
        coverage: `partial unresolved_import,strategy_unavailable: ${COMMON}/app/Use.kt`,
        sites: [`${COMMON}/platform/Common.kt:2:12`, `${COMMON}/platform/Peer.kt:2:23`],
        safe: false,
      },
      actual: {
        coverage: `partial unresolved_import,strategy_unavailable: ${COMMON}/app/Use.kt`,
        sites: ["src/jvmMain/kotlin/platform/Jvm.kt:2:12"],
        safe: false,
      },
      decoy: { ...DECOY, ...unaccountedAt(`${COMMON}/app/Use.kt:2:17`) },
    },
    edges: [
      `calls ${COMMON}/app/Control.kt:control -> ${COMMON}/other/Decoy.kt:isBrowser @${COMMON}/app/Control.kt:3:26`,
      `calls ${COMMON}/platform/Peer.kt:peer -> ${COMMON}/platform/Common.kt:isBrowser @${COMMON}/platform/Peer.kt:2:23`,
    ],
  };
  /** Without the actual declaration the expect declaration is the only one: the import binds it, and the pair's doubt is gone. */
  const SOLE: Answers = {
    gotos: {
      importer: `${COMMON}/platform/Common.kt:2:12`,
      peer: `${COMMON}/platform/Common.kt:2:12`,
      control: `${COMMON}/other/Decoy.kt:2:5`,
    },
    declarations: {
      expected: {
        coverage: "complete",
        sites: [
          `${COMMON}/app/Use.kt:2:17`,
          `${COMMON}/app/Use.kt:3:22`,
          `${COMMON}/platform/Common.kt:2:12`,
          `${COMMON}/platform/Peer.kt:2:23`,
        ],
        safe: true,
      },
      decoy: DECOY,
    },
    edges: [
      `calls ${COMMON}/app/Control.kt:control -> ${COMMON}/other/Decoy.kt:isBrowser @${COMMON}/app/Control.kt:3:26`,
      `calls ${COMMON}/app/Use.kt:use -> ${COMMON}/platform/Common.kt:isBrowser @${COMMON}/app/Use.kt:3:22`,
      `calls ${COMMON}/platform/Peer.kt:peer -> ${COMMON}/platform/Common.kt:isBrowser @${COMMON}/platform/Peer.kt:2:23`,
    ],
  };
  const STEPS: readonly Step[] = [
    {
      name: "an expect and an actual declaration",
      change: async () => undefined,
      declarations: ["expected", "actual", "decoy"],
      expected: PAIR,
    },
    {
      name: "the actual declaration is deleted",
      change: async (root) => await fsp.rm(path.join(root, "src/jvmMain/kotlin/platform/Jvm.kt")),
      declarations: ["expected", "decoy"],
      expected: SOLE,
    },
    {
      name: "the actual declaration is restored",
      change: async (root) =>
        await writeFiles(root, { "src/jvmMain/kotlin/platform/Jvm.kt": FILES["src/jvmMain/kotlin/platform/Jvm.kt"]! }),
      declarations: ["expected", "actual", "decoy"],
      expected: PAIR,
    },
  ];

  declareWarmSteps({ files: FILES, probe: PROBE, steps: STEPS });
});

describe("a Kotlin star import of functions that two files of one package declare", () => {
  const TWO_ARGUMENTS = "fun add(a: Int, b: Int): Int = a + b";
  const files = (second: string): Record<string, string> => ({
    "calc/A.kt": `package calc\n${TWO_ARGUMENTS}\n`,
    "calc/B.kt": `package calc\n${second}\n`,
    "app/Use.kt": "package app\nimport calc.*\nfun pair(): Int = add(1, 2)\nfun triple(): Int = add(1, 2, 3)\n",
    "other/Decoy.kt": "package other\nfun add(a: Int, b: Int): Int = a * b\n",
    "app/Control.kt": "package app\nimport other.add\nfun control(): Int = add(4, 5)\n",
  });
  const WITH_DEFAULT = "fun add(a: Int, b: Int, c: Int = 0): Int = a + b + c";
  const WITHOUT_DEFAULT = "fun add(a: Int, b: Int, c: Int): Int = a + b + c";
  const PROBE: Probe = {
    uses: {
      pair: { file: "app/Use.kt", line: 3, token: "add" },
      triple: { file: "app/Use.kt", line: 4, token: "add" },
      control: { file: "app/Control.kt", line: 3, token: "add" },
    },
    declarations: {
      two: { file: "calc/A.kt", line: 2, token: "add" },
      three: { file: "calc/B.kt", line: 2, token: "add" },
      decoy: { file: "other/Decoy.kt", line: 2, token: "add" },
    },
    edges: true,
  };
  const DECOY: DeclarationAnswer = {
    coverage: "complete",
    sites: ["app/Control.kt:2:14", "app/Control.kt:3:22", "other/Decoy.kt:2:5"],
    safe: true,
  };
  const CONTROL_EDGE = "calls app/Control.kt:control -> other/Decoy.kt:add @app/Control.kt:3:22";
  /** Two arguments fit both declarations, so that call binds neither; three fit only the second, which keeps its site and edge. */
  const OVERLAP: Answers = {
    gotos: { pair: "not_found", triple: "calc/B.kt:2:5", control: "other/Decoy.kt:2:5" },
    declarations: {
      two: { coverage: doubtedBy("app/Use.kt"), sites: ["calc/A.kt:2:5"], safe: false },
      three: { coverage: doubtedBy("app/Use.kt"), sites: ["app/Use.kt:4:21", "calc/B.kt:2:5"], safe: false },
      decoy: { ...DECOY, ...unaccountedAt("app/Use.kt:3:19") },
    },
    edges: [CONTROL_EDGE, "calls app/Use.kt:triple -> calc/B.kt:add @app/Use.kt:4:21"],
  };
  /** Without the default, two arguments fit only the first declaration and three only the second. */
  const APART: Answers = {
    gotos: { pair: "calc/A.kt:2:5", triple: "calc/B.kt:2:5", control: "other/Decoy.kt:2:5" },
    declarations: {
      two: { coverage: "complete", sites: ["app/Use.kt:3:19", "calc/A.kt:2:5"], safe: false },
      three: { coverage: "complete", sites: ["app/Use.kt:4:21", "calc/B.kt:2:5"], safe: false },
      decoy: DECOY,
    },
    edges: [
      CONTROL_EDGE,
      "calls app/Use.kt:pair -> calc/A.kt:add @app/Use.kt:3:19",
      "calls app/Use.kt:triple -> calc/B.kt:add @app/Use.kt:4:21",
    ],
  };
  const STEPS: readonly Step[] = [
    {
      name: "the arguments overlap",
      change: async () => undefined,
      declarations: ["two", "three", "decoy"],
      expected: OVERLAP,
    },
    {
      name: "the default is removed",
      change: async (root) => await writeFiles(root, { "calc/B.kt": `package calc\n${WITHOUT_DEFAULT}\n` }),
      declarations: ["two", "three", "decoy"],
      expected: APART,
    },
    {
      name: "the default returns",
      change: async (root) => await writeFiles(root, { "calc/B.kt": `package calc\n${WITH_DEFAULT}\n` }),
      declarations: ["two", "three", "decoy"],
      expected: OVERLAP,
    },
  ];

  declareWarmSteps({ files: files(WITH_DEFAULT), probe: PROBE, steps: STEPS });
});

describe("a Kotlin name that two files of one package declare as extensions of two receivers, imported by name", () => {
  const FILES: Record<string, string> = {
    "lib/A.kt": "package lib\nclass Application\nfun Application.inject(): Int = 1\n",
    "lib/B.kt": "package lib\nclass Route\nfun Route.inject(): Int = 2\n",
    "other/Decoy.kt": "package other\nclass Component\nfun Component.inject(): Int = 3\n",
    "app/Use.kt":
      "package app\nimport lib.Application\nimport lib.Route\nimport lib.inject\nfun application(a: Application): Int = a.inject()\nfun route(r: Route): Int = r.inject()\n",
    "app/Control.kt":
      "package app\nimport other.Component\nimport other.inject\nfun control(c: Component): Int = c.inject()\n",
  };
  const PROBE: Probe = {
    uses: {
      application: { file: "app/Use.kt", line: 5, token: "inject" },
      route: { file: "app/Use.kt", line: 6, token: "inject" },
      control: { file: "app/Control.kt", line: 4, token: "inject" },
    },
    declarations: {
      first: { file: "lib/A.kt", line: 3, token: "inject" },
      second: { file: "lib/B.kt", line: 3, token: "inject" },
      decoy: { file: "other/Decoy.kt", line: 3, token: "inject" },
    },
    edges: true,
  };
  /** `import lib.inject` binds neither extension, and its file is named although each call binds by its receiver. */
  const NAMED: Answers = {
    gotos: { application: "lib/A.kt:3:17", route: "lib/B.kt:3:11", control: "other/Decoy.kt:3:15" },
    declarations: {
      first: { coverage: doubtedBy("app/Use.kt"), sites: ["app/Use.kt:5:42", "lib/A.kt:3:17"], safe: false },
      second: { coverage: doubtedBy("app/Use.kt"), sites: ["app/Use.kt:6:30", "lib/B.kt:3:11"], safe: false },
      decoy: {
        ...unaccountedAt("app/Use.kt:4:12"),
        sites: ["app/Control.kt:3:14", "app/Control.kt:4:36", "other/Decoy.kt:3:15"],
      },
    },
    edges: [
      "calls app/Control.kt:control -> other/Decoy.kt:inject @app/Control.kt:4:36",
      "calls app/Use.kt:application -> lib/A.kt:inject @app/Use.kt:5:42",
      "calls app/Use.kt:route -> lib/B.kt:inject @app/Use.kt:6:30",
    ],
  };

  declareWarmSteps({
    files: FILES,
    probe: PROBE,
    steps: [
      {
        name: "two receivers",
        change: async () => undefined,
        declarations: ["first", "second", "decoy"],
        expected: NAMED,
      },
    ],
  });
});

describe("a Kotlin function that a public and a file-private declaration share a name with", () => {
  const FILES: Record<string, string> = {
    "lib/Public.kt": "package lib\nfun greet(n: Int): Int = n\n",
    "lib/Private.kt": "package lib\nprivate fun greet(): Int = 1\nfun local(): Int = greet()\n",
    "lib/Quiet.kt": "package lib\nfun quiet(): Int = 0\n",
    "app/Use.kt": "package app\nimport lib.greet\nfun use(): Int = greet(3)\n",
    "app/Control.kt": "package app\nimport other.greet\nfun control(): Int = greet(4)\n",
    "other/Decoy.kt": "package other\nfun greet(n: Int): Int = n + 1\n",
  };
  const PROBE: Probe = {
    uses: {
      importer: { file: "app/Use.kt", line: 3, token: "greet" },
      local: { file: "lib/Private.kt", line: 3, token: "greet" },
      control: { file: "app/Control.kt", line: 3, token: "greet" },
    },
    declarations: {
      public: { file: "lib/Public.kt", line: 2, token: "greet" },
      private: { file: "lib/Private.kt", line: 2, token: "greet" },
      decoy: { file: "other/Decoy.kt", line: 2, token: "greet" },
    },
    edges: true,
  };
  /**
   * The import lookup counts the private declaration beside the public one, so `import lib.greet` binds nothing and the
   * public declaration gains the importer's doubt. The private declaration keeps only its local call; the unbound import
   * makes its coverage partial without changing that exact site or edge.
   */
  const PAIR: Answers = {
    gotos: { importer: "not_found", local: "lib/Private.kt:2:13", control: "other/Decoy.kt:2:5" },
    declarations: {
      public: { coverage: doubtedBy("app/Use.kt"), sites: ["lib/Public.kt:2:5"], safe: false },
      private: { ...unaccountedAt("app/Use.kt:2:12"), sites: ["lib/Private.kt:2:13", "lib/Private.kt:3:20"] },
      decoy: {
        ...unaccountedAt("app/Use.kt:2:12"),
        sites: ["app/Control.kt:2:14", "app/Control.kt:3:22", "other/Decoy.kt:2:5"],
      },
    },
    edges: [
      "calls app/Control.kt:control -> other/Decoy.kt:greet @app/Control.kt:3:22",
      "calls lib/Private.kt:local -> lib/Private.kt:greet @lib/Private.kt:3:20",
    ],
  };

  declareWarmSteps({
    files: FILES,
    probe: PROBE,
    steps: [
      {
        name: "a public and a private declaration",
        change: async () => undefined,
        declarations: ["public", "private", "decoy"],
        expected: PAIR,
      },
    ],
  });
});

/**
 * `lib/IOException.kt` declares a class and `lib/Factory.kt` a function of that name, as okio declares its `IOException`.
 * `lib/Use.kt` spells the name in type positions and in a call, beside the import line each step sets.
 */
describe("a Kotlin name that two files of one package declare, used in a peer that imports another declaration", () => {
  const peer = (importLine: string): string =>
    `package lib\n${importLine}\nfun consume(value: IOException): IOException = value\nfun make(): IOException = IOException("x")\n`;
  const FILES: Record<string, string> = {
    "lib/IOException.kt": "package lib\nclass IOException\n",
    "lib/Factory.kt": "package lib\nfun IOException(tag: Int): IOException = IOException()\n",
    "lib/Use.kt": peer("import java.io.IOException"),
    "other/IOException.kt": "package other\nclass IOException\n",
    "app/Control.kt": "package app\nimport other.IOException\nfun control(value: IOException): IOException = value\n",
  };
  const PROBE: Probe = {
    uses: {
      importLine: { file: "lib/Use.kt", line: 2, token: "IOException" },
      typeUse: { file: "lib/Use.kt", line: 3, token: "IOException", occurrence: 2 },
      callUse: { file: "lib/Use.kt", line: 4, token: 'IOException("x")' },
      control: { file: "app/Control.kt", line: 3, token: "IOException", occurrence: 2 },
    },
    declarations: {
      cls: { file: "lib/IOException.kt", line: 2, token: "IOException" },
      factory: { file: "lib/Factory.kt", line: 2, token: "IOException" },
      decoy: { file: "other/IOException.kt", line: 2, token: "IOException" },
    },
  };
  const DECOY: DeclarationAnswer = {
    coverage: "complete",
    sites: ["app/Control.kt:2:14", "app/Control.kt:3:20", "app/Control.kt:3:34", "other/IOException.kt:2:7"],
    safe: true,
  };
  const CLASS_SITES = ["lib/Factory.kt:2:28", "lib/IOException.kt:2:7"];
  const FACTORY_SITES = ["lib/Factory.kt:2:42", "lib/Factory.kt:2:5"];
  /** The external import hides the package's declarations but has no indexed target to account for the name. */
  const bound = (witness: string): Answers => ({
    gotos: { importLine: "not_found", typeUse: "not_found", callUse: "not_found", control: "other/IOException.kt:2:7" },
    declarations: {
      cls: { ...unaccountedAt(witness), sites: CLASS_SITES },
      factory: { ...unaccountedAt(witness), sites: FACTORY_SITES },
      decoy: { ...DECOY, ...unaccountedAt(witness) },
    },
  });
  /** The import names the declarations themselves, so it binds neither and the peer may use either. */
  const OWN_NAME: Answers = {
    gotos: bound("lib/Use.kt:2:16").gotos,
    declarations: {
      cls: { coverage: doubtedBy("lib/Use.kt"), sites: CLASS_SITES, safe: false },
      factory: { coverage: doubtedBy("lib/Use.kt"), sites: FACTORY_SITES, safe: false },
      decoy: { ...DECOY, ...unaccountedAt("lib/Use.kt:2:12") },
    },
  };
  /** An import of another name binds nothing here: the type uses find the class, and the call is unresolved. */
  const OTHER_NAME: Answers = {
    gotos: { typeUse: "lib/IOException.kt:2:7", callUse: "not_found", control: "other/IOException.kt:2:7" },
    declarations: {
      cls: {
        coverage: doubtedBy("lib/Use.kt"),
        sites: [...CLASS_SITES, "lib/Use.kt:3:20", "lib/Use.kt:3:34", "lib/Use.kt:4:13"],
        safe: false,
      },
      factory: { coverage: doubtedBy("lib/Use.kt"), sites: FACTORY_SITES, safe: false },
      decoy: { ...DECOY, ...unaccountedAt("lib/Use.kt:4:27") },
    },
  };
  const declarations = ["cls", "factory", "decoy"];
  const rewrite = (importLine: string) => async (root: string) =>
    await writeFiles(root, { "lib/Use.kt": peer(importLine) });

  declareWarmSteps({
    files: FILES,
    probe: PROBE,
    steps: [
      {
        name: "an explicit import of a type of another package",
        change: async () => undefined,
        declarations,
        expected: bound("lib/Use.kt:2:16"),
      },
      {
        name: "an import of the declarations' own qualified name",
        change: rewrite("import lib.IOException"),
        declarations,
        expected: OWN_NAME,
      },
      {
        name: "an alias spelled as the name",
        change: rewrite("import java.io.UncheckedIOException as IOException"),
        declarations,
        expected: bound("lib/Use.kt:2:40"),
      },
      {
        name: "an explicit import of another name",
        change: rewrite("import java.io.File"),
        declarations,
        uses: ["typeUse", "callUse", "control"],
        expected: OTHER_NAME,
      },
      {
        name: "the explicit import returns",
        change: rewrite("import java.io.IOException"),
        declarations,
        expected: bound("lib/Use.kt:2:16"),
      },
    ],
  });
});

describe("a Java class that two files of one package declare, used in a peer that imports another declaration", () => {
  const peer = (importLine: string): string =>
    `package lib;\n${importLine}\nclass Use { IOException field; IOException make() { return new IOException("x"); } }\n`;
  const FILES: Record<string, string> = {
    "lib/A.java": "package lib;\npublic class IOException {}\n",
    "lib/B.java": "package lib;\npublic class IOException {}\n",
    "lib/Use.java": peer("import java.io.IOException;"),
    "other/D.java": "package other;\npublic class IOException {}\n",
    "app/Control.java": "package app;\nimport other.IOException;\nclass Control { IOException value; }\n",
  };
  const PROBE: Probe = {
    uses: {
      importLine: { file: "lib/Use.java", line: 2, token: "IOException" },
      fieldType: { file: "lib/Use.java", line: 3, token: "IOException" },
      construction: { file: "lib/Use.java", line: 3, token: 'IOException("x")' },
      control: { file: "app/Control.java", line: 3, token: "IOException" },
    },
    declarations: {
      first: { file: "lib/A.java", line: 2, token: "IOException" },
      second: { file: "lib/B.java", line: 2, token: "IOException" },
      decoy: { file: "other/D.java", line: 2, token: "IOException" },
    },
  };
  const DECOY: DeclarationAnswer = {
    coverage: "complete",
    sites: ["app/Control.java:2:14", "app/Control.java:3:17", "other/D.java:2:14"],
    safe: true,
  };
  /** The single-type import shadows the package's classes but is unresolved, so it is not a proof of absence. */
  const BOUND: Answers = {
    gotos: { importLine: "not_found", fieldType: "not_found", construction: "not_found", control: "other/D.java:2:14" },
    declarations: {
      first: { ...unaccountedAt("lib/Use.java:2:16"), sites: ["lib/A.java:2:14"] },
      second: { ...unaccountedAt("lib/Use.java:2:16"), sites: ["lib/B.java:2:14"] },
      decoy: { ...DECOY, ...unaccountedAt("lib/Use.java:2:16") },
    },
  };
  const doubted = (gotos: Record<string, string>, witness: string): Answers => ({
    gotos,
    declarations: {
      first: { coverage: doubtedBy("lib/Use.java"), sites: ["lib/A.java:2:14"], safe: false },
      second: { coverage: doubtedBy("lib/Use.java"), sites: ["lib/B.java:2:14"], safe: false },
      decoy: { ...DECOY, ...unaccountedAt(witness) },
    },
  });
  const declarations = ["first", "second", "decoy"];
  const rewrite = (importLine: string) => async (root: string) =>
    await writeFiles(root, { "lib/Use.java": peer(importLine) });

  declareWarmSteps({
    files: FILES,
    probe: PROBE,
    steps: [
      {
        name: "an explicit import of a type of another package",
        change: async () => undefined,
        declarations,
        expected: BOUND,
      },
      {
        name: "an import of the classes' own qualified name",
        change: rewrite("import lib.IOException;"),
        declarations,
        expected: doubted(BOUND.gotos, "lib/Use.java:2:12"),
      },
      {
        name: "an explicit import of another name",
        change: rewrite("import java.io.File;"),
        declarations,
        uses: ["fieldType", "construction", "control"],
        expected: doubted(
          { fieldType: "not_found", construction: "not_found", control: "other/D.java:2:14" },
          "lib/Use.java:3:13",
        ),
      },
      {
        name: "the explicit import returns",
        change: rewrite("import java.io.IOException;"),
        declarations,
        expected: BOUND,
      },
    ],
  });
});

/**
 * With `maxReferences: 1` the declaration and its own use fill the collection before any peer is scanned, so the files the
 * unbound-name rule can name come from their Bloom filters alone. `ExploreCharsets.kt` holds the Java marker by chance and
 * `Quiet.kt` holds neither name; a step adds `Maybe.kt`, which spells `writeEnv`.
 */
describe("a bounded find-references of a name that two files of one package declare", () => {
  const MAYBE = "package okio.samples\nfun maybe(): Int = writeEnv(1)\n";
  const FILES: Record<string, string> = {
    "samples/WriteFile.kt":
      'package okio.samples\n\nfun writeEnv(path: String): Int = 1\nfun local(): Int = writeEnv("path")\n',
    "samples/WriteJavaIoFile.kt": "package okio.samples\n\nfun writeEnv(file: Int): Int = 2\n",
    "samples/ExploreCharsets.kt": collidingKotlinSource(),
    "samples/Quiet.kt": "package okio.samples\nfun quiet(): Int = 0\n",
    "other/Decoy.kt": "package other\nfun writeEnv(path: String): Int = 3\n",
    "control/Control.kt": 'package control\nimport other.writeEnv\nfun control(): Int = writeEnv("path")\n',
  };
  const PROBE: Probe = {
    uses: {
      local: { file: "samples/WriteFile.kt", line: 4, token: "writeEnv" },
      control: { file: "control/Control.kt", line: 3, token: "writeEnv" },
    },
    declarations: {
      byPath: { file: "samples/WriteFile.kt", line: 3, token: "writeEnv" },
      byFile: { file: "samples/WriteJavaIoFile.kt", line: 3, token: "writeEnv" },
      decoy: { file: "other/Decoy.kt", line: 2, token: "writeEnv" },
    },
    edges: true,
    maxReferences: 1,
  };
  const GOTOS = { local: "samples/WriteFile.kt:3:5", control: "other/Decoy.kt:2:5" };
  const EDGES = [
    "calls control/Control.kt:control -> other/Decoy.kt:writeEnv @control/Control.kt:3:22",
    "calls samples/WriteFile.kt:local -> samples/WriteFile.kt:writeEnv @samples/WriteFile.kt:4:20",
  ];
  /** The decoy's own references exceed the bound, so it is truncated; no peer makes it unsafe. */
  const DECOY: DeclarationAnswer = { coverage: "partial truncated: ", sites: ["other/Decoy.kt:2:5"], safe: true };
  /** The marker-only file and the quiet one are not named: their filters do not admit the name. */
  const MARKER_ONLY: Answers = {
    gotos: GOTOS,
    declarations: {
      byPath: { coverage: "partial truncated: ", sites: ["samples/WriteFile.kt:3:5"], safe: true },
      byFile: { coverage: "complete", sites: ["samples/WriteJavaIoFile.kt:3:5"], safe: true },
      decoy: DECOY,
    },
    edges: EDGES,
  };
  /** `Maybe.kt` was not scanned, and its filter admits the name, so it is named beside the truncation. */
  const SPELLS: Answers = {
    gotos: GOTOS,
    declarations: {
      byPath: {
        coverage: "partial unresolved_import,truncated: samples/Maybe.kt",
        sites: ["samples/WriteFile.kt:3:5"],
        safe: false,
      },
      byFile: {
        coverage: "partial unresolved_import: samples/Maybe.kt",
        sites: ["samples/WriteJavaIoFile.kt:3:5"],
        safe: false,
      },
      decoy: { ...DECOY, safe: false, renameOccurrence: "samples/Maybe.kt:2:20" },
    },
    edges: EDGES,
  };
  const declarations = ["byPath", "byFile", "decoy"];

  it("holds the Java marker in a Kotlin filter that never saw the name, and the name in the peer that spells it", async () => {
    useTypeScriptEngine("the package of a Java or Kotlin file");
    const root = await roots.create("cg-kotlin-bounded-filters-");
    await writeFiles(root, { ...FILES, "samples/Maybe.kt": MAYBE });
    const filters = (await coldSnapshot(root)).index.bloomFilters;
    const collider = filters?.get(path.join(root, "samples/ExploreCharsets.kt"));
    expect(collider?.mightContain(JAVA_UNICODE_ESCAPE_BLOOM_TOKEN)).toBe(true);
    expect(collider?.mightContain("writeEnv")).toBe(false);
    expect(filters?.get(path.join(root, "samples/Quiet.kt"))?.mightContain("writeEnv")).toBe(false);
    expect(filters?.get(path.join(root, "samples/Maybe.kt"))?.mightContain("writeEnv")).toBe(true);
  });

  declareWarmSteps({
    files: FILES,
    probe: PROBE,
    steps: [
      { name: "a peer that spells neither name", change: async () => undefined, declarations, expected: MARKER_ONLY },
      {
        name: "a peer spells the name",
        change: async (root) => await writeFiles(root, { "samples/Maybe.kt": MAYBE }),
        declarations,
        expected: SPELLS,
      },
      {
        name: "the peer is deleted",
        change: async (root) => await fsp.rm(path.join(root, "samples/Maybe.kt")),
        declarations,
        expected: MARKER_ONLY,
      },
    ],
  });
});

describe("a Kotlin star import of overlapping functions, called with the count that only one declaration accepts", () => {
  const WITH_DEFAULT = "fun add(a: Int, b: Int, c: Int = 0): Int = a + b + c";
  const WITHOUT_DEFAULT = "fun add(a: Int, b: Int, c: Int): Int = a + b + c";
  const TRIPLE = "fun triple(): Int = add(1, 2, 3)";
  const PAIR = "fun pair(): Int = add(1, 2)";
  const CALLBACK = "fun callback(): (Int, Int) -> Int = ::add";
  const user = (...functions: string[]): string => `package app\nimport calc.*\n${functions.join("\n")}\n`;
  const FILES: Record<string, string> = {
    "calc/A.kt": "package calc\nfun add(a: Int, b: Int): Int = a + b\n",
    "calc/B.kt": `package calc\n${WITH_DEFAULT}\n`,
    "app/Use.kt": user(TRIPLE),
    // Its filter admits `add` through a comment and a string, but it has no use of the name.
    "app/Comment.kt": 'package app\nimport calc.*\n// add() is documented elsewhere.\nfun note(): String = "add"\n',
    "app/Control.kt": "package app\nimport other.add\nfun control(): Int = add(1, 2)\n",
    "other/Decoy.kt": "package other\nfun add(a: Int, b: Int): Int = a * b\n",
  };
  const PROBE: Probe = {
    uses: {
      triple: { file: "app/Use.kt", line: 3, token: "add" },
      pair: { file: "app/Use.kt", line: 4, token: "add" },
      callback: { file: "app/Use.kt", line: 4, token: "add" },
      control: { file: "app/Control.kt", line: 3, token: "add" },
    },
    declarations: {
      two: { file: "calc/A.kt", line: 2, token: "add" },
      three: { file: "calc/B.kt", line: 2, token: "add" },
      decoy: { file: "other/Decoy.kt", line: 2, token: "add" },
    },
    edges: true,
  };
  const DECOY: DeclarationAnswer = {
    coverage: "complete",
    sites: ["app/Control.kt:2:14", "app/Control.kt:3:22", "other/Decoy.kt:2:5"],
    safe: true,
  };
  /** The proven call and the decoy's call keep their edges whatever the other uses do. */
  const EDGES = [
    "calls app/Control.kt:control -> other/Decoy.kt:add @app/Control.kt:3:22",
    "calls app/Use.kt:triple -> calc/B.kt:add @app/Use.kt:3:21",
  ];
  /** Every call binds (three arguments fit only the second declaration), so the star import adds no doubt. */
  const ALL_BOUND: Answers = {
    gotos: { triple: "calc/B.kt:2:5", control: "other/Decoy.kt:2:5" },
    declarations: {
      two: { coverage: "complete", sites: ["calc/A.kt:2:5"], safe: true },
      three: { coverage: "complete", sites: ["app/Use.kt:3:21", "calc/B.kt:2:5"], safe: false },
      decoy: DECOY,
    },
    edges: EDGES,
  };
  /** One use stays unresolved, which may reach either declaration, so both gain the file's doubt. */
  const uncertain = (gotos: Record<string, string>, witness: string): Answers => ({
    gotos,
    declarations: {
      two: { coverage: doubtedBy("app/Use.kt"), sites: ["calc/A.kt:2:5"], safe: false },
      three: { coverage: doubtedBy("app/Use.kt"), sites: ["app/Use.kt:3:21", "calc/B.kt:2:5"], safe: false },
      decoy: { ...DECOY, ...unaccountedAt(witness) },
    },
    edges: EDGES,
  });
  const declarations = ["two", "three", "decoy"];

  declareWarmSteps({
    files: FILES,
    probe: PROBE,
    steps: [
      {
        name: "only add(1, 2, 3) is called",
        change: async () => undefined,
        declarations,
        uses: ["triple", "control"],
        expected: ALL_BOUND,
      },
      {
        name: "add(1, 2) is called too",
        change: async (root) => await writeFiles(root, { "app/Use.kt": user(TRIPLE, PAIR) }),
        declarations,
        uses: ["triple", "pair", "control"],
        expected: uncertain(
          { triple: "calc/B.kt:2:5", pair: "not_found", control: "other/Decoy.kt:2:5" },
          "app/Use.kt:4:19",
        ),
      },
      {
        name: "the default is removed and the function is taken as a reference",
        change: async (root) =>
          await writeFiles(root, {
            "calc/B.kt": `package calc\n${WITHOUT_DEFAULT}\n`,
            "app/Use.kt": user(TRIPLE, CALLBACK),
          }),
        declarations,
        uses: ["triple", "callback", "control"],
        expected: uncertain(
          { triple: "calc/B.kt:2:5", callback: "not_found", control: "other/Decoy.kt:2:5" },
          "app/Use.kt:4:39",
        ),
      },
      {
        name: "the reference is removed",
        change: async (root) => await writeFiles(root, { "app/Use.kt": user(TRIPLE) }),
        declarations,
        uses: ["triple", "control"],
        expected: ALL_BOUND,
      },
      {
        name: "the default returns",
        change: async (root) => await writeFiles(root, { "calc/B.kt": `package calc\n${WITH_DEFAULT}\n` }),
        declarations,
        uses: ["triple", "control"],
        expected: ALL_BOUND,
      },
    ],
  });
});

describe("a Java class that two files of one package declare, built beside a star import and an explicit import of another class", () => {
  const user = (decoyImport: string): string =>
    `package app;\nimport lib.*;\n${decoyImport}\nclass Use { Object probe() { return new Gadget(); } }\n`;
  const FILES: Record<string, string> = {
    "lib/A.java": "package lib;\npublic class Gadget {}\n",
    "lib/B.java": "package lib;\npublic class Gadget {}\n",
    "other/D.java": "package other;\npublic class Gadget {}\n",
    "app/Use.java": user("import other.Gadget;"),
    // Its filter admits `Gadget` through a comment and a string, but it has no use of the name.
    "app/Comment.java":
      'package app;\nimport lib.*;\n// Gadget is documented elsewhere.\nclass Comment { String note() { return "Gadget"; } }\n',
  };
  const PROBE: Probe = {
    uses: { construction: { file: "app/Use.java", line: 4, token: "Gadget()" } },
    declarations: {
      first: { file: "lib/A.java", line: 2, token: "Gadget" },
      second: { file: "lib/B.java", line: 2, token: "Gadget" },
      decoy: { file: "other/D.java", line: 2, token: "Gadget" },
    },
    edges: true,
  };
  /** The explicit import wins over the star import: the construction binds the decoy, and the `lib` classes gain no doubt. */
  const EXPLICIT: Answers = {
    gotos: { construction: "other/D.java:2:14" },
    declarations: {
      first: { coverage: "complete", sites: ["lib/A.java:2:14"], safe: true },
      second: { coverage: "complete", sites: ["lib/B.java:2:14"], safe: true },
      decoy: {
        coverage: "complete",
        sites: ["app/Use.java:3:14", "app/Use.java:4:41", "other/D.java:2:14"],
        safe: true,
      },
    },
    edges: ["instantiates app/Use.java:probe -> other/D.java:Gadget @app/Use.java:4:41"],
  };
  /** Without it the star import names two classes of one name, so the construction binds neither. */
  const STAR_ONLY: Answers = {
    gotos: { construction: "not_found" },
    declarations: {
      first: { coverage: doubtedBy("app/Use.java"), sites: ["lib/A.java:2:14"], safe: false },
      second: { coverage: doubtedBy("app/Use.java"), sites: ["lib/B.java:2:14"], safe: false },
      decoy: { ...unaccountedAt("app/Use.java:4:41"), sites: ["other/D.java:2:14"] },
    },
    edges: [],
  };
  const declarations = ["first", "second", "decoy"];

  declareWarmSteps({
    files: FILES,
    probe: PROBE,
    steps: [
      {
        name: "a star import beside an explicit import of the decoy",
        change: async () => undefined,
        declarations,
        expected: EXPLICIT,
      },
      {
        name: "the explicit import is removed",
        change: async (root) => await writeFiles(root, { "app/Use.java": user("") }),
        declarations,
        expected: STAR_ONLY,
      },
      {
        name: "the explicit import returns",
        change: async (root) => await writeFiles(root, { "app/Use.java": user("import other.Gadget;") }),
        declarations,
        expected: EXPLICIT,
      },
    ],
  });
});
