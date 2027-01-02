import fsp from "node:fs/promises";
import { useTypeScriptEngine } from "./helpers/engine.js";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { previewRenameInSnapshot } from "../src/agent/rename-preview.js";
import type { AgentProjectSnapshot } from "../src/agent/session.js";
import { findReferences, symbolId, buildProjectIndexIncremental } from "../src/index.js";
import { clearMemoryCache, closeDiskCacheDatabase } from "../src/indexer/build-cache.js";
import type { BuildOptions } from "../src/indexer/types.js";
import { normalizePath } from "../src/util/paths.js";
import { createTempRootRegistry } from "./helpers/filesystem.js";
import {
  WARM_BUILDS,
  coldSnapshot,
  probeAnswers,
  requestAt,
  siteOf,
  snapshotOf,
  warmMatchingCold,
  writeFiles,
  type ProbeSites,
  type ProbedAnswers,
  type Site,
} from "./helpers/warm-builds.js";

const roots = createTempRootRegistry();

afterEach(async () => {
  clearMemoryCache();
  await roots.cleanup();
});

/**
 * `alpha.cpp` and `beta.cpp` both declare module `shared`, so `import shared;` binds to neither and the call in
 * `main.cpp` may reach either `greet`. `decoy.cpp` declares another module that `main.cpp` does not import.
 */
const FILES = {
  "alpha.cpp": "export module shared;\nexport int greet() { return 1; }\n",
  "beta.cpp": "export module shared;\nexport int greet() { return 2; }\n",
  "decoy.cpp": "export module other;\nexport int greet() { return 3; }\n",
  "main.cpp": "import shared;\nint use() { return greet(); }\n",
};

const ALPHA = { file: "alpha.cpp", line: 2, token: "greet" };
const BETA = { file: "beta.cpp", line: 2, token: "greet" };
const DECOY = { file: "decoy.cpp", line: 2, token: "greet" };

function probe(declarations: readonly Site[]): ProbeSites {
  return {
    uses: [{ file: "main.cpp", line: 2, token: "greet" }],
    declarations: [...declarations],
    rename: true,
    newName: "repaint",
    detail: true,
  };
}

/** What a rename of a declaration reports while some `import` of its module names a declaration it cannot prove. */
function unprovenRename(file: string) {
  return { safe: false, sites: [`${file}:2:12`], warnings: [`unresolved_reference:${file}:2:12`] };
}

const DECOY_UNTOUCHED = {
  references: { coverage: "complete", sites: ["decoy.cpp:2:12"] },
  rename: { safe: true, sites: ["decoy.cpp:2:12"], warnings: [] },
};

/** The answers while two files declare `shared` and `main.cpp` imports it. */
const AMBIGUOUS: ProbedAnswers = {
  // The call may bind either declaration: no target, no call edge, and no reference claimed for either.
  gotos: ["not_found"],
  references: [
    { coverage: "partial", sites: ["alpha.cpp:2:12"] },
    { coverage: "partial", sites: ["beta.cpp:2:12"] },
    { ...DECOY_UNTOUCHED.references, coverage: "partial", unaccountedOccurrence: "main.cpp:2:20" },
  ],
  calls: [],
  renames: [
    unprovenRename("alpha.cpp"),
    unprovenRename("beta.cpp"),
    { ...DECOY_UNTOUCHED.rename, safe: false, warnings: ["unaccounted_occurrence:main.cpp:2:20"] },
  ],
  uses: [],
};

/** The answers once `beta.cpp` is gone: `import shared;` binds `alpha.cpp`. */
const BOUND: ProbedAnswers = {
  gotos: ["alpha.cpp:2:12"],
  references: [{ coverage: "complete", sites: ["alpha.cpp:2:12", "main.cpp:2:20"] }, DECOY_UNTOUCHED.references],
  calls: ["main.cpp:use -> alpha.cpp:greet @main.cpp:2:20"],
  // The call is a C++ form the rename preview does not edit with proof, so it warns and stays out of `safe`.
  renames: [
    { safe: false, sites: ["alpha.cpp:2:12", "main.cpp:2:20"], warnings: ["unsupported_syntax:main.cpp:2:20"] },
    DECOY_UNTOUCHED.rename,
  ],
  uses: ["main.cpp:use -> alpha.cpp:greet @"],
};

/**
 * The answers while `beta.cpp` declares a module of its own that nothing imports: `shared` has the one declarer that
 * `main.cpp` imports, so it binds, and `beta.cpp` keeps only its own declaration.
 */
const MOVED: ProbedAnswers = {
  ...BOUND,
  references: [
    { coverage: "complete", sites: ["alpha.cpp:2:12", "main.cpp:2:20"] },
    { coverage: "complete", sites: ["beta.cpp:2:12"] },
    DECOY_UNTOUCHED.references,
  ],
  renames: [
    { safe: false, sites: ["alpha.cpp:2:12", "main.cpp:2:20"], warnings: ["unsupported_syntax:main.cpp:2:20"] },
    { safe: true, sites: ["beta.cpp:2:12"], warnings: [] },
    DECOY_UNTOUCHED.rename,
  ],
};

/** `beta.cpp` once it declares a module of its own. */
const BETA_MOVED = "export module third;\nexport int greet() { return 2; }\n";

/** The answers while two files declare `shared` and no file imports it: nothing can name either `greet`. */
const UNIMPORTED: ProbedAnswers = {
  gotos: ["decoy.cpp:2:12"],
  references: [
    { coverage: "complete", sites: ["alpha.cpp:2:12"] },
    { coverage: "complete", sites: ["beta.cpp:2:12"] },
    { coverage: "complete", sites: ["decoy.cpp:2:12", "main.cpp:2:20"] },
  ],
  calls: ["main.cpp:use -> decoy.cpp:greet @main.cpp:2:20"],
  renames: [
    { safe: true, sites: ["alpha.cpp:2:12"], warnings: [] },
    { safe: true, sites: ["beta.cpp:2:12"], warnings: [] },
    { safe: false, sites: ["decoy.cpp:2:12", "main.cpp:2:20"], warnings: ["unsupported_syntax:main.cpp:2:20"] },
  ],
  uses: ["main.cpp:use -> decoy.cpp:greet @"],
};

type Step = {
  name: string;
  change: (root: string) => Promise<void>;
  declarations: readonly Site[];
  expected: ProbedAnswers;
};

const BOTH_AND_DECOY = [ALPHA, BETA, DECOY];

/** Each change moves between the ambiguous, bound and unimported states of the same project. */
const STEPS: readonly Step[] = [
  { name: "two declarers", change: async () => undefined, declarations: BOTH_AND_DECOY, expected: AMBIGUOUS },
  {
    name: "the second declarer is deleted",
    change: async (root) => await fsp.rm(path.join(root, "beta.cpp")),
    declarations: [ALPHA, DECOY],
    expected: BOUND,
  },
  {
    name: "the second declarer is restored",
    change: async (root) => await writeFiles(root, { "beta.cpp": FILES["beta.cpp"] }),
    declarations: BOTH_AND_DECOY,
    expected: AMBIGUOUS,
  },
  {
    name: "the importer imports the decoy's module instead",
    change: async (root) => await writeFiles(root, { "main.cpp": "import other;\nint use() { return greet(); }\n" }),
    declarations: BOTH_AND_DECOY,
    expected: UNIMPORTED,
  },
  {
    name: "the importer imports the ambiguous module again",
    change: async (root) => await writeFiles(root, { "main.cpp": FILES["main.cpp"] }),
    declarations: BOTH_AND_DECOY,
    expected: AMBIGUOUS,
  },
  {
    name: "the second declarer declares a module of its own",
    change: async (root) => await writeFiles(root, { "beta.cpp": BETA_MOVED }),
    declarations: BOTH_AND_DECOY,
    expected: MOVED,
  },
  {
    name: "the second declarer declares the shared module again",
    change: async (root) => await writeFiles(root, { "beta.cpp": FILES["beta.cpp"] }),
    declarations: BOTH_AND_DECOY,
    expected: AMBIGUOUS,
  },
];

/** Reference coverage of the declaration at `site`: its state, reasons and the files that hold the doubt. */
async function coverageAt(root: string, snapshot: AgentProjectSnapshot, site: Site) {
  const result = await findReferences(snapshot.index, await requestAt(root, site));
  if (result.status !== "ok") throw new Error(`${site.file}: ${result.reason}`);
  const { state, reasons = [], affectedFiles = [], unaccountedOccurrence } = result.referenceCoverage;
  return {
    state,
    reasons,
    affected: affectedFiles.map((file) => normalizePath(path.relative(root, file))),
    ...(unaccountedOccurrence
      ? { witness: siteOf(root, unaccountedOccurrence.file, unaccountedOccurrence.range) }
      : {}),
  };
}

describe("a C++ module that two files declare", () => {
  it("leaves the ambiguous call out of all three lists and points the decoy's doubt to that call", async () => {
    useTypeScriptEngine("a C++ module that two files declare");
    const root = await roots.create("cg-cpp-ambiguous-module-");
    await writeFiles(root, FILES);
    const snapshot = await coldSnapshot(root);
    expect(await probeAnswers(root, snapshot, probe(BOTH_AND_DECOY))).toEqual(AMBIGUOUS);
    // The doubt names the importer, which no import edge reaches from either declaration.
    for (const declaration of [ALPHA, BETA]) {
      expect(await coverageAt(root, snapshot, declaration), declaration.file).toEqual({
        state: "partial",
        reasons: ["unresolved_import"],
        affected: ["main.cpp"],
      });
    }
    expect(await coverageAt(root, snapshot, DECOY)).toEqual({
      state: "partial",
      reasons: ["unaccounted_occurrence"],
      affected: [],
      witness: "main.cpp:2:20",
    });
  });

  it("keeps the answers of a module with one declarer, and of a module nothing imports", async () => {
    useTypeScriptEngine("a C++ module that two files declare");
    const root = await roots.create("cg-cpp-single-module-");
    await writeFiles(root, { ...FILES, "beta.cpp": BETA_MOVED });
    // `third` has one declarer that `main.cpp` does not import, and `shared` has one declarer that it does.
    expect(await probeAnswers(root, await coldSnapshot(root), probe(BOTH_AND_DECOY))).toEqual(MOVED);
  });

  it.each(WARM_BUILDS)("answers like a cold build as the declarers and the importer change ($name)", async (warm) => {
    useTypeScriptEngine("a C++ module that two files declare");
    const root = await roots.create("cg-cpp-ambiguous-module-warm-");
    await writeFiles(root, FILES);
    for (const step of STEPS) {
      await step.change(root);
      const { index } = await warmMatchingCold(warm, root);
      const sites = probe(step.declarations);
      const answers = await probeAnswers(root, await snapshotOf(root, index), sites);
      expect(answers, step.name).toEqual(await probeAnswers(root, await coldSnapshot(root), sites));
      expect(answers, step.name).toEqual(step.expected);
    }
  });

  it("answers like a cold build when a later process reads the disk cache alone", async () => {
    useTypeScriptEngine("a C++ module that two files declare");
    const root = await roots.create("cg-cpp-ambiguous-module-reopened-");
    const cacheDir = await roots.create("cg-cpp-ambiguous-module-reopened-cache-");
    const options: BuildOptions = { cache: "disk", cacheDir, threads: 1, logLevel: "silent" };
    await writeFiles(root, FILES);
    try {
      for (const step of STEPS) {
        await step.change(root);
        await buildProjectIndexIncremental(root, options);
        closeDiskCacheDatabase(root, options);
        clearMemoryCache();
        const reopened = await buildProjectIndexIncremental(root, options);
        const sites = probe(step.declarations);
        const answers = await probeAnswers(root, await snapshotOf(root, reopened), sites);
        expect(answers, step.name).toEqual(await probeAnswers(root, await coldSnapshot(root), sites));
        expect(answers, step.name).toEqual(step.expected);
      }
    } finally {
      closeDiskCacheDatabase(root, options);
    }
  });
});

describe("what an importer of a module that two files declare can name", () => {
  /** Every kind of declaration `alpha.cpp` can give an importer, and some it cannot. */
  const SOURCES = {
    "alpha.cpp": [
      "export module shared;",
      "export int greet() { int local = 1; return local; }",
      "export class Widget { public: int run() { return 1; } };",
      "export namespace tools { int make() { return 4; } }",
      "static int helper() { return 5; }",
      "",
    ].join("\n"),
    "beta.cpp": "export module shared;\nexport int greet() { return 2; }\nexport class Widget {};\n",
    "decoy.cpp": [
      "export module other;",
      "export int greet() { return 3; }",
      "export class Widget { public: int run() { return 3; } };",
      "",
    ].join("\n"),
    "main.cpp": "import shared;\nint use() { Widget w; return w.run() + greet() + tools::make(); }\n",
    // Another importer of the same module, and one of the decoy's module, which the declarations' doubt must not name.
    "second.cpp": "import shared;\n",
    "third.cpp": "import other;\nint control() { return greet(); }\n",
  };
  const ALPHA_DECLARATIONS = {
    module: { file: "alpha.cpp", line: 1, token: "shared" },
    function: { file: "alpha.cpp", line: 2, token: "greet" },
    local: { file: "alpha.cpp", line: 2, token: "local" },
    class: { file: "alpha.cpp", line: 3, token: "Widget" },
    namespaced: { file: "alpha.cpp", line: 4, token: "make" },
    staticFunction: { file: "alpha.cpp", line: 5, token: "helper" },
  } as const;

  it("makes the references of everything the module can export partial, and nothing a file keeps to itself", async () => {
    useTypeScriptEngine("a C++ module that two files declare");
    const root = await roots.create("cg-cpp-ambiguous-module-kinds-");
    await writeFiles(root, SOURCES);
    const snapshot = await coldSnapshot(root);
    const doubt = { state: "partial", reasons: ["unresolved_import"], affected: ["main.cpp", "second.cpp"] };
    for (const name of ["module", "function", "class", "namespaced"] as const) {
      expect(await coverageAt(root, snapshot, ALPHA_DECLARATIONS[name]), name).toEqual(doubt);
    }
    // A static function and a local of an exported function cannot be named from another file.
    for (const name of ["local", "staticFunction"] as const) {
      expect(await coverageAt(root, snapshot, ALPHA_DECLARATIONS[name]), name).toEqual({
        state: "complete",
        reasons: [],
        affected: [],
      });
    }
    const decoyDoubts = { greet: "main.cpp:2:40", Widget: "main.cpp:2:13", run: undefined };
    for (const token of ["greet", "Widget", "run"] as const) {
      const decoy = { file: "decoy.cpp", line: token === "greet" ? 2 : 3, token };
      const witness = decoyDoubts[token];
      expect(await coverageAt(root, snapshot, decoy), `decoy ${token}`).toEqual(
        witness
          ? { state: "partial", reasons: ["unaccounted_occurrence"], affected: [], witness }
          : { state: "complete", reasons: [], affected: [] },
      );
    }
  });

  it("reports the rename of each such declaration unsafe, and of the rest safe", async () => {
    useTypeScriptEngine("a C++ module that two files declare");
    const root = await roots.create("cg-cpp-ambiguous-module-rename-");
    await writeFiles(root, SOURCES);
    const snapshot = await coldSnapshot(root);
    const rename = async (site: Site) => {
      const result = await findReferences(snapshot.index, await requestAt(root, site));
      if (result.status !== "ok") throw new Error(result.reason);
      const preview = await previewRenameInSnapshot(snapshot, {
        root,
        handle: symbolId(result.definition),
        newName: "Renamed",
      });
      return { safe: preview.safe, reasons: preview.unsafeSites.map((unsafe) => unsafe.reason) };
    };
    for (const name of ["module", "function", "class", "namespaced"] as const) {
      expect(await rename(ALPHA_DECLARATIONS[name]), name).toEqual({ safe: false, reasons: ["unresolved_reference"] });
    }
    for (const name of ["local", "staticFunction"] as const) {
      expect(await rename(ALPHA_DECLARATIONS[name]), name).toEqual({ safe: true, reasons: [] });
    }
  });
});
